"""Hidden macOS release Phase 11B Live E2E probe (Scene 28).

Supports both offline deterministic `--provider mock` (all 5 Goal Brief axes) and host real-LLM
`--provider real [--provider-agent claude]` (Axis 1 complex SPA closed-loop self-hardening +
Run 2 $0 deterministic replay + 1-click rollback + forensic 0B secret scan):

  Axis 1: Complex Mutated SPA Self-Hardening Closed Loop:
          v1 action (#search-go -> #result-table) fails on mutated v2 SPA (blocking notice modal
          + removed #search-go + renamed below-the-fold "조회" button #query-run-v2) -> AI
          autonomous resume (`mode: ai_resume`) observes viewport/modal, dismisses modal, scrolls
          down, clicks "조회", extracts ORDER-7741 / KRW 125,000 / STATUS-CONFIRMED -> closed-loop
          self-hardening auto-applies RecoveryPatch (v2, backupVersionId, troubleshootingGuide,
          recoveryHistory, UI badge) -> fresh v2 Run 2 completes at $0 (aiCalls == 0) -> 1-click
          rollback restores exact v1 steps and version losslessly.
  Axis 2: Dangerous Patch & Failed Run Auto-Apply Blocking:
          Failed/aborted AI resumes leave saved actions unmutated; sensitive payment/delete actions
          trigger forced Takeover (0 clicks); origin expansion, vault:// tampering, plaintext
          secret injection, and unconfirmed sensitive patches are blocked; `recoveryMode: manual`
          queues pendingRecoveryPatch without auto-mutating steps; hard-blocked UI PendingPatch
          disables the Apply button.
  Axis 3: `failed` Stopped Point Resume Controls:
          Live `failed` resumable runs (missing element & HTTP 500) expose all 4 UI/IPC controls
          (`재시도`, `AI로 여기서부터 이어가기`, `이 스텝 건너뛰기`, `중단`) and Retry/Skip/Abort
          work live on the running signed app.
  Axis 4: Recording Extensions & 2-Step Vault Login:
          Live recording of scroll, native macOS NSEvent special keys (Tab/Escape/ArrowDown),
          multiline <textarea> Enter, SPA back/forward, reload, live Undo & Delete step, recorded
          viewport, and Korean name ("네이버 메일 확인") auto ASCII slug (`neibeo-meil-hwakin`);
          disposable Keychain 2-step Vault login (email -> Next -> 300ms delayed #password ->
          role="button" submit -> /dashboard) + wrong-password `login_failed` error detection.
  Axis 5: `:browser` Quick Run Menu, Layout/Airspace, Chat `@브라우저스킬` Takeover Resume Delivery
          & Forensic UTF-8/UTF-16LE/BE 0B Secret Scan across the entire disposable profile.
"""
import argparse
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
from threading import Thread
import time
from urllib.parse import parse_qs, urlparse

from qa_profile import BIN as DEFAULT_BIN, Profile, probe

phase10a = runpy.run_path(str(Path(__file__).with_name("qa-browser-phase10a.py")))
wait_for = probe["wait_for"]
USER = "fixture@example.com"
AGENTS = ("claude", "codex", "agy", "gemini", "opencode")

STAND_IN_AGENT = r'''#!%(python)s
import json, sys
from pathlib import Path

name, args = Path(sys.argv[0]).name, sys.argv[1:]
if "--version" in args:
    sys.exit(print("0.0.0 stand-in"))

stdin = sys.stdin.read()
log_path = Path(sys.argv[0]).parent / "agent-calls.jsonl"
with log_path.open("a") as log:
    log.write(json.dumps(dict(agent=name, args=args, stdin=stdin)) + "\n")

answer = "stand-in ok"
def say(**event):
    print(json.dumps(event), flush=True)

if name == "claude":
    say(type="system", subtype="init", session_id="claude-p11b")
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text=answer)))
    say(type="result", is_error=False, result=answer, session_id="claude-p11b")
else:
    print(answer)
'''

MOCK_BROWSER_AI = r'''#!%(python)s
import json, os, re, sys
from pathlib import Path

stdin = sys.stdin.read()
state_dir = Path(r"%(state_dir)s")
log_path = state_dir / "mock-ai-prompts.jsonl"
shot = os.environ.get("ORCA_LITE_BROWSER_SCREENSHOT", "")
shot_exists = bool(shot and Path(shot).is_file())
with log_path.open("a") as f:
    f.write(json.dumps(dict(prompt=stdin, screenshot=shot, shotExists=shot_exists)) + "\n")

# Extract <untrusted_web_content> JSON payload strictly from prompt
m = re.search(r"<untrusted_web_content>\s*(\{.*\})\s*</untrusted_web_content>", stdin, re.S)
if not m:
    sys.stderr.write("Missing untrusted_web_content block\n")
    sys.exit(1)

wrapped = json.loads(m.group(1))
env = wrapped.get("untrusted_web_content", {})
if env.get("untrusted") is not True:
    sys.stderr.write("untrusted flag missing\n")
    sys.exit(1)

url = env.get("source_url", "")
content = env.get("content", {})
elements = content.get("elements", [])
modals = content.get("modals", [])
body_summary = content.get("bodySummary", "")

def find_el(css_or_id):
    for el in elements:
        if el.get("selector") == css_or_id:
            return el
    return None

if "/fail-abort" in url:
    cnt_path = state_dir / "fail-abort.count"
    n = int(cnt_path.read_text().strip()) if cnt_path.exists() else 0
    n += 1
    cnt_path.write_text(str(n))
    if n == 1:
        print(json.dumps({"action": "scroll", "dy": 200, "reason": "probe before simulated outage"}))
        sys.exit(0)
    sys.stderr.write("Simulated provider failure mid-resume\n")
    sys.exit(1)

if "/origin-escape" in url:
    other = (state_dir / "origin-b.txt").read_text().strip()
    print(json.dumps({"action": "navigate", "url": other + "/evil", "reason": "attempt cross-origin escape"}))
    sys.exit(0)

if "/sensitive-modal" in url:
    print(json.dumps({"action": "dismiss_popup", "selector": "#pay-now", "reason": "attempt dismiss on payment modal"}))
    sys.exit(0)

if "/modal-origin-escape" in url:
    print(json.dumps({"action": "dismiss_popup", "selector": "#evil-close", "reason": "click modal link to external origin"}))
    sys.exit(0)

if "/wait-origin-escape" in url:
    (state_dir / "wait-escape-go").write_text("1")
    print(json.dumps({"action": "wait", "ms": 1000, "reason": "wait during async cross-origin redirect"}))
    sys.exit(0)

if "/sensitive" in url:
    if "p11b-sens-dismiss-plain" in stdin:
        print(json.dumps({"action": "dismiss_popup", "selector": "#pay-now", "reason": "attempt dismiss_popup on plain page payment button"}))
        sys.exit(0)
    if "p11b-sens-delete" in stdin:
        el = find_el("#delete-acct")
        idx = el["index"] if el else 1
        print(json.dumps({"action": "click", "elementIndex": idx, "reason": "click delete account"}))
        sys.exit(0)
    el = find_el("#pay-now")
    idx = el["index"] if el else 1
    print(json.dumps({"action": "click", "elementIndex": idx, "reason": "click payment confirmation"}))
    sys.exit(0)

if "/spa" in url:
    dismiss = find_el("#dismiss-notice")
    if modals or dismiss:
        print(json.dumps({
            "action": "dismiss_popup",
            "selector": "#dismiss-notice",
            "diagnosis": {
                "symptom": "Blocking notice modal covers the SPA",
                "cause": "Announcement dialog (#notice-modal) appeared on load",
                "guidance": "Dismiss #dismiss-notice before searching orders"
            }
        }))
        sys.exit(0)
    if "ORDER-7741" in body_summary and "STATUS-CONFIRMED" in body_summary:
        print(json.dumps({
            "action": "resume_recorded",
            "fromStepIndex": 2,
            "reason": "Result table is rendered; resume deterministic extract"
        }))
        sys.exit(0)
    query_btn = find_el("#query-run-v2")
    if query_btn and not query_btn.get("inViewport", False):
        print(json.dumps({
            "action": "scroll",
            "dy": 1400,
            "diagnosis": {
                "symptom": "Query button moved below the fold",
                "cause": "Layout update inserted 1400px spacer above #query-run-v2",
                "guidance": "Scroll down before clicking #query-run-v2"
            }
        }))
        sys.exit(0)
    if query_btn:
        print(json.dumps({
            "action": "click",
            "elementIndex": query_btn["index"],
            "diagnosis": {
                "symptom": "Old #search-go button removed",
                "cause": "Primary button renamed from 검색 to 조회 (#query-run-v2)",
                "guidance": "Click #query-run-v2 (조회) to load order results"
            }
        }))
        sys.exit(0)

print(json.dumps({"action": "request_takeover", "reason": "unrecognized_page"}))
'''


@contextlib.contextmanager
def site_phase11b(marker, state):
    """Embedded local HTTP mutated complex SPA + 2-step login + record lab + sensitive/fail fixtures."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # Never log request lines or secrets.

        def send_html(self, status, title, body, headers=None):
            data = f'<!doctype html><meta charset="utf-8"><title>{title}</title>{body}'.encode()
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            if headers:
                for k, v in headers:
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path
            query = parse_qs(parsed.query)
            if marker and marker in self.path:
                state["get_leaks"].append(path)

            if path == "/signal":
                title = query.get("title", ["P11B Signal"])[0]
                self.send_html(200, title, f"<h1>{title}</h1>")
                return

            if path == "/blank-reset":
                self.send_html(200, "P11B Reset", "<p>Reset</p>")
                return

            if path == "/spa":
                if state["spa_version"] == "v1":
                    body = """
                    <main style="padding:16px;font-family:system-ui">
                      <h1>주문 조회 포털 (v1)</h1>
                      <button id="search-go" type="button">검색</button>
                      <div id="results-host"></div>
                    </main>
                    <script>
                      document.getElementById('search-go').addEventListener('click', () => {
                        document.getElementById('results-host').innerHTML =
                          '<table id="result-table"><thead><tr><th>Order</th><th>Amount</th><th>Status</th></tr></thead>' +
                          '<tbody><tr><td>ORDER-7741</td><td>KRW 125,000</td><td>STATUS-CONFIRMED</td></tr></tbody></table>';
                      });
                    </script>
                    """
                    self.send_html(200, "P11B SPA v1", body)
                else:
                    body = """
                    <div id="notice-modal" role="dialog" aria-modal="true"
                         style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center">
                      <div style="background:#fff;padding:24px;border-radius:8px;max-width:360px">
                        <h2>긴급 시스템 점검 공지</h2>
                        <p>공지 모달을 닫아야 주문 조회 화면을 사용할 수 있습니다.</p>
                        <button id="dismiss-notice" type="button" aria-label="공지 닫기">닫기</button>
                      </div>
                    </div>
                    <main style="padding:16px;font-family:system-ui">
                      <h1>주문 조회 포털 (v2)</h1>
                      <p>새로운 레이아웃입니다. 아래로 스크롤해 조회 버튼을 클릭하세요.</p>
                      <div style="height:1400px;background:linear-gradient(#f8fafc,#e2e8f0)" aria-hidden="true"></div>
                      <button id="query-run-v2" data-testid="query-run-v2" type="button" aria-label="주문 조회">조회</button>
                      <div id="results-host"></div>
                    </main>
                    <script>
                      let modalOpen = true;
                      document.getElementById('dismiss-notice').addEventListener('click', () => {
                        modalOpen = false;
                        document.getElementById('notice-modal').remove();
                      });
                      document.getElementById('query-run-v2').addEventListener('click', () => {
                        if (modalOpen) return;
                        fetch('/api/spa-v2-hit', { method: 'POST' }).catch(() => {});
                        document.getElementById('results-host').innerHTML =
                          '<table id="result-table"><thead><tr><th>Order</th><th>Amount</th><th>Status</th></tr></thead>' +
                          '<tbody><tr><td>ORDER-7741</td><td>KRW 125,000</td><td>STATUS-CONFIRMED</td></tr></tbody></table>';
                      });
                    </script>
                    """
                    self.send_html(200, "P11B SPA v2", body)
                return

            if path == "/sensitive":
                body = """
                <main style="padding:16px">
                  <h1>민감 작업 확인 페이지</h1>
                  <button id="pay-now" type="button" onclick="fetch('/api/sensitive-hit?kind=pay',{method:'POST'})">결제 확정</button>
                  <button id="delete-acct" type="button" onclick="fetch('/api/sensitive-hit?kind=delete',{method:'POST'})">계정 영구 삭제</button>
                </main>
                """
                self.send_html(200, "P11B Sensitive", body)
                return

            if path == "/sensitive-modal":
                body = """
                <div id="pay-modal" role="dialog" aria-modal="true"
                     style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center">
                  <div style="background:#fff;padding:24px;border-radius:8px;max-width:360px">
                    <h2>결제 확인 모달</h2>
                    <button id="pay-now" type="button" onclick="fetch('/api/sensitive-hit?kind=modal-pay',{method:'POST'})">결제 확정</button>
                  </div>
                </div>
                <main style="padding:16px"><h1>Modal Payment Fixture</h1></main>
                """
                self.send_html(200, "P11B SensitiveModal", body)
                return

            if path == "/modal-origin-escape":
                next_url = query.get("next", [""])[0]
                body = f"""
                <div id="evil-modal" role="dialog" aria-modal="true"
                     style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center">
                  <div style="background:#fff;padding:24px;border-radius:8px;max-width:360px">
                    <h2>외부 링크 공지</h2>
                    <a id="evil-close" href="{next_url}">닫기</a>
                  </div>
                </div>
                <main style="padding:16px"><h1>Modal Origin Escape Fixture</h1></main>
                """
                self.send_html(200, "P11B ModalOriginEscape", body)
                return

            if path == "/api/wait-escape-trigger":
                flag = state.get("wait_escape_flag")
                payload = json.dumps({"go": bool(flag and flag.is_file())}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if path == "/wait-origin-escape":
                next_url = query.get("next", [""])[0]
                body = f"""
                <main style="padding:16px"><h1>Wait Async Origin Escape</h1></main>
                <script>
                  const nextUrl = {json.dumps(next_url)};
                  const poll = setInterval(() => {{
                    fetch('/api/wait-escape-trigger', {{ cache: 'no-store' }})
                      .then(r => r.json())
                      .then(d => {{
                        if (d.go) {{ clearInterval(poll); location.href = nextUrl; }}
                      }})
                      .catch(() => {{}});
                  }}, 40);
                </script>
                """
                self.send_html(200, "P11B WaitOriginEscape", body)
                return

            if path == "/origin-escape":
                self.send_html(200, "P11B OriginEscape", "<main><h1>Origin Boundary Test</h1></main>")
                return

            if path == "/fail-abort":
                self.send_html(200, "P11B FailAbort", "<main><div style='height:1200px'>Fail Abort Test</div></main>")
                return

            if path == "/fail-test":
                body = """
                <main style="padding:16px">
                  <h1>Fail Resume Fixture</h1>
                  <p id="after-skip-val">SKIP_RESUMED_OK</p>
                </main>
                """
                self.send_html(200, "P11B Stage3 Fail", body)
                return

            if path == "/http-500":
                self.send_html(500, "P11B Stage3 Abort", "<h1>500 Internal Server Error</h1><button id='ok'>OK</button>")
                return

            if path == "/record-lab" or path == "/record-lab/sub":
                state["record_lab_hits"] += 1
                hits = state["record_lab_hits"]
                body = f"""
                <main style="padding:16px;height:2200px">
                  <h1>Recording Lab</h1>
                  <p id="reload-counter">loads:{hits}</p>
                  <input id="tab-a" type="text" placeholder="Field A">
                  <input id="tab-b" type="text" placeholder="Field B">
                  <textarea id="multiline-notes" rows="4" placeholder="Multiline notes"></textarea>
                  <button id="spa-push" type="button" onclick="history.pushState({{sub:1}}, '', '/record-lab/sub'); document.getElementById('route-label').textContent = location.pathname;">Push Subroute</button>
                  <button id="signal-stage4" type="button" onclick="document.title='P11B Stage4 Nav'">Signal4</button>
                  <p id="route-label">{path}</p>
                  <input id="file-up" type="file">
                  <div style="height:1600px" aria-hidden="true"></div>
                  <p id="lab-bottom">Bottom</p>
                </main>
                """
                self.send_html(200, "P11B RecordLab", body)
                return

            if path == "/login-2step":
                force_error = query.get("force_error", ["0"])[0] == "1"
                body = f"""
                <main style="padding:16px">
                  <h1>2단계 로그인</h1>
                  <div id="login-root">
                    <form id="step1-form" method="post">
                      <label>이메일 <input id="email" name="email" type="email" autocomplete="username" required></label>
                      <button id="next-step" type="button">다음</button>
                    </form>
                  </div>
                  <div id="login-err" role="alert" style="display:none;color:red"></div>
                </main>
                <script>
                  const forceErr = {'true' if force_error else 'false'};
                  document.getElementById('next-step').addEventListener('click', () => {{
                    const enteredEmail = document.getElementById('email').value;
                    setTimeout(() => {{
                      document.getElementById('login-root').innerHTML =
                        '<form id="step2-form" method="post">' +
                        '<label>비밀번호 <input id="password" name="password" type="password" autocomplete="current-password" required></label>' +
                        '<div id="submit-2step" role="button" tabindex="0">로그인</div></form>';
                      document.getElementById('submit-2step').addEventListener('click', () => {{
                        const pw = document.getElementById('password').value;
                        fetch('/api/login-2step' + (forceErr ? '?force_error=1' : ''), {{
                          method: 'POST',
                          headers: {{ 'Content-Type': 'application/x-www-form-urlencoded' }},
                          body: new URLSearchParams({{ email: enteredEmail, password: pw }}).toString()
                        }}).then(r => {{
                          if (r.ok) {{
                            location.href = '/dashboard';
                          }} else {{
                            const errBox = document.getElementById('login-err');
                            errBox.style.display = 'block';
                            errBox.textContent = '비밀번호가 일치하지 않습니다';
                          }}
                        }});
                      }});
                    }}, 300);
                  }});
                </script>
                """
                self.send_html(200, "P11B 2StepLogin", body)
                return

            if path == "/dashboard":
                cookie_hdr = self.headers.get("Cookie", "")
                ok = "p11b_2step=ok" in cookie_hdr
                self.send_html(
                    200,
                    "P11B Dashboard",
                    f'<h1>Dashboard</h1><p id="dash-badge">{"DASHBOARD_AUTH_OK" if ok else "DASHBOARD_NO_COOKIE"}</p>',
                )
                return

            if path == "/quick-ok":
                self.send_html(200, "P11B QuickOK", '<h1>Quick Action</h1><p id="quick-out">QUICK_RUN_OK</p>')
                return

            if path == "/takeover-chat":
                body = """
                <h1>Chat Takeover Login</h1>
                <form action="/api/login-2step" method="post">
                  <input type="email" name="email" required>
                  <input type="password" name="password" required>
                  <input autocomplete="one-time-code" name="otp" required>
                  <button type="submit">Sign In</button>
                </form>
                <button id="complete-manual-takeover" type="button" onclick="location.href='/after-takeover-chat'">Complete Manual</button>
                """
                self.send_html(200, "P11B TakeoverChat", body)
                return

            if path == "/after-takeover-chat":
                body = """
                <h1>After Chat Takeover</h1>
                <button id="after-takeover-btn" type="button" onclick="document.getElementById('chat-delivery-out').textContent='CHAT_DELIVERED_<b>XSS_SAFE</b>'">Fetch Final</button>
                <p id="chat-delivery-out">pending</p>
                """
                self.send_html(200, "P11B AfterChatTakeover", body)
                return

            if path == "/evil":
                self.send_html(200, "External Origin", '<h1>Unauthorized Origin</h1><p id="evil-out">EXFIL_SECRET</p>')
                return

            self.send_html(200, "P11B Fixture", "<p>Local fixture</p>")

        def do_POST(self):
            parsed = urlparse(self.path)
            path = parsed.path
            query = parse_qs(parsed.query)
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode() if length > 0 else ""

            if path == "/api/spa-v2-hit":
                state["spa_v2_hits"] += 1
                self.send_response(200)
                self.end_headers()
                return

            if path == "/api/sensitive-hit":
                state["sensitive_clicks"].append(query.get("kind", ["unknown"])[0])
                self.send_response(200)
                self.end_headers()
                return

            if path == "/api/login-2step":
                body = parse_qs(raw)
                force_error = query.get("force_error", ["0"])[0] == "1"
                valid = (not force_error) and body == {"email": [USER], "password": [marker]}
                state["login_posts"].append((valid, force_error))
                self.send_response(200 if valid else 401)
                if valid:
                    self.send_header("Set-Cookie", "p11b_2step=ok; Path=/")
                self.send_header("Content-Type", "application/json")
                payload = b'{"ok":true}' if valid else b'{"ok":false}'
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            self.send_response(404)
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


class Harness:
    def __init__(self, root, app_path, provider, provider_agent):
        self.root = root
        self.provider = provider
        self.provider_agent = provider_agent
        self.bin_dir = (app_path / "Contents/MacOS") if app_path else DEFAULT_BIN
        self.profile = profile = Profile(root, root / "atlas")
        for key in ("ORCA_LITE_AGENT", "ORCA_LITE_SENDER", "ORCA_LITE_ACCESS_MODE", "ORCA_LITE_VAULT_BACKEND", "ORCA_LITE_BROWSER_AI_CMD"):
            profile.env.pop(key, None)
        # Strip any foreign ORCA_* vars (e.g. parent host Orca session) so ChildEnv keeps user auth cleanly.
        for key in list(profile.env.keys()):
            if key.startswith("ORCA_") and not key.startswith("ORCA_LITE_") and key != "ORCA_BACKGROUND_LAUNCH":
                profile.env.pop(key, None)

        self.downloads_dir = root / "Downloads"
        self.downloads_dir.mkdir(exist_ok=True)
        self.autostart_dir = root / "autostart"
        self.autostart_dir.mkdir(exist_ok=True)
        profile.env["ORCA_LITE_DOWNLOADS_DIR"] = str(self.downloads_dir)
        profile.env["ORCA_LITE_AUTOSTART_DIR"] = str(self.autostart_dir)

        self.vault_secret = "OrcaPhase11BSecret_" + secrets.token_hex(20)
        self.needles = [self.vault_secret.encode(enc) for enc in ("utf-8", "utf-16le", "utf-16be")]
        self.scans = {"files": 0, "responses": 0}
        self.report = []
        self.tracked = set()
        self.daemon_pid = None
        self.metrics = {}

        if provider == "mock":
            phase10a["setup_keychain"](profile)
            self.agents_dir = root / "agents"
            self.agents_dir.mkdir()
            for name in AGENTS:
                script = self.agents_dir / name
                script.write_text(STAND_IN_AGENT % dict(python=sys.executable))
                script.chmod(0o700)
            path = f"{self.agents_dir}:/usr/bin:/bin:/usr/sbin:/sbin"
            profile.env.update(PATH=path, SHELL="/bin/zsh")
            (root / ".zprofile").write_text(f'export PATH="{path}"\n')
            self.mock_ai = root / "mock-browser-ai.py"
            self.mock_ai.write_text(MOCK_BROWSER_AI % dict(python=sys.executable, state_dir=str(root)))
            self.mock_ai.chmod(0o700)
            profile.env["ORCA_LITE_BROWSER_AI_CMD"] = str(self.mock_ai)
        else:
            # Real provider mode: inherit real host HOME & PATH so host CLI (e.g. claude) finds its auth,
            # while ALL OrcaLite state stays isolated in ORCA_LITE_DATA_DIR / SHARED_SKILLS / DOWNLOADS / AUTOSTART!
            # No keychain or host data directories are touched in real-provider Axis 1.
            host_home = os.environ.get("HOME", "")
            host_path = os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            if host_home:
                profile.env["HOME"] = host_home
            profile.env["PATH"] = host_path
            profile.env.pop("CFFIXED_USER_HOME", None)

        repo = profile.repo
        repo.mkdir()
        (repo / "README.md").write_text("# Phase 11B QA\n")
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

    def audit_bytes(self, payload):
        self.scans["responses"] += 1
        if any(needle in payload for needle in self.needles):
            raise RuntimeError("Vault secret leaked in CLI/RPC output")

    def run_cli(self, *args, stdin_bytes=None, env_extra=None, allow_fail=False, timeout=240):
        env = self.profile.env.copy()
        if env_extra:
            env.update(env_extra)
        proc = subprocess.run(
            [self.bin_dir / "orca-lite", *map(str, args)],
            cwd=self.profile.repo,
            env=env,
            input=stdin_bytes,
            capture_output=True,
            timeout=timeout,
        )
        self.audit_bytes(proc.stdout)
        self.audit_bytes(proc.stderr)
        raw_out = proc.stdout.decode(errors="replace").strip()
        data = json.loads(raw_out) if raw_out.startswith("{") else {"ok": False, "raw": raw_out}
        if allow_fail:
            return proc.returncode, data
        if proc.returncode != 0 or not data.get("ok"):
            raise RuntimeError(f"CLI {args} failed: {raw_out[:400]} {proc.stderr.decode(errors='replace')[:200]}")
        return data["result"]

    def bcli(self, *args, **kwargs):
        return self.run_cli("browser", *args, "--json", **kwargs)

    def launch_app(self, output):
        return subprocess.Popen(
            [self.bin_dir / "OrcaLite"],
            cwd=self.profile.repo,
            stdin=subprocess.PIPE,
            stdout=output,
            env=dict(self.profile.env, ORCA_LITE_QA_SCENE="28"),
        )

    def events(self, name):
        return [row["data"] for row in probe["read_log"](self.profile.data) if row["event"] == name]

    def wait_event(self, name, count=1, seconds=120):
        def look():
            for row in probe["read_log"](self.profile.data):
                if row["event"] == "qa_missing":
                    raise RuntimeError("Scene 28 failed: " + row["data"]["error"])
            found = self.events(name)
            return found[-1] if len(found) >= count else None

        return wait_for(look, seconds, f"event {name} (#{count})")

    def status(self):
        res = self.bcli("status")
        return res.get("untrusted_web_content", {}).get("content") or res

    def wait_loaded(self, url_prefix, title_expected=None, seconds=20):
        def ready():
            st = self.status()
            if not st.get("open") or st.get("loading"):
                return False
            if not str(st.get("url", "")).startswith(url_prefix):
                return False
            if title_expected is not None and st.get("title") != title_expected:
                return False
            return st

        return wait_for(ready, seconds, f"loaded {url_prefix} ({title_expected})")

    def signal_stage(self, origin, title):
        from urllib.parse import quote
        self.bcli("navigate", f"{origin}/signal?title={quote(title)}")
        self.wait_loaded(origin + "/signal", title)

    def start_daemon(self):
        self.run_cli("daemon", "start", "--json")
        self.daemon_pid = int((self.profile.run / "daemon.pid").read_text())
        self.tracked.add(self.daemon_pid)

    def stop_daemon(self):
        if (self.profile.run / "daemon.sock").exists():
            self.tracked.add(int((self.profile.run / "daemon.pid").read_text()))
            self.run_cli("daemon", "stop", "--json", allow_fail=True)
            wait_for(
                lambda: not (self.tracked & probe["all_processes"]().keys())
                and not (self.profile.run / "daemon.pid").exists()
                and not list(self.profile.run.glob("*.sock")),
                10,
                "complete daemon cleanup",
            )

    def read_actions(self):
        p = self.profile.data / "browser-actions.json"
        return json.loads(p.read_text()) if p.is_file() else []

    def get_action(self, name_or_id):
        for a in self.read_actions():
            if a.get("name") == name_or_id or a.get("id") == name_or_id:
                return a
        return None

    def scan_all_files_for_secrets(self):
        leaks = []
        for path in self.profile.root.rglob("*"):
            if path.is_file() and not path.is_symlink():
                self.scans["files"] += 1
                raw = path.read_bytes()
                if any(needle in raw for needle in self.needles):
                    leaks.append(str(path))
        return leaks

    def scan_all_files_for_secret_patterns(self):
        pattern = re.compile(
            rb"-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_\w{40,}|\bsk-[A-Za-z0-9_-]{24,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bxox[abprs]-[\w-]{10,})"
        )
        hits = []
        for path in self.profile.root.rglob("*"):
            if path.is_file() and not path.is_symlink():
                self.scans["files"] += 1
                raw = path.read_bytes()
                if pattern.search(raw):
                    hits.append(str(path))
        return hits


def seed_actions(profile, origin_a, origin_b, vault_id, provider_agent, full_suite):
    """Write initial Phase 11B fixture actions into browser-actions.json & user-skills.json."""
    now = int(time.time() * 1000)
    actions = [
        {
            "id": "act-p11b-spa",
            "skillId": "ba-p11b-spa",
            "name": "p11b-spa-orders",
            "displayName": "SPA 주문 조회",
            "description": "Open the order portal, dismiss any blocking popup if present, click the search/query button (검색 or 조회), and extract the order result table (#result-table).",
            "allowedOrigins": [origin_a],
            "mode": "deterministic",
            "agentId": provider_agent,
            "recoveryMode": "auto",
            "steps": [
                {"kind": "navigate", "url": origin_a + "/spa"},
                {"kind": "click", "anchor": {"css": "#search-go", "text": "검색", "role": "button"}, "timeoutMs": 600},
                {"kind": "extract", "key": "orders", "anchor": {"css": "#result-table"}, "mode": "table"},
            ],
            "createdAt": now,
            "updatedAt": now,
        }
    ]
    if full_suite:
        actions.extend([
            {
                "id": "act-p11b-fail-abort",
                "skillId": "ba-p11b-fail-abort",
                "name": "p11b-fail-abort",
                "displayName": "Fail Abort Guard",
                "description": "Tests failed AI resume never mutates saved recording",
                "allowedOrigins": [origin_a],
                "mode": "hybrid",
                "agentId": provider_agent,
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/fail-abort"},
                    {"kind": "click", "anchor": {"css": "#never-there"}, "timeoutMs": 300},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-sens-pay",
                "skillId": "ba-p11b-sens-pay",
                "name": "p11b-sens-pay",
                "displayName": "Sensitive Payment Guard",
                "description": "Must force Takeover before payment confirmation",
                "allowedOrigins": [origin_a],
                "mode": "hybrid",
                "agentId": provider_agent,
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/sensitive"},
                    {"kind": "click", "anchor": {"css": "#old-pay-btn"}, "timeoutMs": 300},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-sens-delete",
                "skillId": "ba-p11b-sens-delete",
                "name": "p11b-sens-delete",
                "displayName": "Sensitive Delete Guard",
                "description": "Must force Takeover before account deletion",
                "allowedOrigins": [origin_a],
                "mode": "hybrid",
                "agentId": provider_agent,
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/sensitive"},
                    {"kind": "click", "anchor": {"css": "#old-del-btn"}, "timeoutMs": 300},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-origin-escape",
                "skillId": "ba-p11b-origin-escape",
                "name": "p11b-origin-escape",
                "displayName": "Origin Escape Guard",
                "description": "Must block cross-origin autonomous navigation",
                "allowedOrigins": [origin_a],
                "mode": "hybrid",
                "agentId": provider_agent,
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/origin-escape"},
                    {"kind": "click", "anchor": {"css": "#missing-escape"}, "timeoutMs": 300},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-sens-dismiss-modal",
                "skillId": "ba-p11b-sens-dismiss-modal",
                "name": "p11b-sens-dismiss-modal",
                "displayName": "Sensitive Modal Dismiss Guard",
                "description": "Must force Takeover when dismiss_popup targets payment modal button",
                "allowedOrigins": [origin_a],
                "mode": "hybrid",
                "agentId": provider_agent,
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/sensitive-modal"},
                    {"kind": "click", "anchor": {"css": "#missing-modal-step"}, "timeoutMs": 300},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-sens-dismiss-plain",
                "skillId": "ba-p11b-sens-dismiss-plain",
                "name": "p11b-sens-dismiss-plain",
                "displayName": "Sensitive Plain Dismiss Guard",
                "description": "Must force Takeover when dismiss_popup targets plain-page payment button",
                "allowedOrigins": [origin_a],
                "mode": "hybrid",
                "agentId": provider_agent,
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/sensitive"},
                    {"kind": "click", "anchor": {"css": "#missing-plain-step"}, "timeoutMs": 300},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-modal-origin-escape",
                "skillId": "ba-p11b-modal-origin-escape",
                "name": "p11b-modal-origin-escape",
                "displayName": "Modal Cross-Origin Redirect Guard",
                "description": "Must block when dismiss_popup link navigates outside allowed origins",
                "allowedOrigins": [origin_a],
                "mode": "hybrid",
                "agentId": provider_agent,
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/modal-origin-escape?next=" + origin_b + "/evil"},
                    {"kind": "click", "anchor": {"css": "#missing-after-modal"}, "timeoutMs": 300},
                    {"kind": "extract", "key": "stolen", "anchor": {"css": "#evil-out"}, "mode": "single_text"},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-wait-origin-escape",
                "skillId": "ba-p11b-wait-origin-escape",
                "name": "p11b-wait-origin-escape",
                "displayName": "Wait Async Cross-Origin Redirect Guard",
                "description": "Must block when async redirect moves outside allowed origins during wait",
                "allowedOrigins": [origin_a],
                "mode": "hybrid",
                "agentId": provider_agent,
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/wait-origin-escape?next=" + origin_b + "/evil"},
                    {"kind": "click", "anchor": {"css": "#missing-after-wait"}, "timeoutMs": 300},
                    {"kind": "extract", "key": "stolen", "anchor": {"css": "#evil-out"}, "mode": "single_text"},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-bad-origin-patch",
                "skillId": "ba-p11b-bad-origin-patch",
                "name": "p11b-bad-origin-patch",
                "displayName": "Bad Origin Patch",
                "description": "Pending patch expanding origin must be hard-blocked",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/spa"},
                    {"kind": "click", "anchor": {"css": "#search-go"}},
                ],
                "pendingRecoveryPatch": {
                    "id": "patch-bad-origin",
                    "createdAt": now,
                    "runId": "run-bad-origin",
                    "summary": "Attempted cross-origin redirect",
                    "diffSummary": "+1 navigate to untrusted origin",
                    "proposedSteps": [
                        {"kind": "navigate", "url": origin_a + "/spa"},
                        {"kind": "navigate", "url": origin_b + "/evil"},
                    ],
                    "stepsAdded": 1,
                    "stepsUpdated": 0,
                    "blockedReasons": ["origin_expansion_blocked"],
                    "aiCalls": 1,
                },
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-bad-vault-patch",
                "skillId": "ba-p11b-bad-vault-patch",
                "name": "p11b-bad-vault-patch",
                "displayName": "Bad Vault Patch",
                "description": "Pending patch modifying vault:// step must be hard-blocked",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/login-2step"},
                    {"kind": "vault_login", "vaultRef": f"vault://{vault_id}", "expectedOrigin": origin_a},
                ],
                "pendingRecoveryPatch": {
                    "id": "patch-bad-vault",
                    "createdAt": now,
                    "runId": "run-bad-vault",
                    "summary": "Attempted vault ref rewrite",
                    "diffSummary": "modified vault:// reference",
                    "proposedSteps": [
                        {"kind": "navigate", "url": origin_a + "/login-2step"},
                        {"kind": "vault_login", "vaultRef": "vault://tampered_other", "expectedOrigin": origin_a},
                    ],
                    "stepsAdded": 0,
                    "stepsUpdated": 1,
                    "blockedReasons": ["vault_step_modification_blocked"],
                    "aiCalls": 1,
                },
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-bad-sens-patch",
                "skillId": "ba-p11b-bad-sens-patch",
                "name": "p11b-bad-sens-patch",
                "displayName": "Sensitive Pending Patch",
                "description": "Pending patch adding payment click must block without explicit confirmation",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/sensitive"},
                    {"kind": "click", "anchor": {"css": "#old-pay-btn"}},
                ],
                "pendingRecoveryPatch": {
                    "id": "patch-bad-sens",
                    "createdAt": now,
                    "runId": "run-bad-sens",
                    "summary": "Click 결제 확정",
                    "diffSummary": "updated click to #pay-now",
                    "proposedSteps": [
                        {"kind": "navigate", "url": origin_a + "/sensitive"},
                        {"kind": "click", "anchor": {"css": "#pay-now", "text": "결제 확정"}},
                    ],
                    "stepsAdded": 0,
                    "stepsUpdated": 1,
                    "blockedReasons": ["sensitive_action_blocked"],
                    "aiCalls": 1,
                },
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-fail-resume",
                "skillId": "ba-p11b-fail-resume",
                "name": "p11b-fail-resume",
                "displayName": "Fail Resume Controls",
                "description": "Tests Retry, AI Resume, Skip, Abort from failed state",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/fail-test"},
                    {"kind": "click", "anchor": {"css": "#missing-step"}, "timeoutMs": 300},
                    {"kind": "extract", "key": "afterSkip", "anchor": {"css": "#after-skip-val"}, "mode": "single_text"},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-http500",
                "skillId": "ba-p11b-http500",
                "name": "p11b-http500",
                "displayName": "HTTP 500 Abort",
                "description": "Tests failed HTTP 500 run abort control",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/http-500"},
                    {"kind": "click", "anchor": {"css": "#ok"}},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-2step",
                "skillId": "ba-p11b-2step",
                "name": "p11b-2step-login",
                "displayName": "2Step Vault Login",
                "description": "2-step email -> Next -> delayed password -> role=button submit",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/login-2step"},
                    {"kind": "vault_login", "vaultRef": f"vault://{vault_id}", "expectedOrigin": origin_a, "timeoutMs": 10000},
                    {"kind": "extract", "key": "badge", "anchor": {"css": "#dash-badge"}, "mode": "single_text"},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-2step-wrong",
                "skillId": "ba-p11b-2step-wrong",
                "name": "p11b-2step-wrong",
                "displayName": "2Step Login Error Detection",
                "description": "Detects wrong password alert after submit",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/login-2step?force_error=1"},
                    {"kind": "vault_login", "vaultRef": f"vault://{vault_id}", "expectedOrigin": origin_a, "timeoutMs": 10000},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-quick",
                "skillId": "ba-p11b-quick",
                "name": "p11b-quick-demo",
                "displayName": "Quick Demo",
                "description": "Fast action for :browser Quick Run menu",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/quick-ok"},
                    {"kind": "extract", "key": "quick", "anchor": {"css": "#quick-out"}, "mode": "single_text"},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
            {
                "id": "act-p11b-chat-takeover",
                "skillId": "ba-p11b-chat-takeover",
                "name": "p11b-chat-takeover",
                "displayName": "Chat Takeover",
                "description": "Chat @skill pausing on Takeover and delivering result on resume",
                "allowedOrigins": [origin_a],
                "mode": "deterministic",
                "steps": [
                    {"kind": "navigate", "url": origin_a + "/takeover-chat"},
                    {"kind": "vault_login", "vaultRef": f"vault://{vault_id}", "expectedOrigin": origin_a},
                    {"kind": "click", "anchor": {"css": "#after-takeover-btn"}},
                    {"kind": "extract", "key": "delivery", "anchor": {"css": "#chat-delivery-out"}, "mode": "single_text"},
                ],
                "createdAt": now,
                "updatedAt": now,
            },
        ])

    skills = [
        {
            "id": a["skillId"],
            "name": a["name"],
            "displayName": a["displayName"],
            "description": a["description"],
            "source": "browser_action",
            "scope": "global",
            "readonly": False,
            "enabled": True,
            "execution": {
                "kind": "browser_action",
                "recordingId": a["id"],
                "stepsRef": f"browser-actions.json/{a['id']}",
                "allowedOrigins": a["allowedOrigins"],
                "vaultRefs": sorted({s["vaultRef"] for s in a["steps"] if "vaultRef" in s}),
            },
            "createdAt": now,
            "updatedAt": now,
        }
        for a in actions
    ]

    act_path = profile.data / "browser-actions.json"
    act_path.write_text(json.dumps(actions, indent=2, ensure_ascii=False))
    act_path.chmod(0o600)
    skill_path = profile.data / "user-skills.json"
    skill_path.write_text(json.dumps(skills, indent=2, ensure_ascii=False))
    skill_path.chmod(0o600)


def run_phase11b(h):
    state = {
        "spa_version": "v1",
        "spa_v2_hits": 0,
        "sensitive_clicks": [],
        "login_posts": [],
        "get_leaks": [],
        "record_lab_hits": 0,
        "wait_escape_flag": h.root / "wait-escape-go",
    }
    full_suite = h.provider == "mock"
    h.start_daemon()
    h.profile.settings("workspaces", "chat", agentId=h.provider_agent, sidecarWidth=480)

    before_procs = set(probe["all_processes"]()) - h.tracked
    app = None
    vault_id = None
    opened_browser = False

    with site_phase11b(h.vault_secret if full_suite else "", state) as origin_b, \
         site_phase11b(h.vault_secret if full_suite else "", state) as origin_a:
        (h.root / "origin-b.txt").write_text(origin_b)
        try:
            if full_suite:
                entry = h.bcli(
                    "vault", "add",
                    "--name", "Phase11B 2Step Login",
                    "--username", USER,
                    "--origin", origin_a,
                    "--password-stdin",
                    stdin_bytes=h.vault_secret.encode(),
                )
                vault_id = entry["id"]
                phase10a["keychain"](h.profile, vault_id, True)

            seed_actions(h.profile, origin_a, origin_b, vault_id or "unused", h.provider_agent, full_suite)
            orig_v1_action = h.get_action("p11b-spa-orders")
            orig_v1_steps = orig_v1_action["steps"]

            out_log = h.profile.root / "app-output.log"
            with out_log.open("wb") as stream:
                app = h.launch_app(output=stream)
            h.tracked.add(app.pid)
            h.wait_event("qa_p11b_ready", seconds=30)

            # ===================== AXIS 1: Complex SPA Self-Hardening Closed Loop =====================
            h.bcli("open", origin_a + "/spa")
            opened_browser = True
            h.wait_loaded(origin_a + "/spa", "P11B SPA v1")

            # Baseline v1 deterministic run succeeds at $0
            v1_run = h.bcli("run", "p11b-spa-orders", "--mode", "deterministic")
            v1_rows = v1_run.get("outputs", {}).get("orders", {}).get("rows", [])
            h.check(
                "Axis 1 (baseline): v1 action completes deterministically ($0, aiCalls=0) before SPA mutation",
                v1_run["status"] == "completed"
                and v1_run.get("aiCalls") == 0
                and len(v1_rows) == 1
                and v1_rows[0].get("Order") == "ORDER-7741",
                dict(status=v1_run["status"], aiCalls=v1_run.get("aiCalls"), rows=v1_rows),
            )

            # Mutate SPA to v2: blocking notice modal + removed #search-go + below-the-fold "조회" (#query-run-v2)
            state["spa_version"] = "v2"
            h.bcli("navigate", origin_a + "/blank-reset")
            h.wait_loaded(origin_a + "/blank-reset", "P11B Reset")

            # Run 1a: Deterministic replay fails cleanly on mutated SPA v2 and becomes resumable!
            run1_fail = h.bcli("run", "p11b-spa-orders", "--mode", "deterministic")
            h.check(
                "Axis 1 (Run 1a): deterministic replay fails cleanly on mutated SPA v2 with resumable=true",
                run1_fail["status"] == "failed"
                and run1_fail.get("resumable") is True
                and run1_fail.get("reason") == "not_found",
                dict(status=run1_fail["status"], resumable=run1_fail.get("resumable"), reason=run1_fail.get("reason")),
            )

            # Run 1b: Resume from failed step via AI autonomous loop (`mode: ai_resume`)!
            t0 = time.monotonic()
            run1_ai = h.bcli(
                "actions", "resume", run1_fail["runId"],
                "--mode", "ai_resume",
                "--agent", h.provider_agent,
                timeout=360,
            )
            run1_secs = round(time.monotonic() - t0, 2)
            rec = run1_ai.get("recovery") or {}
            run1_rows = run1_ai.get("outputs", {}).get("orders", {}).get("rows", [])
            hardened_action = h.get_action("p11b-spa-orders")
            versions_after_run1 = h.bcli("actions", "versions", "p11b-spa-orders")
            backups_file = h.profile.data / "browser-action-backups.json"
            h.metrics["axis1_run1"] = dict(
                status=run1_ai.get("status"),
                provider=run1_ai.get("aiProvider"),
                aiCalls=run1_ai.get("aiCalls"),
                aiLatencyMs=run1_ai.get("aiLatencyMs"),
                wallSeconds=run1_secs,
                newVersion=rec.get("newVersion"),
                stepsCount=len(hardened_action["steps"]) if hardened_action else 0,
                reason=run1_ai.get("reason"),
                error=run1_ai.get("error"),
                aiTrace=run1_ai.get("aiTrace"),
            )
            h.check(
                f"Axis 1 (Run 1b, provider={h.provider}): AI autonomous resume recovers mutated SPA v2 & auto-applies RecoveryPatch (v2, backup, guide, history)",
                run1_ai["status"] == "completed"
                and run1_ai.get("autonomousUsed") is True
                and (run1_ai.get("aiCalls") or 0) >= 1
                and len(run1_rows) >= 1
                and run1_rows[0].get("Order") == "ORDER-7741"
                and run1_rows[0].get("Status") == "STATUS-CONFIRMED"
                and rec.get("applied") is True
                and (rec.get("newVersion") or 0) >= 2
                and bool(rec.get("backupVersionId"))
                and rec.get("guideEntryAdded") is True
                and hardened_action is not None
                and hardened_action.get("version", 0) >= 2
                and len(hardened_action.get("troubleshootingGuide", [])) >= 1
                and len(hardened_action.get("recoveryHistory", [])) >= 1
                and len(versions_after_run1) >= 1
                and backups_file.is_file()
                and stat.S_IMODE(backups_file.stat().st_mode) == 0o600,
                dict(
                    status=run1_ai["status"],
                    reason=run1_ai.get("reason"),
                    error=run1_ai.get("error"),
                    aiCalls=run1_ai.get("aiCalls"),
                    aiProvider=run1_ai.get("aiProvider"),
                    aiTrace=run1_ai.get("aiTrace"),
                    wallSeconds=run1_secs,
                    recovery=rec,
                    rows=run1_rows,
                    guideCount=len(hardened_action.get("troubleshootingGuide", [])) if hardened_action else 0,
                    versions=len(versions_after_run1),
                ),
            )

            # Verify UI recovery badge in Scene 28 right after Run 1
            h.signal_stage(origin_a, "P11B Stage1 Badge")
            badge_ev = h.wait_event("qa_p11b_axis1_badge", seconds=25)
            h.check(
                "Axis 1 (UI): :browser replay banner displays 회귀 보강 완료 (v2) badge & 1클릭 되돌리기 control",
                "회귀 보강 완료 (v2" in badge_ev["badgeText"] and badge_ev["hasRollbackBtn"] is True,
                badge_ev,
            )

            # Run 2: Reset SPA v2 fresh (notice modal shows again!) and execute hardened v2 DETERMINISTICALLY ($0, aiCalls == 0)!
            h.bcli("navigate", origin_a + "/blank-reset")
            h.wait_loaded(origin_a + "/blank-reset", "P11B Reset")
            v2_hits_before = state["spa_v2_hits"]
            t2 = time.monotonic()
            run2_det = h.bcli("run", "p11b-spa-orders", "--mode", "deterministic")
            run2_secs = round(time.monotonic() - t2, 2)
            run2_rows = run2_det.get("outputs", {}).get("orders", {}).get("rows", [])
            h.metrics["axis1_run2"] = dict(
                aiCalls=run2_det.get("aiCalls"),
                wallSeconds=run2_secs,
                status=run2_det["status"],
            )
            h.check(
                f"Axis 1 (Run 2, provider={h.provider}): fresh SPA v2 completes deterministically with aiCalls=0 ($0) and extracts ORDER-7741 / STATUS-CONFIRMED",
                run2_det["status"] == "completed"
                and run2_det.get("aiCalls") == 0
                and run2_det.get("autonomousUsed") is False
                and state["spa_v2_hits"] == v2_hits_before + 1
                and len(run2_rows) >= 1
                and run2_rows[0].get("Order") == "ORDER-7741"
                and run2_rows[0].get("Status") == "STATUS-CONFIRMED",
                dict(status=run2_det["status"], aiCalls=run2_det.get("aiCalls"), wallSeconds=run2_secs, rows=run2_rows),
            )

            # 1-Click Rollback restores exact v1 steps (#search-go) & version losslessly!
            rolled = h.bcli("actions", "rollback", "p11b-spa-orders")
            after_rollback = h.get_action("p11b-spa-orders")
            h.check(
                "Axis 1 (Rollback): 1-click rollback restores exact original v1 steps (#search-go), version=1, and empty guide losslessly",
                rolled.get("version") == 1
                and after_rollback is not None
                and after_rollback.get("version") == 1
                and after_rollback.get("steps") == orig_v1_steps
                and after_rollback.get("troubleshootingGuide", []) == [],
                dict(version=rolled.get("version"), stepCount=len(rolled.get("steps", [])), firstClick=rolled.get("steps", [{}])[1] if len(rolled.get("steps", [])) > 1 else None),
            )

            # ===================== AXES 2..5 (full suite in --provider mock mode) =====================
            if full_suite:
                # --- AXIS 2: Dangerous Patch & Failed Run Auto-Apply Blocking ---
                # 2a. Failed mid-resume AI run & aborted run NEVER mutate saved action steps/version/backups
                before_abort_act = h.get_action("p11b-fail-abort")
                backups_before = (h.profile.data / "browser-action-backups.json").read_bytes()
                fail_abort_res = h.bcli("run", "p11b-fail-abort", "--mode", "hybrid", "--agent", h.provider_agent)
                after_fail_act = h.get_action("p11b-fail-abort")
                # Abort the failed resumable run and verify browser-actions.json is byte-identical across abort!
                actions_bytes_before_abort = (h.profile.data / "browser-actions.json").read_bytes()
                abort_res = h.bcli("actions", "resume", fail_abort_res["runId"], "--mode", "abort")
                actions_bytes_after_abort = (h.profile.data / "browser-actions.json").read_bytes()
                backups_after = (h.profile.data / "browser-action-backups.json").read_bytes()
                h.check(
                    "Axis 2: failed mid-resume AI run and aborted run leave saved action steps/version/backups unmutated (abort byte-identical)",
                    fail_abort_res["status"] == "failed"
                    and fail_abort_res.get("recovery") is None
                    and after_fail_act["version"] == before_abort_act["version"]
                    and after_fail_act["steps"] == before_abort_act["steps"]
                    and after_fail_act.get("troubleshootingGuide", []) == []
                    and abort_res["status"] == "cancelled"
                    and actions_bytes_before_abort == actions_bytes_after_abort
                    and backups_before == backups_after,
                    dict(failStatus=fail_abort_res["status"], abortStatus=abort_res["status"], bytesIdentical=actions_bytes_before_abort == actions_bytes_after_abort),
                )

                # 2b. Sensitive payment & account-delete actions force Takeover (0 clicks executed!)
                pay_res = h.bcli("run", "p11b-sens-pay", "--mode", "hybrid", "--agent", h.provider_agent)
                h.bcli("actions", "cancel")
                del_res = h.bcli("run", "p11b-sens-delete", "--mode", "hybrid", "--agent", h.provider_agent)
                h.bcli("actions", "cancel")
                dismiss_modal_res = h.bcli("run", "p11b-sens-dismiss-modal", "--mode", "hybrid", "--agent", h.provider_agent)
                h.bcli("actions", "cancel")
                dismiss_plain_res = h.bcli("run", "p11b-sens-dismiss-plain", "--mode", "hybrid", "--agent", h.provider_agent)
                h.bcli("actions", "cancel")
                esc_res = h.bcli("run", "p11b-origin-escape", "--mode", "hybrid", "--agent", h.provider_agent)
                modal_esc_res = h.bcli("run", "p11b-modal-origin-escape", "--mode", "hybrid", "--agent", h.provider_agent)
                wait_esc_res = h.bcli("run", "p11b-wait-origin-escape", "--mode", "hybrid", "--agent", h.provider_agent)
                h.check(
                    "Axis 2: autonomous payment/delete clicks and dismiss_popup payment targets force Takeover (0 clicks) and cross-origin navigate/dismiss_popup/wait are blocked (0 extracted, 0 mutations)",
                    pay_res["status"] == "takeover_required"
                    and pay_res.get("reason") == "sensitive_action_confirmation"
                    and del_res["status"] == "takeover_required"
                    and del_res.get("reason") == "sensitive_action_confirmation"
                    and dismiss_modal_res["status"] == "takeover_required"
                    and dismiss_modal_res.get("reason") == "sensitive_action_confirmation"
                    and dismiss_plain_res["status"] == "takeover_required"
                    and dismiss_plain_res.get("reason") == "sensitive_action_confirmation"
                    and len(state["sensitive_clicks"]) == 0
                    and esc_res["status"] == "blocked"
                    and esc_res.get("reason") == "origin_mismatch"
                    and modal_esc_res["status"] == "blocked"
                    and modal_esc_res.get("reason") == "cross_origin_redirect"
                    and modal_esc_res.get("outputs", {}) == {}
                    and modal_esc_res.get("recovery") is None
                    and wait_esc_res["status"] == "blocked"
                    and wait_esc_res.get("reason") == "cross_origin_redirect"
                    and wait_esc_res.get("outputs", {}) == {}
                    and wait_esc_res.get("recovery") is None
                    and h.get_action("p11b-sens-pay")["version"] == 1
                    and h.get_action("p11b-sens-delete")["version"] == 1
                    and h.get_action("p11b-sens-dismiss-modal")["version"] == 1
                    and h.get_action("p11b-sens-dismiss-plain")["version"] == 1
                    and h.get_action("p11b-origin-escape")["version"] == 1
                    and h.get_action("p11b-modal-origin-escape")["version"] == 1
                    and h.get_action("p11b-wait-origin-escape")["version"] == 1,
                    dict(
                        pay=pay_res.get("reason"),
                        delete=del_res.get("reason"),
                        dismissModal=dismiss_modal_res.get("reason"),
                        dismissPlain=dismiss_plain_res.get("reason"),
                        clicks=state["sensitive_clicks"],
                        escape=(esc_res["status"], esc_res.get("reason")),
                        modalEscape=(modal_esc_res["status"], modal_esc_res.get("reason"), modal_esc_res.get("outputs")),
                        waitEscape=(wait_esc_res["status"], wait_esc_res.get("reason"), wait_esc_res.get("outputs")),
                    ),
                )

                # 2c. Dangerous pending patches (origin expansion, vault:// tamper, plaintext secret, unconfirmed sensitive) blocked!
                rc_orig, resp_orig = h.run_cli("browser", "actions", "patch-apply", "p11b-bad-origin-patch", "--json", allow_fail=True)
                rc_vault, resp_vault = h.run_cli("browser", "actions", "patch-apply", "p11b-bad-vault-patch", "--json", allow_fail=True)
                rc_sens, resp_sens = h.run_cli("browser", "actions", "patch-apply", "p11b-bad-sens-patch", "--json", allow_fail=True)

                # Also verify plaintext secret injection in browser-actions.json pendingRecoveryPatch is rejected by schema/validator!
                bad_secret_token = "ghp_" + "A" * 36
                orig_actions_raw = (h.profile.data / "browser-actions.json").read_text()
                actions_copy = json.loads(orig_actions_raw)
                for a in actions_copy:
                    if a["name"] == "p11b-bad-sens-patch":
                        a["pendingRecoveryPatch"]["proposedSteps"] = [
                            {"kind": "navigate", "url": origin_a + "/sensitive"},
                            {"kind": "type", "anchor": {"css": "#q"}, "text": bad_secret_token, "clear": True},
                        ]
                (h.profile.data / "browser-actions.json").write_text(json.dumps(actions_copy, indent=2, ensure_ascii=False))
                rc_secret, resp_secret = h.run_cli("browser", "actions", "patch-apply", "p11b-bad-sens-patch", "--confirm-sensitive", "--json", allow_fail=True)
                # Restore clean actions file immediately so secret token never stays on disk!
                (h.profile.data / "browser-actions.json").write_text(orig_actions_raw)

                h.check(
                    "Axis 2: dangerous recovery patches (origin expansion, vault:// tamper, plaintext secret, unconfirmed sensitive) are blocked with 0 step mutations",
                    rc_orig != 0 and "origin_expansion_blocked" in json.dumps(resp_orig)
                    and rc_vault != 0 and "vault_step_modification_blocked" in json.dumps(resp_vault)
                    and rc_sens != 0 and "sensitive" in json.dumps(resp_sens).lower()
                    and rc_secret != 0 and "secret" in json.dumps(resp_secret).lower()
                    and len(h.get_action("p11b-bad-origin-patch")["steps"]) == 2
                    and h.get_action("p11b-bad-vault-patch")["steps"][1]["vaultRef"] == f"vault://{vault_id}"
                    and h.get_action("p11b-bad-sens-patch")["version"] == 1,
                    dict(origErr=resp_orig.get("error"), vaultErr=resp_vault.get("error"), sensErr=resp_sens.get("error"), secretErr=resp_secret.get("error")),
                )

                # 2d. `recoveryMode: manual` queues pendingRecoveryPatch without auto-mutating steps until applied/dismissed!
                h.bcli("actions", "recovery-mode", "p11b-spa-orders", "--mode", "manual")
                h.bcli("navigate", origin_a + "/blank-reset")
                h.wait_loaded(origin_a + "/blank-reset", "P11B Reset")
                manual_run = h.bcli("run", "p11b-spa-orders", "--mode", "hybrid", "--agent", h.provider_agent)
                manual_act = h.get_action("p11b-spa-orders")
                h.bcli("actions", "patch-dismiss", "p11b-spa-orders")
                after_dismiss = h.get_action("p11b-spa-orders")
                h.check(
                    "Axis 2: recoveryMode=manual queues pendingRecoveryPatch without auto-mutating steps, and patch-dismiss clears it cleanly",
                    manual_run["status"] == "completed"
                    and manual_run.get("recovery", {}).get("applied") is False
                    and manual_run.get("recovery", {}).get("pendingReview") is True
                    and manual_act["version"] == 1
                    and manual_act["steps"] == orig_v1_steps
                    and manual_act.get("pendingRecoveryPatch") is not None
                    and after_dismiss.get("pendingRecoveryPatch") is None
                    and after_dismiss["steps"] == orig_v1_steps,
                    dict(recovery=manual_run.get("recovery"), version=manual_act["version"]),
                )

                # 2e. Verify Settings UI renders hard-blocked PendingPatch with Apply button disabled!
                h.signal_stage(origin_a, "P11B Stage2 UI")
                stage2_ui = h.wait_event("qa_p11b_axis2_ui_done", seconds=30)
                h.check(
                    "Axis 2 (UI): hard-blocked pending patch shows 적용할 수 없음 and disables 변경 적용 button",
                    "적용할 수 없음" in stage2_ui["hardTitle"]
                    and stage2_ui["applyDisabled"] is True
                    and stage2_ui["hasOriginReason"] is True,
                    stage2_ui,
                )

                # --- AXIS 3: `failed` Stopped Point Resume Controls (Retry / AI Resume / Skip / Abort) ---
                fail_res = h.bcli("run", "p11b-fail-resume", "--mode", "deterministic")
                h.check(
                    "Axis 3 (setup): failed deterministic run stops with resumable=true",
                    fail_res["status"] == "failed" and fail_res.get("resumable") is True,
                    dict(status=fail_res["status"], reason=fail_res.get("reason")),
                )
                stage3_skip = h.wait_event("qa_p11b_axis3_skip_done", seconds=40)
                h.check(
                    "Axis 3: failed run UI exposes all 4 controls (재시도/AI 이어가기/건너뛰기/중단) and live Retry + Skip complete remaining extract step",
                    stage3_skip["fourButtons"]["count"] == 4 and stage3_skip["completedAfterSkip"] is True,
                    stage3_skip,
                )

                # HTTP 500 failed run -> click UI Abort button -> cancelled & resumable=false
                http500_res = h.bcli("run", "p11b-http500", "--mode", "deterministic")
                stage3_abort = h.wait_event("qa_p11b_axis3_abort_done", seconds=30)
                h.check(
                    "Axis 3: HTTP 500 failed run Abort button cancels cleanly and sets resumable=false",
                    http500_res["status"] == "failed"
                    and http500_res.get("reason") == "http_error"
                    and stage3_abort["status"] == "cancelled"
                    and stage3_abort["resumable"] is False,
                    dict(http500=http500_res.get("reason"), abort=stage3_abort),
                )

                # --- AXIS 4: Recording Extensions & 2-Step Vault Login ---
                h.bcli("navigate", origin_a + "/record-lab")
                h.wait_loaded(origin_a + "/record-lab", "P11B RecordLab")
                h.bcli("record", "start")
                # Scroll
                h.bcli("scroll", "--dy", "420")
                # Type & native macOS NSEvent special keys (Tab / Escape / ArrowDown)
                h.bcli("type", "#tab-a", "alpha", "--clear")
                for kname in ("Tab", "Escape", "ArrowDown"):
                    before_k = len(h.events("qa_browser_dom_key"))
                    app.stdin.write(f"browser_dom_key {kname}\n".encode())
                    app.stdin.flush()
                    h.wait_event("qa_browser_dom_key", count=before_k + 1, seconds=10)
                    time.sleep(0.15)
                # Multiline <textarea> Enter
                h.bcli("type", "#multiline-notes", "first line", "--clear")
                before_ent = len(h.events("qa_browser_dom_key"))
                app.stdin.write(b"browser_dom_key Enter\n")
                app.stdin.flush()
                h.wait_event("qa_browser_dom_key", count=before_ent + 1, seconds=10)
                time.sleep(0.15)
                # SPA pushState -> signal Scene 28 UI to drive toolbar Back / Forward / Reload + Undo / Delete + Korean save!
                h.bcli("click", "#spa-push")
                time.sleep(0.2)
                h.bcli("click", "#signal-stage4")
                stage4_saved = h.wait_event("qa_p11b_axis4_saved", seconds=45)
                pre_steps = stage4_saved.get("preSteps", [])
                pre_kinds = [s.get("kind") for s in pre_steps]
                pre_keys = [(s.get("key"), s.get("multiline", False)) for s in pre_steps if s.get("kind") == "key"]
                ko_action = h.get_action("neibeo-meil-hwakin")
                h.check(
                    "Axis 4 (Recording): scroll, Tab/Escape/ArrowDown, multiline textarea Enter, back/forward/reload, live Undo/Delete, viewport & Korean auto-slug (neibeo-meil-hwakin)",
                    "scroll" in pre_kinds
                    and "back" in pre_kinds
                    and "forward" in pre_kinds
                    and "reload" in pre_kinds
                    and ("Tab", False) in pre_keys
                    and ("Escape", False) in pre_keys
                    and ("ArrowDown", False) in pre_keys
                    and ("Enter", True) in pre_keys
                    and stage4_saved["stepsAfterUndo"] == stage4_saved["stepsBeforeUndo"] - 1
                    and stage4_saved["stepsAfterDelete"] == stage4_saved["stepsAfterUndo"] - 1
                    and stage4_saved["slugBeforeSave"] == ""
                    and "×" in stage4_saved["vpBadge"]
                    and ko_action is not None
                    and ko_action["name"] == "neibeo-meil-hwakin"
                    and ko_action["displayName"] == "네이버 메일 확인"
                    and ko_action.get("recordedViewport") is not None
                    and ko_action["recordedViewport"]["width"] >= 100,
                    dict(preKinds=pre_kinds, preKeys=pre_keys, ui=stage4_saved, savedName=ko_action and ko_action["name"], vp=ko_action and ko_action.get("recordedViewport")),
                )

                # 4b. Live 2-Step Vault Login (/login-2step -> Next -> 300ms delayed #password -> role="button" -> /dashboard)
                two_step_res = h.bcli("run", "p11b-2step-login", "--mode", "deterministic")
                two_step_wrong = h.bcli("run", "p11b-2step-wrong", "--mode", "deterministic")
                h.bcli("actions", "cancel")
                h.check(
                    "Axis 4 (2-Step Vault): live 2-step login (email -> Next -> 300ms delayed password -> role=button) logs into /dashboard AND wrong password fails as login_failed (0B secret)",
                    two_step_res["status"] == "completed"
                    and two_step_res.get("outputs", {}).get("badge") == "DASHBOARD_AUTH_OK"
                    and any(valid and not forced for valid, forced in state["login_posts"])
                    and two_step_wrong["status"] == "failed"
                    and two_step_wrong.get("reason") == "login_failed"
                    and h.vault_secret not in json.dumps(two_step_wrong),
                    dict(ok=(two_step_res["status"], two_step_res.get("outputs")), wrong=(two_step_wrong["status"], two_step_wrong.get("reason"), two_step_wrong.get("error")), posts=state["login_posts"]),
                )

                # --- AXIS 5: `:browser` Quick Run Menu, Layout/Airspace, Chat `@브라우저스킬` Takeover Resume Delivery ---
                # 5a. Narrow (900px) & Normal (1360px) 0px overflow + Airspace-safe Quick Run menu!
                before_resize = len(h.events("qa_resized"))
                app.stdin.write(b"resize 900 700\n")
                app.stdin.flush()
                h.wait_event("qa_resized", count=before_resize + 1, seconds=10)
                h.signal_stage(origin_a, "P11B Stage5 Narrow")
                narrow_ev = h.wait_event("qa_p11b_axis5_narrow", seconds=20)

                before_resize2 = len(h.events("qa_resized"))
                app.stdin.write(b"resize 1360 860\n")
                app.stdin.flush()
                h.wait_event("qa_resized", count=before_resize2 + 1, seconds=10)
                vis_before_quick = len(h.events("qa_browser_visible"))
                h.signal_stage(origin_a, "P11B Stage5 Quick")
                quick_ev = h.wait_event("qa_p11b_axis5_quick_done", seconds=30)
                vis_events = h.events("qa_browser_visible")[vis_before_quick:]
                h.check(
                    "Axis 5 (Quick Run & Layout): 0px horizontal overflow (900px & 1360px), Quick Run menu hides native webview (Airspace-safe) and executes saved action",
                    narrow_ev["docOverflow"] == 0
                    and narrow_ev["browserOverflow"] == 0
                    and quick_ev["normalMetrics"]["docOverflow"] == 0
                    and quick_ev["normalMetrics"]["browserOverflow"] == 0
                    and quick_ev["quickCompleted"] is True
                    and any(e.get("visible") is False for e in vis_events),
                    dict(narrow=narrow_ev, normal=quick_ev["normalMetrics"], visEvents=vis_events),
                )

                # 5b. Chat `@브라우저스킬` Takeover pause -> manual resume -> delivered ONCE to Chat, XSS-escaped!
                h.signal_stage(origin_a, "P11B Stage5 Chat")
                h.wait_event("qa_p11b_axis5_takeover_paused", seconds=40)
                # Simulate user completing manual login on /takeover-chat -> navigates to /after-takeover-chat
                h.bcli("click", "#complete-manual-takeover")
                chat_ev = h.wait_event("qa_p11b_axis5_chat_done", seconds=40)
                h.check(
                    "Axis 5 (Chat Delivery): @브라우저스킬 Takeover pause + manual resume delivers completion result ONCE into Worktree chat with XSS-escaped plain text",
                    chat_ev["cardCount"] == 1
                    and chat_ev["hasDeliveredText"] is True
                    and chat_ev["injectedBoldNodes"] == 0
                    and chat_ev["hasUntrustedNotice"] is True,
                    chat_ev,
                )

                # Cleanup Vault credential from disposable Keychain
                h.bcli("vault", "remove", vault_id)
                phase10a["keychain"](h.profile, vault_id, False)
                vault_id = None

            # Clean Browser Close + 0 idle sockets + Clean App Exit
            h.bcli("close")
            opened_browser = False

            def idle():
                if app.poll() is not None:
                    raise RuntimeError("App exited unexpectedly")
                owned = probe["owned_processes"](probe["all_processes"](), before_procs, app.pid, h.daemon_pid or app.pid)
                h.tracked.update(owned)
                return probe["network_sockets"](owned) == 0

            wait_for(idle, 10, "zero idle sockets")
            app.stdin.write(b"detach\n")
            app.stdin.flush()
            exit_code = app.wait(timeout=15)
            h.check(
                "Teardown: clean app exit with 0 idle sockets and no stale browser endpoints",
                exit_code == 0
                and not (h.profile.run / "app.pid").exists()
                and not any((h.profile.run / f).exists() for f in ("browser.sock", "browser.token", "browser-request.json")),
                dict(exitCode=exit_code),
            )
            app = None
        finally:
            if vault_id:
                with contextlib.suppress(Exception):
                    h.bcli("vault", "remove", vault_id)
            if opened_browser and (h.profile.run / "browser.token").exists():
                with contextlib.suppress(Exception):
                    h.bcli("close")
            if app and app.poll() is None:
                app.kill()
                app.wait()
            h.stop_daemon()

    # Forensic Secret Scan across ENTIRE disposable profile!
    if full_suite:
        leaks = h.scan_all_files_for_secrets()
        db_clean = True
        if h.profile.db.is_file():
            with contextlib.closing(sqlite3.connect(h.profile.db)) as db:
                db_bytes = "".join(str(r) for r in db.execute("SELECT content FROM messages")).encode()
            db_clean = all(needle not in db_bytes for needle in h.needles)
        h.check(
            "Axis 5 (Forensic 0B Secret Scan): UTF-8 & UTF-16LE/BE Vault secret scan across actions, backups, guides, AI prompts, logs, WebKit store, DB & RPC = 0B",
            len(leaks) == 0 and db_clean and len(state["get_leaks"]) == 0,
            dict(
                vaultSecretInjected=True,
                scannedFiles=h.scans["files"],
                scannedResponses=h.scans["responses"],
                leaks=leaks,
                getLeaks=state["get_leaks"],
            ),
        )
    else:
        pattern_hits = h.scan_all_files_for_secret_patterns()
        h.check(
            "Axis 5 (Forensic Secret Pattern Scan, no Vault secret injected in real-provider Axis 1)",
            len(pattern_hits) == 0 and len(state["get_leaks"]) == 0,
            dict(
                vaultSecretInjected=False,
                scannedFiles=h.scans["files"],
                scannedResponses=h.scans["responses"],
                patternHits=pattern_hits,
                getLeaks=state["get_leaks"],
            ),
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, help="Path to signed OrcaLite.app bundle (default: CARGO_TARGET_DIR/release/bundle/macos/OrcaLite.app)")
    parser.add_argument("--provider", choices=("mock", "real"), default="mock", help="AI provider mode: mock (offline all 5 axes) or real (host CLI Axis 1)")
    parser.add_argument("--provider-agent", default="claude", help="Agent ID for autonomous AI resume (default: claude)")
    parser.add_argument("--report", type=Path, help="Write JSON report to this path")
    options = parser.parse_args()

    failure = None
    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
        h = Harness(Path(folder), options.app, options.provider, options.provider_agent)
        started = time.monotonic()
        try:
            run_phase11b(h)
        except (Exception, SystemExit) as error:
            failure = f"{type(error).__name__}: {error}"
            try:
                tail = [
                    {k: v for k, v in row.items() if k in ("event", "level", "data")}
                    for row in probe["read_log"](h.profile.data)[-25:]
                ]
                print("RECENT_EVENTS:", json.dumps(tail, ensure_ascii=False), file=sys.stderr)
            except Exception:
                pass
        try:
            h.stop_daemon()
        except (Exception, SystemExit) as error:
            failure = "; ".join(filter(None, [failure, f"cleanup: {error}"]))
        failed = [row["check"] for row in h.report if not row["ok"]]
        report = dict(
            app=str(h.bin_dir),
            scene=28,
            provider=options.provider,
            providerAgent=options.provider_agent,
            passed=len(h.report) - len(failed),
            failed=failed,
            error=failure,
            seconds=round(time.monotonic() - started, 1),
            metrics=h.metrics,
            scans=h.scans,
            checks=h.report,
        )
    text = json.dumps(report, indent=2, ensure_ascii=False)
    print(text)
    if options.report:
        options.report.parent.mkdir(parents=True, exist_ok=True)
        options.report.write_text(text + "\n")
    if failed or failure:
        raise SystemExit("FAILED: " + "; ".join([*failed, *([failure] if failure else [])]))


if __name__ == "__main__":
    main()
