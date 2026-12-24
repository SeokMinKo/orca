#!/usr/bin/env python3
"""Starts a built OrcaLite.app in isolation, measures it and stops it again.

Uses a throwaway data directory, runs the bundle's binary directly and in the background, and never
writes outside that directory. With --compare it also reads (only reads) the memory of a running app.
"""
import argparse
import ctypes
import json
import os
import shutil
import signal
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MB = 1024 * 1024
libc = ctypes.CDLL(None, use_errno=True)


def all_processes():
    out = subprocess.run(["ps", "-axo", "pid=,comm="], capture_output=True, text=True, check=True).stdout
    return {int(pid): path for pid, path in (line.split(None, 1) for line in out.splitlines() if " " in line.strip())}


def responsible(pid):
    """The app macOS holds responsible for a process; launchd starts WebKit's helpers, so parents say nothing."""
    return libc.responsibility_get_pid_responsible_for_pid(pid)


def memory(pid):
    """(resident, physical footprint) in bytes, from the same kernel counters Activity Monitor uses."""
    usage = (ctypes.c_uint64 * 64)()
    if libc.proc_pid_rusage(pid, 4, ctypes.byref(usage)) != 0:
        return None
    # rusage_info_v4: 16 bytes of UUID, then u64 fields; resident size is the 7th and footprint the 8th.
    return usage[2 + 6], usage[2 + 7]


def measure(processes):
    rows = []
    for pid, path in sorted(processes.items()):
        found = memory(pid)
        if found:
            rows.append({"pid": pid, "name": path.rsplit("/", 1)[-1], "rssMb": round(found[0] / MB, 1), "footprintMb": round(found[1] / MB, 1)})
    return {
        "processes": rows,
        "count": len(rows),
        "rssMb": round(sum(r["rssMb"] for r in rows), 1),
        "footprintMb": round(sum(r["footprintMb"] for r in rows), 1),
    }


def read_log(data_dir):
    path = data_dir / "logs" / "runtime.jsonl"
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()] if path.exists() else []


def wait_for(find, seconds, what):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        found = find()
        if found:
            return found
        time.sleep(0.05)
    raise SystemExit(f"FAILED: no {what} within {seconds} s")


def launch(binary, data_dir, settle):
    """One start, measurement and clean stop."""
    seen = len(read_log(data_dir))
    before = set(all_processes())
    env = {**os.environ, "ORCA_LITE_DATA_DIR": str(data_dir), "ORCA_BACKGROUND_LAUNCH": "1"}
    app = subprocess.Popen([str(binary)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ready = wait_for(lambda: next((e for e in read_log(data_dir)[seen:] if e["event"] == "ui_ready"), None), 30, "ui_ready event")
        time.sleep(settle)
        owner = responsible(app.pid)
        mine = {
            pid: path for pid, path in all_processes().items()
            if pid == app.pid or (pid not in before and "com.apple.WebKit." in path and responsible(pid) == owner)
        }
        used = measure(mine)
    finally:
        app.send_signal(signal.SIGTERM)
        try:
            app.wait(10)
        except subprocess.TimeoutExpired:
            app.kill()
            raise SystemExit("FAILED: the app ignored SIGTERM")
    log = read_log(data_dir)[seen:]
    return {
        "coldStartMs": ready["data"]["coldStartMs"],
        "painted": ready["data"]["painted"],
        "memory": used,
        "exitCode": app.returncode,
        "cleanExit": any(e["event"] == "app_exit" for e in log),
        "problems": [e for e in log if e["level"] in ("warn", "error")],
    }


def make_repo(folder):
    """A small repository with one uncommitted change, so the measured window shows real content."""
    folder.mkdir()
    for name, text in {"README.md": "# Shop\n", "src/cart.ts": "export const total = 0\n"}.items():
        (folder / name).parent.mkdir(exist_ok=True)
        (folder / name).write_text(text)
    git = ["git", "-C", str(folder), "-c", "user.name=QA", "-c", "user.email=qa@example.com"]
    for args in (["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "Start"]):
        subprocess.run([*git, *args], check=True)
    (folder / "src/cart.ts").write_text("export const total = 1\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--app", type=Path, default=ROOT / "target/release/bundle/macos/OrcaLite.app")
    parser.add_argument("--runs", type=int, default=5, help="measured starts (default 5)")
    parser.add_argument("--settle", type=float, default=4, help="seconds between the first paint and the memory reading")
    parser.add_argument("--compare", metavar="PATH", help="also read the memory of the running app installed at PATH")
    parser.add_argument("--out", type=Path, help="write the result as JSON")
    options = parser.parse_args()

    binary = options.app / "Contents/MacOS/orca-lite"
    if not binary.is_file():
        raise SystemExit(f"FAILED: {binary} does not exist; build it with: npx tauri build --bundles app")
    scratch = Path(tempfile.mkdtemp(prefix="orca-lite-qa-", dir="/private/tmp"))
    data_dir = scratch / "data"
    try:
        first = launch(binary, data_dir, 0.5)
        repo = scratch / "shop"
        make_repo(repo)
        with sqlite3.connect(data_dir / "orca-lite.db") as db:
            db.execute("INSERT INTO repos (path, name, added_at) VALUES (?, 'shop', 0)", (str(repo),))
            ui = {"workspace": str(repo), "page": "workspaces", "tab": "changes"}
            db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('ui', ?)", (json.dumps(ui),))
        db.close()
        runs = [launch(binary, data_dir, options.settle) for _ in range(options.runs)]
    finally:
        shutil.rmtree(scratch)

    starts = [r["coldStartMs"] for r in runs]
    middle = sorted(runs, key=lambda r: r["memory"]["footprintMb"])[len(runs) // 2]
    size = sum(f.stat().st_size for f in options.app.rglob("*") if f.is_file() and not f.is_symlink())
    result = {
        "app": options.app.name,
        "appSizeMb": round(size / MB, 1),
        "firstEverStartMs": first["coldStartMs"],
        "coldStartMs": {"median": statistics.median(starts), "min": min(starts), "max": max(starts), "all": starts},
        "memory": middle["memory"],
        "footprintMbAll": [r["memory"]["footprintMb"] for r in runs],
    }
    if options.compare:
        prefix = options.compare.rstrip("/") + "/Contents/"
        name = Path(options.compare).stem
        theirs = {
            pid: path for pid, path in all_processes().items()
            if path == f"{prefix}MacOS/{name}" or (path.startswith(prefix) and path.rsplit("/", 1)[-1].startswith(f"{name} Helper"))
        }
        result["compared"] = {"app": Path(options.compare).name, **measure(theirs)}
        if theirs and result["compared"]["footprintMb"]:
            result["footprintRatio"] = round(result["compared"]["footprintMb"] / result["memory"]["footprintMb"], 1)

    failures = []
    for index, run in enumerate([first, *runs]):
        if run["exitCode"] != 0 or not run["cleanExit"]:
            failures.append(f"start {index}: exit code {run['exitCode']}, clean exit {run['cleanExit']}")
        if run["problems"]:
            failures.append(f"start {index}: logged {json.dumps(run['problems'])}")
        if index > 0 and run["memory"]["count"] < 3:
            failures.append(f"start {index}: found only {run['memory']['count']} processes, so the web view was not measured")
    if scratch.exists():
        failures.append(f"{scratch} was left behind")
    result["failures"] = failures
    text = json.dumps(result, indent=2)
    print(text)
    if options.out:
        options.out.write_text(text + "\n")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
