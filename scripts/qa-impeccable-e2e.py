"""Impeccable v4.13.22 live visual audit & screenshot harness (Scene 26).

Launches the real built macOS OrcaLite.app in an isolated throwaway profile under /private/tmp,
drives ALL 4 UI surface groups across BOTH Light and Dark themes and 900px/1280px/1440px widths,
captures real full-resolution WKWebView PNG screenshots, and computes live DOM accessibility,
layout, contrast, focus-ring, tabular-nums, Airspace, and chrome-emoji telemetry into
`<out>/audit-report.json`.

Usage:
  python3 scripts/qa-impeccable-e2e.py --out /tmp/impeccable-before --audit-only
  python3 scripts/qa-impeccable-e2e.py --out /tmp/impeccable-after
"""
import argparse
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import secrets
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import zlib

try:
    from PIL import Image
except ImportError:
    Image = None

from qa_profile import Profile, probe

phase10a = runpy.run_path(str(Path(__file__).with_name("qa-browser-phase10a.py")))
wait_for = probe["wait_for"]
AGENTS = ("claude", "codex", "agy", "gemini", "opencode")

STAND_IN_AGENT = r'''#!%(python)s
import json, sys
from pathlib import Path

name, args = Path(sys.argv[0]).name, sys.argv[1:]
if "--version" in args:
    sys.exit(print("0.0.0 stand-in"))
_ = sys.stdin.read()
if name == "claude":
    print(json.dumps(dict(type="system", subtype="init", session_id="claude-imp")), flush=True)
    print(json.dumps(dict(type="result", is_error=False, result="ok", session_id="claude-imp")), flush=True)
elif name == "codex":
    print(json.dumps(dict(type="thread.started", thread_id="codex-imp")), flush=True)
    print(json.dumps(dict(type="item.completed", item=dict(type="agent_message", text="ok"))), flush=True)
else:
    print("ok", flush=True)
'''


def discover_app(explicit):
    if explicit:
        app = Path(explicit).expanduser().resolve()
        bin_dir = app / "Contents/MacOS" if app.suffix == ".app" else app
        if not (bin_dir / "OrcaLite").is_file():
            raise SystemExit(f"OrcaLite binary not found under {app}")
        return bin_dir
    repo_root = Path(__file__).resolve().parents[1]
    candidates = []
    if os.environ.get("CARGO_TARGET_DIR"):
        candidates.append(Path(os.environ["CARGO_TARGET_DIR"]) / "release/bundle/macos/OrcaLite.app/Contents/MacOS")
    candidates.extend([
        repo_root / "target/release/bundle/macos/OrcaLite.app/Contents/MacOS",
        repo_root / "src-tauri/target/release/bundle/macos/OrcaLite.app/Contents/MacOS",
    ])
    for cand in candidates:
        if (cand / "OrcaLite").is_file():
            return cand.resolve()
    raise SystemExit("Could not locate built OrcaLite.app; pass --app /path/to/OrcaLite.app")


def verify_png_bytes(raw):
    if len(raw) < 1024 or not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError(f"Invalid PNG payload ({len(raw)} bytes)")
    width, height = struct.unpack(">II", raw[16:24])
    if width < 880 or height < 540:
        raise ValueError(f"Unexpected tiny screenshot dimensions: {width}x{height}")
    if Image is not None:
        with Image.open(io.BytesIO(raw)) as img:
            img.load()
            gray = img.convert("L")
            counts = gray.histogram()
            diversity = sum(x > 0 for x in counts)
            total = img.width * img.height
            alpha_max = img.convert("RGBA").getchannel("A").getextrema()[1]
            if diversity < 12 or max(counts) > total * 0.995 or alpha_max < 240:
                raise ValueError(f"Blank or uniform screenshot (diversity={diversity}, alpha={alpha_max})")
            return dict(width=img.width, height=img.height, bytes=len(raw), grayLevels=diversity, nonBlank=True)
    # Pure-stdlib fallback non-blank check on decompressed IDAT stream
    idat = bytearray()
    pos = 8
    while pos + 8 <= len(raw):
        clen = struct.unpack(">I", raw[pos:pos + 4])[0]
        ctype = raw[pos + 4:pos + 8]
        if ctype == b"IDAT":
            idat.extend(raw[pos + 8:pos + 8 + clen])
        pos += 12 + clen
    sample = zlib.decompress(bytes(idat))[:65536]
    if len(set(sample)) < 8:
        raise ValueError("Uniform/blank PNG IDAT stream")
    return dict(width=width, height=height, bytes=len(raw), nonBlank=True)


@contextlib.contextmanager
def fixture_site():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            html = (
                '<!doctype html><meta charset="utf-8">'
                '<title>Impeccable Browser Fixture</title>'
                '<body style="font-family:-apple-system,sans-serif;padding:24px;background:#f8fafc;color:#0f172a">'
                '<h1>Quarterly Metrics Dashboard</h1>'
                '<p id="metric-summary" data-testid="metric-summary">Revenue: $142,580 · Active Workspaces: 14</p>'
                '<table border="1" cellpadding="6"><thead><tr><th>Region</th><th>Status</th><th>Delta</th></tr></thead>'
                '<tbody><tr><td>Seoul</td><td>Healthy</td><td>+12.4%</td></tr>'
                '<tr><td>Tokyo</td><td>Healthy</td><td>+8.1%</td></tr></tbody></table>'
                '</body>'
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            t.join()


class FrameReader:
    """Reads OPNG length-prefixed PNG frames emitted by qa::capture_framed on app stdout."""

    def __init__(self, stream):
        self.stream = stream
        self.frames = {}
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.closed = False
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _read_exact(self, n):
        buf = bytearray()
        while len(buf) < n:
            chunk = self.stream.read(n - len(buf))
            if not chunk:
                return None
            buf.extend(chunk)
        return bytes(buf)

    def _run(self):
        try:
            window = bytearray()
            while True:
                b = self.stream.read(1)
                if not b:
                    break
                window.extend(b)
                if len(window) > 4:
                    del window[:-4]
                if bytes(window) == b"OPNG":
                    window.clear()
                    meta = self._read_exact(8)
                    if not meta:
                        break
                    seq, length = struct.unpack(">II", meta)
                    payload = self._read_exact(length)
                    if payload is None:
                        break
                    with self.cond:
                        self.frames[seq] = payload
                        self.cond.notify_all()
        finally:
            with self.cond:
                self.closed = True
                self.cond.notify_all()

    def pop(self, seq, timeout=25.0):
        deadline = time.monotonic() + timeout
        with self.cond:
            while seq not in self.frames and not self.closed:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                self.cond.wait(rem)
            if seq not in self.frames:
                raise TimeoutError(f"Timed out waiting for PNG frame seq={seq}")
            return self.frames.pop(seq)


class Harness:
    def __init__(self, root, bin_dir, out_dir):
        self.bin_dir = bin_dir
        self.out_dir = out_dir
        self.profile = profile = Profile(root, root / "atlas")
        for key in ("ORCA_LITE_AGENT", "ORCA_LITE_SENDER", "ORCA_LITE_ACCESS_MODE", "ORCA_LITE_VAULT_BACKEND"):
            profile.env.pop(key, None)
        phase10a["setup_keychain"](profile)

        self.agents = root / "agents"
        self.agents.mkdir()
        for name in AGENTS:
            script = self.agents / name
            script.write_text(STAND_IN_AGENT % dict(python=sys.executable))
            script.chmod(0o700)
        path = f"{self.agents}:/usr/bin:/bin:/usr/sbin:/sbin"
        profile.env.update(PATH=path, SHELL="/bin/zsh")
        (root / ".zprofile").write_text(f'export PATH="{path}"\n')

        repo = profile.repo
        repo.mkdir()
        src = repo / "pricing.ts"
        src.write_text("export function total(items: number[]): number {\n  return items.reduce((a, b) => a + b)\n}\n")
        for args in (["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "Init Atlas"]):
            subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.com", *args],
                           cwd=repo, env=profile.env, check=True)
        # Leave an uncommitted diff so Sidecar Diff + ContextChip preview has real content
        src.write_text("export function total(items: number[]): number {\n  return items.reduce((sum, item) => sum + item, 0)\n}\n")

        self.tracked = set()
        self.vault_id = None

    def run_cli(self, *args, stdin_bytes=None, timeout=45):
        proc = subprocess.run([self.bin_dir / "orca-lite", *map(str, args)], cwd=self.profile.repo,
                              env=self.profile.env, input=stdin_bytes, capture_output=True, timeout=timeout)
        data = json.loads(proc.stdout.decode())
        if proc.returncode != 0 or not data.get("ok"):
            raise RuntimeError(f"CLI {args} failed: {proc.stdout.decode()[:400]} {proc.stderr.decode()[:200]}")
        return data["result"]

    def start_daemon(self):
        self.run_cli("daemon", "start", "--json")
        self.tracked.add(int((self.profile.run / "daemon.pid").read_text()))

    def stop_daemon(self):
        if (self.profile.run / "daemon.sock").exists():
            self.tracked.add(int((self.profile.run / "daemon.pid").read_text()))
            self.run_cli("daemon", "stop", "--json")
            wait_for(
                lambda: not (self.tracked & probe["all_processes"]().keys())
                and not (self.profile.run / "daemon.pid").exists()
                and not list(self.profile.run.glob("*.sock")),
                10,
                "complete daemon cleanup",
            )

    def launch_app(self, scene=26):
        return subprocess.Popen(
            [self.bin_dir / "OrcaLite"],
            cwd=self.profile.repo,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=dict(self.profile.env, ORCA_LITE_QA_SCENE=str(scene)),
        )

    def events(self):
        return probe["read_log"](self.profile.data)

    def seed_fixtures(self, origin):
        self.run_cli("bot", "create", "--name", "Atlas", "--workspace", str(self.profile.repo), "--agent", "claude", "--json")
        self.run_cli("bot", "create", "--name", "Scout", "--workspace", str(self.profile.repo), "--agent", "codex", "--json")
        # Create a disposable Vault credential for Settings -> Browser & Vault
        secret = "OrcaImp_" + secrets.token_hex(12)
        entry = self.run_cli(
            "browser", "vault", "add",
            "--name", "Local Metrics Portal",
            "--username", "auditor@example.com",
            "--origin", origin,
            "--password-stdin", "--json",
            stdin_bytes=secret.encode(),
        )
        self.vault_id = entry["id"]

        # Create a local skill so @qa- popover shows real items
        skill_dir = self.profile.data / "skills/qa-audit-check"
        skill_dir.mkdir(parents=True, exist_ok=True)
        (skill_dir / "SKILL.md").write_text(
            "---\nname: qa-audit-check\ndescription: Verify UI contrast, overflow, and focus rings.\n---\nRun UI checks.\n"
        )

        now_ms = int(time.time() * 1000)
        scope = str(self.profile.repo.resolve())
        long_url = "https://example.com/" + ("segment12345" * 18)
        wide_table = (
            "| Region | Metric | Baseline | Current | Delta | Budget |\n"
            "|---|---|---|---|---|---|\n"
            "| Seoul | Contrast | 3.07:1 | 5.20:1 | +2.13 | >= 4.5:1 |\n"
            "| Tokyo | Overflow | 0px | 0px | 0px | 0px |"
        )
        code_block = "```ts\nexport const auditBudget = { minContrast: 4.5, maxOverflowPx: 0, minNarrowMainPx: 360 }\n```"
        usage_json = json.dumps({"inputTokens": 1240, "outputTokens": 380, "cacheReadTokens": 600, "contextPercent": 14, "costUsd": 0.0142, "model": "claude-sonnet"})
        fallback_json = json.dumps({
            "fellBack": True,
            "primary": {"agentId": "claude", "model": "opus", "effort": "high"},
            "actual": {"agentId": "codex", "model": "gpt-5", "effort": "high"},
            "category": "rate_limit",
            "attempts": [{"agentId": "claude", "model": "opus", "effort": "high", "category": "rate_limit", "error": "rate limit"}]
        })
        tools_json = json.dumps([
            {"id": "tc-1", "name": "Read", "target": "pricing.ts", "output": "export function total(items: number[])", "durationMs": 18, "status": "done"}
        ])

        with sqlite3.connect(self.profile.db) as db:
            db.execute("INSERT OR IGNORE INTO repos(path, name, added_at) VALUES(?, 'Atlas', ?)", (scope, now_ms - 10000))
            # Main Worktree Thread
            cur = db.execute(
                "INSERT INTO threads(kind, scope, title, agent_id, mode, session_ref, created_at, updated_at, usage_json) VALUES(?,?,?,?,?,?,?,?,?)",
                ("worktree", scope, "Impeccable UI Polish Review", "claude", "read", "sess-imp-main", now_ms, now_ms,
                 json.dumps({"inputTokens": 2480, "outputTokens": 760, "costUsd": 0.028, "replies": 2, "repliesWithCost": 2, "last": {"agentId": "claude", "model": "claude-sonnet", "contextPercent": 14, "contextTokens": 14000, "contextWindow": 100000}})),
            )
            tid = cur.lastrowid
            turns = [
                ("Inspect IMPECCABLE_NEEDLE layout and contrast at 900px, 1280px, and 1440px.",
                 f"Verified IMPECCABLE_NEEDLE across themes.\n\n{wide_table}\n\n{code_block}", tools_json, None, usage_json),
                (f"Check wrapping for long link {long_url}",
                 "Long URL wraps cleanly inside container with zero horizontal overflow.", "[]", fallback_json, usage_json),
                ("IMPECCABLE_MAIN_FINAL summarize remaining polish items.",
                 "Ready for final visual audit across all four UI surfaces.", "[]", None, usage_json),
            ]
            for i, (u, a, tcalls, fb, usg) in enumerate(turns):
                ts = now_ms - (3 - i) * 60000
                db.execute(
                    "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, created_at) VALUES(?,?,?,?,?,?,?)",
                    (tid, "user", u, "[]", "[]", "done", ts),
                )
                db.execute(
                    "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, duration_ms, created_at, fallback_json, usage_json) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (tid, "assistant", a, "[]", tcalls, "done", 340 + i * 25, ts + 500, fb, usg),
                )

            # Bot Thread + Items + Orchestration Worker (keep_open=1) + Automation
            cur = db.execute(
                "INSERT INTO threads(kind, scope, title, agent_id, mode, session_ref, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
                ("bot", "atlas", "Atlas Audit Chat", "claude", "read", "sess-imp-bot", now_ms - 5000, now_ms - 5000),
            )
            btid = cur.lastrowid
            db.execute(
                "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, created_at) VALUES(?,?,?,?,?,?,?)",
                (btid, "user", f"Review {long_url}", "[]", "[]", "done", now_ms - 4500),
            )
            db.execute(
                "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, duration_ms, created_at, usage_json) VALUES(?,?,?,?,?,?,?,?,?)",
                (btid, "assistant", f"Found IMPECCABLE_BOT_TOKEN cleanly.\n\n{wide_table}", "[]", "[]", "done", 210, now_ms - 4000, usage_json),
            )
            db.execute(
                "INSERT INTO bot_items(bot, title, detail, status, ask, ask_options, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
                ("atlas", f"IMPECCABLE_ITEM_MARKER UI polish review {long_url}", "Check light & dark contrast.", "needs_you",
                 "Approve final polish?", json.dumps(["Approve", "Request edits"]), now_ms - 3000, now_ms - 3000),
            )
            db.execute(
                "INSERT INTO bot_items(bot, title, detail, status, created_at, updated_at) VALUES(?,?,?,?,?,?)",
                ("atlas", "Verify 900px 3-column density", "Confirm >= 360px main column width.", "planned", now_ms - 2500, now_ms - 2500),
            )
            # Orchestration run + task + keep_open worker (to audit Orchestration.tsx Keep open button)
            db.execute("INSERT INTO orch_runs(id, title, coordinator, status, created_at, updated_at) VALUES(1, 'UI Polish Run', 'bot:atlas', 'open', ?, ?)", (now_ms, now_ms))
            db.execute("INSERT INTO orch_tasks(id, run_id, title, spec, status, created_at, updated_at) VALUES(1, 1, 'Polish chrome', 'Remove raw glyphs', 'completed', ?, ?)", (now_ms, now_ms))
            db.execute(
                "INSERT INTO orch_dispatches(id, run_id, task_id, agent_id, worktree, status, keep_open, result, created_at, updated_at) VALUES(1, 1, 1, 'claude', ?, 'done', 1, 'Completed', ?, ?)",
                (scope, now_ms, now_ms),
            )
            db.execute(
                "INSERT INTO automations(name, bot, prompt, cron, next_run_at, created_at) VALUES('Daily UI Audit', 'atlas', 'Verify contrast and layout metrics', '0 9 * * 1-5', ?, ?)",
                (now_ms + 86400000, now_ms),
            )
            db.commit()

    def run_theme_pass(self, theme, origin):
        self.profile.settings(
            page="workspaces",
            tab="chat",
            workspace=str(self.profile.repo.resolve()),
            theme=theme,
            agentId="claude",
            sidebarWidth=260,
            sidecarOpen=False,
            sidecarWidth=340,
            sidecarTab=None,
        )
        since = len(self.events())
        app = self.launch_app(26)
        self.tracked.add(app.pid)
        reader = FrameReader(app.stdout)
        shots = []
        handled_resizes = 0
        handled_shots = 0
        browser_opened = False

        try:
            def pump():
                nonlocal handled_resizes, handled_shots, browser_opened
                rows = self.events()[since:]
                for row in rows:
                    if row["event"] == "qa_missing":
                        raise RuntimeError(f"Scene 26 ({theme}) failed: {row['data']}")
                resizes = [r["data"] for r in rows if r["event"] == "qa_imp_resize_req"]
                while handled_resizes < len(resizes):
                    req = resizes[handled_resizes]
                    handled_resizes += 1
                    app.stdin.write(f"resize {int(req['width'])} {int(req['height'])}\n".encode())
                    app.stdin.flush()
                if not browser_opened and any(r["event"] == "qa_imp_browser_req" for r in rows):
                    browser_opened = True
                    self.run_cli("browser", "open", origin + "/metrics", "--json")
                shot_reqs = [r["data"] for r in rows if r["event"] == "qa_imp_shot_req"]
                while handled_shots < len(shot_reqs):
                    req = shot_reqs[handled_shots]
                    handled_shots += 1
                    seq = int(req["seq"])
                    app.stdin.write(f"snapshot {seq}\n".encode())
                    app.stdin.flush()
                    png_bytes = reader.pop(seq, timeout=25.0)
                    info = verify_png_bytes(png_bytes)
                    filename = f"{theme}-{req['name']}.png"
                    target = self.out_dir / filename
                    target.write_bytes(png_bytes)
                    shots.append({
                        "file": filename,
                        "theme": theme,
                        "name": req["name"],
                        "group": req.get("group"),
                        "sha256": hashlib.sha256(png_bytes).hexdigest(),
                        **info,
                        "telemetry": req["telemetry"],
                        **({k: req[k] for k in ("narrow3col", "sidechatConfirmPickers") if k in req}),
                    })
                    print(f"shot  {filename:46s} {info['width']}x{info['height']}  {info['bytes']:>7d}B", file=sys.stderr, flush=True)
                done = [r["data"] for r in rows if r["event"] == "qa_imp_pass_complete"]
                return done[-1] if done else None

            summary = wait_for(pump, 180, f"Scene 26 {theme} pass completion")
            app.stdin.write(b"detach\n")
            app.stdin.flush()
            rc = app.wait(timeout=15)
            if rc != 0:
                raise RuntimeError(f"OrcaLite ({theme}) exited with code {rc}")
            return shots, summary
        finally:
            if app.poll() is None:
                app.kill()
                app.wait()
            with contextlib.suppress(Exception):
                app.stdout.close()
            with contextlib.suppress(Exception):
                app.stdin.close()


def aggregate_report(bin_dir, out_dir, all_shots, pass_summaries, elapsed_s):
    max_overflow_x = 0
    overflow_by_shot = {}
    dock_overflow_x_hidden_all = True
    narrow_900_widths = {}
    min_wcag_ratio = None
    wcag_failures = []
    wcag_checked = 0
    raw_emoji_offenders = []
    focus_checked = 0
    focus_failures = []
    tabular_checked = 0
    tabular_missing = []
    airspace_overlap_count = 0
    vertical_overlaps = []
    nested_cards_max = 0
    nested_cards_by_shot = {}
    sidechat_confirm_locked = {}
    console_errors = []

    for ps in pass_summaries:
        console_errors.extend(ps.get("consoleErrors", []))
        if "sidechatConfirmPickers" in ps:
            sidechat_confirm_locked[ps["theme"]] = ps["sidechatConfirmPickers"]

    for shot in all_shots:
        key = f"{shot['theme']}-{shot['name']}"
        tel = shot["telemetry"]
        ov = tel["overflow"]
        shot_max_ov = max(ov["root"], ov["main"], ov["primary"], ov["dock"])
        overflow_by_shot[key] = {**ov, "max": shot_max_ov}
        if shot_max_ov > max_overflow_x:
            max_overflow_x = shot_max_ov
        if ov.get("dockOverflowXStyle") is not None and ov["dockOverflowXStyle"] not in ("hidden", "clip"):
            dock_overflow_x_hidden_all = False
        if shot.get("narrow3col") and shot["name"] == "chat-main-900-3col":
            narrow_900_widths[shot["theme"]] = tel["layout"]["mainWidth"]

        wc = tel["wcagContrast"]
        wcag_checked += wc["checked"]
        if wc["minRatio"] is not None:
            min_wcag_ratio = wc["minRatio"] if min_wcag_ratio is None else min(min_wcag_ratio, wc["minRatio"])
        wcag_failures.extend(wc["topOffenders"])

        raw_emoji_offenders.extend(tel["rawChromeEmoji"]["offenders"])

        fr = tel["focusRing"]
        focus_checked += fr["checked"]
        focus_failures.extend(fr["failures"])

        tn = tel["tabularNums"]
        tabular_checked += tn["checked"]
        tabular_missing.extend(tn["missing"])

        if tel["airspace"] is not None:
            airspace_overlap_count += tel["airspace"]["overlapCount"]

        vertical_overlaps.extend(tel.get("verticalOverlaps", []))

        nc = tel.get("nestedCardsCount", 0)
        nested_cards_by_shot[key] = nc
        if nc > nested_cards_max:
            nested_cards_max = nc

    wcag_failures.sort(key=lambda x: x["ratio"])
    narrow_900_min = min(narrow_900_widths.values()) if narrow_900_widths else 0
    confirm_all_locked = bool(sidechat_confirm_locked) and all(v.get("allLocked") for v in sidechat_confirm_locked.values())

    assertions = {
        "overflow_x_zero": max_overflow_x == 0,
        "dock_overflow_x_hidden": dock_overflow_x_hidden_all,
        "narrow_900_main_width_ok": narrow_900_min >= 360,
        "wcag_contrast_ok": len(wcag_failures) == 0,
        "raw_chrome_emoji_zero": len(raw_emoji_offenders) == 0,
        "focus_ring_ok": len(focus_failures) == 0,
        "tabular_nums_ok": len(tabular_missing) == 0,
        "airspace_overlap_zero": airspace_overlap_count == 0,
        "vertical_overlap_zero": len(vertical_overlaps) == 0,
        "sidechat_confirm_pickers_locked": confirm_all_locked,
        "console_error_zero": len(console_errors) == 0,
        "screenshots_all_valid": len(all_shots) >= 24 and all(s.get("nonBlank") and s.get("bytes", 0) > 1024 for s in all_shots),
    }
    failed_assertions = [k for k, ok in assertions.items() if not ok]

    return {
        "app": str(bin_dir / "OrcaLite"),
        "scene": 26,
        "out_dir": str(out_dir),
        "seconds": round(elapsed_s, 1),
        "overflow_x_px": max_overflow_x,
        "overflow_by_shot": overflow_by_shot,
        "dock_overflow_x_hidden": dock_overflow_x_hidden_all,
        "narrow_900_main_width_px": narrow_900_min,
        "narrow_900_main_width_by_theme": narrow_900_widths,
        "wcag_contrast": {
            "checked": wcag_checked,
            "min_ratio": min_wcag_ratio,
            "failures_count": len(wcag_failures),
            "top_offenders": wcag_failures[:25],
        },
        "raw_chrome_emoji": {
            "count": len(raw_emoji_offenders),
            "offenders": raw_emoji_offenders[:20],
        },
        "focus_ring_ok": len(focus_failures) == 0,
        "focus_ring": {
            "checked": focus_checked,
            "failures_count": len(focus_failures),
            "failures": focus_failures[:20],
        },
        "tabular_nums_ok": len(tabular_missing) == 0,
        "tabular_nums": {
            "checked": tabular_checked,
            "missing_count": len(tabular_missing),
            "missing": tabular_missing[:20],
        },
        "airspace_overlap_count": airspace_overlap_count,
        "vertical_overlap_count": len(vertical_overlaps),
        "vertical_overlaps": vertical_overlaps[:20],
        "sidechat_confirm_pickers_locked": confirm_all_locked,
        "sidechat_confirm_pickers": sidechat_confirm_locked,
        "nested_cards_max": nested_cards_max,
        "nested_cards_by_shot": nested_cards_by_shot,
        "console_error_count": len(console_errors),
        "console_errors": console_errors[:20],
        "screenshots": [
            {
                "file": s["file"],
                "theme": s["theme"],
                "name": s["name"],
                "group": s["group"],
                "width": s["width"],
                "height": s["height"],
                "bytes": s["bytes"],
                "sha256": s["sha256"],
                "nonBlank": s["nonBlank"],
            }
            for s in all_shots
        ],
        "assertions": assertions,
        "failed_assertions": failed_assertions,
        "pass_summaries": pass_summaries,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, default=None, help="Path to built OrcaLite.app (auto-discovered if omitted)")
    parser.add_argument("--out", required=True, type=Path, help="Output directory for PNG screenshots and audit-report.json")
    parser.add_argument("--audit-only", action="store_true", help="Collect baseline screenshots and audit-report.json; exit 0 even if visual thresholds fail")
    args = parser.parse_args()

    out_dir = args.out.resolve()
    repo_root = Path(__file__).resolve().parents[1]
    if out_dir.is_relative_to(repo_root):
        parser.error("--out must be outside the git repository")
    out_dir.mkdir(mode=0o755, parents=True, exist_ok=True)
    bin_dir = discover_app(args.app)

    started = time.monotonic()
    all_shots = []
    pass_summaries = []
    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
        harness = Harness(Path(folder), bin_dir, out_dir)
        with fixture_site() as origin:
            try:
                harness.start_daemon()
                harness.seed_fixtures(origin)
                for theme in ("light", "dark"):
                    shots, summary = harness.run_theme_pass(theme, origin)
                    all_shots.extend(shots)
                    pass_summaries.append(summary)
            finally:
                if harness.vault_id:
                    with contextlib.suppress(Exception):
                        harness.run_cli("browser", "vault", "remove", harness.vault_id, "--json")
                with contextlib.suppress(Exception):
                    harness.stop_daemon()

    report = aggregate_report(bin_dir, out_dir, all_shots, pass_summaries, time.monotonic() - started)
    report_path = out_dir / "audit-report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({
        "report": str(report_path),
        "screenshots": len(report["screenshots"]),
        "overflow_x_px": report["overflow_x_px"],
        "narrow_900_main_width_px": report["narrow_900_main_width_px"],
        "wcag_min_ratio": report["wcag_contrast"]["min_ratio"],
        "wcag_failures": report["wcag_contrast"]["failures_count"],
        "raw_chrome_emoji": report["raw_chrome_emoji"]["count"],
        "focus_ring_failures": report["focus_ring"]["failures_count"],
        "tabular_nums_missing": report["tabular_nums"]["missing_count"],
        "airspace_overlap_count": report["airspace_overlap_count"],
        "vertical_overlap_count": report["vertical_overlap_count"],
        "sidechat_confirm_pickers_locked": report["sidechat_confirm_pickers_locked"],
        "console_error_count": report["console_error_count"],
        "failed_assertions": report["failed_assertions"],
        "audit_only": args.audit_only,
    }, indent=2, ensure_ascii=False))

    if not args.audit_only and report["failed_assertions"]:
        raise SystemExit("Impeccable QA assertions failed: " + ", ".join(report["failed_assertions"]))


if __name__ == "__main__":
    main()
