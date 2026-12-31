#!/usr/bin/env python3
"""Exercise the hidden app with a synthetic Codex stdio peer and no account credentials."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

from qa_profile import BIN, Profile, probe


PEER = r'''import json, re, sys
from pathlib import Path

if "--version" in sys.argv:
    print("codex-cli 0.0.0")
    raise SystemExit
if sys.argv[1] != "app-server":
    raise SystemExit("Synthetic peer requires app-server")
root = Path(__file__).parent
chat = "qa577-thread"
turn = None
steered = set()

def send(**value):
    print(json.dumps(value), flush=True)

def event(method, **params):
    send(method=method, params={"threadId": chat, **params})

def log(action, label):
    with (root / "calls.jsonl").open("a") as stream:
        stream.write(json.dumps({"action": action, "label": label, "thread": chat, "turn": turn}) + "\n")

def finish(label):
    event("item/completed", turnId=turn, item={
        "id": "reply-" + label, "type": "agentMessage", "text": "Item577 fixture answer " + label,
    })
    event("turn/completed", turn={"id": turn, "status": "completed"})

for line in sys.stdin:
    request = json.loads(line)
    method, params = request["method"], request.get("params", {})
    reqid = request.get("id")
    if method == "initialize":
        send(id=reqid, result={})
    elif method == "initialized":
        continue
    elif method in {"thread/start", "thread/resume"}:
        if method == "thread/resume" and params["threadId"] != chat:
            raise SystemExit("Wrong resumed thread")
        send(id=reqid, result={"thread": {"id": chat}})
    elif method in {"turn/start", "turn/steer"}:
        prompt = params["input"][0]["text"]
        label = re.findall(r"^Item577-([A-E])\b", prompt, re.MULTILINE)[-1]
        if method == "turn/start":
            turn = "qa577-turn-" + label
            log("start", label)
            send(id=reqid, result={"turn": {"id": turn, "status": "inProgress"}})
            if label == "A":
                event("item/completed", turnId=turn, item={
                    "id": "held", "type": "agentMessage", "text": "Item577 fixture active",
                })
            else:
                finish(label)
        else:
            if params["threadId"] != chat or params["expectedTurnId"] != turn or label in steered:
                send(id=reqid, error={"code": -32600, "message": "Invalid synthetic steer"})
                continue
            steered.add(label)
            log("steer", label)
            send(id=reqid, result={"turnId": turn})
            if steered == {"C", "E"}:
                finish("A")
'''


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--bundle-bin", type=Path, default=BIN, help="Built app's Contents/MacOS directory")
    args = ap.parse_args()
    app_binary, cli = (args.bundle_bin.resolve() / name for name in ("OrcaLite", "orca-lite"))
    if not all(path.is_file() for path in (app_binary, cli)):
        ap.error("A built app and its sibling CLI are required")
    root = Path(tempfile.mkdtemp(prefix="orca-lite-qa-", dir="/private/tmp"))
    profile = Profile(root, root / "work")
    profile.repo.mkdir()
    fake = root / "codex"
    fake.write_text(f"#!{sys.executable}\n" + PEER, encoding="utf-8")
    fake.chmod(0o700)
    path = f"{root}:/usr/bin:/bin:/usr/sbin:/sbin"
    profile.env = {
        "HOME": str(root), "TMPDIR": str(root), "PATH": path, "SHELL": "/bin/zsh",
        "USER": os.environ.get("USER", "qa"), "GIT_CONFIG_GLOBAL": os.devnull,
        "ORCA_BACKGROUND_LAUNCH": "1", "ORCA_LITE_DATA_DIR": str(profile.data),
        "ORCA_LITE_SHARED_SKILLS_DIR": str(root / "shared"), "ORCA_LITE_QA_SCENE": "30",
    }
    (root / ".zprofile").write_text(f'export PATH="{path}"\n')
    found = subprocess.check_output(["/bin/zsh", "-ilc", "command -v codex"], env=profile.env, text=True).strip()
    if found != str(fake):
        raise SystemExit("Synthetic Codex is not first on PATH")
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=profile.repo, env=profile.env, check=True)
    subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.com",
                    "commit", "--allow-empty", "-qm", "Synthetic chat workspace"],
                   cwd=profile.repo, env=profile.env, check=True)
    subprocess.run([cli, "agent", "settings", "get"], cwd=profile.repo, env=profile.env, check=True,
                   stdout=subprocess.DEVNULL, timeout=15)
    profile.settings(tab="chat", mode="read", sidecarOpen=False)
    with (root / "viewport.png").open("wb") as image, (root / "app.stderr").open("wb") as stderr:
        app = subprocess.Popen([app_binary], cwd=profile.repo, env=profile.env, stdout=image, stderr=stderr)
        try:
            def scene_result():
                for line in probe["read_log"](profile.data):
                    if line["event"] == "qa_missing" and line["data"].get("scene") == 30:
                        raise RuntimeError(line["data"]["error"])
                    if line["event"] == "qa_chat_steer_done":
                        return line["data"]

            ui = probe["wait_for"](scene_result, 50, "hidden chat steering scene")
            probe["wait_for"](lambda: any(line["event"] == "ui_ready" and
                line["data"].get("renderSource") == "wk_snapshot"
                for line in probe["read_log"](profile.data)), 10, "native WebKit snapshot")
            calls = [json.loads(line) for line in (root / "calls.jsonl").read_text().splitlines()]
            assert [(r["action"], r["label"]) for r in calls] == [
                ("start", "A"), ("steer", "C"), ("steer", "E"), ("start", "B"), ("start", "D")
            ], calls
            assert len({r["thread"] for r in calls}) == 1, calls
            assert [r["turn"] for r in calls] == [
                "qa577-turn-A", "qa577-turn-A", "qa577-turn-A", "qa577-turn-B", "qa577-turn-D"
            ], calls
            with sqlite3.connect(profile.db) as db:
                assert db.execute("SELECT COUNT(*) FROM queued_turns").fetchone()[0] == 0
                assert db.execute("SELECT COUNT(*) FROM messages WHERE role='user'").fetchone()[0] == 5
            print(json.dumps({"ok": True, "provider": "synthetic", "ui": ui, "calls": calls, "evidence": str(root)}))
        finally:
            if app.poll() is None:
                app.terminate()
                app.wait(timeout=15)


if __name__ == "__main__":
    main()
