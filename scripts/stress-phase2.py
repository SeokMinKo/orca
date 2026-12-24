"""Measure the packaged GUI, sidecar watcher and daemon with six continuously writing PTYs."""
import argparse
import contextlib
import json
import math
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time

from qa_profile import Client, Profile, probe

REPO = Path("/private/tmp/orca-lite-stress-repo")
PRODUCER = """import sys,time
for n in range(7200):
    print(f"{sys.argv[1]}:{n}:{time.clock_gettime_ns(time.CLOCK_MONOTONIC)}",flush=True)
    time.sleep(.025)
"""


def summary(values):
    xs = sorted(values)
    return dict(count=len(xs), p50=round(statistics.median(xs), 3),
                p95=round(xs[math.ceil(len(xs)*.95)-1], 3), max=round(xs[-1], 3))


def stable(samples, limit):
    return max(samples) - min(samples) <= limit


def verify(data, lane):
    count = 0
    for line in data.splitlines():
        channel, index, stamp = map(int, line.split(b":"))
        if channel != lane or index != count or stamp <= 0:
            raise ValueError("missing, repeated or foreign PTY line")
        count += 1
    if not count:
        raise ValueError("empty PTY")
    return count


def git(*args):
    return subprocess.check_output(["git", "-C", REPO, "-c", "user.name=QA", "-c",
                                    "user.email=qa@example.com", *args], timeout=20,
                                   env=dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_OPTIONAL_LOCKS="0"))


def prepare():
    git("init", "-q", "-b", "main")
    for i in range(105):
        folder = REPO / "src" / f"group{i // 10}" / f"unit{i}"
        folder.mkdir(parents=True)
        for j in range(100):
            (folder / f"part{j}.ts").write_text(f"export const value = {i+j}\n")
    git("add", ".")
    git("commit", "-qm", "Nested fixture")
    count = len(git("ls-files", "-z").split(b"\0")) - 1
    if count != 10500:
        raise ValueError(count)
    return count


def observe(profile, state, stop, armed):
    try:
        with contextlib.closing(Client(profile)) as reader:
            for term in state["terminals"]:
                reader.attach(term["id"])
            armed.set()
            while not stop.is_set():
                msg = reader.receive()
                if msg.get("event") == "data":
                    key = msg["id"]
                    if reader.live[key] > 8192:
                        count = reader.live[key]
                        reader.live[key] = 0
                        reader.call("pty_ack", id=key, bytes=count)
            state["streamMs"] = summary(reader.latency)
            state["samples"] = reader.streams
    except Exception as exc:
        state["failure"] = exc
        armed.set()


def exercise(profile, tracked):
    result = {"fileCount": prepare(), "cycles": [], "bursts": []}
    profile.cli("daemon", "start")
    pid = int((profile.run / "daemon.pid").read_text())
    tracked.add(pid)
    profile.settings()
    with contextlib.closing(Client(profile, "app")) as owner:
        terms = [owner.create("Feed", REPO, sys.executable, ["-u", "-c", PRODUCER, str(i)]) for i in range(6)]
        tracked.update(t["pid"] for t in terms)
        result["terminals"] = terms
        if len(tracked) != 7:
            raise ValueError("not six distinct PTYs")
        owner.call("client_detach")
    stop, armed = threading.Event(), threading.Event()
    observer = threading.Thread(target=observe, args=(profile, result, stop, armed))
    observer.start()
    previous = {}
    try:
        if not armed.wait(10) or "failure" in result:
            raise RuntimeError(result.get("failure", "subscriber timeout"))
        for cycle in range(6):
            before = set(probe["all_processes"]())
            offset = len(probe["read_log"](profile.data))
            app = profile.app(0)
            tracked.add(app.pid)

            def events(name):
                return [e["data"] for e in probe["read_log"](profile.data)[offset:] if e["event"] == name]

            try:
                probe["wait_for"](lambda: len(events("qa_attach")) >= 6, 15, "six GUI PTY attachments")
                attached = {e["id"]: e["end"] for e in events("qa_attach")}
                if set(attached) != {t["id"] for t in terms} or not min(attached.values()):
                    raise ValueError(f"GUI did not restore all six PTYs: {attached}")
                for step in range(6):
                    marker = f"pulse-{cycle}-{step}.ts"
                    base = REPO / "src/group0/unit0"
                    start = time.monotonic_ns()
                    for i in range(22):
                        (base / f"part{i}.ts").write_text(f"export const value = {start}\n")
                        (base / f"new-{step}-{i}.ts").write_text("export {}\n")
                        (base / f"new-{(step-1)%6}-{i}.ts").unlink(missing_ok=True)
                    (REPO / marker).write_text("export {}\n")
                    tick = time.monotonic_ns()
                    changes = git("status", "--porcelain", "--untracked-files=all")
                    latency = (time.monotonic_ns() - tick)/1e6
                    if marker.encode() not in changes:
                        raise ValueError("git missed changes")
                    probe["wait_for"](lambda: any(marker in e["paths"] for e in events("qa_change")), 5, marker)
                    result["bursts"].append(dict(cycle=cycle, marker=marker, gitMs=latency,
                                                 watchMs=(time.monotonic_ns()-start)/1e6))
                acknowledged = {e["id"]: e["bytes"] for e in events("qa_live_ack")}
                if acknowledged.keys() != attached.keys() or min(acknowledged.values()) <= 0:
                    raise ValueError("GUI did not acknowledge live output for all six PTYs")
                with contextlib.closing(Client(profile)) as client:
                    current = client.call("pty_list")
                    if {t["id"]:t["pid"] for t in current if t["exit"] is None} != {t["id"]:t["pid"] for t in terms}:
                        raise ValueError("PID continuity lost")
                    for t in terms:
                        client.attach(t["id"])
                    deadline = time.monotonic() + 5
                    while min(client.live.values()) < 100:
                        if time.monotonic() > deadline:
                            raise TimeoutError("live output stalled")
                        client.receive()
                    for lane, t in enumerate(terms):
                        key = t["id"]
                        buf = bytes(client.streams[key])
                        verify(buf[:buf.rfind(b"\n")+1], lane)
                        if not buf.startswith(previous.get(key, b"")) or len(buf) <= attached[key]:
                            raise ValueError("restored stream mismatch")
                        previous[key] = buf
                    owned = probe["owned_processes"](probe["all_processes"](), before, app.pid, pid)
                    tracked.update(owned)
                    result["cycles"].append(dict(index=cycle, guiPid=app.pid, daemonPid=pid,
                        pids=[t["pid"] for t in current], backlogBytes=attached, firstGuiAckBytes=acknowledged, liveBytes=client.live,
                        memory=probe["measure"](owned), changes=len(events("qa_change"))))
                app.stdin.write(b"detach\n")
                app.stdin.close()
                if app.wait(10):
                    raise RuntimeError("GUI detach failed")
            finally:
                if app.poll() is None:
                    app.kill()
                    app.wait()
            probe["wait_for"](lambda: not (set(owned) - {pid}) & probe["all_processes"]().keys(), 10, "GUI cleanup")
            mem = probe["memory"](pid)
            fds = subprocess.check_output(["lsof", "-nP", "-a", "-p", str(pid), "-Ff"], text=True, timeout=8)
            result["cycles"][-1].update(daemonRss=mem[0], daemonFootprint=mem[1],
                daemonFds=sum(s.startswith("f") and s[1:].isdigit() for s in fds.splitlines()))
    finally:
        stop.set()
        observer.join(10)
    if observer.is_alive() or "failure" in result:
        raise RuntimeError(result.get("failure", "observer stalled"))
    samples = result.pop("samples")
    result["lines"] = []
    for lane, term in enumerate(terms):
        data = bytes(samples[term["id"]])
        if not data.startswith(previous[term["id"]]):
            raise ValueError("clients disagree on bytes")
        result["lines"].append(verify(data[:data.rfind(b"\n")+1], lane))
    for metric in ("watchMs", "gitMs"):
        result[metric] = summary([row[metric] for row in result["bursts"]])
    result["bounds"] = {key: stable([c[key] for c in result["cycles"]], bound)
                        for key, bound in (("daemonFds", 4), ("daemonFootprint", 8*1024**2),
                                           ("daemonRss", 12*1024**2))}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    out = parser.parse_args().out
    if shutil.disk_usage(REPO.parent).free < 6 * 1024**3:
        raise SystemExit("Need 6 GiB free to start")
    tracked = set()
    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir=str(REPO.parent)) as tmp:
        profile = Profile(Path(tmp), REPO)
        REPO.mkdir(mode=0o700)
        try:
            try:
                result = exercise(profile, tracked)
            finally:
                if (profile.run / "daemon.sock").exists():
                    profile.stop(tracked)
        finally:
            shutil.rmtree(REPO)
        result.update(remainingPids=sorted(tracked & probe["all_processes"]().keys()),
                      sockets=len(list(profile.run.glob("*.sock"))))
    result.update(repoRemoved=not REPO.exists(), freeBytes=shutil.disk_usage(REPO.parent).free)
    out.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({k:v for k,v in result.items() if k not in ("bursts", "cycles", "terminals")}))
    if (not all(result["bounds"].values()) or result["remainingPids"] or result["sockets"]
            or not result["repoRemoved"] or result["freeBytes"] < 5*1024**3):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
