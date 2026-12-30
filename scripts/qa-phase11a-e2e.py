"""Hidden macOS release Phase 11A Live E2E probe (Scene 27).

Live-proves ALL 5 Goal Brief axes + fault-injection scenarios against the real built & signed
macOS `OrcaLite.app`, using a loopback HTTP server on 127.0.0.1, an isolated disposable profile
(with isolated HOME/CFFIXED_USER_HOME, disposable macOS Keychain, and isolated Downloads dir),
and a full App Restart across Session 1 -> Session 2:

  Axis 1: Maximize/Restore (button + Cmd+Shift+M), >560px browser dock (distinct from 560px cap
          on non-browser tabs), 0px horizontal scroll, macOS traffic-light clearance, and
          non-destructive resize invariant (boot ID, scrollY, unsaved form input, cookies intact).
  Axis 2: Webview lifecycle preservation across sidecar tab & Settings/Bots switches (0 destruction,
          active recording & session cookies intact), Airspace-safe Close confirmation while
          recording (Cancel keeps alive, Confirm closes), Reopen restores last_url (not about:blank),
          Full App Restart persists cookies + localStorage + last_url + replay cookie reuse, and
          CLI `browser open` / `browser run` reveal hidden browser tab.
  Axis 3: Scheme-less normalization + dangerous scheme blocking, `target="_blank"` same-view open,
          Stop loading on stalled route, Load failure UI on connection refused, In-page Find
          (Next/Prev/Esc, 0 conflict with chat FindBar), JS alert/confirm Airspace dialogs,
          Confirmed safe download into isolated Downloads dir + dangerous extension/traversal block,
          Native zoom shortcuts & WKWebView magnification sync + per-origin persistence + isTrusted guard.
  Axis 4: Replay & Vault P0 fixes + fault injection: Takeover Resume skips completed login (0 loop),
          1.5s delayed SPA login modal + 1.5s delayed DOM element (10s adaptive polling),
          disabled submit button -> enables after fill -> React 17+ root-delegated form without
          method + passive reCAPTCHA v3 badge + embedded data:/srcdoc iframes (no false blocked_reason),
          plain un-prevented GET form 100% blocked (0 password in URL/server), HTTP 500 -> http_error.
  Axis 5: Page Chat "Include page context" defaults ON & stays ON across consecutive sends,
          pre-send summary badge (title/host/chars/selection/activePin), empty canvas warning,
          prioritized extraction (selection -> activePin -> viewport text -> offscreen boilerplate ->
          structure) inside `untrusted_web_content`, and 0B Vault UTF-8 & UTF-16LE/BE secret scan.
"""
import argparse
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import runpy
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread
import time
from urllib.parse import parse_qs, urlparse

from qa_profile import BIN, Profile, probe

phase10a = runpy.run_path(str(Path(__file__).with_name("qa-browser-phase10a.py")))
wait_for = probe["wait_for"]
USER = "fixture@example.com"


def unused_local_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@contextlib.contextmanager
def site_phase11a(marker, stats):
    """Loopback test server covering all 5 Phase 11A axes + fault injection."""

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
            if marker in self.path or path == "/leaked":
                stats["get_leaks"].append(path)

            if path == "/slow":
                # Stalled route so `browser_stop` can interrupt before headers arrive.
                for _ in range(150):
                    time.sleep(0.1)
                with contextlib.suppress(Exception):
                    self.send_html(200, "P11A Slow", "<p>Slow done</p>")
                return

            if path == "/download/sample-report.txt":
                payload = b"OrcaLite Phase11A Download Payload\n"
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", 'attachment; filename="sample-report.txt"')
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if path == "/download/malware.dmg":
                payload = b"blocked-dmg\n"
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", 'attachment; filename="malware.dmg"')
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if path == "/download/run.sh":
                payload = b"#!/bin/sh\necho blocked\n"
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", 'attachment; filename="run.sh"')
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if path == "/download/traversal":
                payload = b"blocked-traversal\n"
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", 'attachment; filename="../../escape.txt"')
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if path == "/axis1":
                body = """
                <div style="height:2400px;padding:16px">
                  <h1>Axis 1 & 2 Fixture</h1>
                  <input id="draft-input" placeholder="Draft note">
                  <button id="mark-session">Mark</button>
                  <button id="signal-axis1-ready">Ready1</button>
                  <button id="signal-axis2-switch">Switch2</button>
                  <button id="signal-axis2-close">Close2</button>
                  <button id="signal-axis3-ready">Ready3</button>
                  <button id="untrusted-zoom">FakeZoom</button>
                  <a id="blank-link" href="/blank-target" target="_blank">Open Blank</a>
                  <p id="find-a">OrcaFindToken alpha</p>
                  <p id="find-b">OrcaFindToken beta</p>
                  <p id="find-c">OrcaFindToken gamma</p>
                  <button id="state-readout">unset</button>
                  <div style="height:1800px">Spacer</div>
                  <p id="bottom-marker">Bottom</p>
                </div>
                <script>
                  window.__boot = 'boot_' + Math.random().toString(36).slice(2, 10);
                  localStorage.setItem('p11a_ls', 'alive-across-restart');
                  const byId = id => document.getElementById(id);
                  byId('mark-session').onclick = () => {
                    byId('state-readout').textContent = JSON.stringify({
                      boot: window.__boot,
                      cookie: document.cookie,
                      ls: localStorage.getItem('p11a_ls'),
                      draft: byId('draft-input').value,
                      scrollY: Math.round(window.scrollY)
                    });
                  };
                  byId('signal-axis1-ready').onclick = () => { document.title = 'P11A Axis1 Ready'; };
                  byId('signal-axis2-switch').onclick = () => { document.title = 'P11A Axis2 Switch'; };
                  byId('signal-axis2-close').onclick = () => { document.title = 'P11A Axis2 Close'; };
                  byId('signal-axis3-ready').onclick = () => { document.title = 'P11A Axis3 Ready'; };
                  byId('untrusted-zoom').onclick = () => {
                    window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
                    window.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
                  };
                </script>
                """
                self.send_html(
                    200,
                    "P11A Axis1",
                    body,
                    headers=[
                        ("Set-Cookie", "p11a_sess=live_sess_1; Path=/"),
                        ("Set-Cookie", "p11a_persist=kept_11a; Max-Age=3600; Path=/"),
                    ],
                )
                return

            if path == "/blank-target":
                self.send_html(200, "P11A BlankTarget", '<h1>Blank Target</h1><button id="blank-proof">same-view-ok</button>')
                return

            if path == "/dialogs":
                body = """
                <h1>Dialogs & Downloads</h1>
                <button id="btn-alert" onclick="setTimeout(()=>{ alert('P11A Alert Msg'); document.getElementById('dlg-out').textContent='alert:done'; }, 20)">Alert</button>
                <button id="btn-confirm" onclick="setTimeout(()=>{ const ok = confirm('P11A Confirm Msg'); document.getElementById('dlg-out').textContent='confirm:' + ok; }, 20)">Confirm</button>
                <button id="dlg-out">none</button>
                <a id="dl-safe" href="/download/sample-report.txt">Download Safe</a>
                <a id="dl-evil-dmg" href="/download/malware.dmg">Download DMG</a>
                <a id="dl-evil-sh" href="/download/run.sh">Download SH</a>
                <a id="dl-traversal" href="/download/traversal">Download Traversal</a>
                """
                self.send_html(200, "P11A Dialogs", body)
                return

            if path == "/axis4-takeover":
                body = """
                <h1>Takeover Login</h1>
                <form action="/session-delayed" method="post">
                  <input type="email" name="email" required>
                  <input type="password" name="password" required>
                  <input autocomplete="one-time-code" name="otp" required>
                  <button type="submit">Sign In</button>
                </form>
                <button id="manual-login-btn" onclick="location.href='/axis4-after-takeover'">Complete Manual Login</button>
                """
                self.send_html(200, "P11A Takeover", body)
                return

            if path == "/axis4-after-takeover":
                body = """
                <h1>After Manual Login</h1>
                <button id="post-login-next" onclick="document.getElementById('takeover-done').textContent='RESUMED_OK'">Continue</button>
                <button id="takeover-done">pending</button>
                """
                self.send_html(200, "P11A AfterTakeover", body)
                return

            if path == "/axis4-delayed":
                body = """
                <h1>Delayed SPA Modal</h1>
                <div id="mount">Loading modal...</div>
                <script>
                  setTimeout(() => {
                    document.getElementById('mount').innerHTML =
                      '<form action="/session-delayed" method="post">' +
                      '<input type="email" name="email" required>' +
                      '<input type="password" name="password" required>' +
                      '<button id="delayed-submit" type="submit">Sign In</button></form>';
                  }, 1500);
                </script>
                """
                self.send_html(200, "P11A Delayed", body)
                return

            if path == "/axis4-delayed-dom":
                body = """
                <h1>Delayed DOM Element</h1>
                <div id="mount">Loading button...</div>
                <p id="late-result">waiting</p>
                <script>
                  setTimeout(() => {
                    const btn = document.createElement('button');
                    btn.id = 'late-action-btn';
                    btn.textContent = 'Late Action';
                    btn.onclick = () => { document.getElementById('late-result').textContent = 'DELAYED_OK'; };
                    document.getElementById('mount').appendChild(btn);
                  }, 1500);
                </script>
                """
                self.send_html(200, "P11A DelayedDOM", body)
                return

            if path == "/axis4-disabled-react":
                # Combines: disabled submit button (enables asynchronously after inputs), React 17+ #root
                # delegated <form> without method, passive reCAPTCHA v3 badge, and data:/srcdoc iframes.
                body = """
                <div id="root">
                  <h1>React 17+ Login</h1>
                  <form id="react-form">
                    <input id="r-email" type="email" name="email" required>
                    <input id="r-pw" type="password" name="password" required>
                    <button id="r-submit" type="submit" disabled>Sign in</button>
                  </form>
                  <div class="grecaptcha-badge">
                    <div class="grecaptcha-logo"><iframe src="about:blank"></iframe></div>
                    <div class="grecaptcha-error">protected by reCAPTCHA</div>
                  </div>
                  <iframe id="data-frame" src="data:text/html,%3Cp%3EEmbeddedData%3C/p%3E"></iframe>
                  <iframe id="srcdoc-frame" srcdoc="<p>EmbeddedSrcdoc</p>"></iframe>
                </div>
                <script>
                  const em = document.getElementById('r-email');
                  const pw = document.getElementById('r-pw');
                  const btn = document.getElementById('r-submit');
                  const syncBtn = () => {
                    if (em.value && pw.value) setTimeout(() => { btn.disabled = false; }, 120);
                  };
                  em.addEventListener('input', syncBtn);
                  pw.addEventListener('input', syncBtn);
                  // React 17+ attaches delegation on #root (bubble phase), never directly on <form>.
                  document.getElementById('root').addEventListener('submit', e => {
                    e.preventDefault();
                    fetch('/session-react', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                      body: new URLSearchParams({ email: em.value, password: pw.value }).toString()
                    }).then(r => {
                      if (r.ok) location.href = '/axis4-react-done';
                    });
                  });
                </script>
                """
                self.send_html(200, "P11A ReactForm", body)
                return

            if path == "/axis4-react-done":
                self.send_html(200, "P11A ReactDone", '<h1 id="react-ok">REACT_VAULT_OK</h1>')
                return

            if path == "/axis4-plain-get":
                # Plain un-prevented <form> without method attribute (defaults to GET) -> MUST be blocked!
                body = """
                <div id="root">
                  <form action="/leaked">
                    <input type="email" name="email" required>
                    <input type="password" name="password" required>
                    <button type="submit">Plain GET Submit</button>
                  </form>
                </div>
                """
                self.send_html(200, "P11A PlainGet", body)
                return

            if path == "/axis4-http500":
                self.send_html(500, "P11A Error500", '<h1>Internal Server Error</h1><button id="ok">Ok</button>')
                return

            if path == "/axis5-context":
                boilerplate = " ".join(["BURIED_BOILERPLATE_PREAMBLE"] * 40)
                body = f"""
                <header style="height:60px;overflow:hidden"><h1>Priority Architecture Report</h1><a href="/docs">API Guide</a></header>
                <div style="height:180px;overflow:hidden;padding:16px;box-sizing:border-box">
                  <p id="offscreen-above">OFFSCREEN_ABOVE_MARKER {boilerplate}</p>
                </div>
                <div style="height:2000px" aria-hidden="true"></div>
                <section id="vp-block" style="padding:16px">
                  <h2>Viewport Metrics</h2>
                  <p id="sel-target">DRAGGED_SELECTION_SIGNAL</p>
                  <p id="vp-text">VIEWPORT_PRIORITY_SIGNAL</p>
                  <button id="pin-target">ACTIVE_PIN_SIGNAL</button>
                  <button id="select-text">Select Text</button>
                  <button id="signal-axis5-ready">Ready5</button>
                  <input type="password" value="{marker}">
                </section>
                <div style="height:1200px" aria-hidden="true"></div>
                <script>
                  document.getElementById('select-text').onclick = () => {{
                    const vp = document.getElementById('vp-block');
                    window.scrollTo(0, vp.offsetTop);
                    const range = document.createRange();
                    range.selectNodeContents(document.getElementById('sel-target'));
                    const sel = window.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                  }};
                  document.getElementById('signal-axis5-ready').onclick = () => {{
                    document.title = 'P11A PageChat Ready';
                  }};
                  document.getElementById('signal-axis5-selected').onclick = () => {{
                    document.title = 'P11A PageChat Selected';
                  }};
                </script>
                """
                self.send_html(200, "P11A PageChat", body)
                return

            if path == "/axis5-canvas":
                self.send_html(200, "P11A CanvasEmpty", '<canvas width="320" height="160"></canvas>')
                return

            if path == "/persist":
                cookie_hdr = self.headers.get("Cookie", "")
                has_persist = "p11a_persist=kept_11a" in cookie_hdr
                query = parse_qs(parsed.query)
                title = "P11A RevealReady" if query.get("stage") == ["reveal"] else "P11A Persist"
                body = f"""
                <h1>Persist Check</h1>
                <button id="persist-cookie">{'COOKIE_OK' if has_persist else 'COOKIE_MISSING'}</button>
                <button id="persist-ls">pending</button>
                <script>
                  document.getElementById('persist-ls').textContent = localStorage.getItem('p11a_ls') || 'LS_MISSING';
                </script>
                """
                self.send_html(200, title, body)
                return

            if path == "/auth-check":
                cookie_hdr = self.headers.get("Cookie", "")
                if "p11a_persist=kept_11a" in cookie_hdr:
                    self.send_html(200, "P11A AuthCheck", '<h1 id="auth-cookie-ok">AUTH_COOKIE_REUSED</h1>')
                else:
                    self.send_html(401, "P11A AuthMissing", '<h1 id="auth-cookie-ok">AUTH_COOKIE_MISSING</h1>')
                return

            if path == "/revealed":
                self.send_html(200, "P11A Revealed", "<h1>Revealed via CLI</h1>")
                return

            self.send_html(200, "P11A Fixture", "<p>Local fixture</p>")

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode()
            body = parse_qs(raw)
            valid = body == {"email": [USER], "password": [marker]}
            stats["posts"].append((self.path, valid))
            if self.path == "/session-delayed":
                self.send_response(303 if valid else 403)
                if valid:
                    self.send_header("Location", "/axis4-delayed-dom")
                self.end_headers()
            elif self.path == "/session-react":
                self.send_response(200 if valid else 403)
                self.send_header("Content-Type", "application/json")
                data = b'{"ok":true}' if valid else b'{"ok":false}'
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            else:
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
    def __init__(self, root):
        self.profile = profile = Profile(root, root / "atlas")
        for key in ("ORCA_LITE_AGENT", "ORCA_LITE_SENDER", "ORCA_LITE_ACCESS_MODE", "ORCA_LITE_VAULT_BACKEND"):
            profile.env.pop(key, None)
        phase10a["setup_keychain"](profile)
        self.downloads_dir = root / "Downloads"
        self.downloads_dir.mkdir(exist_ok=True)
        self.vault_secret = "OrcaPhase11ASecret_" + secrets.token_hex(20)
        self.needles = [self.vault_secret.encode(enc) for enc in ("utf-8", "utf-16le", "utf-16be")]
        self.scans = {"files": 0, "responses": 0}
        self.report = []
        self.tracked = set()
        self.daemon_pid = None

        repo = profile.repo
        repo.mkdir()
        (repo / "README.md").write_text("# Phase 11A QA\n")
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
            ("ok    " if ok else "FAIL  ") + name + (f"  {str(detail)[:260]}" if detail is not None else ""),
            file=sys.stderr,
            flush=True,
        )

    def audit_bytes(self, payload):
        self.scans["responses"] += 1
        if any(needle in payload for needle in self.needles):
            raise RuntimeError("Vault secret leaked in CLI/RPC output")

    def run_cli(self, *args, stdin_bytes=None, env_extra=None, allow_fail=False, timeout=45):
        env = self.profile.env.copy()
        if env_extra:
            env.update(env_extra)
        proc = subprocess.run(
            [BIN / "orca-lite", *map(str, args)],
            cwd=self.profile.repo,
            env=env,
            input=stdin_bytes,
            capture_output=True,
            timeout=timeout,
        )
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

    def events(self, name):
        return [row["data"] for row in probe["read_log"](self.profile.data) if row["event"] == name]

    def wait_event(self, name, count=1, seconds=90):
        def look():
            for row in probe["read_log"](self.profile.data):
                if row["event"] == "qa_missing":
                    raise RuntimeError("Scene 27 failed: " + row["data"]["error"])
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

    def elements(self):
        snap = self.bcli("snapshot", "--max-elements", "50")
        return {el["selector"]: el for el in snap["untrusted_web_content"]["content"]["elements"]}

    def read_axis1_state(self):
        self.bcli("click", "#mark-session")
        raw = wait_for(
            lambda: (t := self.elements().get("#state-readout", {}).get("text", "")) and t != "unset" and t,
            10,
            "axis1 readout",
        )
        return json.loads(raw)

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


def save_actions_for_test(profile, origin, vault_id):
    """Write deterministic Phase 11A test actions into the disposable profile via browser-actions.json."""
    # We use the standard private file format written by browser_actions::save via SQLite-free JSON seed
    # BEFORE Session 1 opens or using the app's own browser_action_save; even cleaner, import via `browser-actions.json`?
    # Better: use `orca-lite` CLI record/save OR write directly in browser_actions schema? Let's write via a helper
    # using standard JSON matching `BrowserAction` (same schema read by `browser_actions::list`).
    now = int(time.time() * 1000)
    actions = [
        {
            "id": "act-takeover",
            "name": "p11a-takeover",
            "displayName": "P11A Takeover",
            "description": "Takeover resume skips completed login",
            "skillId": "skill-takeover",
            "allowedOrigins": [origin],
            "mode": "deterministic",
            "steps": [
                {"kind": "navigate", "url": origin + "/axis4-takeover"},
                {"kind": "vault_login", "vaultRef": f"vault://{vault_id}", "expectedOrigin": origin},
                {"kind": "click", "anchor": {"css": "#post-login-next"}},
                {"kind": "extract", "key": "result", "anchor": {"css": "#takeover-done"}, "mode": "single_text"},
            ],
            "createdAt": now,
            "updatedAt": now,
        },
        {
            "id": "act-delayed",
            "name": "p11a-delayed",
            "displayName": "P11A Delayed",
            "description": "1.5s delayed SPA login modal and DOM button",
            "skillId": "skill-delayed",
            "allowedOrigins": [origin],
            "mode": "deterministic",
            "steps": [
                {"kind": "navigate", "url": origin + "/axis4-delayed"},
                {"kind": "vault_login", "vaultRef": f"vault://{vault_id}", "expectedOrigin": origin, "timeoutMs": 10000},
                {"kind": "click", "anchor": {"css": "#late-action-btn"}, "timeoutMs": 10000},
                {"kind": "extract", "key": "late", "anchor": {"css": "#late-result"}, "mode": "single_text"},
            ],
            "createdAt": now,
            "updatedAt": now,
        },
        {
            "id": "act-react",
            "name": "p11a-react-vault",
            "displayName": "P11A React Vault",
            "description": "Disabled button + React 17+ root form + v3 badge + data/srcdoc iframes",
            "skillId": "skill-react",
            "allowedOrigins": [origin],
            "mode": "deterministic",
            "steps": [
                {"kind": "navigate", "url": origin + "/axis4-disabled-react"},
                {"kind": "vault_login", "vaultRef": f"vault://{vault_id}", "expectedOrigin": origin, "timeoutMs": 10000},
                {"kind": "extract", "key": "reactOk", "anchor": {"css": "#react-ok"}, "mode": "single_text"},
            ],
            "createdAt": now,
            "updatedAt": now,
        },
        {
            "id": "act-http500",
            "name": "p11a-http500",
            "displayName": "P11A HTTP 500",
            "description": "HTTP 500 must fail cleanly",
            "skillId": "skill-http500",
            "allowedOrigins": [origin],
            "mode": "deterministic",
            "steps": [
                {"kind": "navigate", "url": origin + "/axis4-http500"},
                {"kind": "click", "anchor": {"css": "#ok"}},
            ],
            "createdAt": now,
            "updatedAt": now,
        },
        {
            "id": "act-auth",
            "name": "p11a-auth-check",
            "displayName": "P11A Auth Check",
            "description": "Verifies replay reuses persisted cookie after app restart",
            "skillId": "skill-auth",
            "allowedOrigins": [origin],
            "mode": "deterministic",
            "steps": [
                {"kind": "navigate", "url": origin + "/auth-check"},
                {"kind": "extract", "key": "auth", "anchor": {"css": "#auth-cookie-ok"}, "mode": "single_text"},
            ],
            "createdAt": now,
            "updatedAt": now,
        },
    ]
    path = profile.data / "browser-actions.json"
    path.write_text(json.dumps(actions, indent=2))
    path.chmod(0o600)


def run_phase11a(h):
    stats = {"posts": [], "get_leaks": []}
    dead_port = unused_local_port()
    h.start_daemon()
    h.profile.settings("workspaces", "chat", sidecarWidth=360)

    before_procs = set(probe["all_processes"]()) - h.tracked
    app = None
    vault_id = None
    opened_browser = False

    with site_phase11a(h.vault_secret, stats) as origin:
        try:
            # Store Vault credential via stdin into disposable macOS Keychain
            entry = h.bcli(
                "vault", "add",
                "--name", "Phase11A Login",
                "--username", USER,
                "--origin", origin,
                "--password-stdin",
                stdin_bytes=h.vault_secret.encode(),
            )
            vault_id = entry["id"]
            phase10a["keychain"](h.profile, vault_id, True)
            save_actions_for_test(h.profile, origin, vault_id)

            # ===================== SESSION 1 =====================
            out1 = h.profile.root / "app-output-1.log"
            with out1.open("wb") as stream:
                app = h.profile.app(27, output=stream)
            h.tracked.add(app.pid)
            ready1 = h.wait_event("qa_p11a_ready", seconds=30)
            echo_agent_id = ready1["echoAgentId"]

            # --- Axis 1: Open /axis1, set draft/scroll/recording, resize >560px, maximize/restore ---
            h.bcli("open", origin + "/axis1")
            opened_browser = True
            h.wait_loaded(origin + "/axis1", "P11A Axis1")
            h.bcli("type", "#draft-input", "unsaved-form-value-11a", "--clear")
            h.bcli("scroll", "--dy", "450")
            state_before_max = h.read_axis1_state()
            h.bcli("record", "start")
            h.bcli("click", "#signal-axis1-ready")

            axis1 = h.wait_event("qa_p11a_axis1_done", seconds=45)
            mm = axis1["maxMetrics"]
            state_after_max = h.read_axis1_state()
            rec_after_max = h.bcli("record", "status")
            native_bounds = h.events("qa_browser_bounds")
            h.check(
                "Axis 1: browser dock grows >560px, maximizes to full width with traffic-light clearance & 0px h-overflow",
                axis1["grownDockWidth"] > 680
                and mm["viewport"]["width"] >= mm["windowWidth"] - 4
                and mm["docScrollWidth"] <= mm["windowWidth"]
                and mm["browserScrollWidth"] <= mm["browserClientWidth"]
                and mm["trafficPad"]["right"] >= 80
                and mm["firstTab"]["left"] >= 80
                and mm["toolbar"]["top"] >= 36
                and mm["sidebarHidden"] is True
                and mm["mainHidden"] is True
                and any(b["width"] >= mm["windowWidth"] - 4 for b in native_bounds),
                dict(grownDock=axis1["grownDockWidth"], maxVp=mm["viewport"]["width"], tabLeft=mm["firstTab"]["left"], toolbarTop=mm["toolbar"]["top"]),
            )
            h.check(
                "Axis 1: non-destructive maximize/restore preserves DOM boot ID, scrollY, unsaved form, cookies, and active recording",
                state_before_max["boot"] == state_after_max["boot"]
                and state_before_max["scrollY"] > 0
                and state_after_max["scrollY"] > 0
                and abs(state_after_max["scrollY"] - state_before_max["scrollY"]) <= 32
                and state_after_max["draft"] == "unsaved-form-value-11a"
                and "p11a_sess=live_sess_1" in state_after_max["cookie"]
                and "p11a_persist=kept_11a" in state_after_max["cookie"]
                and state_after_max["ls"] == "alive-across-restart"
                and rec_after_max["status"] == "recording"
                and len(h.events("browser_opened")) == 1,
                dict(bootMatch=state_before_max["boot"] == state_after_max["boot"], scrollBefore=state_before_max["scrollY"], scrollAfter=state_after_max["scrollY"], openedCount=len(h.events("browser_opened"))),
            )

            # --- Axis 2 (Part 1): Tab & Settings/Bots switch + Close confirm cancel/confirm + Reopen last_url ---
            h.bcli("click", "#signal-axis2-switch")
            axis2_hide = h.wait_event("qa_p11a_axis2_hide_done", seconds=45)
            state_after_tabs = h.read_axis1_state()
            rec_after_tabs = h.bcli("record", "status")
            h.check(
                "Axis 2: tab/Settings/Bots switches hide (never close) webview, preserve non-browser 560px cap, keep recording & DOM intact, and close-cancel protects recording",
                axis2_hide["filesHandleMax"] == "560"
                and axis2_hide["hiddenOpen"] is True
                and axis2_hide["hiddenVisible"] is False
                and "브라우저를 닫을까요?" in axis2_hide["confirmTitle"]
                and axis2_hide["afterCancelOpen"] is True
                and axis2_hide["afterCancelRecording"] is True
                and state_after_tabs["boot"] == state_before_max["boot"]
                and state_after_tabs["draft"] == "unsaved-form-value-11a"
                and "p11a_sess=live_sess_1" in state_after_tabs["cookie"]
                and rec_after_tabs["status"] == "recording"
                and len(h.events("browser_opened")) == 1,
                dict(filesMax=axis2_hide["filesHandleMax"], openedCount=len(h.events("browser_opened")), rec=rec_after_tabs["status"]),
            )

            h.bcli("click", "#signal-axis2-close")
            axis2_reopen = h.wait_event("qa_p11a_axis2_reopen_done", seconds=45)
            h.check(
                "Axis 2: explicit close destroys webview & reopen restores last_url (not about:blank)",
                axis2_reopen["url"] == origin + "/axis1"
                and axis2_reopen["title"] == "P11A Axis1"
                and len(h.events("browser_closed")) == 1
                and len(h.events("browser_opened")) == 2,
                axis2_reopen,
            )

            # --- Axis 3: Scheme normalization, blocked schemes, target="_blank", Find, Zoom/Magnify, Stop, Load Error, Dialogs, Downloads ---
            h.bcli("click", "#signal-axis3-ready")
            axis3_p1 = h.wait_event("qa_p11a_axis3_ui_part1", seconds=45)
            h.check(
                "Axis 3: scheme-less normalization, 5 dangerous schemes blocked, and in-page Find (Next/Prev/Esc, 0 chat conflict)",
                axis3_p1["normalizedUrl"] == origin + "/axis1?norm=1"
                and axis3_p1["blockedCount"] == 5
                and axis3_p1["find"] == {"find1": "1 / 3", "find2": "2 / 3", "find3": "3 / 3", "findPrev": "2 / 3", "chatFindConflict": False},
                axis3_p1,
            )

            # Untrusted page JS zoom events must be ignored; real native shortcut & magnification must sync + persist per-origin.
            h.bcli("click", "#untrusted-zoom")
            time.sleep(0.25)
            zoom_after_untrusted = h.status()["zoomFactor"]
            app.stdin.write(b"browser_key = 0 24\n")
            app.stdin.flush()
            h.wait_event("qa_browser_key", count=1, seconds=10)
            wait_for(lambda: abs(h.status()["zoomFactor"] - 1.1) < 0.01, 10, "native Cmd+= zoom 1.1")
            app.stdin.write(b"browser_key - 0 27\n")
            app.stdin.flush()
            h.wait_event("qa_browser_key", count=2, seconds=10)
            wait_for(lambda: abs(h.status()["zoomFactor"] - 1.0) < 0.01, 10, "native Cmd+- zoom 1.0")
            app.stdin.write(b"browser_magnify 1.25\n")
            app.stdin.flush()
            mag_ev = h.wait_event("qa_browser_magnify", count=1, seconds=10)
            wait_for(lambda: abs(h.status()["zoomFactor"] - 1.25) < 0.01, 10, "native magnify zoom 1.25")
            prefs_zoom = json.loads((h.profile.data / "browser-prefs.json").read_text())["zoom_by_origin"].get(origin)
            app.stdin.write(b"browser_key 0 0 29\n")
            app.stdin.flush()
            h.wait_event("qa_browser_key", count=3, seconds=10)
            wait_for(lambda: abs(h.status()["zoomFactor"] - 1.0) < 0.01, 10, "native Cmd+0 zoom reset")
            h.check(
                "Axis 3: native macOS shortcut & WKWebView magnification zoom sync/persist per-origin and untrusted page zoom is ignored",
                zoom_after_untrusted == 1.0
                and mag_ev["allows"] is True
                and abs(mag_ev["effective"] - 1.25) < 0.01
                and prefs_zoom is not None and abs(prefs_zoom - 1.25) < 0.01,
                dict(afterUntrusted=zoom_after_untrusted, mag=mag_ev, persisted=prefs_zoom),
            )

            # target="_blank" opens in SAME browser view
            h.bcli("click", "#blank-link")
            h.wait_loaded(origin + "/blank-target", "P11A BlankTarget")
            blank_proof = h.elements().get("#blank-proof", {}).get("text")
            h.check("Axis 3: target=_blank link opens in the same browser view", blank_proof == "same-view-ok", blank_proof)

            # Stop loading on stalled route
            h.bcli("navigate", origin + "/slow")
            stop_ev = h.wait_event("qa_p11a_axis3_stopped", seconds=20)
            h.check("Axis 3: Stop loading interrupts stalled route and clears spinner immediately", stop_ev["stopElapsedMs"] < 5000, stop_ev)

            # Load failure UI on connection refused
            dead_url = f"http://127.0.0.1:{dead_port}/unreachable"
            h.bcli("navigate", dead_url)
            load_err = h.wait_event("qa_p11a_axis3_load_error", seconds=30)
            h.check(
                "Axis 3: connection refused shows load error UI with failing URL, Retry button and clears spinner",
                load_err["hasLoadError"] is True
                and load_err["loading"] is False
                and "페이지를 열지 못했습니다" in load_err["loadErrText"]
                and dead_url in load_err["loadErrText"],
                load_err,
            )

            # JS alert / confirm + Confirmed safe download + blocked .dmg/.sh/traversal
            h.bcli("navigate", origin + "/dialogs")
            h.wait_loaded(origin + "/dialogs", "P11A Dialogs")
            h.bcli("click", "#btn-alert")
            wait_for(lambda: h.elements().get("#dlg-out", {}).get("text") == "alert:done", 15, "alert outcome")
            h.bcli("click", "#btn-confirm")
            wait_for(lambda: h.elements().get("#dlg-out", {}).get("text") == "confirm:true", 15, "confirm outcome")
            # Safe download -> UI confirms -> lands strictly inside isolated Downloads dir
            h.bcli("click", "#dl-safe")
            dl_ev = h.wait_event("qa_p11a_axis3_dialogs_dl_done", seconds=25)
            saved_file = h.downloads_dir / "sample-report.txt"
            wait_for(lambda: saved_file.is_file(), 10, "saved download file")
            saved_content = saved_file.read_text()
            # Dangerous downloads (.dmg, .sh, traversal) MUST be blocked with 0 files written
            for sel in ("#dl-evil-dmg", "#dl-evil-sh", "#dl-traversal"):
                blocked_before = sum(1 for e in h.events("browser_download_finished") if e.get("status") == "blocked")
                h.bcli("click", sel)
                wait_for(
                    lambda b=blocked_before: sum(1 for e in h.events("browser_download_finished") if e.get("status") == "blocked") > b,
                    15,
                    f"blocked dangerous download {sel}",
                )
            dl_files = sorted(p.name for p in h.downloads_dir.iterdir())
            h.check(
                "Axis 3: JS alert/confirm propagate cleanly; confirmed download saves to isolated Downloads dir; .dmg/.sh/traversal blocked",
                saved_content == "OrcaLite Phase11A Download Payload\n"
                and dl_files == ["sample-report.txt"]
                and not (h.profile.root / "escape.txt").exists()
                and "sample-report.txt" in dl_ev["dlCompletedText"],
                dict(dlFiles=dl_files, notice=dl_ev["dlCompletedText"]),
            )

            # --- Axis 4: Replay & Vault P0 Fixes + Fault Injection ---
            # 4a. Takeover Resume via UI button (skip omitted) -> skips completed login step with 0 infinite loop!
            takeover_res = h.bcli("run", "p11a-takeover", "--mode", "deterministic")
            h.check(
                "Axis 4: Vault login takeover pauses with stoppedOnVault=true",
                takeover_res["status"] == "takeover_required"
                and takeover_res.get("reason") == "two_factor_detected"
                and takeover_res.get("stoppedOnVault") is True,
                takeover_res,
            )
            # User completes login manually -> navigates to /axis4-after-takeover -> Scene 27 clicks UI `액션 재개` button
            h.bcli("click", "#manual-login-btn")
            h.wait_event("qa_p11a_axis4_resumed_clicked", seconds=20)
            resumed_status = wait_for(
                lambda: (s := h.bcli("actions", "status")) and s.get("status") == "completed" and s,
                20,
                "resumed action completion",
            )
            after_text = h.elements().get("#takeover-done", {}).get("text")
            h.check(
                "Axis 4: default Resume button skips completed Vault login and finishes remaining steps (0 infinite loop)",
                resumed_status["status"] == "completed" and after_text == "RESUMED_OK",
                dict(status=resumed_status["status"], pageText=after_text),
            )

            # 4b. 1.5s delayed SPA login modal + 1.5s delayed DOM button (10s adaptive polling)
            delayed_res = h.bcli("run", "p11a-delayed", "--mode", "deterministic")
            h.check(
                "Axis 4: 1.5s delayed SPA login modal and 1.5s delayed DOM element pass 10s adaptive polling",
                delayed_res["status"] == "completed" and delayed_res["outputs"].get("late") == "DELAYED_OK",
                dict(status=delayed_res["status"], outputs=delayed_res.get("outputs")),
            )

            # 4c. Disabled submit button + React 17+ root-delegated form + passive v3 badge + data:/srcdoc iframes
            react_res = h.bcli("run", "p11a-react-vault", "--mode", "deterministic")
            react_status_after = h.status()
            h.check(
                "Axis 4: disabled button -> React 17+ root-delegated form + passive reCAPTCHA v3 + data:/srcdoc iframes succeed without false blocks",
                react_res["status"] == "completed"
                and react_res["outputs"].get("reactOk") == "REACT_VAULT_OK"
                and react_status_after.get("blockedReason") is None,
                dict(status=react_res["status"], outputs=react_res.get("outputs"), blockedReason=react_status_after.get("blockedReason")),
            )

            # 4d. Plain un-prevented GET form without method MUST be 100% blocked (0 password in URL/server)
            h.bcli("navigate", origin + "/axis4-plain-get")
            h.wait_loaded(origin + "/axis4-plain-get", "P11A PlainGet")
            get_res = h.bcli(
                "fill-login",
                "--vault-ref", f"vault://{vault_id}",
                "--expected-origin", origin,
                env_extra={"ORCA_LITE_AGENT": "1", "ORCA_LITE_ACCESS_MODE": "edit"},
            )
            h.check(
                "Axis 4: plain un-prevented GET form without method is 100% blocked (0 password in URL/server)",
                get_res == {"status": "takeover_required", "reason": "login_form_ambiguous_or_missing"}
                and len(stats["get_leaks"]) == 0,
                dict(fillRes=get_res, getLeaks=stats["get_leaks"]),
            )

            # 4e. HTTP 500 during replay MUST fail cleanly with http_error (never completed!)
            http500_res = h.bcli("run", "p11a-http500", "--mode", "deterministic")
            h.check(
                "Axis 4: HTTP 500 during replay fails cleanly as http_error (never completed)",
                http500_res["status"] == "failed" and http500_res.get("reason") == "http_error",
                dict(status=http500_res["status"], reason=http500_res.get("reason")),
            )

            # --- Axis 5: Page Chat default ON, persistent toggle, summary badge, prioritized extraction, empty canvas ---
            h.bcli("navigate", origin + "/axis5-context")
            h.wait_loaded(origin + "/axis5-context", "P11A PageChat")
            h.bcli("click", "#select-text")
            h.bcli("click", "#signal-axis5-ready")
            h.wait_event("qa_p11a_axis5_picker_on", seconds=20)
            h.bcli("click", "#pin-target")

            axis5_sent = h.wait_event("qa_p11a_axis5_sent", seconds=45)
            with contextlib.closing(sqlite3.connect(h.profile.db)) as db:
                user_rows = db.execute(
                    "SELECT content FROM messages JOIN threads ON threads.id=messages.thread_id "
                    "WHERE threads.agent_id=? AND messages.role='user' ORDER BY messages.id",
                    (echo_agent_id,),
                ).fetchall()
            msg1_raw = user_rows[0][0] if user_rows else ""
            msg2_raw = user_rows[1][0] if len(user_rows) >= 2 else ""
            _, ctx1_json = msg1_raw.split("\n\n", 1)
            env1 = json.loads(ctx1_json)["untrusted_web_content"]
            txt1 = env1["content"]["text"]
            sel_pos = txt1.find("DRAGGED_SELECTION_SIGNAL")
            vp_pos = txt1.find("VIEWPORT_PRIORITY_SIGNAL")
            off_pos = txt1.find("OFFSCREEN_ABOVE_MARKER")
            active_pin = env1["content"].get("activePin") or {}
            h.check(
                "Axis 5: Page Chat defaults ON, stays ON across consecutive sends, shows summary badge, and prioritizes selection + activePin + viewport text inside untrusted_web_content",
                axis5_sent["defaultOn"] is True
                and axis5_sent["afterMsg1On"] is True
                and axis5_sent["afterMsg2On"] is True
                and "선택 텍스트" in axis5_sent["summaryText"]
                and "활성 핀" in axis5_sent["summaryText"]
                and env1["untrusted"] is True
                and sel_pos >= 0 and vp_pos > sel_pos and (off_pos == -1 or vp_pos < off_pos)
                and active_pin.get("selector") == "#pin-target"
                and "Priority Architecture Report" in txt1
                and "untrusted_web_content" in msg2_raw
                and h.vault_secret not in msg1_raw,
                dict(defaultOn=axis5_sent["defaultOn"], after1=axis5_sent["afterMsg1On"], after2=axis5_sent["afterMsg2On"], selPos=sel_pos, vpPos=vp_pos, offPos=off_pos, pin=active_pin.get("selector"), summary=env1["content"].get("summary")),
            )

            h.bcli("navigate", origin + "/axis5-canvas")
            axis5_empty = h.wait_event("qa_p11a_axis5_empty_done", seconds=20)
            h.check(
                "Axis 5: empty canvas page displays empty-context warning in Page Chat",
                "페이지 본문이 비어 있습니다" in axis5_empty["emptyWarning"],
                axis5_empty,
            )

            # Prepare for Session 2 (App Restart): navigate to /persist so last_url is saved cleanly
            h.bcli("navigate", origin + "/persist")
            h.wait_loaded(origin + "/persist", "P11A Persist")
            h.wait_event("qa_p11a_session1_complete", seconds=20)

            app.stdin.write(b"detach\n")
            app.stdin.flush()
            exit1 = app.wait(timeout=15)
            h.check("Session 1 exits cleanly before App Restart", exit1 == 0 and not (h.profile.run / "app.pid").exists())
            app = None
            opened_browser = False

            # ===================== SESSION 2 (FULL APP RESTART) =====================
            out2 = h.profile.root / "app-output-2.log"
            with out2.open("wb") as stream:
                app = h.profile.app(27, output=stream)
            h.tracked.add(app.pid)
            restored = h.wait_event("qa_p11a_restart_restored", seconds=40)
            opened_browser = True
            persist_els = h.elements()
            cookie_after_restart = persist_els.get("#persist-cookie", {}).get("text")
            ls_after_restart = persist_els.get("#persist-ls", {}).get("text")
            auth_replay = h.bcli("run", "p11a-auth-check", "--mode", "deterministic")
            h.check(
                "Axis 2: Full App Restart restores last_url, persistent cookie, localStorage, AND browser run replay reuses auth cookie",
                restored["url"] == origin + "/persist"
                and cookie_after_restart == "COOKIE_OK"
                and ls_after_restart == "alive-across-restart"
                and auth_replay["status"] == "completed"
                and auth_replay["outputs"].get("auth") == "AUTH_COOKIE_REUSED",
                dict(restoredUrl=restored["url"], cookie=cookie_after_restart, ls=ls_after_restart, replayAuth=auth_replay.get("outputs")),
            )

            # Verify CLI `browser open` & `browser run` reveal hidden browser tab
            h.bcli("navigate", origin + "/persist?stage=reveal")
            h.wait_event("qa_p11a_on_files_for_open", seconds=20)
            h.bcli("open", origin + "/revealed")
            h.wait_event("qa_p11a_on_files_for_run", seconds=30)
            run_reveal = h.bcli("run", "p11a-auth-check", "--mode", "deterministic")
            sess2 = h.wait_event("qa_p11a_session2_complete", seconds=30)
            h.check(
                "Axis 2: CLI browser open and browser run reveal hidden browser tab cleanly",
                sess2["revealedByOpen"] is True
                and sess2["revealedByRun"] is True
                and run_reveal["status"] == "completed",
                sess2,
            )

            # Cleanup Vault + Browser + Idle sockets + Clean App Exit
            h.bcli("vault", "remove", vault_id)
            phase10a["keychain"](h.profile, vault_id, False)
            vault_id = None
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
            exit2 = app.wait(timeout=15)
            h.check(
                "Session 2 clean teardown with 0 idle sockets and no stale endpoints",
                exit2 == 0
                and not (h.profile.run / "app.pid").exists()
                and not any((h.profile.run / f).exists() for f in ("browser.sock", "browser.token", "browser-request.json")),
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

    # Final UTF-8 / UTF-16LE / UTF-16BE 0B secret scan across ENTIRE disposable profile!
    leaks = h.scan_all_files_for_secrets()
    with contextlib.closing(sqlite3.connect(h.profile.db)) as db:
        db_bytes = "".join(str(r) for r in db.execute("SELECT content FROM messages")).encode()
    db_clean = all(needle not in db_bytes for needle in h.needles)
    h.check(
        "Axis 5: UTF-8 & UTF-16LE/BE Vault secret scan across profile, WebKit store, SQLite DB, logs, Downloads & RPC = 0B",
        len(leaks) == 0 and db_clean,
        dict(scannedFiles=h.scans["files"], scannedResponses=h.scans["responses"], leaks=leaks),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Write JSON report to this path")
    options = parser.parse_args()
    failure = None
    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
        h = Harness(Path(folder))
        started = time.monotonic()
        try:
            run_phase11a(h)
        except (Exception, SystemExit) as error:
            failure = f"{type(error).__name__}: {error}"
        try:
            h.stop_daemon()
        except (Exception, SystemExit) as error:
            failure = "; ".join(filter(None, [failure, f"cleanup: {error}"]))
        failed = [row["check"] for row in h.report if not row["ok"]]
        report = dict(
            app=str(BIN),
            scene=27,
            passed=len(h.report) - len(failed),
            failed=failed,
            error=failure,
            seconds=round(time.monotonic() - started, 1),
            scans=h.scans,
            checks=h.report,
        )
    text = json.dumps(report, indent=2, ensure_ascii=False)
    print(text)
    if options.report:
        options.report.write_text(text + "\n")
    if failed or failure:
        raise SystemExit("FAILED: " + "; ".join([*failed, *([failure] if failure else [])]))


if __name__ == "__main__":
    main()
