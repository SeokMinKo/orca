"""Opens and closes the real sidecar window through the CLI in a disposable profile, and weighs the app with and without it."""
import json
import subprocess
import tempfile
import time
from pathlib import Path

from qa_profile import BIN, Profile, probe

MB = 1024 * 1024
# The system counts memory in MiB. An app at rest has to stay below this in MB of a million bytes as well.
LIMIT_MB = 135
wait_for = probe["wait_for"]


def main():
    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
        profile = Profile(Path(folder), Path(folder) / "atlas")
        profile.repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=profile.repo, env=profile.env, check=True)
        before = set(probe["all_processes"]())
        app = None
        tracked = set()
        result = {}
        try:
            profile.cli("sidecar", "list")
            profile.cli("sidecar", "add", "--id", "clock", "--title", "Clock", "--mode", "markdown", "--data-file", "now.md",
                        "--refresh-command", 'date +%s > "$ORCA_LITE_SIDECAR_DATA_FILE"', "--interval", "10")
            ask = profile.cli("sidecar", "trust", "clock")
            profile.cli("sidecar", "trust", "clock", "--approve", ask["sha256"])
            profile.cli("daemon", "start")
            daemon = int((profile.run / "daemon.pid").read_text())
            tracked.add(daemon)
            profile.settings(tab="chat")
            app = profile.app(0)
            events = lambda name: [e for e in probe["read_log"](profile.data) if e["event"] == name]
            started = time.monotonic()
            wait_for(lambda: (profile.run / "app.pid").exists(), 10, "app.pid")

            def weigh():
                found = probe["owned_processes"](probe["all_processes"](), before, app.pid, daemon)
                tracked.update(found)
                parts = {pid: probe["memory"](pid) for pid in found}
                rows = sorted((round(row[1] / MB, 1), Path(found[pid]).name) for pid, row in parts.items() if row)
                total = sum(row[1] for row in parts.values() if row)
                return dict(footprintMB=round(total / MB, 1), decimalMB=round(total / 1e6, 1), sockets=probe["network_sockets"](found), processes=rows)

            time.sleep(8)
            result["closed"] = weigh()
            profile.cli("sidecar", "toggle-window", "--edge", "left")
            shown = profile.cli("sidecar", "toggle-window", "--show")
            wait_for(lambda: events("sidecar_window_opened"), 10, "the window")
            time.sleep(8)
            result["open"] = weigh()
            time.sleep(7)
            result["openAtRest"] = weigh()
            profile.cli("sidecar", "toggle-window")
            wait_for(lambda: events("sidecar_window_closed"), 10, "the window to close")
            time.sleep(4)
            result["closedAgain"] = weigh()
            data = profile.data / "sidecars/clock/now.md"
            wait_for(data.exists, 15, "the first refresh")
            first = data.read_text()
            wait_for(lambda: data.read_text() not in ("", first), 25, "the next refresh")
            result["shown"] = shown
            profile.cli("sidecar", "toggle-window", "--show")
            wait_for(lambda: len(events("sidecar_window_opened")) == 2, 10, "the window again")
            app.stdin.write(b"detach\n")
            app.stdin.flush()
            result["exit"] = app.wait(15)
            result["appPidLeft"] = (profile.run / "app.pid").exists()
            result["problems"] = [e for e in probe["read_log"](profile.data) if e["level"] in ("warn", "error")]
            result["seconds"] = round(time.monotonic() - started, 1)
        finally:
            if app and app.poll() is None:
                app.kill()
                app.wait()
            if (profile.run / "daemon.sock").exists():
                profile.stop(tracked)
        print(json.dumps(dict(app=str(BIN), **result), indent=2, ensure_ascii=False))
        states = {name: result[name] for name in ("closed", "open", "openAtRest", "closedAgain")}
        failures = [f"{name}: {state['footprintMB']} MB is over {LIMIT_MB}" for name, state in states.items() if state["footprintMB"] > LIMIT_MB]
        failures += [f"{name}: {states[name]['decimalMB']} million bytes are over {LIMIT_MB}" for name in ("closed", "openAtRest") if states[name]["decimalMB"] > LIMIT_MB]
        failures += [f"{name}: {state['sockets']} network sockets" for name, state in states.items() if state["sockets"]]
        failures += [name for name in ("exit", "appPidLeft", "problems") if result[name]]
        if failures:
            raise SystemExit("FAILED: " + "; ".join(failures))


if __name__ == "__main__":
    main()
