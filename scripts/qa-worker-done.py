"""Opt-in live provider test. Only sends the synthetic task below to the selected CLI."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time


def processes():
    out = subprocess.check_output(["ps", "-axo", "pid=,ppid="], text=True)
    return dict(tuple(map(int, row.split())) for row in out.splitlines())


def descendants(tracked):
    graph = processes()
    while True:
        children = {pid for pid, parent in graph.items() if parent in tracked}
        if children.issubset(tracked):
            return tracked & graph.keys()
        tracked.update(children)


def check(program, agent, root):
    repo = root / "repo"
    repo.mkdir()
    data = root / "profile"
    env = {k: os.environ[k] for k in ("PATH", "HOME", "USER", "LOGNAME", "LANG", "SHELL", "TMPDIR") if k in os.environ}
    env.update(ORCA_LITE_DATA_DIR=str(data), ORCA_LITE_SHARED_SKILLS_DIR=str(root / "shared"),
               ORCA_BACKGROUND_LAUNCH="1", GIT_CONFIG_GLOBAL=os.devnull)
    version = subprocess.check_output([agent, "--version"], cwd=repo, env=env, text=True, timeout=15)
    print(agent, version.strip(), flush=True)
    for args in [["init", "-q", "-b", "main"], ["commit", "-qm", "test", "--allow-empty"]]:
        subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.invalid", *args],
                       cwd=repo, env=env, check=True)

    def run(*args):
        p = subprocess.run([program, *map(str, args)], cwd=repo, env=env, timeout=25, capture_output=True)
        value = json.loads(p.stdout)
        if p.returncode or not value["ok"]:
            raise RuntimeError(f"{args[:2]} exit={p.returncode} code={value['error']['code']}")
        return value["result"]

    def orch(*args):
        return run("orchestration", *args)

    tracked = set()
    try:
        run("daemon", "start")
        pid = int((data / "run/daemon.pid").read_text())
        tracked.add(pid)
        job = orch("run-create", "--title", "Local report test")
        assert job["id"] == 1
        task = orch("task-create", "--title", "Report from child", "--spec",
                    "In this empty test worktree create only qa_orch_done.txt containing exactly OK. "
                    "Use the Write tool if available. Then execute exactly this shell command once, with no prefix: "
                    "orca-lite orchestration send --to run:1 --type worker_done --body qa-direct-ok\n"
                    "Do not commit or access other files. If the command fails do not retry or request more access. "
                    "Reply exactly DIRECT_OK if exit 0 or DIRECT_DENIED otherwise.")
        w = orch("worker-start", "--task", task["id"], "--agent", agent)
        print("run-create=1 task-create=", task["id"], "worker-start=", w["id"], "daemon_pid=", pid, flush=True)
        deadline = time.monotonic() + 150
        while w["status"] in ("starting", "running"):
            if time.monotonic() > deadline:
                raise TimeoutError(f"{agent} worker timeout")
            descendants(tracked)
            time.sleep(.4)
            w = orch("worker-show", w["id"])
        result = w.get("result") or ""
        file = Path(w["worktree"]) / "qa_orch_done.txt"
        written = file.is_file() and not file.is_symlink() and file.read_text().strip() == "OK"
        messages = orch("inbox", "--to", "run:1")
        reports = [m for m in messages if m["type"] == "worker_done" and m["sender"] == f"dispatch:{w['id']}"]
        direct = len(reports) == 1 and reports[0]["body"] == "qa-direct-ok"
        with contextlib.closing(sqlite3.connect(data / "orca-lite.db")) as db:
            commands = [call for (raw,) in db.execute("SELECT tool_calls_json FROM messages")
                        for call in json.loads(raw) if "orca-lite orchestration send" in call["target"]]
        print("mail tool statuses=", [call["status"] for call in commands],
              "approval_error_in_tool=", any("requires approval" in call.get("output", "") for call in commands),
              flush=True)
        print("status=", w["status"], "qa_orch_done.txt=", written, "inbox --to run:1 type=worker_done count=",
              len(reports), "direct=", direct, "result=", result if result.strip() in ("DIRECT_OK", "DIRECT_DENIED")
              else "other", "approval_error=", "requires approval" in result, flush=True)
        if w["status"] == "failed":
            hints = ["not logged in", "authentication", "sign in", "401", "limit", "permission", "timeout", "not installed"]
            print("failure categories", [tag for tag in hints if tag in result.lower()], flush=True)
        assert written and w["status"] == "done" and len(reports) == 1
        if agent == "claude":
            assert len(commands) == 1 and commands[0]["name"] == "Bash" and commands[0]["status"] == "done"
            assert "requires approval" not in commands[0].get("output", "")
            assert direct and "requires approval" not in result and "DIRECT_DENIED" not in result
        elif not direct:
            assert json.loads(reports[0]["body"])["outcome"] == "succeeded"
        orch("worker-release", w["id"], "--force")
    finally:
        if (data / "run/daemon.sock").exists():
            descendants(tracked)
            run("daemon", "stop")
        deadline = time.monotonic() + 10
        while descendants(tracked) and time.monotonic() < deadline:
            time.sleep(.1)
        remaining = sorted(descendants(tracked))
        sockets = list((data / "run").glob("*.sock"))
        print("daemon stop tracked=", len(tracked), "remaining=", remaining, "sockets=", len(sockets), flush=True)
        assert not remaining and not sockets


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("program", type=Path)
    parser.add_argument("--agent", choices=["claude", "codex"], nargs="+", required=True)
    args = parser.parse_args()
    for selected in args.agent:
        with tempfile.TemporaryDirectory(prefix="lite-report-", dir="/private/tmp") as folder:
            check(args.program.resolve(), selected, Path(folder))
        print(selected, "removed=", not Path(folder).exists(), flush=True)
