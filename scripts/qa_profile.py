"""Shared disposable release profile and authenticated, local-only PTY client."""
import base64
import json
import os
from pathlib import Path
import runpy
import socket
import sqlite3
import subprocess
import time

probe = runpy.run_path(str(Path(__file__).with_name("qa-launch.py")))
BIN = Path(os.environ.get("CARGO_TARGET_DIR", Path(__file__).resolve().parents[1] / "target")) / "release/bundle/macos/OrcaLite.app/Contents/MacOS"


class Profile:
    def __init__(self, root, repo):
        self.root, self.repo = root, repo
        self.data = root / "data"
        self.db = self.data / "orca-lite.db"
        self.run = self.data / "run"
        self.env = dict(os.environ, ORCA_BACKGROUND_LAUNCH="1", HOME=str(root),
                        ORCA_LITE_DATA_DIR=str(self.data), ORCA_LITE_SHARED_SKILLS_DIR=str(root / "shared"),
                        PATH="/usr/bin:/bin:/usr/sbin:/sbin", GIT_CONFIG_GLOBAL=os.devnull)

    def cli(self, *args):
        result = subprocess.run([BIN / "orca-lite", *args], cwd=self.repo, env=self.env,
                                text=True, capture_output=True, timeout=20)
        if result.returncode:
            raise RuntimeError(f"{args[0]} {args[1]} failed: {result.stdout[:300]} {result.stderr[:300]}")
        return json.loads(result.stdout)["result"]

    def settings(self, page="workspaces", tab="terminal", workspace=None, **more):
        with sqlite3.connect(self.db) as db:
            db.execute("INSERT OR IGNORE INTO repos(path,name,added_at) VALUES(?, 'Atlas', 0)", (str(self.repo),))
            db.execute("INSERT OR REPLACE INTO settings VALUES('ui', ?)", (json.dumps({
                "page": page, "workspace": str(workspace or self.repo), "tab": tab, "theme": "light", "agentId": "codex", **more
            }),))
        db.close()

    def app(self, scene, output=subprocess.DEVNULL):
        return subprocess.Popen([BIN / "OrcaLite"], cwd=self.repo, stdin=subprocess.PIPE, stdout=output,
                                env=dict(self.env, ORCA_LITE_QA_SCENE=str(scene)))

    def stop(self, tracked):
        self.cli("daemon", "stop")
        probe["wait_for"](lambda: not (tracked & probe["all_processes"]().keys())
                          and not (self.run / "daemon.pid").exists()
                          and not list(self.run.glob("*.sock")), 10, "complete daemon cleanup")


class Client:
    def __init__(self, profile, role="cli"):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(8)
        self.sock.connect(str(profile.run / "daemon.sock"))
        self.reader = self.sock.makefile("rb")
        self.sequence = 0
        self.streams = {}
        self.live = {}
        self.latency = []
        self.call("hello", token=(profile.run / "daemon.token").read_text().strip(), role=role, protocol=1)

    def close(self):
        self.reader.close()
        self.sock.close()

    def receive(self):
        msg = json.loads(self.reader.readline())
        if msg.get("event") == "exit":
            raise RuntimeError(f"unexpected PTY exit {msg}")
        if msg.get("event") == "data":
            key = msg["id"]
            chunk = base64.b64decode(msg["data"], validate=True)
            buf = self.streams[key]
            if len(buf) + len(chunk) != msg["end"]:
                raise ValueError("live stream byte offset gap")
            buf.extend(chunk)
            self.live[key] += len(chunk)
            if buf.endswith(b"\n"):
                sent = int(buf.rstrip().rsplit(b":", 1)[1])
                self.latency.append((time.clock_gettime_ns(time.CLOCK_MONOTONIC) - sent) / 1e6)
        return msg

    def call(self, method, **params):
        self.sequence += 1
        req = dict(id=self.sequence, method=method, params=params)
        self.sock.sendall(json.dumps(req).encode() + b"\n")
        while True:
            msg = self.receive()
            if "event" in msg:
                continue
            if msg["id"] != self.sequence or not msg["ok"]:
                raise RuntimeError(msg.get("error", "wrong response id"))
            return msg["result"]

    def create(self, title, repo, program, args):
        return self.call("pty_create", cwd=str(repo), title=title, cols=100, rows=30,
                         env=[["PATH", "/usr/bin:/bin"]], program=program, args=args)

    def attach(self, key):
        result = self.call("pty_attach", id=key)
        buf = bytearray(base64.b64decode(result["backlog"], validate=True))
        if len(buf) != result["end"] or result["exit"] is not None:
            raise ValueError("missing scrollback or dead PTY")
        self.streams[key] = buf
        self.live[key] = 0
