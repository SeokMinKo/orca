"""Opens and closes the real sidecar window through the CLI in a disposable profile, and weighs the app with and without it."""
import json
import subprocess
import tempfile
import time
from pathlib import Path

from qa_profile import BIN, Profile, probe

MB = 1024 * 1024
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
                return dict(footprintMB=round(sum(size for size, _ in rows), 1), processes=rows)

            time.sleep(8)
            result["closed"] = weigh()
            profile.cli("sidecar", "toggle-window", "--edge", "left")
            shown = profile.cli("sidecar", "toggle-window", "--show")
            wait_for(lambda: events("sidecar_window_opened"), 10, "the window")
            time.sleep(8)
            result["open"] = weigh()
            result["sockets"] = probe["network_sockets"](tracked)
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
        if result["exit"] or result["appPidLeft"] or result["sockets"] or result["problems"]:
            raise SystemExit(1)


if __name__ == "__main__":
    main()
