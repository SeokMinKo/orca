"""Capture hidden, packaged WKWebView pixels with disposable fixture data only."""
import argparse
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

from PIL import Image
from qa_profile import BIN, Client, Profile, probe

SCENES = {
    1: ("daemon-reconnect-quit", "workspaces", "terminal"),
    2: ("chat-terminal-tools-permissions", "workspaces", "chat"),
    3: ("orca-yaml-trust-hooks", "workspaces", "changes"),
    4: ("inline-diff-comments", "workspaces", "changes"),
    5: ("local-bots-needs-you-orchestration", "bots", "chat"),
    6: ("four-tier-skills", "skills", "chat"),
    7: ("mcp-inspector-trust", "skills", "chat"),
    8: ("settings-computer-use", "settings", "chat"),
    9: ("orchestration-gate", "bots", "chat"),
    10: ("skill-reference", "skills", "chat"),
    11: ("automations", "bots", "chat"),
    12: ("resolve-comment", "workspaces", "changes"),
    13: ("setup-hook-output", "workspaces", "files"),
    14: ("reconnected-terminal", "workspaces", "terminal"),
    15: ("sidecar-dock-briefing", "workspaces", "chat"),
    16: ("sidecar-window", "workspaces", "chat"),
    17: ("bot-fallback-editor", "bots", "chat"),
    18: ("chat-fallback-badge", "bots", "chat"),
    19: ("sidecar-html", "workspaces", "chat"),
}
SIDECARS = {15: "briefing-sample", 19: "status"}
HTML_BLOCK = (0, 136, 102)


def check_pixels(image, small=False):
    gray = image.convert("L")
    counts = gray.histogram()
    size = image.width * image.height
    diversity = sum(x > 0 for x in counts)
    if (image.width < (300 if small else 900) or image.height < 560 or diversity < 32 or max(counts) > size * .995
            or image.convert("RGBA").getchannel("A").getextrema()[1] < 240):
        raise ValueError("Empty, transparent, tiny or near-uniform WebKit snapshot")
    return dict(width=image.width, height=image.height, grayLevels=diversity, nonBlank=True)


def check_html(image):
    # Drawn by the sandboxed page itself, so a blocked frame has none of it.
    near = sum(count for count, color in image.convert("RGB").getcolors(1 << 24)
               if all(abs(a - b) < 40 for a, b in zip(color, HTML_BLOCK)))
    if near < 20000:
        raise ValueError(f"The sidecar's HTML was not drawn: {near} pixels")


def check_dialog(image):
    # The disposable light profile must show a bright sheet over a dimmed scene.
    from PIL import ImageStat
    gray = image.convert("L")
    w, h = image.size
    edge = ImageStat.Stat(gray.crop((0, 0, w // 10, h))).median[0]
    center = ImageStat.Stat(gray.crop((w * 4 // 10, h * 45 // 100, w * 6 // 10, h * 55 // 100))).median[0]
    if edge > 195 or center < 215:
        raise ValueError("Dialog or backdrop missing from captured pixels")


def fixtures(profile):
    repo = profile.repo
    repo.mkdir()
    source = repo / "total.ts"
    source.write_text("export function total(prices: number[]) {\n  return prices.reduce((a, b) => a + b)\n}\n")
    (repo / "orca.yaml").write_text(
        "scripts:\n  setup: echo Workspace ready\n  archive: |\n    echo Review archived\n"
        + "".join(f"    # Archive review step {step}\n" for step in range(1, 33))
    )
    (repo / ".mcp.json").write_text(json.dumps({"mcpServers": {"project-tools": {"command": "/bin/cat"}}}))
    for args in (["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "Start Atlas"]):
        subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.com", *args],
                       cwd=repo, env=profile.env, check=True)
    source.write_text("export function total(prices: number[]) {\n  return prices.reduce((sum, price) => sum + price, 0)\n}\n")
    profile.cli("bot", "create", "--name", "Atlas", "--workspace", repo, "--agent", "codex")
    profile.cli("bot", "update", "atlas", "--agent", "claude", "--model", "opus", "--effort", "high",
                "--fallback", "codex,gpt-5-codex,high", "--fallback", "gemini,gemini-2.5-pro")
    profile.cli("sidecar", "list")  # The first look adds the sample.
    profile.cli("sidecar", "add", "--id", "status", "--title", "Build status", "--mode", "html", "--data-file", "page.html")
    page = profile.root / "page.html"
    page.write_text('<h1>Build status</h1><div style="height:240px;background:rgb%s"></div>' % (HTML_BLOCK,))
    profile.cli("sidecar", "push", "status", "--file", page)
    profile.cli("bot", "create", "--name", "Scout", "--workspace", repo, "--agent", "codex")
    for folder, name, description in (
        (profile.data / "skills", "notes", "Summarize the latest workspace changes."),
        (profile.root / "shared", "checklist", "Review release notes and test coverage."),
        (repo / "skills", "checkout", "Trace cart totals and rounding rules."),
        (profile.data / "bots/atlas/skills", "triage",
         "Sort incoming requests by impact. " + "ReleaseReadinessChecklist" * 32)):
        path = folder / name
        (path / "references").mkdir(parents=True)
        (path / "SKILL.md").write_text(f"---\nname: {name}\ndescription: |\n  {description}\n---\n\nRead the release checklist.\n")
        (path / "references/release.md").write_text("# Release checklist\n\n1. Inspect the empty cart test.\n2. Check the review notes.\n3. Confirm with the owner.")
    servers = dict(catalog=dict(command=sys.executable, args=[str(Path(__file__).with_name("qa-local.py").resolve()), "--fixture"]),
                   search=dict(type="http", url="http://127.0.0.1:17821/rpc", enabled=False),
                   events=dict(type="sse", url="http://127.0.0.1:17821/events", enabled=False))
    for name, server in servers.items():
        file = profile.root / "entry.json"
        file.write_text(json.dumps(dict(name=name, **server)))
        file.chmod(0o600)
        profile.cli("mcp", "put", "--file", file)
    now = int(time.time()*1000)
    with sqlite3.connect(profile.db) as db:
        db.execute("INSERT INTO threads(id,kind,scope,title,agent_id,mode,session_ref,created_at,updated_at) VALUES(1,'worktree',?,'Empty cart totals','codex','ask','sample',?,?)",
                   (str(repo), now, now))
        db.execute("""INSERT INTO messages(thread_id,role,content,status,created_at)
                      VALUES(1,'user','How should we handle an empty shopping cart?','done',?)""", (now,))
        tools = [
            dict(id="read", name="Read file", target="total.ts", durationMs=14, status="completed",
                 output="return prices.reduce((a, b) => a + b)"),
            dict(id="mcp", name="mcp__catalog__lookup", target="cart rules", durationMs=3, status="failed",
                 output="Permission denied"),
        ]
        db.execute("""INSERT INTO messages(thread_id,role,content,status,created_at,session_id,permission_mode,tool_calls_json)
                   VALUES(1,'assistant',?,'done',?,'sample','ask',?)""",
                   ("The reducer needs a starting value. I can set it to zero and add a regression test for an empty cart.", now, json.dumps(tools)))
        trace = dict(fellBack=True, primary=dict(agentId="claude", model="opus", effort="high"),
                     actual=dict(agentId="codex", model="gpt-5-codex", effort="high"), category="rate_limit",
                     attempts=[dict(agentId="claude", model="opus", effort="high", category="rate_limit", error="usage limit reached")])
        db.execute("INSERT INTO threads(id,kind,scope,title,agent_id,mode,session_ref,created_at,updated_at) VALUES(2,'bot','atlas','Release notes','claude','read',NULL,?,?)", (now, now))
        db.execute("INSERT INTO messages(thread_id,role,content,status,created_at) VALUES(2,'user','Summarize the release notes.','done',?)", (now,))
        db.execute("""INSERT INTO messages(thread_id,role,content,status,created_at,fallback_json)
                   VALUES(2,'assistant','The release adds a starting value to the cart total, so an empty cart no longer fails.','done',?,?)""",
                   (now, json.dumps(trace)))
        for status, side, note in [("open", "new", "Add a test for the empty cart."), ("resolved", "old", "Use descriptive parameter names.")]:
            db.execute("""INSERT INTO diff_comments(worktree,path,side,line_start,line_end,snippet,body,status,created_at,updated_at)
                         VALUES(?,'total.ts',?,2,2,?,?,?, ?,?)""",
                       (str(repo), side, source.read_text().splitlines()[1] if side == "new" else "return prices.reduce((a, b) => a + b)", note, status, now, now))
        db.execute("""INSERT INTO bot_items(bot,title,detail,status,ask,ask_options,created_at,updated_at)
                   VALUES('atlas','Checkout change','Scout finished reviewing total.ts.','needs_you',
                   'How should we proceed?',?, ?,?)""", (json.dumps(["Review first", "Run tests"]), now, now))
        db.execute("INSERT INTO orch_runs VALUES(1,'Checkout review','bot:atlas','open',?,?)", (now, now))
        db.execute("INSERT INTO orch_tasks(run_id,title,spec,status,created_at,updated_at) VALUES(1,'Review the reducer','Check empty carts','completed',?,?)", (now, now))
        db.execute("INSERT INTO orch_gates(run_id,question,options,created_at) VALUES(1,'Publish the review?',?,?)",
                   (json.dumps(["Approve release", "Request changes"]), now))
        db.execute("""INSERT INTO automations(name,bot,prompt,cron,next_run_at,created_at)
                      VALUES('Daily review','atlas','Review the latest local changes','0 9 * * 1-5',?,?)""", (now+86400000, now))
    db.close()


def capture(profile, scene, out):
    name, page, tab = SCENES[scene]
    workspace = None
    if scene == 13:
        plan = profile.cli("worktree", "config")
        if plan["setup"] != "echo Workspace ready" or not plan["archive"].startswith("echo Review archived\n"):
            raise ValueError("Fixture hooks changed")
        profile.cli("worktree", "trust", "--sha256", plan["sha256"])
        workspace = profile.cli("worktree", "create", "--branch", "review")["path"]
    profile.settings(page, tab, workspace, sidecarOpen=scene in SIDECARS, sidecarWidth=360, sidecarTab=SIDECARS.get(scene))
    seen = len(probe["read_log"](profile.data))
    app = profile.app(scene, subprocess.PIPE)
    output = []
    reader = threading.Thread(target=lambda: output.append(app.stdout.read()))
    reader.start()
    try:
        end = time.monotonic() + 30
        while app.poll() is None:
            errors = [e for e in probe["read_log"](profile.data)[seen:] if e["level"] == "error"]
            if errors or time.monotonic() > end:
                raise RuntimeError(f"Scene {scene} did not complete: {errors}")
            time.sleep(.08)
        if app.returncode:
            raise RuntimeError(f"Scene {scene} exited {app.returncode}")
    finally:
        if app.poll() is None:
            app.kill()
            app.wait()
        reader.join(5)
        app.stdout.close()
        app.stdin.close()
    data = output[0]
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        if image.format != "PNG":
            raise ValueError("Expected PNG")
        info = check_pixels(image, scene == 16)
        if scene == 19:
            check_html(image)
        if scene in (1, 3, 10, 12):
            check_dialog(image)
    target = out / f"{scene:02}-{name}.png"
    target.write_bytes(data)
    if workspace:
        profile.cli("worktree", "remove", "--path", workspace)
    if scene in (3, 6):
        rows = probe["read_log"](profile.data)[seen:]
        layout = next((row["data"] for row in rows if row["event"] == "qa_layout" and row["data"]["scene"] == scene), None)
        if not layout:
            raise ValueError(f"Missing layout evidence for scene {scene}")
        info["layout"] = layout
    return dict(file=target.name, bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), **info)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--scene", nargs="+", type=int, choices=SCENES)
    args = parser.parse_args()
    out = args.out.resolve()
    if out.is_relative_to(Path(__file__).resolve().parents[1]):
        parser.error("Select an evidence directory outside the repository")
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    rows = []
    errors = []
    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
        root = Path(folder)
        profile = Profile(root, root / "atlas")
        tracked = set()
        try:
            fixtures(profile)
            profile.cli("daemon", "start")
            tracked.add(int((profile.run / "daemon.pid").read_text()))
            for scene in args.scene or SCENES:
                try:
                    if scene in (1, 14):
                        with contextlib.closing(Client(profile, "app")) as client:
                            term = client.create("Atlas", profile.repo, "/bin/sh",
                                                 ["-c", "printf 'Atlas   /   main\\n\\nReady for review\\n'; exec /bin/cat"])
                            tracked.add(term["pid"])
                            client.call("client_detach")
                    info = capture(profile, scene, out)
                    print(info, flush=True)
                    rows.append(info)
                except Exception as exc:
                    errors.append(str(exc))
                    print(scene, exc, flush=True)
        finally:
            if (profile.run / "daemon.sock").exists():
                profile.stop(tracked)
    if errors:
        raise SystemExit(1)
    if not args.scene:
        if len({r["sha256"] for r in rows}) != len(SCENES):
            raise ValueError("Repeated screenshot")
        (out / "manifest.json").write_text(json.dumps(dict(app=str(BIN / "OrcaLite"), scenes=rows), indent=2)+"\n")


if __name__ == "__main__":
    main()
