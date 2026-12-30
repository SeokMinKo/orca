"""Hidden macOS release Wave A E2E probe (Scene 24).

Exercises ALL 4 Goal Brief §3-2 live scenarios against the real built macOS release bundle:
  1. [Track A1-1] Multi-step loopback webapp -> live recording (password auto-masked to vault://<id>,
     0B plaintext) -> deterministic ($0 LLM) replay -> final screen value extraction (outputs JSON).
  2. [Track A1-2] Mutated DOM -> Hybrid self-healing with stand-in Agent CLI (asserting untrusted_web_content
     snapshot) + Loop-Guard retry cap (`loop_guard_exceeded`) + 2FA/CAPTCHA `takeover_required`
     + unauthorized cross-origin redirect `blocked`.
  3. [Track A1-3] Settings Action List UI (search, rename sync, edit, step viewer, test run preview,
     JSON Export/Import roundtrip & tamper rejection) + `@브라우저스킬` chat execution (`untrusted_web_content`
     handoff to stand-in Agent) + `orca-lite browser run <renamed> --json` CLI stdout pure JSON +
     UTF-8 & UTF-16LE/BE 0B Vault secret scan across the entire disposable profile.
  4. [Track A2-4] Automation Easy Visual Schedule Builder <-> Advanced Cron bidirectional sync,
     live natural-language summary `(로컬 시간)`, next 3 local execution times matching Rust `Cron`,
     impossible Cron (`0 0 30 2 *`) UI & backend rejection, persistence & list card display.
"""
import argparse
import contextlib
from datetime import datetime
import json
from pathlib import Path
import runpy
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
from threading import Thread
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from qa_profile import BIN, Profile, probe

phase10a = runpy.run_path(str(Path(__file__).with_name("qa-browser-phase10a.py")))
wait_for = probe["wait_for"]
USER = "fixture@example.com"
AGENTS = ("claude", "codex", "agy", "gemini", "opencode")
WEEKDAY_KO = ("일", "월", "화", "수", "목", "금", "토")

STAND_IN_AGENT = r'''#!%(python)s
import json, re, sys
from pathlib import Path

name, args = Path(sys.argv[0]).name, sys.argv[1:]
if "--version" in args:
    sys.exit(print("0.0.0 stand-in"))

stdin = sys.stdin.read()
log_path = Path(sys.argv[0]).parent / "calls.jsonl"
prior = [json.loads(line) for line in log_path.read_text().splitlines()] if log_path.exists() else []
with log_path.open("a") as log:
    log.write(json.dumps(dict(agent=name, args=args, stdin=stdin)) + "\n")

if (
    "You are repairing one failed browser automation step." in stdin
    or "You are an autonomous browser recovery controller" in stdin
):
    # Verify untrusted_web_content envelope is present and locate the mutated V2 button ref.
    has_envelope = '"untrusted_web_content"' in stdin and '"untrusted":true' in stdin.replace(" ", "")
    ref = None
    if has_envelope:
        idx = stdin.find('{"untrusted_web_content"')
        if idx >= 0:
            try:
                snap, _ = json.JSONDecoder().raw_decode(stdin, idx)
                for el in snap.get("untrusted_web_content", {}).get("content", {}).get("elements", []):
                    if "Proceed V2" in str(el.get("text", "")):
                        ref = el.get("ref")
                        break
            except Exception:
                pass
        if not ref:
            m = re.search(r'"ref"\s*:\s*"(@e\d+)"[^}]*?"text"\s*:\s*"Proceed V2"', stdin)
            if not m:
                m = re.search(r'"text"\s*:\s*"Proceed V2"[^}]*?"ref"\s*:\s*"(@e\d+)"', stdin)
            if m:
                ref = m.group(1)
    if has_envelope and ref:
        answer = json.dumps({"ref": ref})
    else:
        heal_count = sum(
            1
            for row in prior
            if "You are repairing one failed browser automation step." in row["stdin"]
            or "You are an autonomous browser recovery controller" in row["stdin"]
        )
        answer = json.dumps({"selector": f"#decoy-fail-{heal_count + 1}"})
elif "scenario=chat_browser_skill" in stdin:
    wrapped_ok = (
        '"browser_action"' in stdin
        and '"untrusted_web_content"' in stdin
        and '"untrusted":true' in stdin.replace(" ", "")
        and "142.50" in stdin
    )
    answer = "answered_browser_skill " + ("wrapped_ok" if wrapped_ok else "missing_wrap")
else:
    answer = "answered generic"

def say(**event):
    print(json.dumps(event), flush=True)

if name == "claude":
    say(type="system", subtype="init", session_id="claude-wave-a")
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text=answer)))
    say(type="result", is_error=False, result=answer, session_id="claude-wave-a")
elif name == "codex":
    say(type="thread.started", thread_id="codex-wave-a")
    say(type="item.completed", item=dict(type="agent_message", text=answer))
else:
    print(answer)
'''


def format_korean_local(ms):
    dt = datetime.fromtimestamp(ms / 1000.0)
    w = WEEKDAY_KO[(dt.weekday() + 1) % 7]
    period = "오전" if dt.hour < 12 else "오후"
    h12 = 12 if dt.hour % 12 == 0 else dt.hour % 12
    return f"{dt.year:04d}.{dt.month:02d}.{dt.day:02d} ({w}) {period} {h12}:{dt.minute:02d}"


@contextlib.contextmanager
def site_wave_a(marker, posts, other_origin=None):
    login_form = (
        '<form action="/session" method="post">'
        '<label for="email">Email</label><input id="email" type="email" name="email" required>'
        '<label for="pw">Password</label><input id="pw" type="password" name="password" required>'
        '<button id="login-btn" type="submit">Sign in</button></form>'
    )
    dashboard = (
        '<h1>Dashboard</h1>'
        '<form action="/results" method="get">'
        '<label for="q">Report Query</label>'
        '<input id="q" name="query" data-testid="report-query">'
        '<button id="run-report" data-testid="run-report" aria-label="Generate Report" type="submit">Generate Report</button>'
        '</form>'
    )

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path
            if path == "/evil-redirect" and other_origin:
                self.send_response(302)
                self.send_header("Location", other_origin + "/phish")
                self.end_headers()
                return
            if path == "/results":
                q = parse_qs(parsed.query).get("query", [""])[0]
                body = (
                    f'<h1 id="summary-total" data-testid="summary-total">Total: $142.50</h1>'
                    f'<p id="query-echo">Query: {q}</p>'
                    '<table id="orders-table" data-testid="orders-table">'
                    '<thead><tr><th>Item</th><th>Amount</th></tr></thead>'
                    '<tbody><tr><td>Alpha</td><td>100.00</td></tr><tr><td>Beta</td><td>42.50</td></tr></tbody>'
                    '</table>'
                )
                title = "QA Results"
            else:
                pages = {
                    "/login": ("QA Login", login_form),
                    "/dashboard": ("QA Dashboard", dashboard),
                    "/mutated": (
                        "QA Mutated",
                        '<h1>Updated Layout</h1><a id="v2-completely-new-action" href="/results?query=healed" role="button">Proceed V2</a>',
                    ),
                    "/broken": (
                        "QA Broken",
                        '<h1>Broken Page</h1><button id="decoy-a" disabled>Disabled A</button>',
                    ),
                    "/otp": ("QA OTP", login_form + '<input autocomplete="one-time-code" name="otp" required>'),
                    "/captcha": ("QA CAPTCHA", login_form + '<div class="cf-turnstile" data-sitekey="fixture">Verify you are human</div>'),
                    "/stage2": ("QA Stage2", "<p>Stage 2 handoff</p>"),
                    "/stage3": ("QA Stage3", "<p>Stage 3 UI checks</p>"),
                    "/phish": ("External Phish", "<p>Unauthorized external origin</p>"),
                }
                title, body = pages.get(path, ("QA Fixture", "<p>Local fixture</p>"))
            data = f'<!doctype html><meta charset="utf-8"><title>{title}</title>{body}'.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode()
            body = parse_qs(raw)
            valid = self.path == "/session" and body == {"email": [USER], "password": [marker]}
            posts.append(valid)
            self.send_response(303 if valid else 403)
            if valid:
                self.send_header("Location", "/dashboard")
            self.end_headers()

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

        self.vault_secret = "OrcaWaveASecret_" + secrets.token_hex(20)
        self.needles = [self.vault_secret.encode(enc) for enc in ("utf-8", "utf-16le", "utf-16be")]
        self.scans = {"files": 0, "responses": 0}
        self.report = []
        self.tracked = set()
        self.daemon_pid = None

        repo = profile.repo
        repo.mkdir()
        (repo / "README.md").write_text("# Wave A QA\n")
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

    def run_cli(self, *args, stdin_bytes=None, env_extra=None, allow_fail=False, timeout=45):
        env = self.profile.env.copy()
        if env_extra:
            env.update(env_extra)
        proc = subprocess.run([BIN / "orca-lite", *map(str, args)], cwd=self.profile.repo, env=env,
                              input=stdin_bytes, capture_output=True, timeout=timeout)
        self.audit_bytes(proc.stdout)
        self.audit_bytes(proc.stderr)
        data = json.loads(proc.stdout.decode())
        if allow_fail:
            return proc.returncode, data
        if proc.returncode != 0 or not data.get("ok"):
            raise RuntimeError(f"CLI {args} failed: {proc.stdout.decode()[:400]} {proc.stderr.decode()[:200]}")
        return data["result"]

    def bcli(self, *args, **kwargs):
        return self.run_cli("browser", *args, "--json", **kwargs)

    def calls(self):
        path = self.agents / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def events(self, name):
        return [row["data"] for row in probe["read_log"](self.profile.data) if row["event"] == name]

    def wait_event(self, name, seconds=90):
        def look():
            for row in probe["read_log"](self.profile.data):
                if row["event"] == "qa_missing":
                    raise RuntimeError("Scene 24 failed: " + row["data"]["error"])
            found = self.events(name)
            return found[-1] if found else None
        return wait_for(look, seconds, f"event {name}")

    def wait_loaded(self, url_prefix, title_expected):
        def ready():
            res = self.bcli("status")
            content = res.get("untrusted_web_content", {}).get("content") or res
            return (
                content.get("open")
                and str(content.get("url", "")).startswith(url_prefix)
                and content.get("title") == title_expected
                and not content.get("loading")
            )
        wait_for(ready, 20, f"page {title_expected}")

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


def run_wave_a(stage):
    posts = []
    stage.run_cli("bot", "create", "--name", "qa-bot", "--workspace", stage.profile.repo, "--agent", "claude", "--json")
    stage.start_daemon()
    stage.profile.settings("workspaces", "chat", agentId="claude", sidecarWidth=480)

    before_procs = set(probe["all_processes"]()) - stage.tracked
    app_output = stage.profile.root / "app-output.log"
    app = None
    vault_id = None
    opened_browser = False

    with site_wave_a(stage.vault_secret, posts) as origin_b, site_wave_a(stage.vault_secret, posts, origin_b) as origin_a:
        try:
            # Add Vault credential via stdin only
            entry = stage.bcli(
                "vault", "add",
                "--name", "WaveA Login",
                "--username", USER,
                "--origin", origin_a,
                "--password-stdin",
                stdin_bytes=stage.vault_secret.encode(),
            )
            vault_id = entry["id"]
            phase10a["keychain"](stage.profile, vault_id, True)
            stage.check("vault credential stored in disposable keychain", bool(vault_id), vault_id)

            with app_output.open("wb") as stream:
                app = stage.profile.app(24, output=stream)
            stage.tracked.add(app.pid)
            stage.wait_event("qa_wave_a_ready", seconds=30)

            # --- [Track A1-1] Live Recording -> Deterministic ($0 LLM) Replay -> Value Extraction ---
            stage.bcli("open", origin_a + "/login")
            opened_browser = True
            stage.wait_loaded(origin_a + "/login", "QA Login")

            rec_state = stage.bcli("record", "start", "--url", origin_a + "/login")
            stage.check("live recorder started", rec_state["status"] == "recording")
            stage.wait_loaded(origin_a + "/login", "QA Login")

            # Typing into password field while recording MUST mask to vault://<id> with 0B plaintext!
            stage.bcli("type", "#pw", "--value-stdin", "--clear", stdin_bytes=stage.vault_secret.encode())
            mid_state = stage.bcli("record", "status")
            has_vault_step = any(
                s.get("kind") == "vault_login" and s.get("vaultRef") == f"vault://{vault_id}"
                for s in mid_state.get("steps", [])
            )
            stage.check(
                "password typing auto-masked to vault:// reference (0B plaintext)",
                has_vault_step and stage.vault_secret not in json.dumps(mid_state),
                [s.get("kind") for s in mid_state.get("steps", [])],
            )

            # Blind Auto-Fill login -> navigates to /dashboard
            fill_res = stage.bcli("fill-login", "--vault-ref", f"vault://{vault_id}", "--expected-origin", origin_a)
            stage.check("blind vault login submitted", fill_res.get("status") == "submitted", fill_res)
            stage.wait_loaded(origin_a + "/dashboard", "QA Dashboard")

            # Record form input + button click -> navigates to /results
            stage.bcli("type", "#q", "Q4-sales", "--clear")
            stage.bcli("click", "#run-report")
            stage.wait_loaded(origin_a + "/results", "QA Results")

            # Add two extract steps (regex total + table rows)
            stage.bcli("record", "extract", json.dumps({
                "kind": "extract", "key": "total",
                "anchor": {"css": "#summary-total", "testId": "summary-total"},
                "mode": "regex", "regex": r"Total:\s*\$([0-9.]+)"
            }))
            stage.bcli("record", "extract", json.dumps({
                "kind": "extract", "key": "orders",
                "anchor": {"css": "#orders-table", "testId": "orders-table"},
                "mode": "table"
            }))

            stopped = stage.bcli(
                "record", "stop",
                "--name", "wave-a-report",
                "--title", "WaveA 리포트",
                "--description", "Login and extract summary",
                "--mode", "deterministic",
            )
            saved_action = stopped["action"]
            stage.check(
                "recording saved as action and registered as @browser_action skill",
                saved_action["name"] == "wave-a-report" and len(saved_action["steps"]) >= 5,
                dict(id=saved_action["id"], steps=len(saved_action["steps"])),
            )

            actions_file = stage.profile.data / "browser-actions.json"
            skills_file = stage.profile.data / "user-skills.json"
            stage.check(
                "browser-actions.json and user-skills.json are 0600 private",
                stat.S_IMODE(actions_file.stat().st_mode) == 0o600 and stat.S_IMODE(skills_file.stat().st_mode) == 0o600,
            )

            # Deterministic ($0 LLM) replay
            calls_before = len(stage.calls())
            det = stage.bcli("run", "wave-a-report", "--mode", "deterministic")
            calls_after = len(stage.calls())
            stage.check(
                "Track A1-1: deterministic ($0 LLM) replay completes and extracts outputs JSON",
                det["status"] == "completed"
                and det["mode"] == "deterministic"
                and det["healedSteps"] == 0
                and calls_after == calls_before
                and det["outputs"].get("total") == "142.50"
                and len(det["outputs"].get("orders", {}).get("rows", [])) == 2
                and det["untrusted_web_content"]["untrusted"] is True,
                dict(status=det["status"], outputs=det["outputs"], llmCalls=calls_after - calls_before),
            )

            # --- [Track A1-2] Hybrid Self-Healing + Loop Guard + 2FA/CAPTCHA Takeover + Cross-Origin Block ---
            stage.bcli("navigate", origin_a + "/stage2")
            stage.wait_loaded(origin_a + "/stage2", "QA Stage2")
            stage.wait_event("qa_wave_a_stage2_ready", seconds=30)

            healed = stage.bcli("run", "wave-a-heal", "--mode", "hybrid", "--agent", "claude")
            heal_calls = [
                c
                for c in stage.calls()
                if "You are repairing one failed browser automation step." in c["stdin"]
                or "You are an autonomous browser recovery controller" in c["stdin"]
            ]
            stage.check(
                "Track A1-2: hybrid self-healing recovers mutated selector via untrusted_web_content snapshot",
                healed["status"] == "completed"
                and healed["healedSteps"] == 1
                and healed["outputs"].get("total") == "142.50"
                and len(heal_calls) >= 1
                and '"untrusted_web_content"' in heal_calls[-1]["stdin"],
                dict(status=healed["status"], healedSteps=healed["healedSteps"], outputs=healed["outputs"]),
            )

            before_loop_calls = len(stage.calls())
            looped = stage.bcli("run", "wave-a-loop", "--mode", "hybrid", "--agent", "claude")
            loop_llm_calls = len(stage.calls()) - before_loop_calls
            stage.bcli("actions", "cancel")
            stage.check(
                "Track A1-2: loop guard stops persistently broken page at retry cap",
                looped["status"] == "takeover_required"
                and looped.get("reason") == "loop_guard_exceeded"
                and 1 <= loop_llm_calls <= 2,
                dict(status=looped["status"], reason=looped.get("reason"), llmCalls=loop_llm_calls),
            )

            otp_res = stage.bcli("run", "wave-a-otp", "--mode", "hybrid")
            stage.bcli("actions", "cancel")
            captcha_res = stage.bcli("run", "wave-a-captcha", "--mode", "hybrid")
            stage.bcli("actions", "cancel")
            redirect_res = stage.bcli("run", "wave-a-redirect", "--mode", "hybrid")
            stage.check(
                "Track A1-2: 2FA/CAPTCHA pause as takeover_required and cross-origin redirect blocks",
                otp_res["status"] == "takeover_required"
                and otp_res.get("reason") == "two_factor_detected"
                and captcha_res["status"] == "takeover_required"
                and captcha_res.get("reason") == "captcha_detected"
                and redirect_res["status"] == "blocked"
                and redirect_res.get("reason") == "cross_origin_redirect",
                dict(
                    otp=(otp_res["status"], otp_res.get("reason")),
                    captcha=(captcha_res["status"], captcha_res.get("reason")),
                    redirect=(redirect_res["status"], redirect_res.get("reason")),
                ),
            )

            # --- [Track A1-3 & Track A2-4] Scene 24 UI Verification ---
            stage.bcli("navigate", origin_a + "/stage3")
            stage.wait_loaded(origin_a + "/stage3", "QA Stage3")
            ui = stage.wait_event("qa_wave_a_complete", seconds=150)

            stage.check(
                "Track A1-3: Settings Action List rename preserves immutable id & syncs @skill",
                ui["renameBeforeId"] == ui["renameAfterId"] and bool(ui["skillId"]),
                dict(id=ui["renameAfterId"], skillId=ui["skillId"]),
            )
            stage.check(
                "Track A1-3: Settings Action List test run preview, JSON export (vault:// only) and tamper rejection",
                "142.50" in ui["previewJson"]
                and f"vault://{vault_id}" in ui["exportedJson"]
                and stage.vault_secret not in ui["exportedJson"]
                and bool(ui["tamperRejected"]),
                dict(tamperRejected=ui["tamperRejected"][:120]),
            )

            chat_calls = [c for c in stage.calls() if "scenario=chat_browser_skill" in c["stdin"]]
            stage.check(
                "Track A1-3: @renamed-skill chat run passes untrusted_web_content outputs to Agent",
                len(chat_calls) == 1
                and '"browser_action"' in chat_calls[0]["stdin"]
                and '"untrusted_web_content"' in chat_calls[0]["stdin"]
                and "142.50" in chat_calls[0]["stdin"],
            )

            # CLI pipeline stdout pure JSON + agent-env envelope enforcement
            cli_user = stage.bcli("run", "daily-sales-report")
            cli_agent = stage.bcli(
                "run", "daily-sales-report",
                env_extra={"ORCA_LITE_AGENT": "1", "ORCA_LITE_ACCESS_MODE": "edit"},
            )
            stage.check(
                "Track A1-3: orca-lite browser run --json outputs pure JSON and strips top-level outputs for agents",
                cli_user["status"] == "completed"
                and cli_user["outputs"].get("total") == "142.50"
                and cli_agent["status"] == "completed"
                and "outputs" not in cli_agent
                and cli_agent["untrusted_web_content"]["outputs"].get("total") == "142.50",
            )

            # Track A2-4: Backend impossible Cron rejection + persisted schedule Rust/UI parity
            rc_bad, bad_resp = stage.run_cli(
                "automations", "create",
                "--name", "ImpossibleCron",
                "--bot", "qa-bot",
                "--prompt", "Never",
                "--cron", "0 0 30 2 *",
                "--json",
                allow_fail=True,
            )
            automations = stage.run_cli("automations", "list", "--json")
            saved_sched = next((a for a in automations if a.get("name") == "WaveA 평일 리포트"), None)
            rust_first = format_korean_local(saved_sched["nextRunAt"]) if saved_sched and saved_sched.get("nextRunAt") else None
            stage.check(
                "Track A2-4: Visual Builder <-> Advanced Cron sync, impossible Cron blocked (UI + backend), Rust/UI next-run parity",
                ui["advancedValue"] == "30 9 31 * *"
                and "불가능한 스케줄" in ui["impossibleError"]
                and ui["weekdayPressed"] is True
                and rc_bad != 0
                and bad_resp.get("ok") is False
                and saved_sched is not None
                and saved_sched.get("cron") == "0 9 * * 1-5"
                and rust_first == ui["schedulePreviewRuns"][0],
                dict(rustFirst=rust_first, uiPreview=ui["schedulePreviewRuns"], backendRejected=rc_bad != 0),
            )

            # Cleanup Vault + Browser + Idle sockets + Clean App Exit
            stage.bcli("vault", "remove", vault_id)
            phase10a["keychain"](stage.profile, vault_id, False)
            vault_id = None
            stage.bcli("close")
            opened_browser = False

            def idle():
                if app.poll() is not None:
                    raise RuntimeError("App exited unexpectedly")
                owned = probe["owned_processes"](probe["all_processes"](), before_procs, app.pid, stage.daemon_pid or app.pid)
                stage.tracked.update(owned)
                return probe["network_sockets"](owned) == 0

            wait_for(idle, 10, "zero idle sockets")
            stage.check("zero idle sockets and clean browser endpoint teardown",
                        not any((stage.profile.run / f).exists() for f in ("browser.sock", "browser.token", "browser-request.json")))

            app.stdin.write(b"detach\n")
            app.stdin.flush()
            stage.check("app exits cleanly on detach", app.wait(timeout=15) == 0 and not (stage.profile.run / "app.pid").exists())
        finally:
            if vault_id:
                with contextlib.suppress(Exception):
                    stage.bcli("vault", "remove", vault_id)
            if opened_browser and (stage.profile.run / "browser.token").exists():
                with contextlib.suppress(Exception):
                    stage.bcli("close")
            if app and app.poll() is None:
                app.kill()
                app.wait()
            stage.stop_daemon()

    # Final UTF-8 / UTF-16LE / UTF-16BE secret byte scan across ENTIRE temp profile!
    leaks = stage.scan_all_files_for_secrets()
    with contextlib.closing(sqlite3.connect(stage.profile.db)) as db:
        db_text = "".join(str(r) for r in db.execute("SELECT content FROM messages")).encode()
    db_clean = all(needle not in db_text for needle in stage.needles)
    stage.check(
        "UTF-8 & UTF-16LE/BE secret scan across profile, DB, logs, exports, CLI and Agent calls = 0B",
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
            run_wave_a(stage)
        except (Exception, SystemExit) as error:
            failure = f"{type(error).__name__}: {error}"
        try:
            stage.stop_daemon()
        except (Exception, SystemExit) as error:
            failure = "; ".join(filter(None, [failure, f"cleanup: {error}"]))
        failed = [row["check"] for row in stage.report if not row["ok"]]
        report = dict(
            app=str(BIN),
            scene=24,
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
