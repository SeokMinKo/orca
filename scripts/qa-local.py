"""CP2 local-only smoke. All repositories, settings and bot content are disposable."""
import argparse
import contextlib
import http.server
import json
import os
from pathlib import Path
import queue
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time


def respond(call, name):
    assert call["jsonrpc"] == "2.0"
    if call["method"] == "initialize":
        data = {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}}}
    elif call["method"] == "notifications/initialized":
        return b""
    else:
        assert call["method"] == "tools/list"
        data = {"tools": [{"name": name, "description": "local fixture"}]}
    return json.dumps({"jsonrpc": "2.0", "id": call["id"], "result": data}).encode()


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path == "/events" and self.headers.get("X-Fixture") == "fixture-value"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b"event: endpoint\ndata: /messages\n\n")
        for _ in range(2):
            self.wfile.write(b"event: message\ndata: " + self.server.events.get(timeout=10) + b"\n\n")

    def do_POST(self):
        assert self.headers.get("X-Fixture") == "fixture-value"
        stream = self.path == "/messages"
        result = respond(json.loads(self.rfile.read(int(self.headers["Content-Length"]))), "sse" if stream else "loopback")
        if stream and result:
            self.server.events.put(result)
            result = b""
        self.send_response(200 if result else 202)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(result)))
        self.end_headers()
        self.wfile.write(result)


def wait_for(probe):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(0.05)
    raise TimeoutError(probe)


def smoke(program, root):
    repo = root / "repo"
    repo.mkdir()
    data = root / "data"
    shared = root / "shared"
    env = dict(HOME=str(root), PATH="/usr/bin:/bin:/usr/sbin:/sbin", ORCA_BACKGROUND_LAUNCH="1",
               ORCA_LITE_SHARED_SKILLS_DIR=str(shared), ORCA_LITE_DATA_DIR=str(data))
    tracked = ["copy-tracked", "link-tracked"]
    for name in tracked:
        (repo / name).write_text("committed")
    for args in [["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "test@example.invalid"],
                 ["add", *tracked], ["commit", "-qm", "fixture"]]:
        subprocess.run(["git", *args], env=env, cwd=repo, check=True)

    def run(*args, fail=False):
        result = subprocess.run([program, *map(str, args)], cwd=repo, env=env, capture_output=True, timeout=20)
        out = json.loads(result.stdout)
        assert out["ok"] != fail and result.returncode == int(fail), (args, out, result.stderr)
        return out.get("result")

    def orch(*args, **kwargs):
        return run("orchestrate", *args, **kwargs)

    def scalar(query, params=()):
        with contextlib.closing(sqlite3.connect(data / "orca-lite.db")) as db:
            row = db.execute(query, params).fetchone()
            return row[0] if row else None

    def chat(slug, text):
        query = """SELECT content FROM messages m JOIN threads t ON t.id=m.thread_id
                   WHERE t.scope=? AND m.role='assistant' AND m.status='done' AND instr(m.content,?)>0"""
        return wait_for(lambda: scalar(query, (slug, text)))

    for slug in ("alpha", "beta"):
        run("bot", "create", "--name", slug, "--agent", "/bin/cat", "--workspace", repo)
    home = data / "bots" / "beta"
    (home / "memory").mkdir()
    (home / "memory/topic.md").write_text("topic-fixture")
    for directory, name in [(data / "skills", "local"), (shared, "shared"),
                            (repo / "skills", "project"), (home / "skills", "private")]:
        skill = directory / name
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text(f"---\nname: {name}\ndescription: |\n  skill-{name}\n---\n")
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.events = queue.Queue()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        for name, definition in [
            ("stdio", {"command": sys.executable, "args": [str(Path(__file__).resolve()), "--fixture"]}),
            ("sse", {"type": "sse", "url": f"http://127.0.0.1:{server.server_port}/events",
                     "headers": {"X-Fixture": "fixture-value"}}),
            ("loopback", {"type": "http", "url": f"http://127.0.0.1:{server.server_port}/rpc",
                          "headers": {"X-Fixture": "fixture-value"}}),
        ]:
            file = root / "server.json"
            file.write_text(json.dumps(dict(name=name, **definition)))
            file.chmod(0o600)
            run("mcp", "put", "--file", file)
            result = run("mcp", "inspect", "--name", name)
            print("tools/list", result, flush=True)
            assert result["tools"][0]["name"] == name
        redacted = next(s for s in run("mcp", "list") if s["name"] == "loopback")
        assert "headers" not in redacted
        for enabled in (False, True):
            redacted["enabled"] = enabled
            file.write_text(json.dumps(redacted))
            run("mcp", "put", "--file", file)
            if not enabled:
                run("mcp", "inspect", "--name", "loopback", fail=True)
        stored = data / "mcp/mcp.json"
        assert "fixture-value" in json.loads(stored.read_text())["mcpServers"]["loopback"]["headers"].values()
        redacted["url"] += "/other"
        file.write_text(json.dumps(redacted))
        run("mcp", "put", "--file", file)
        assert not json.loads(stored.read_text())["mcpServers"]["loopback"]["headers"]
        server.shutdown()
        thread.join()
    assert "fixture-value" not in str(run("mcp", "list"))
    assert (data / "mcp/mcp.json").stat().st_mode & 0o777 == 0o600
    try:
        run("automations", "create", "--once", "--by", "2s", "--bot", "beta", "--prompt", "wake-test")
        pid = run("daemon", "status")["pid"]
        wait_for(lambda: scalar("SELECT status='done' FROM automation_runs"))
        text = chat("beta", "wake-test")
        assert all(x in text for x in ["topic-fixture", "skill-local", "skill-private", "skill-project", "skill-shared"])
        print("once beta", scalar("SELECT status FROM automation_runs"), "4 skills + topic", flush=True)
        original = orch("send", "--to", "bot:alpha", "--body", "caller", "--chat", "new")["execution"]["threadId"]
        chat("alpha", "caller")
        env.update(ORCA_LITE_SENDER="bot:alpha", ORCA_LITE_CHAT=str(original))
        msg = orch("send", "--from", "bot:alpha", "--to", "bot:beta", "--body", "handoff-test", "--chat", "new")
        env.pop("ORCA_LITE_SENDER")
        env.pop("ORCA_LITE_CHAT")
        chat("beta", "handoff-test")
        orch("send", "--to", "bot:alpha", "--body", "unrelated", "--chat", "new")
        chat("alpha", "unrelated")
        run("orchestration", "reply", "--id", msg["id"], "--body", "answer-test")
        chat("alpha", "answer-test")
        assert scalar("SELECT thread_id FROM messages WHERE content LIKE '%answer-test%' LIMIT 1") == original
        relay = root / "relay"
        relay.write_text("""#!/bin/sh
set -eu
body=$(cat)
last=$(printf '%s\\n' "$body" | awk '
  /^Reply to this message:$/ { reply=1; last=""; next }
  /^<available_skills>$/ { reply=0 }
  reply && NF { last=$0 }
  END { print last }
')
case "$last" in
  relay-first)
    orca-lite orchestrate send --type question --to bot:responder --body relay-second
    sleep 1
    ;;
  relay-second)
    id=$(printf '%s' "$body" | awk '/^Message [0-9]+ from bot:caller/ {print $2}' | tail -1)
    orca-lite orchestration reply --id "$id" --body relay-finished
    ;;
  relay-finished)
    printf 'callback %s' "$ORCA_LITE_CHAT"
    ;;
esac
""")
        relay.chmod(0o700)
        for name in ("caller", "responder"):
            run("bot", "create", "--name", name, "--agent", relay, "--workspace", repo)
        origin = orch("send", "--to", "bot:caller", "--type", "handoff", "--body", "relay-first")
        chat("caller", f"callback {origin['execution']['threadId']}")
        print("nested CLI handoff and reply woke the exact calling chat", flush=True)
        item = run("bot", "item", "add", "--title", "decision", "--bot", "beta")["id"]
        run("bot", "item", "set", item, "--status", "needs-you", "--ask", "Which?", "--option", "yes")
        run("bot", "item", "answer", item, "--answer", "decision-test")
        chat("beta", "decision-test")
        print("handoff, reply and decision resumed", flush=True)
        for name in tracked:
            (repo / name).write_text("source changes")
        (repo / "orca.yaml").write_text("copy_paths: [copy-tracked]\nsymlink_paths: [link-tracked]\nscripts:\n  setup: test -f copied && test -d shared\n  archive: exit 7\nworktree:\n  sharedDirectories: [shared]\n")
        (repo / ".gitignore").write_text("copied\nshared/\n")
        (repo / "shared").mkdir()
        (repo / "copied").write_text("fixture")
        (repo / ".worktreeinclude").write_text("copied\n")
        run("worktree", "create", "--branch", "blocked", fail=True)
        config = run("worktree", "config")
        run("worktree", "trust", "--sha256", config["sha256"])
        current = orch("run-create", "--title", "smoke", "--coordinator", "bot:alpha")
        slow = root / "slow"
        slow.write_text("#!/bin/sh\ncat >/dev/null\necho partial-output\nsleep 20\n")
        slow.chmod(0o700)
        busy = orch("worker-start", "--agent", slow, "--spec", "cancellable")
        target = f"dispatch:{busy['id']}"
        orch("send", "--to", target, "--body", "overlap", fail=True)
        assert orch("worker-show", busy["id"])["status"] == "running"
        wait_for(lambda: "partial-output" in str(orch("worker-read", busy["id"])["messages"]))
        orch("worker-release", busy["id"], "--force", fail=True)
        run("worktree", "remove", "--path", busy["worktree"], "--force", fail=True)
        assert Path(busy["worktree"]).exists()
        orch("worker-stop", busy["id"])
        wait_for(lambda: orch("worker-show", busy["id"])["status"] == "stopped")
        orch("worker-release", busy["id"], "--force")
        print("worker concurrent wake refused, live output read, stopped and released", flush=True)
        task = orch("task-create", "--title", "work", "--spec", "child-test")
        w = orch("worker-start", "--task", task["id"], "--agent", "/bin/cat")
        folder = Path(w["worktree"])
        for name in tracked:
            assert not (folder / name).is_symlink() and (folder / name).read_text() == "committed"
        print("tracked copy and symlink targets preserved", flush=True)
        assert folder.is_dir() and (folder / "shared").is_symlink() and (folder / "copied").read_text() == "fixture"
        wait_for(lambda: orch("worker-show", w["id"])["status"] == "done")
        read = orch("worker-read", w["id"])
        assert "child-test" in read["result"] and "Dispatch" in read["result"]
        def reports(dispatch):
            return [msg for msg in orch("inbox", "--to", f"run:{current['id']}")
                    if msg["type"] == "worker_done" and msg["sender"] == f"dispatch:{dispatch['id']}"]

        fallback, = reports(w)
        assert json.loads(fallback["body"])["outcome"] == "succeeded"
        assert "child-test" in json.loads(fallback["body"])["result"]
        direct = root / "report"
        direct.write_text("#!/bin/sh\ncat >/dev/null\norca-lite orchestration send --to run:$ORCA_LITE_RUN --type worker_done --body finished-test\n")
        direct.chmod(0o700)
        reporter = orch("worker-start", "--agent", direct, "--spec", "send a direct report")
        wait_for(lambda: orch("worker-show", reporter["id"])["status"] == "done")
        chat("alpha", "finished-test")
        assert [msg["body"] for msg in reports(reporter)] == ["finished-test"]
        failed = orch("worker-start", "--agent", "/usr/bin/false", "--spec", "fail without a report")
        wait_for(lambda: orch("worker-show", failed["id"])["status"] == "failed")
        failure, = reports(failed)
        assert json.loads(failure["body"])["outcome"] == "failed"
        for dispatch in [reporter, failed]:
            orch("worker-release", dispatch["id"], "--force")
        print("worker_done direct=1 fallback_success=1 fallback_failure=1", flush=True)
        orch("gate-create", "--question", "Missing", "--bot", "missing-bot", fail=True)
        assert not orch("gate-list")
        retry_agent = root / "retry-agent"
        retry_agent.write_text("#!/bin/sh\ncat\n")
        retry_agent.chmod(0o700)
        run("bot", "create", "--name", "retry", "--agent", retry_agent)
        pending = orch("gate-create", "--question", "Retry?", "--bot", "retry")
        retry_agent.chmod(0o600)
        orch("gate-resolve", pending["id"], "--answer", "retry-test", fail=True)
        assert orch("gate-list")[0]["status"] == "open"
        retry_agent.chmod(0o700)
        orch("gate-resolve", pending["id"], "--answer", "retry-test")
        chat("retry", "retry-test")
        gate = orch("gate-create", "--question", "Proceed?")
        orch("gate-resolve", gate["id"], "--resolution", "gate-test")
        chat("alpha", "gate-test")
        orch("worker-release", w["id"], fail=True)
        assert folder.exists()
        released = orch("worker-release", w["id"], "--force")
        assert not folder.exists()
        print("run", current["id"], "task", task["id"], "worker", w["id"], read["status"],
              "gate", gate["id"], "archive 7 blocked, forced", released["status"], flush=True)
    finally:
        run("daemon", "stop")
    assert not run("daemon", "status")["running"]
    assert not (data / "run/daemon.sock").exists()

    def exited():
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        return False

    wait_for(exited)
    print("daemon exited", pid, "socket gone")


if __name__ == "__main__":
    if sys.argv[1:] == ["--fixture"]:
        for line in sys.stdin:
            result = respond(json.loads(line), "stdio")
            if result:
                print(result.decode(), flush=True)
    else:
        parser = argparse.ArgumentParser()
        parser.add_argument("program", type=Path)
        with tempfile.TemporaryDirectory(prefix="lite-", dir="/tmp") as temp:
            smoke(parser.parse_args().program.resolve(), Path(temp).resolve())
