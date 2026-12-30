"""Hidden macOS release Phase 12 Live E2E probe (Scene 29).

Proves all 5 Phase 12 features end-to-end inside the real signed OrcaLite.app:
  1. Drag Quote Floating Bar (Main Chat + Bot Chat): Airspace-safe popover, quote insertion
     preserving existing draft + focus, negative checks on empty & composer selections.
  2. Smart Right-Click Context Menu (Main Chat + Bot Chat): viewport clamping, floating bar close,
     keyboard ArrowDown/ArrowUp/Enter/Escape, Side Chat ask & Explain, FindBar prefill,
     safe OS folder reveal (valid file dryRun + injection blocking for $(whoami), ; rm -rf /, ../escape),
     conditional http(s) built-in browser open (blocking javascript:), conditional Sidecar CMD paste
     (newline/control stripping + no auto-exec), and start new chat with quote.
  3. Statusline Prefill TPS, Decode TPS, Cache Hit: live TTFT estimate (`Pre ~...`), exact server
     `prefill_ms` (`Pre ...` without `~`), missing usage & error turn honest `—` (zero NaN/Infinity),
     900px 0px horizontal overflow, and Status bar settings toggles.
  4. Sidecar `:cmd` Tab & AI Direct Execution Bridge (`orca-lite cmd run` over `run/cmd.sock`):
     CLI `--mode` escalation rejection, `read` hard deny without opening PTY, `ask` approval banner
     (reject + approve executing visibly in PTY), tab-switch session & scrollback persistence,
     `edit` safe (exit 0), non-zero (exit 7), and dangerous command approval gate, `full` immediate
     execution with secret masking in output & `cmd-audit.jsonl` (0600), and explicit session close
     leaving 0 orphan background processes.
  5. Main Window & Bot Chat Header Sidecar Toggle Icon Button: Lucide PanelRight/PanelRightClose,
     0 raw emojis, aria-pressed/aria-label/shortcut tooltip, open/close roundtrip at 900px/1280px/1440px
     with 0px horizontal overflow.
"""
import argparse
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
from threading import Thread
import time

from qa_profile import BIN as DEFAULT_BIN, Profile, probe

wait_for = probe["wait_for"]
AGENTS = ("claude", "codex", "agy", "gemini", "opencode")

STAND_IN_AGENT = r'''#!%(python)s
import json, sys, time
from pathlib import Path

name, args = Path(sys.argv[0]).name, sys.argv[1:]
if "--version" in args:
    sys.exit(print("0.0.0 stand-in"))

stdin = sys.stdin.read()
log_path = Path(sys.argv[0]).parent / "agent-calls.jsonl"
with log_path.open("a") as log:
    log.write(json.dumps(dict(agent=name, args=args, stdin=stdin)) + "\n")

def say(**event):
    print(json.dumps(event), flush=True)

if name != "claude":
    print("stand-in ok")
    sys.exit(0)

tags = ("P12_TURN_TTFT", "P12_TURN_EXACT", "P12_TURN_EMPTY", "P12_TURN_ERROR", "쉽게 설명")
latest = max(((stdin.rfind(t), t) for t in tags), key=lambda pair: pair[0])
mode = latest[1] if latest[0] >= 0 else "default"

if mode == "P12_TURN_TTFT":
    say(type="system", subtype="init", session_id="claude-p12-perf", model="claude-sonnet-4-5")
    time.sleep(0.35)
    say(type="stream_event", event=dict(
        type="message_start",
        message=dict(
            model="claude-sonnet-4-5",
            usage=dict(input_tokens=2000, cache_read_input_tokens=14200, cache_creation_input_tokens=800, output_tokens=1),
        ),
    ))
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="TTFT part 1 ")))
    time.sleep(0.45)
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="TTFT part 2")))
    say(
        type="result",
        is_error=False,
        result="TTFT part 1 TTFT part 2",
        session_id="claude-p12-perf",
        total_cost_usd=0.012,
        usage=dict(input_tokens=2000, output_tokens=120, cache_read_input_tokens=14200, cache_creation_input_tokens=800),
        modelUsage={"claude-sonnet-4-5": {"contextWindow": 200000}},
    )
elif mode == "P12_TURN_EXACT":
    say(type="system", subtype="init", session_id="claude-p12-perf", model="claude-sonnet-4-5")
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="Exact server prefill reply")))
    say(
        type="result",
        is_error=False,
        result="Exact server prefill reply",
        session_id="claude-p12-perf",
        total_cost_usd=0.005,
        usage=dict(
            input_tokens=1500,
            output_tokens=90,
            cache_read_input_tokens=3000,
            cache_creation_input_tokens=0,
            prefill_ms=500,
            decode_ms=1000,
        ),
        modelUsage={"claude-sonnet-4-5": {"contextWindow": 200000}},
    )
elif mode == "P12_TURN_EMPTY":
    say(type="system", subtype="init", session_id="claude-p12-perf", model="claude-sonnet-4-5")
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="No usage reply")))
    say(type="result", is_error=False, result="No usage reply", session_id="claude-p12-perf")
elif mode == "P12_TURN_ERROR":
    say(type="system", subtype="init", session_id="claude-p12-perf", model="claude-sonnet-4-5")
    say(type="result", is_error=True, result="Simulated provider error", session_id="claude-p12-perf")
    sys.exit(1)
elif mode == "쉽게 설명":
    say(type="system", subtype="init", session_id="claude-p12-side")
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="P12_EXPLAIN_OK simple explanation")))
    say(type="result", is_error=False, result="P12_EXPLAIN_OK simple explanation", session_id="claude-p12-side")
else:
    say(type="system", subtype="init", session_id="claude-p12-default")
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="stand-in ok")))
    say(type="result", is_error=False, result="stand-in ok", session_id="claude-p12-default")
'''


@contextlib.contextmanager
def site_phase12():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            body = (
                "<!doctype html><meta charset='utf-8'>"
                "<title>P12 Browser Target</title>"
                "<h1>Phase 12 Built-in Browser Target</h1>"
                "<p id='p12-ok'>LINK_OPENED_OK</p>"
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


class Stage:
    def __init__(self, root, app_bin):
        self.app_bin = app_bin
        self.profile = profile = Profile(root, root / "atlas")
        for key in ("ORCA_LITE_AGENT", "ORCA_LITE_SENDER", "ORCA_LITE_ACCESS_MODE"):
            profile.env.pop(key, None)

        self.agents = root / "agents"
        self.agents.mkdir()
        for name in AGENTS:
            script = self.agents / name
            script.write_text(STAND_IN_AGENT % dict(python=sys.executable))
            script.chmod(0o700)
        path = f"{self.agents}:/usr/bin:/bin:/usr/sbin:/sbin"
        profile.env.update(
            PATH=path,
            SHELL="/bin/zsh",
            ORCA_LITE_QA_NO_OS_OPEN="1",
        )
        (root / ".zprofile").write_text(f'export PATH="{path}"\n')

        self.report = []
        self.tracked = set()
        self.daemon_pid = None

        repo = profile.repo
        repo.mkdir()
        (repo / "src").mkdir()
        (repo / "sub1").mkdir()
        (repo / "README.md").write_text("# Phase 12 QA Repo\n")
        (repo / "src" / "hello.txt").write_text("line 1\nline 2\nline 3\n")
        (repo / "sub1" / "marker.txt").write_text("sub1\n")
        self.outside_dir = root / "outside-dir"
        self.outside_dir.mkdir()
        for args in (["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "Init"]):
            subprocess.run(
                ["git", "-c", "user.name=QA", "-c", "user.email=qa@example.com", *args],
                cwd=repo,
                env=profile.env,
                check=True,
            )

    def check(self, name, ok, detail=None):
        self.report.append(dict(check=name, ok=bool(ok), detail=detail))
        print(
            ("ok    " if ok else "FAIL  ") + name + (f"  {str(detail)[:300]}" if detail is not None else ""),
            file=sys.stderr,
            flush=True,
        )

    def run_cli_raw(self, *args, extra_env=None, timeout=60):
        env = dict(self.profile.env)
        if extra_env:
            env.update({k: str(v) for k, v in extra_env.items()})
        proc = subprocess.run(
            [self.app_bin / "orca-lite", *map(str, args)],
            cwd=self.profile.repo,
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        parsed = None
        if proc.stdout.strip():
            try:
                parsed = json.loads(proc.stdout)
            except json.JSONDecodeError:
                parsed = None
        return proc.returncode, parsed, proc.stdout, proc.stderr

    def run_cli(self, *args, extra_env=None, timeout=60):
        rc, parsed, stdout, stderr = self.run_cli_raw(*args, extra_env=extra_env, timeout=timeout)
        if rc != 0 or not parsed or not parsed.get("ok"):
            raise RuntimeError(f"CLI {args} failed (rc={rc}): {stdout[:400]} {stderr[:200]}")
        return parsed["result"]

    def all_events(self):
        return probe["read_log"](self.profile.data)

    def wait_event(self, name, since_idx=0, seconds=90, on_tick=None):
        def look():
            rows = self.all_events()
            for row in rows[since_idx:]:
                if row["event"] == "qa_missing":
                    raise RuntimeError("Scene 29 failed: " + row["data"]["error"])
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

    def launch_app(self, stream):
        return subprocess.Popen(
            [self.app_bin / "OrcaLite"],
            cwd=self.profile.repo,
            stdin=subprocess.PIPE,
            stdout=stream,
            stderr=stream,
            env=dict(self.profile.env, ORCA_LITE_QA_SCENE="29"),
        )


def seed_phase12_db(stage, base_url):
    scope = str(stage.profile.repo.resolve())
    now = int(time.time() * 1000)

    main_content = (
        "Phase 12 test markers:\n\n"
        "- Quote marker: P12_QUOTE_MAIN_ALPHA\n"
        "- Find marker: P12_FIND_NEEDLE_BETA\n"
        "- Valid path: src/hello.txt:3\n"
        "- Malicious payload: $(whoami)\n"
        f"- Local link: {base_url}/p12-link\n"
        "- Docs link: https://example.com/p12-ref\n"
        "- Unsafe scheme: javascript:alert(1)\n"
        "- New chat marker: P12_NEW_THREAD_GAMMA\n\n"
        "```sh\n"
        "echo P12_CMD_PASTE_LINE1\n"
        "echo P12_CMD_PASTE_LINE2\n"
        "```\n"
    )
    bot_content = (
        "Bot Phase 12 markers:\n\n"
        "- Bot quote marker: P12_QUOTE_BOT_DELTA\n"
        "- Bot valid file: README.md\n"
    )

    with sqlite3.connect(stage.profile.db) as db:
        db.execute("INSERT OR IGNORE INTO repos(path, name, added_at) VALUES(?, 'Atlas', ?)", (scope, now - 60000))

        # 4 authoritative AccessMode fixture threads (older updated_at so Main Chat opens by default)
        for title, mode, offset in (
            ("P12_MODE_READ", "read", 40000),
            ("P12_MODE_ASK", "ask", 30000),
            ("P12_MODE_EDIT", "edit", 20000),
            ("P12_MODE_FULL", "full", 10000),
        ):
            db.execute(
                "INSERT INTO threads(kind, scope, title, agent_id, mode, session_ref, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
                ("worktree", scope, title, "claude", mode, None, now - offset, now - offset),
            )

        # Main workspace chat (newest)
        cur = db.execute(
            "INSERT INTO threads(kind, scope, title, agent_id, mode, session_ref, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
            ("worktree", scope, "P12 Main Chat", "claude", "read", "p12-main-sess", now, now),
        )
        main_tid = cur.lastrowid
        db.execute(
            "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (main_tid, "user", "Show Phase 12 fixtures", "[]", "[]", "done", None, None, now - 100),
        )
        db.execute(
            "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (main_tid, "assistant", main_content, "[]", "[]", "done", None, 20, now - 50),
        )

        # Bot chat
        cur = db.execute(
            "INSERT INTO threads(kind, scope, title, agent_id, mode, session_ref, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
            ("bot", "qa-bot", "P12 Bot Chat", "claude", "read", "p12-bot-sess", now, now),
        )
        bot_tid = cur.lastrowid
        db.execute(
            "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (bot_tid, "user", "Show Bot Phase 12 fixtures", "[]", "[]", "done", None, None, now - 100),
        )
        db.execute(
            "INSERT INTO messages(thread_id, role, content, tools, tool_calls_json, status, error, duration_ms, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (bot_tid, "assistant", bot_content, "[]", "[]", "done", None, 20, now - 50),
        )
        db.commit()


def run_phase12(stage):
    stage.run_cli("bot", "create", "--name", "qa-bot", "--workspace", stage.profile.repo, "--agent", "claude", "--json")
    stage.start_daemon()

    with site_phase12() as base_url:
        seed_phase12_db(stage, base_url)
        stage.profile.settings(
            page="workspaces",
            tab="chat",
            workspace=str(stage.profile.repo.resolve()),
            agentId="claude",
            sidecarOpen=False,
        )

        app = None
        seen_resizes = 0
        log_path = stage.profile.root / "app-scene29.log"

        def service_resizes(rows):
            nonlocal seen_resizes
            reqs = [r["data"] for r in rows if r["event"] == "qa_p12_resize_req"]
            while seen_resizes < len(reqs):
                req = reqs[seen_resizes]
                seen_resizes += 1
                app.stdin.write(f"resize {req['width']} {req['height']}\n".encode())
                app.stdin.flush()

        try:
            with log_path.open("wb") as stream:
                app = stage.launch_app(stream)
                stage.tracked.add(app.pid)

                ready = stage.wait_event("qa_p12_ready", seconds=60, on_tick=service_resizes)
                stage.check("scene29_ready", ready.get("scene") == 29, ready)

                # --- Scenarios 1 & 2 (Main Chat) ---
                s12_main = stage.wait_event("qa_p12_s12_main_done", seconds=90, on_tick=service_resizes)
                stage.check(
                    "s1_main_drag_quote_bar_and_draft_preserved",
                    s12_main["mainBarSlot"] == "popover-content"
                    and s12_main["mainBarRole"] == "menu"
                    and "인용" in s12_main["mainBarItems"]
                    and "사이드 챗에서 물어보기" in s12_main["mainBarItems"]
                    and "복사" in s12_main["mainBarItems"]
                    and "기존 메인 초안" in s12_main["mainQuoteValue"]
                    and "> P12_QUOTE_MAIN_ALPHA" in s12_main["mainQuoteValue"]
                    and s12_main["mainQuoteFocused"] is True
                    and s12_main["noBarOnEmpty"] is True
                    and s12_main["noBarOnComposer"] is True,
                    {k: s12_main[k] for k in ("mainBarSlot", "mainBarRole", "mainBarItems", "mainQuoteFocused", "noBarOnEmpty", "noBarOnComposer")},
                )
                stage.check(
                    "s2_context_menu_clamped_and_keyboard_nav",
                    s12_main["menuSlot"] == "popover-content"
                    and s12_main["menuRole"] == "menu"
                    and s12_main["menuClamped"] is True
                    and s12_main["initialFocusLabel"] == "인용해서 답장 (Quote)"
                    and s12_main["afterDownLabel"] == "사이드 챗에서 물어보기"
                    and s12_main["afterUpLabel"] == "인용해서 답장 (Quote)",
                    {k: s12_main[k] for k in ("menuSlot", "menuRole", "menuClamped", "initialFocusLabel", "afterDownLabel", "afterUpLabel")},
                )
                stage.check(
                    "s2_find_bar_prefilled_and_highlighted",
                    s12_main["findPrefilled"] == "P12_FIND_NEEDLE_BETA" and s12_main["findMarks"] >= 1,
                    dict(prefilled=s12_main["findPrefilled"], marks=s12_main["findMarks"]),
                )
                rv = s12_main["revealValidRpc"]
                rp = s12_main["revealProseRpc"]
                rb = s12_main["revealBlockedPayloads"]
                stage.check(
                    "s2_reveal_valid_dryrun_and_injections_blocked",
                    rv["ok"] is True
                    and rv["dryRun"] is True
                    and rv["revealedFile"] is True
                    and rv["blocked"] is False
                    and rv["fallbackUsed"] is False
                    and rp["ok"] is True
                    and rp["dryRun"] is True
                    and rp["fallbackUsed"] is True
                    and len(rb) == 3
                    and all(item["result"]["ok"] is False and item["result"]["blocked"] is True for item in rb),
                    dict(valid=rv, blocked=[x["payload"] for x in rb]),
                )
                stage.check(
                    "s2_conditional_url_browser_open_and_js_blocked",
                    s12_main["jsHasBrowserOpen"] is False and s12_main["httpsHasBrowserOpen"] is True,
                    dict(js=s12_main["jsHasBrowserOpen"], https=s12_main["httpsHasBrowserOpen"]),
                )
                paste_res = s12_main["directPaste"]
                must_not_exist = stage.profile.repo / "p12-paste-must-not-exist"
                stage.check(
                    "s2_cmd_paste_strips_controls_and_never_auto_executes",
                    s12_main["codeHasCmdPaste"] is True
                    and paste_res["stripped"] is True
                    and "\r" not in paste_res["text"]
                    and "\n" not in paste_res["text"]
                    and not must_not_exist.exists(),
                    dict(paste=paste_res, markerExists=must_not_exist.exists()),
                )
                stage.check(
                    "s2_new_thread_with_quote",
                    "> P12_NEW_THREAD_GAMMA" in s12_main["newChatQuoteValue"],
                    s12_main["newChatQuoteValue"],
                )

                # --- Scenarios 1 & 2 (Bot Chat) ---
                s12_bot = stage.wait_event("qa_p12_s12_bot_done", seconds=60, on_tick=service_resizes)
                stage.check(
                    "s1_s2_bot_chat_drag_quote_and_context_menu",
                    s12_bot["botBarSlot"] == "popover-content"
                    and s12_bot["botBarRole"] == "menu"
                    and "기존 봇 초안" in s12_bot["botQuoteValue"]
                    and "> P12_QUOTE_BOT_DELTA" in s12_bot["botQuoteValue"]
                    and s12_bot["botQuoteFocused"] is True
                    and s12_bot["botNoBarEmpty"] is True
                    and s12_bot["botNoBarComposer"] is True,
                    s12_bot,
                )

                # --- Scenario 3: Statusline Prefill TPS, Decode TPS, Cache Hit ---
                s3 = stage.wait_event("qa_p12_s3_done", seconds=120, on_tick=service_resizes)
                stage.check(
                    "s3_statusline_ttft_estimate_decode_and_cache",
                    "Pre ~" in s3["ttftText"]
                    and "Dec " in s3["ttftText"]
                    and "Cache 14.2k (84%)" in s3["ttftText"]
                    and "TTFT 기준 실효 추정치" in s3["ttftTitle"]
                    and "입력 토큰: 2,000" in s3["ttftTitle"]
                    and "캐시 읽기 토큰: 14,200" in s3["ttftTitle"]
                    and "출력 토큰: 120" in s3["ttftTitle"]
                    and s3["ttftNoBad"] is True,
                    dict(text=s3["ttftText"], title=s3["ttftTitle"]),
                )
                stage.check(
                    "s3_statusline_exact_server_prefill",
                    "Pre 9k t/s" in s3["exactText"]
                    and "Pre ~" not in s3["exactText"]
                    and "Dec 90.0 t/s" in s3["exactText"]
                    and "Cache 3k (67%)" in s3["exactText"]
                    and "서버 Prefill 시간: 500 ms" in s3["exactTitle"]
                    and "TTFT 기준 실효 추정치" not in s3["exactTitle"]
                    and s3["exactNoBad"] is True,
                    dict(text=s3["exactText"], title=s3["exactTitle"]),
                )
                stage.check(
                    "s3_statusline_missing_and_error_honest_dashes_no_nan",
                    "Pre —" in s3["emptyText"]
                    and "Dec —" in s3["emptyText"]
                    and "Cache —" in s3["emptyText"]
                    and s3["emptyNoBad"] is True
                    and "Pre —" in s3["errorText"]
                    and "Dec —" in s3["errorText"]
                    and "Cache —" in s3["errorText"]
                    and s3["errorNoBad"] is True,
                    dict(empty=s3["emptyText"], error=s3["errorText"]),
                )
                n900 = s3["statusNarrow900"]
                stage.check(
                    "s3_statusline_900px_zero_overflow",
                    n900["root"] == 0 and n900["main"] == 0 and n900["header"] == 0 and n900["chatBody"] == 0 and n900["statusBar"] == 0,
                    n900,
                )
                stage.check(
                    "s3_statusline_settings_toggles",
                    "Pre " not in s3["afterHidePrefill"]
                    and "Dec " in s3["afterHidePrefill"]
                    and "Cache " in s3["afterHidePrefill"]
                    and "Dec " not in s3["afterHideDecode"]
                    and "Cache " in s3["afterHideDecode"]
                    and s3["allHidden"] is True
                    and "Pre 9k t/s" in s3["afterRestoreAll"]
                    and "Dec 90.0 t/s" in s3["afterRestoreAll"]
                    and "Cache 3k (67%)" in s3["afterRestoreAll"],
                    {k: s3[k] for k in ("afterHidePrefill", "afterHideDecode", "allHidden", "afterRestoreAll")},
                )

                # --- Scenario 4: Sidecar :cmd Tab & AI Bridge via REAL `orca-lite cmd run` ---
                s4_ready = stage.wait_event("qa_p12_stage4_ready", seconds=30, on_tick=service_resizes)
                read_tid = s4_ready["readTid"]
                ask_tid = s4_ready["askTid"]
                edit_tid = s4_ready["editTid"]
                full_tid = s4_ready["fullTid"]

                # 4.0: CLI `--mode` escalation MUST be rejected
                spoof_rc, spoof_json, spoof_out, spoof_err = stage.run_cli_raw("cmd", "run", "--mode", "full", "--", "echo", "nope")
                spoof_msg = (spoof_json or {}).get("error", {}).get("message", "") + spoof_out + spoof_err
                stage.check(
                    "s4_cli_rejects_mode_escalation_flag",
                    spoof_rc != 0 and "server-side" in spoof_msg,
                    dict(rc=spoof_rc, msg=spoof_msg[:200]),
                )

                # 4.1: `read` mode hard denied without opening PTY
                read_res = stage.run_cli(
                    "cmd", "run", "--", "echo", "P12_READ_DENIED",
                    extra_env=dict(ORCA_LITE_CHAT=read_tid, ORCA_LITE_AGENT="1", ORCA_LITE_SENDER="bot:qa-bot"),
                )
                status_after_read = stage.run_cli("cmd", "status")
                stage.check(
                    "s4_read_mode_hard_denied_pty_untouched",
                    read_res["status"] == "permission_denied"
                    and read_res["accessMode"] == "read"
                    and read_res["exitCode"] is None
                    and status_after_read["open"] is False,
                    dict(result=read_res, status=status_after_read),
                )

                # 4.2: `ask` mode reject -> approval banner shown -> user clicks 거절 -> PTY untouched
                ask_reject_box = {}
                def run_ask_reject():
                    ask_reject_box["res"] = stage.run_cli(
                        "cmd", "run", "--reason", "P12 ask reject", "--", "echo", "P12_ASK_REJECTED",
                        extra_env=dict(ORCA_LITE_CHAT=ask_tid, ORCA_LITE_AGENT="1", ORCA_LITE_SENDER="bot:qa-bot"),
                    )
                t_rej = Thread(target=run_ask_reject, daemon=True)
                t_rej.start()
                rej_ui = stage.wait_event("qa_p12_s4_ask_rejected_ui", seconds=60, on_tick=service_resizes)
                t_rej.join(timeout=20)
                stage.check(
                    "s4_ask_mode_reject_never_runs",
                    ask_reject_box.get("res", {}).get("status") == "rejected"
                    and ask_reject_box["res"]["exitCode"] is None
                    and "P12_ASK_REJECTED" in rej_ui["rejectPreview"]
                    and rej_ui["ptyContainsRejectedCmd"] is False,
                    dict(res=ask_reject_box.get("res"), ui=rej_ui),
                )

                # 4.3: `ask` mode approve -> runs in visible :cmd PTY + tab switch preserves sessionId/pid/scrollback
                ask_approve_box = {}
                def run_ask_approve():
                    ask_approve_box["res"] = stage.run_cli(
                        "cmd", "run", "--reason", "P12 ask approve", "--", "echo", "P12_ASK_APPROVED_77",
                        extra_env=dict(ORCA_LITE_CHAT=ask_tid, ORCA_LITE_AGENT="1", ORCA_LITE_SENDER="bot:qa-bot"),
                    )
                t_app = Thread(target=run_ask_approve, daemon=True)
                t_app.start()
                persist_ui = stage.wait_event("qa_p12_s4_ask_approved_and_persisted", seconds=60, on_tick=service_resizes)
                t_app.join(timeout=20)
                st_before = persist_ui["statusBeforeSwitch"]
                st_away = persist_ui["statusWhileAway"]
                st_after = persist_ui["statusAfterSwitch"]
                stage.check(
                    "s4_ask_approve_and_tab_switch_persistence",
                    ask_approve_box.get("res", {}).get("status") == "completed"
                    and ask_approve_box["res"]["exitCode"] == 0
                    and "P12_ASK_APPROVED_77" in ask_approve_box["res"]["output"]
                    and st_before["alive"] is True
                    and st_before["sessionId"] == st_away["sessionId"] == st_after["sessionId"]
                    and st_before["pid"] == st_away["pid"] == st_after["pid"]
                    and st_before["shellKind"] in ("zsh", "bash", "sh"),
                    dict(res=ask_approve_box.get("res"), sessionId=st_before["sessionId"], pid=st_before["pid"], shell=st_before["shellKind"]),
                )

                # 4.4: `edit` mode safe command (exit 0) + non-zero exit (exit 7) + dangerous command approval gate
                edit_env = dict(ORCA_LITE_CHAT=edit_tid, ORCA_LITE_AGENT="1", ORCA_LITE_SENDER="bot:qa-bot")
                edit_ok = stage.run_cli("cmd", "run", "--", "echo", "P12_EDIT_OK", extra_env=edit_env)
                edit_rc7 = stage.run_cli("cmd", "run", "--command", "sh -c 'echo P12_EXIT7; exit 7'", extra_env=edit_env)
                stage.check(
                    "s4_edit_mode_safe_and_nonzero_exit",
                    edit_ok["status"] == "completed"
                    and edit_ok["exitCode"] == 0
                    and "P12_EDIT_OK" in edit_ok["output"]
                    and edit_rc7["status"] == "completed"
                    and edit_rc7["exitCode"] == 7
                    and "P12_EXIT7" in edit_rc7["output"],
                    dict(ok=edit_ok, rc7=edit_rc7),
                )

                danger_box = {}
                def run_edit_danger():
                    danger_box["res"] = stage.run_cli(
                        "cmd", "run", "--", "rm", "-rf", "/tmp/p12-nonexistent-danger",
                        extra_env=edit_env,
                    )
                t_dan = Thread(target=run_edit_danger, daemon=True)
                t_dan.start()
                danger_ui = stage.wait_event("qa_p12_s4_edit_danger_rejected_ui", seconds=60, on_tick=service_resizes)
                t_dan.join(timeout=20)
                stage.check(
                    "s4_edit_mode_dangerous_command_requires_approval",
                    danger_box.get("res", {}).get("status") == "rejected"
                    and danger_box["res"]["dangerous"] is True
                    and danger_box["res"]["approvalRequired"] is True
                    and "위험 명령" in danger_ui["dangerWarnings"],
                    dict(res=danger_box.get("res"), warnings=danger_ui["dangerWarnings"]),
                )

                # 4.4b: QA Major-1 — live PTY always syncs cwd across `--cwd <sub1>` -> default `<ws>` -> `--cwd <ws>` and manual `cd <outside>`
                full_env = dict(ORCA_LITE_CHAT=full_tid, ORCA_LITE_AGENT="1", ORCA_LITE_SENDER="bot:qa-bot")
                repo_real = str(stage.profile.repo.resolve())
                sub1_real = str((stage.profile.repo / "sub1").resolve())
                outside_real = str(stage.outside_dir.resolve())
                r_sub1 = stage.run_cli("cmd", "run", "--cwd", sub1_real, "--", "pwd", extra_env=edit_env)
                r_def = stage.run_cli("cmd", "run", "--", "pwd", extra_env=edit_env)
                stage.run_cli("cmd", "run", "--cwd", sub1_real, "--", "pwd", extra_env=edit_env)
                r_exp_ws = stage.run_cli("cmd", "run", "--cwd", repo_real, "--", "pwd", extra_env=edit_env)
                r_cd_outside = stage.run_cli("cmd", "run", "--command", f"cd '{outside_real}' && pwd", extra_env=full_env)
                r_edit_back = stage.run_cli("cmd", "run", "--", "pwd", extra_env=edit_env)
                stage.check(
                    "s4_edit_cwd_always_synced_across_sub_default_and_manual_cd",
                    r_sub1["output"].strip() == sub1_real
                    and r_def["output"].strip() == repo_real
                    and r_exp_ws["output"].strip() == repo_real
                    and r_cd_outside["output"].strip() == outside_real
                    and r_edit_back["output"].strip() == repo_real,
                    dict(
                        sub1=r_sub1["output"].strip(),
                        default=r_def["output"].strip(),
                        explicitWs=r_exp_ws["output"].strip(),
                        cdOutside=r_cd_outside["output"].strip(),
                        editBack=r_edit_back["output"].strip(),
                    ),
                )

                # 4.4c: QA Major-2 — trailing semicolon, compound loop, and inline comment complete cleanly without timeout
                r_semi = stage.run_cli("cmd", "run", "--command", "echo P12_SEMI_OK;", extra_env=edit_env)
                r_loop = stage.run_cli("cmd", "run", "--command", "for x in 1 2; do echo P12_L_$x; done;", extra_env=edit_env)
                r_hash = stage.run_cli("cmd", "run", "--command", "echo P12_HASH_OK # inline comment", extra_env=edit_env)
                stage.check(
                    "s4_trailing_semicolon_and_compound_loop_complete_without_timeout",
                    r_semi["status"] == "completed"
                    and r_semi["exitCode"] == 0
                    and r_semi["timedOut"] is False
                    and "P12_SEMI_OK" in r_semi["output"]
                    and r_loop["status"] == "completed"
                    and r_loop["exitCode"] == 0
                    and "P12_L_1" in r_loop["output"]
                    and "P12_L_2" in r_loop["output"]
                    and r_hash["status"] == "completed"
                    and r_hash["exitCode"] == 0
                    and "P12_HASH_OK" in r_hash["output"],
                    dict(semi=r_semi, loop=r_loop, hash=r_hash),
                )

                # 4.4d: QA Major-3 — nonexistent `--cwd` returns structured error pre-PTY and NEVER runs chained `;` command
                ghost_dir = stage.profile.repo / "nonexistent-p12-dir"
                ghost_marker = stage.profile.repo / ".p12-ghost-ran"
                r_ghost = stage.run_cli(
                    "cmd", "run", "--cwd", str(ghost_dir), "--command",
                    f"echo P12_FIRST; touch '{ghost_marker}'; echo P12_SECOND_RAN",
                    extra_env=edit_env,
                )
                stage.check(
                    "s4_nonexistent_cwd_errors_pre_pty_and_never_runs_chained_cmd",
                    r_ghost["status"] == "error"
                    and r_ghost["exitCode"] is None
                    and "Working directory does not exist" in (r_ghost.get("error") or "")
                    and "P12_SECOND_RAN" not in r_ghost["output"]
                    and not ghost_marker.exists(),
                    dict(res=r_ghost, markerExists=ghost_marker.exists()),
                )

                # 4.4e: QA Minor-2 — ORCA_LITE_SIDE_CHAT=1 ALWAYS fails closed to Read even with full_tid
                r_side = stage.run_cli(
                    "cmd", "run", "--", "echo", "P12_SIDE_ESCAPE",
                    extra_env=dict(ORCA_LITE_CHAT=full_tid, ORCA_LITE_AGENT="1", ORCA_LITE_SIDE_CHAT="1"),
                )
                stage.check(
                    "s4_side_chat_env_fails_closed_even_with_full_chat_id",
                    r_side["status"] == "permission_denied"
                    and r_side["accessMode"] == "read"
                    and r_side["exitCode"] is None,
                    r_side,
                )

                # 4.5: `full` mode immediate execution + secret masking in output & cmd-audit.jsonl
                fake_ant = "sk-ant-" + ("A1b2C3" * 5)
                fake_bearer = "Tok9xY8zW7vU6tS5rQ4pO3nM2lK1"
                full_res = stage.run_cli(
                    "cmd", "run", "--command",
                    f"printf 'FULL_OK KEY=%s Authorization: Bearer %s\\n' '{fake_ant}' '{fake_bearer}'",
                    extra_env=full_env,
                )
                audit_path = stage.profile.data / "cmd-audit.jsonl"
                audit_text = audit_path.read_text() if audit_path.is_file() else ""
                audit_mode = stat.S_IMODE(audit_path.stat().st_mode) if audit_path.is_file() else 0
                stage.check(
                    "s4_full_mode_exec_secret_masking_and_audit",
                    full_res["status"] == "completed"
                    and full_res["exitCode"] == 0
                    and "FULL_OK" in full_res["output"]
                    and fake_ant not in full_res["output"]
                    and fake_bearer not in full_res["output"]
                    and "[REDACTED]" in full_res["output"]
                    and '"accessMode":"full"' in audit_text
                    and fake_ant not in audit_text
                    and fake_bearer not in audit_text
                    and "[REDACTED]" in audit_text
                    and audit_mode == 0o600,
                    dict(output=full_res["output"], auditMode=oct(audit_mode)),
                )

                # 4.6: Spawn background child inside :cmd -> UI clicks 세션 닫기 -> verify 0 orphan processes!
                bg_pid_file = stage.profile.repo / ".p12-bg.pid"
                bg_res = stage.run_cli(
                    "cmd", "run", "--command", f"(sleep 120 & echo $! > '{bg_pid_file}')",
                    extra_env=edit_env,
                )
                wait_for(lambda: bg_pid_file.is_file() and bg_pid_file.read_text().strip().isdigit(), 10, "bg pid file")
                bg_pid = int(bg_pid_file.read_text().strip())
                bg_alive_before = pid_alive(bg_pid)

                # Signal Scene 29 that Python is ready for explicit UI session close
                stage.run_cli("cmd", "run", "--", "echo", "P12_READY_TO_CLOSE", extra_env=edit_env)
                closed_ui = stage.wait_event("qa_p12_s4_closed_ui", seconds=60, on_tick=service_resizes)
                shell_pid = closed_ui["shellPid"]
                wait_for(lambda: not pid_alive(shell_pid) and not pid_alive(bg_pid), 10, "0 orphan processes after close")
                stage.check(
                    "s4_close_session_leaves_zero_orphans",
                    bg_res["status"] == "completed"
                    and bg_alive_before is True
                    and not pid_alive(shell_pid)
                    and not pid_alive(bg_pid)
                    and closed_ui["sawEditOkInScrollback"] is True
                    and closed_ui["sawExit7InScrollback"] is True
                    and closed_ui["sawFullOkInPty"] is True
                    and closed_ui["sawReadyToCloseInPty"] is True,
                    dict(shellPid=shell_pid, bgPid=bg_pid, ui=closed_ui),
                )

                # --- Scenario 5: Main Window & Bot Chat Header Sidecar Toggle at 900/1280/1440px ---
                done = stage.wait_event("qa_p12_done", seconds=90, on_tick=service_resizes)
                toggles = done["toggleChecks"]
                toggle_ok = (
                    len(toggles) == 6
                    and all(
                        t["count"] == 1
                        and t["closedLabel"] == "사이드카 열기"
                        and t["closedPressed"] == "false"
                        and t["closedEmojiCount"] == 0
                        and "lucide-panel-right" in t["closedSvg"]
                        and "\\" in t["closedTitle"]
                        and t["openLabel"] == "사이드카 닫기"
                        and t["openPressed"] == "true"
                        and "lucide-panel-right-close" in t["openSvg"]
                        and t["reopenedClosedPressed"] == "false"
                        and all(v == 0 for k, v in t["closedOverflow"].items() if k not in ("label", "innerWidth"))
                        and all(v == 0 for k, v in t["openOverflow"].items() if k not in ("label", "innerWidth"))
                        for t in toggles
                    )
                )
                stage.check("s5_header_sidecar_toggle_main_and_bot_all_widths_zero_overflow", toggle_ok, toggles)

                # Graceful shutdown
                app.stdin.write(b"detach\n")
                app.stdin.flush()
                rc = app.wait(20)
                stage.check("app_graceful_exit", rc == 0 and not (stage.profile.run / "app.pid").exists(), dict(rc=rc))

                # Check runtime.log for unexpected warn/error events (allow intentional negative tests & transient WKWebView nil-URL during initial load)
                problems = [
                    e for e in stage.all_events()
                    if e["level"] in ("warn", "error")
                    and not (
                        e["event"] == "reveal_blocked"
                        or e["event"] == "browser_url_unavailable"
                        or (e["event"] == "agent_finished" and e["data"].get("status") == "failed")
                    )
                ]
                stage.check("no_unexpected_runtime_warnings_or_errors", len(problems) == 0, problems[:5])
        except Exception as exc:
            print(f"=== Scene 29 EXCEPTION: {exc!r} ===", file=sys.stderr, flush=True)
            print("=== runtime.log tail ===", file=sys.stderr, flush=True)
            for ev in stage.all_events()[-25:]:
                print(json.dumps(ev, ensure_ascii=False), file=sys.stderr, flush=True)
            if log_path.is_file():
                txt = log_path.read_text(errors="replace")
                if txt.strip():
                    print("=== app-scene29.log ===", file=sys.stderr, flush=True)
                    print(txt[-2000:], file=sys.stderr, flush=True)
            raise
        finally:
            killed = False
            if app and app.poll() is None:
                app.kill()
                app.wait()
                killed = True
            if killed:
                for sock in stage.profile.run.glob("cmd.*"):
                    sock.unlink(missing_ok=True)
            stage.stop_daemon()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bin", type=Path, default=None, help="Directory containing OrcaLite and orca-lite binaries")
    parser.add_argument("--app", type=Path, default=None, help="Path to signed OrcaLite.app bundle (resolves to <app>/Contents/MacOS)")
    args = parser.parse_args()

    if args.app is not None:
        app_bin = (args.app / "Contents" / "MacOS").resolve()
    elif args.bin is not None:
        app_bin = args.bin.resolve()
    else:
        app_bin = DEFAULT_BIN

    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
        stage = Stage(Path(folder), app_bin)
        run_phase12(stage)
        passed = sum(1 for r in stage.report if r["ok"])
        total = len(stage.report)
        failed = [r for r in stage.report if not r["ok"]]
        print(json.dumps(dict(scene=29, passed=passed, total=total, failed=failed, checks=stage.report), indent=2, ensure_ascii=False))
        if failed:
            raise SystemExit(f"Scene 29 FAILED: {len(failed)}/{total} checks failed")


if __name__ == "__main__":
    main()
