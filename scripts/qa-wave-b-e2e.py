"""Hidden macOS release Wave B E2E probe (Scene 25).

Exercises ALL 6 Goal Brief §3-2 live scenarios against the real built macOS release bundle:
  1. [Track B1] In-Chat Search on 160-turn conversation (Cmd+F, safe <mark> DOM, 0 XSS, Enter/Shift+Enter,
     collapsed tool output auto-expand, speaker filter, case-sensitive toggle, hostile HTML/regex literals, Esc).
  2. [Track B1] Cross-Chat Local Search (Cmd+Shift+F) across bot + worktree threads -> safe snippet -> jump & highlight.
  3. [Track B1] Conversation Navigator (160 turns, badges, click jump, scroll sync, filter, star/pin) +
     REAL APP RESTART confirming pinned turns persist in SQLite.
  4. [Track B1] Zero Horizontal Overflow (0px) on `chat main` & `bot` (including 220-char URLs/paths, wide tables,
     long code blocks, bot items) measured live via real native window resize at 900px, 1024px, and 1280px
     with sidebar + right docking rail open.
  5. [Track B2] Sidecar Side Chat: per-message ask, drag-selection quote popover, snapshot ON/OFF toggle,
     independent Agent/Model/Effort (default read mode) with 0% Main Chat contamination, true parallel streaming
     while Main Chat is running, `@browser_action` skill with `untrusted_web_content` + 0B Vault secret leak,
     Send to Main, Promote to new thread, restart persistence, Reset, and 0 orphan processes / 0 lingering sockets.
  6. [Track B1+B2] Unified right docking rail (`네비게이터 <-> 사이드 챗 <-> :browser 페이지 Chat`) + Airspace non-overlap.
"""
import argparse
import contextlib
import json
from pathlib import Path
import runpy
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from qa_profile import BIN, Profile, probe

phase10a = runpy.run_path(str(Path(__file__).with_name("qa-browser-phase10a.py")))
wait_for = probe["wait_for"]
USER = "fixture@example.com"
AGENTS = ("claude", "codex", "agy", "gemini", "opencode")

STAND_IN_AGENT = r'''#!%(python)s
import json, sys, time
from pathlib import Path

name, args = Path(sys.argv[0]).name, sys.argv[1:]
if "--version" in args:
    sys.exit(print("0.0.0 stand-in"))

stdin = sys.stdin.read()
log_path = Path(sys.argv[0]).parent / "calls.jsonl"
with log_path.open("a") as log:
    log.write(json.dumps(dict(agent=name, args=args, stdin=stdin)) + "\n")

def say(**event):
    print(json.dumps(event), flush=True)

if "scenario=side_browser_skill" in stdin:
    wrapped_ok = (
        '"browser_action"' in stdin
        and '"untrusted_web_content"' in stdin
        and '"untrusted":true' in stdin.replace(" ", "")
        and "WAVEB_BROWSER_VAL_42" in stdin
    )
    answer = "side_browser_ok" if wrapped_ok else "side_browser_missing_wrap"
elif "scenario=side_parallel" in stdin:
    answer = "side_parallel_ok"
elif "scenario=side_isolated" in stdin:
    has_quotes = "QUOTE_TARGET_PHRASE_BETA" in stdin and "DRAG_SELECT_SNIPPET_GAMMA" in stdin
    has_snapshot = '"mainSnapshot"' in stdin and "FINAL_TURN_MARKER_160" in stdin
    answer = "side_isolated_ok" if (has_quotes and has_snapshot) else "side_isolated_missing_refs"
elif "scenario=slow_main" in stdin:
    if name == "claude":
        say(type="system", subtype="init", session_id="claude-main-slow")
        say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="slow_main_part1 ")))
        time.sleep(2.5)
        say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="slow_main_ok")))
        say(type="result", is_error=False, result="slow_main_part1 slow_main_ok", session_id="claude-main-slow")
    else:
        time.sleep(2.5)
        print("slow_main_ok", flush=True)
    sys.exit(0)
else:
    answer = "answered generic"

if name == "claude":
    say(type="system", subtype="init", session_id="claude-wave-b")
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text=answer)))
    say(type="result", is_error=False, result=answer, session_id="claude-wave-b")
elif name == "codex":
    say(type="thread.started", thread_id="codex-wave-b")
    say(type="item.completed", item=dict(type="agent_message", text=answer))
else:
    print(answer)
'''


@contextlib.contextmanager
def site_wave_b():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            body = (
                '<h1>WaveB Local Data</h1>'
                '<p id="wave-b-metric" data-testid="wave-b-metric">WAVEB_BROWSER_VAL_42</p>'
            )
            data = f'<!doctype html><meta charset="utf-8"><title>WaveB Browser Fixture</title>{body}'.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


class Stage:
    def __init__(self, root):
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

        self.vault_secret = "OrcaWaveBSecret_" + secrets.token_hex(20)
        self.needles = [self.vault_secret.encode(enc) for enc in ("utf-8", "utf-16le", "utf-16be")]
        self.scans = {"files": 0, "responses": 0}
        self.report = []
        self.tracked = set()
        self.daemon_pid = None

        repo = profile.repo
        repo.mkdir()
        (repo / "README.md").write_text("# Wave B QA\n")
        for args in (["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "Init"]):
            subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.com", *args],
                           cwd=repo, env=profile.env, check=True)

    def check(self, name, ok, detail=None):
        self.report.append(dict(check=name, ok=bool(ok), detail=detail))
        print(("ok    " if ok else "FAIL  ") + name + (f"  {str(detail)[:300]}" if detail is not None else ""),
              file=sys.stderr, flush=True)

    def audit_bytes(self, payload):
        self.scans["responses"] += 1
        if any(needle in payload for needle in self.needles):
            raise RuntimeError("Vault secret leaked in CLI/RPC output")

    def run_cli(self, *args, stdin_bytes=None, timeout=45):
        proc = subprocess.run([BIN / "orca-lite", *map(str, args)], cwd=self.profile.repo, env=self.profile.env,
                              input=stdin_bytes, capture_output=True, timeout=timeout)
        self.audit_bytes(proc.stdout)
        self.audit_bytes(proc.stderr)
        data = json.loads(proc.stdout.decode())
        if proc.returncode != 0 or not data.get("ok"):
            raise RuntimeError(f"CLI {args} failed: {proc.stdout.decode()[:400]} {proc.stderr.decode()[:200]}")
        return data["result"]

    def bcli(self, *args, **kwargs):
        return self.run_cli("browser", *args, "--json", **kwargs)

    def calls(self):
        path = self.agents / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def all_events(self):
        return probe["read_log"](self.profile.data)

    def wait_event(self, name, since_idx=0, seconds=90, on_tick=None):
        def look():
            rows = self.all_events()
            for row in rows[since_idx:]:
                if row["event"] == "qa_missing":
                    raise RuntimeError("Scene 25 failed: " + row["data"]["error"])
            if on_tick:
                on_tick(rows[since_idx:])
            matches = [row["data"] for row in rows[since_idx:] if row["event"] == name]
            return matches[-1] if matches else None
        return wait_for(look, seconds, f"event {name}")

    def start_daemon(self):
        self.run_cli("daemon", "start", "--json")
        self.daemon_pid = int((self.profile.run / "daemon.pid").read_text())
        self.tracked.add(self.daemon_pid)

    def stop_daemon(self):
        if (self.profile.run / "daemon.sock").exists():
            self.tracked.add(int((self.profile.run / "daemon.pid").read_text()))
            self.profile.stop(self.tracked)

    def scan_all_files_for_secrets(self):
        leaks = []
        for path in self.profile.root.rglob("*"):
            if path.is_file() and not path.is_symlink():
                self.scans["files"] += 1
                raw = path.read_bytes()
                if any(needle in raw for needle in self.needles):
                    leaks.append(str(path))
        return leaks


def seed_wave_b_db(stage):
    scope = str(stage.profile.repo.resolve())
    now = int(time.time() * 1000)
    long_url = "https://example.com/" + ("a1b2c3d4" * 28)
    long_path = "/srv/data/" + ("segment0123456789" * 14)
    wide_table = (
        "| Col1 | Col2 | Col3 | Col4 | Col5 | Col6 | Col7 | Col8 |\n"
        "|---|---|---|---|---|---|---|---|\n"
        f"| {'W1_' + 'x' * 36} | {'W2_' + 'y' * 36} | {'W3_' + 'z' * 36} | {'W4_' + 'a' * 36} | {'W5_' + 'b' * 36} | {'W6_' + 'c' * 36} | {'W7_' + 'd' * 36} | {'W8_' + 'e' * 36} |"
    )
    long_code = "```ts\nconst veryLongLine = \"" + ("Z" * 240) + "\"\n```"

    with sqlite3.connect(stage.profile.db) as db:
        # Ensure repo is registered cleanly
        db.execute("INSERT OR IGNORE INTO repos(path, name, added_at) VALUES(?, 'Atlas', ?)", (scope, now - 5000))

        # 1. Worktree Thread 2 (older updated_at so Main Long Chat opens first)
        cur = db.execute(
            "INSERT INTO threads(kind, scope, title, agent_id, mode, session_ref, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
            ("worktree", scope, "WaveB Other Worktree Chat", "claude", "read", "wt2-sess", now - 2000, now - 2000),
        )
        wt2_id = cur.lastrowid
        db.execute(
            "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (wt2_id, "user", "Check other worktree token", "[]", "[]", "done", None, None, now - 1990),
        )
        db.execute(
            "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (wt2_id, "assistant", "Located CROSS_CHAT_WT_TOKEN_777 in other branch.", "[]", "[]", "done", None, 10, now - 1980),
        )

        # 2. Bot Thread on qa-bot (with cross-chat token + long URL + wide table + code block)
        cur = db.execute(
            "INSERT INTO threads(kind, scope, title, agent_id, mode, session_ref, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
            ("bot", "qa-bot", "WaveB Bot Chat", "claude", "read", "bot-sess", now - 1500, now - 1500),
        )
        bot_tid = cur.lastrowid
        db.execute(
            "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (bot_tid, "user", f"Audit {long_url} {long_path}", "[]", "[]", "done", None, None, now - 1490),
        )
        db.execute(
            "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (
                bot_tid,
                "assistant",
                f"Found CROSS_CHAT_BOT_TOKEN_888 at {long_url}\n\n{wide_table}\n\n{long_code}",
                "[]",
                "[]",
                "done",
                None,
                15,
                now - 1480,
            ),
        )
        # Bot item with 220-char continuous URL for bot items overflow check
        db.execute(
            "INSERT INTO bot_items(bot, title, detail, status, created_at, updated_at) VALUES(?,?,?,?,?,?)",
            ("qa-bot", f"BOT_LONG_ITEM_MARKER {long_url}", f"Path: {long_path}", "planned", now - 1400, now - 1400),
        )

        # 3. Main Long Chat (160 turns = 320 messages, newest updated_at)
        cur = db.execute(
            "INSERT INTO threads(kind, scope, title, agent_id, mode, session_ref, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
            ("worktree", scope, "WaveB Main Long Chat", "claude", "read", "main-sess-immutable", now, now),
        )
        main_tid = cur.lastrowid

        base_ts = now - 400_000
        for turn in range(1, 161):
            t_user = base_ts + turn * 2000
            t_asst = t_user + 500
            tools_json = "[]"
            calls_json = "[]"
            status = "done"
            error = None

            if turn == 1:
                u_text = "Turn 1 WAVEB_NEEDLE_ALPHA check <script>window.__xss=1</script><img src=x onerror=\"window.__xss=2\"> and .*+?[]()"
                a_text = "Assistant saw waveb_needle_alpha in text.\n\n```ts\nconst marker = 'WAVEB_NEEDLE_ALPHA'\n```"
                calls_json = json.dumps([
                    {
                        "id": "tc-1",
                        "name": "Bash",
                        "target": "cargo test --lib",
                        "output": "HIDDEN_TOOL_NEEDLE_WAVEB passed cleanly",
                        "durationMs": 12,
                        "status": "done",
                    }
                ])
            elif turn == 2:
                u_text = "Turn 2 run failing build step"
                a_text = "Build failed on assertion."
                tools_json = json.dumps(["Bash cargo check"])
                status = "failed"
                error = "Exit code 1"
            elif turn == 80:
                u_text = f"Turn 80 overflow check {long_url} {long_path}"
                a_text = f"Inspecting {long_url}\n\n{wide_table}\n\n{long_code}"
                calls_json = json.dumps([
                    {
                        "id": "tc-80",
                        "name": f"Read_{'x' * 60}",
                        "target": long_path,
                        "output": long_url,
                        "durationMs": 8,
                        "status": "done",
                    }
                ])
            elif turn == 160:
                u_text = "Turn 160 FINAL_TURN_MARKER_160 please review QUOTE_TARGET_PHRASE_BETA carefully"
                a_text = "Summary for turn 160: DRAG_SELECT_SNIPPET_GAMMA explains the final state."
            else:
                u_text = f"Turn {turn} routine engineering question #{turn}"
                a_text = f"Turn {turn} concise answer #{turn}"

            db.execute(
                "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (main_tid, "user", u_text, "[]", "[]", "done", None, None, t_user),
            )
            db.execute(
                "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (main_tid, "assistant", a_text, tools_json, calls_json, status, error, 10, t_asst),
            )

        db.commit()
    return main_tid, wt2_id, bot_tid


def run_wave_b(stage):
    stage.run_cli("bot", "create", "--name", "qa-bot", "--workspace", stage.profile.repo, "--agent", "claude", "--json")
    stage.start_daemon()
    main_tid, wt2_id, bot_tid = seed_wave_b_db(stage)
    stage.profile.settings("workspaces", "chat", workspace=str(stage.profile.repo.resolve()), agentId="claude", sidecarWidth=340)

    before_procs = set(probe["all_processes"]()) - stage.tracked
    vault_id = None
    opened_browser = False

    with site_wave_b() as origin:
        try:
            # Add Vault credential via stdin only (to verify 0B Vault leak across Side Chat / search / profile)
            entry = stage.bcli(
                "vault", "add",
                "--name", "WaveB Secret Check",
                "--username", USER,
                "--origin", origin,
                "--password-stdin",
                stdin_bytes=stage.vault_secret.encode(),
            )
            vault_id = entry["id"]
            phase10a["keychain"](stage.profile, vault_id, True)
            stage.check("disposable vault credential stored for 0B leak verification", bool(vault_id), vault_id)

            # ==================== PASS 1 ====================
            app1 = None
            app1_log = stage.profile.root / "app-pass1.log"
            try:
                since1 = len(stage.all_events())
                with app1_log.open("wb") as stream:
                    app1 = stage.profile.app(25, output=stream)
                stage.tracked.add(app1.pid)
                stage.wait_event("qa_wave_b_pass1_ready", since_idx=since1, seconds=40)

                handled_resizes = 0
                browser_opened_for_scene = False

                def pump_pass1(new_rows):
                    nonlocal handled_resizes, browser_opened_for_scene, opened_browser
                    resizes = [r["data"] for r in new_rows if r["event"] == "qa_wave_b_resize_req"]
                    while handled_resizes < len(resizes):
                        req = resizes[handled_resizes]
                        handled_resizes += 1
                        app1.stdin.write(f"resize {int(req['width'])} {int(req['height'])}\n".encode())
                        app1.stdin.flush()
                    if not browser_opened_for_scene and any(r["event"] == "qa_wave_b_browser_req" for r in new_rows):
                        browser_opened_for_scene = True
                        stage.bcli("open", origin + "/data")
                        opened_browser = True

                p1 = stage.wait_event("qa_wave_b_pass1_complete", since_idx=since1, seconds=180, on_tick=pump_pass1)

                # Check Scenario 1: In-Chat Search (160 turns)
                stage.check(
                    "Track B1-1: 160-turn in-chat search (marks, filters, hostile HTML/regex, collapsed tool auto-expand, Esc)",
                    p1["htmlMarkText"] == "<script>window.__xss=1</script>" and p1["toolAutoExpanded"] is True,
                    dict(htmlMarkText=p1["htmlMarkText"], toolAutoExpanded=p1["toolAutoExpanded"]),
                )

                # Check Scenario 2 + 3: Cross-Chat Search + Navigator
                stage.check(
                    "Track B1-2 & B1-3: cross-chat search jump + 160-turn navigator badges, scroll sync, filter & pins",
                    "코드" in p1["turn1Badges"]
                    and "도구 실행" in p1["turn1Badges"]
                    and "오류" in p1["turn2Badges"]
                    and p1["pinnedTurns"] == ["1", "80"],
                    dict(turn1Badges=p1["turn1Badges"], turn2Badges=p1["turn2Badges"], pinnedTurns=p1["pinnedTurns"]),
                )

                # Check Scenario 4: Zero Horizontal Overflow at 900px, 1024px, 1280px
                overflow_rows = p1["overflowMetrics"]
                zero_overflow_all = (
                    len(overflow_rows) == 7
                    and all(
                        m["root"]["scroll"] <= m["root"]["client"]
                        and m["main"]["scroll"] <= m["main"]["client"]
                        and m["primary"]["scroll"] <= m["primary"]["client"]
                        for m in overflow_rows
                    )
                )
                tables_isolated = any(
                    m["tableIsolated"] and m["tableIsolated"]["scroll"] > m["tableIsolated"]["client"]
                    for m in overflow_rows
                )
                codes_isolated = any(
                    m["codeIsolated"] and m["codeIsolated"]["scroll"] > m["codeIsolated"]["client"]
                    for m in overflow_rows
                )
                stage.check(
                    "Track B1-4: 0px horizontal overflow across chat_main, bot_chat, bot_items at 900/1024/1280px with isolated table/code scroll",
                    zero_overflow_all and tables_isolated and codes_isolated,
                    dict(
                        measured=len(overflow_rows),
                        tablesIsolated=tables_isolated,
                        codesIsolated=codes_isolated,
                        sample900=[m for m in overflow_rows if m["innerWidth"] <= 905],
                    ),
                )

                # Check Scenario 5: Sidecar Side Chat isolation, independent Agent/Model/Effort, parallel streaming, @browser_action, Send to Main, Promote
                calls = stage.calls()
                side_iso_call = next((c for c in calls if "scenario=side_isolated" in c["stdin"]), None)
                side_browser_call = next((c for c in calls if "scenario=side_browser_skill" in c["stdin"]), None)
                stage.check(
                    "Track B2-5a: Side Chat quote triggers, snapshot toggle, independent codex/side-gpt-5/high/read, 0% main chat contamination",
                    p1["snapInitiallyOffWithQuote"] is True
                    and p1["sideDefaultRead"] is True
                    and p1["mainStillClaude"] is True
                    and p1["mainBeforeCount"] == p1["mainAfterSideCount"] == p1["mainFinalCount"] == 320
                    and p1["mainSessionUnchanged"] is True
                    and p1["mainContentUnchanged"] is True
                    and side_iso_call is not None
                    and side_iso_call["agent"] == "codex"
                    and "side-gpt-5" in side_iso_call["args"]
                    and "model_reasoning_effort=high" in side_iso_call["args"]
                    and "read-only" in side_iso_call["args"],
                    dict(
                        sideAgent=side_iso_call["agent"] if side_iso_call else None,
                        sideArgs=side_iso_call["args"] if side_iso_call else None,
                        mainCount=p1["mainFinalCount"],
                    ),
                )
                stage.check(
                    "Track B2-5b: parallel streaming isolation + @browser_action untrusted_web_content + Send to Main + Promote",
                    p1["parallelNoContam"] is True
                    and side_browser_call is not None
                    and side_browser_call["agent"] == "codex"
                    and '"untrusted_web_content"' in side_browser_call["stdin"]
                    and "WAVEB_BROWSER_VAL_42" in side_browser_call["stdin"]
                    and "side_browser_ok" in p1["mainComposerAfterSendToMain"]
                    and p1["promotedThreadId"] is not None
                    and p1["promotedThreadId"] != main_tid,
                    dict(promotedThreadId=p1["promotedThreadId"], parallelNoContam=p1["parallelNoContam"]),
                )

                # Check Scenario 6: Unified Right Rail & Airspace
                stage.check(
                    "Track B1+B2-6: unified right rail (네비게이터 <-> 사이드 챗 <-> 페이지 Chat) & Airspace non-overlap",
                    p1["browserChatSpace"] == "360px"
                    and p1["airspaceNoOverlap"] is True
                    and p1["browserOverflowZero"] is True,
                    dict(space=p1["browserChatSpace"], noOverlap=p1["airspaceNoOverlap"], overflowZero=p1["browserOverflowZero"]),
                )

                opened_browser = False
                app1.stdin.write(b"detach\n")
                app1.stdin.flush()
                rc1 = app1.wait(timeout=15)
                stage.check("Pass 1 app exits cleanly before restart persistence check", rc1 == 0 and not (stage.profile.run / "app.pid").exists())
            finally:
                if app1 and app1.poll() is None:
                    app1.kill()
                    app1.wait()

            # ==================== PASS 2 (REAL APP RESTART) ====================
            app2 = None
            app2_log = stage.profile.root / "app-pass2.log"
            try:
                since2 = len(stage.all_events())
                with app2_log.open("wb") as stream:
                    app2 = stage.profile.app(25, output=stream)
                stage.tracked.add(app2.pid)
                stage.wait_event("qa_wave_b_pass2_ready", since_idx=since2, seconds=40)
                p2 = stage.wait_event("qa_wave_b_pass2_complete", since_idx=since2, seconds=90)

                stage.check(
                    "Track B1+B2 restart persistence: pinned turns (#1, #80) & Side Chat history restored; Reset clears Side Chat without touching Main Chat",
                    p2["persistedPins"] == ["1", "80"]
                    and p2["sideMessagesBeforeReset"] >= 4
                    and p2["sideMessagesAfterReset"] == 0
                    and p2["mainMessagesBeforeReset"] == p2["mainMessagesAfterReset"] == 320,
                    p2,
                )

                def idle():
                    if app2.poll() is not None:
                        raise RuntimeError("Pass 2 app exited unexpectedly")
                    owned = probe["owned_processes"](probe["all_processes"](), before_procs, app2.pid, stage.daemon_pid or app2.pid)
                    stage.tracked.update(owned)
                    return probe["network_sockets"](owned) == 0

                wait_for(idle, 10, "zero idle sockets")

                app2.stdin.write(b"detach\n")
                app2.stdin.flush()
                rc2 = app2.wait(timeout=15)
                stage.check("Pass 2 app exits cleanly on detach", rc2 == 0 and not (stage.profile.run / "app.pid").exists())
            finally:
                if app2 and app2.poll() is None:
                    app2.kill()
                    app2.wait()

            # Remove disposable Vault entry + verify 0 orphan child processes & 0 lingering sockets
            stage.bcli("vault", "remove", vault_id)
            phase10a["keychain"](stage.profile, vault_id, False)
            vault_id = None
            stage.stop_daemon()

            alive_tracked = stage.tracked & probe["all_processes"]().keys()
            ps_full = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True, check=True).stdout
            orphan_agents = [
                line.strip() for line in ps_full.splitlines()
                if str(stage.agents) in line and "ps -axo" not in line
            ]
            lingering_sockets = list(stage.profile.run.glob("*.sock"))
            stage.check(
                "0 orphan child processes and 0 lingering sockets after reset & shutdown",
                len(alive_tracked) == 0 and len(orphan_agents) == 0 and len(lingering_sockets) == 0,
                dict(aliveTracked=sorted(alive_tracked), orphanAgents=orphan_agents, lingeringSockets=[p.name for p in lingering_sockets]),
            )
        finally:
            if vault_id:
                with contextlib.suppress(Exception):
                    stage.bcli("vault", "remove", vault_id)
            if opened_browser and (stage.profile.run / "browser.token").exists():
                with contextlib.suppress(Exception):
                    stage.bcli("close")
            stage.stop_daemon()

    # Final UTF-8 / UTF-16LE / UTF-16BE secret byte scan across ENTIRE temp profile + SQLite DB!
    leaks = stage.scan_all_files_for_secrets()
    with contextlib.closing(sqlite3.connect(stage.profile.db)) as db:
        rows_main = [str(r) for r in db.execute("SELECT content FROM messages")]
        rows_side = [str(r) for r in db.execute("SELECT content, quotes_json FROM side_chat_messages")]
    db_bytes = ("".join(rows_main) + "".join(rows_side)).encode()
    db_clean = all(needle not in db_bytes for needle in stage.needles)
    stage.check(
        "UTF-8 & UTF-16LE/BE Vault secret scan across profile, DB (main + side), logs & Agent calls = 0B",
        len(leaks) == 0 and db_clean,
        dict(scannedFiles=stage.scans["files"], scannedResponses=stage.scans["responses"], leaks=leaks),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Write JSON report to this path")
    options = parser.parse_args()
    failure = None
    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
        stage = Stage(Path(folder))
        started = time.monotonic()
        try:
            run_wave_b(stage)
        except (Exception, SystemExit) as error:
            failure = f"{type(error).__name__}: {error}"
        try:
            stage.stop_daemon()
        except (Exception, SystemExit) as error:
            failure = "; ".join(filter(None, [failure, f"cleanup: {error}"]))
        failed = [row["check"] for row in stage.report if not row["ok"]]
        report = dict(
            app=str(BIN),
            scene=25,
            passed=len(stage.report) - len(failed),
            failed=failed,
            error=failure,
            seconds=round(time.monotonic() - started, 1),
            scans=stage.scans,
            checks=stage.report,
        )
    text = json.dumps(report, indent=2, ensure_ascii=False)
    print(text)
    if options.report:
        options.report.write_text(text + "\n")
    if failed or failure:
        raise SystemExit("FAILED: " + "; ".join([*failed, *([failure] if failure else [])]))


if __name__ == "__main__":
    main()
