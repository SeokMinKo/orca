"""Runs the built app, daemon and CLI of Item 520 end to end in a disposable profile: model and effort of every agent,
one list of skills, and questions that take along what the user sees.

The agents are stand-ins with the names of the real ones. They write down exactly what they were started with and what
they were told; no provider is asked. Needs a release bundle (scripts/build-release-app.sh). Prints a JSON report.
"""
import argparse
import contextlib
import json
from pathlib import Path
import runpy
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

from qa_profile import BIN, Profile, probe

phase10a = runpy.run_path(str(Path(__file__).with_name("qa-browser-phase10a.py")))
wait_for = probe["wait_for"]
AGENTS = ("claude", "codex", "agy", "gemini", "opencode")
AGENT = r'''#!%(python)s
import json, os, re, sys
from pathlib import Path
name, args = Path(sys.argv[0]).name, sys.argv[1:]
if "--version" in args:
    sys.exit(print("0.0.0 stand-in"))
stdin = sys.stdin.read()
found = re.findall(r"scenario=(\w+)", stdin + " ".join(args))
scenario = found[-1] if found else None
with open(Path(sys.argv[0]).parent / "calls.jsonl", "a") as log:
    log.write(json.dumps(dict(agent=name, scenario=scenario, args=args, stdin=stdin)) + "\n")
answer = f"answered {scenario}"
def say(**event):
    print(json.dumps(event), flush=True)
if name == "codex":
    say(type="thread.started", thread_id="codex-session")
    say(type="item.completed", item=dict(type="agent_message", text=answer))
elif name == "claude":
    say(type="system", subtype="init", session_id="claude-session")
    say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text=answer)))
    say(type="result", is_error=False, result=answer, session_id="claude-session")
elif name == "gemini":
    print(answer)
'''
DEFAULTS = {
    "claude": ("opus", "high", ["--model", "opus", "--effort", "high"]),
    "codex": ("gpt-5", "low", ["exec", "-m", "gpt-5", "-c", "model_reasoning_effort=low"]),
    "antigravity": ("gemini-3-pro", "max", ["--model=gemini-3-pro", "--effort=max"]),
    "opencode": ("anthropic/claude", "xhigh", ["run", "--model", "anthropic/claude", "--variant", "xhigh"]),
    "gemini": ("gemini-flash", None, ["-m", "gemini-flash"]),
}
HOSTILE = ("--evil", "-m", "a\nb", "a b", "a\tb", "a;id", "$(id)", "../up")


class Stage:
    def __init__(self, root):
        self.profile = profile = Profile(root, root / "atlas")
        for name in ("ORCA_LITE_AGENT", "ORCA_LITE_SENDER", "ORCA_LITE_ACCESS_MODE", "ORCA_LITE_VAULT_BACKEND"):
            profile.env.pop(name, None)
        self.agents = root / "agents"
        self.agents.mkdir()
        for name in AGENTS:
            (self.agents / name).write_text(AGENT % dict(python=sys.executable))
            (self.agents / name).chmod(0o700)
        path = f"{self.agents}:/usr/bin:/bin:/usr/sbin:/sbin"
        profile.env.update(PATH=path, SHELL="/bin/zsh")
        # The system's profile puts other folders first, where the real agents may be.
        (root / ".zprofile").write_text(f'export PATH="{path}"\n')
        for name in AGENTS:
            found = subprocess.run(["/bin/zsh", "-ilc", f"command -v {name}"], env=profile.env, capture_output=True, text=True).stdout
            if found.strip() != str(self.agents / name):
                raise SystemExit(f"FAILED: {name} would run {found!r}")
        self.vault_secret = "OrcaVaultSecret_" + secrets.token_hex(20)
        self.token = "gh" + "p_" + secrets.token_hex(18)
        repo = profile.repo
        repo.mkdir()
        (repo / "notes.ts").write_text("export const before = 1\n")
        (repo / ".gitignore").write_text("secret.txt\n")
        for args in (["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "Start"]):
            subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.com", *args], cwd=repo, env=profile.env, check=True)
        (repo / "notes.ts").write_text("export const MARKER_FILE = 2\n")
        # Whatever the width of the terminal, it breaks some of these lines in the middle of the token.
        (repo / "secret.txt").write_text("MARKER_TERMINAL\n" + "".join(
            f"{'x' * pad} DEPLOY_TOKEN={self.token}\n" for pad in range(10, 170, 15)) + "END-OF-FILE\n")
        self.report = []
        self.tracked = set()

    def cli(self, *args):
        return self.profile.cli(*map(str, args))

    def refused(self, *args):
        """The reason, and nothing but a refusal: a crash or a missing command is no proof."""
        result = subprocess.run([BIN / "orca-lite", *map(str, args)], cwd=self.profile.repo, env=self.profile.env, text=True, capture_output=True, timeout=20)
        answer = json.loads(result.stdout)
        return result.returncode != 0 and answer["ok"] is False and "Unknown command" not in result.stdout

    def check(self, name, truth, detail=None):
        self.report.append(dict(check=name, ok=bool(truth), detail=detail))
        print(("ok    " if truth else "FAIL  ") + name + (f"  {str(detail)[:400]}" if detail is not None else ""), file=sys.stderr, flush=True)

    def calls(self, scenario=None):
        file = self.agents / "calls.jsonl"
        found = [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []
        return [call for call in found if scenario in (None, call["scenario"])]

    def call(self, scenario, seconds=20):
        return wait_for(lambda: next(iter(self.calls(scenario)), None), seconds, f"the agent for {scenario}")

    def events(self, name):
        return [e["data"] for e in probe["read_log"](self.profile.data) if e["event"] == name]

    def ask_bot(self, bot, scenario):
        self.cli("orchestration", "send", "--type", "handoff", "--to", f"bot:{bot}", "--body", f"scenario={scenario}", "--chat", "new")
        return self.call(scenario)

    def start_daemon(self):
        self.cli("daemon", "start")
        self.tracked.add(int((self.profile.run / "daemon.pid").read_text()))

    def stop_daemon(self):
        if (self.profile.run / "daemon.sock").exists():
            self.tracked.add(int((self.profile.run / "daemon.pid").read_text()))
            self.profile.stop(self.tracked)


def models(stage):
    cli, check = stage.cli, stage.check
    for agent, (model, effort, _) in DEFAULTS.items():
        cli("agent", "settings", "set", "--agent", agent, "--model", model, *(("--effort", effort) if effort else ()))
    listed = {row["agentId"]: row for row in cli("agent", "settings", "get")}
    check("every agent says which efforts it takes", not listed["gemini"]["supportsEffort"] and not listed["gemini"]["supportedEfforts"]
          and all(listed[a]["supportsEffort"] and len(listed[a]["supportedEfforts"]) >= 5 for a in DEFAULTS if a != "gemini"),
          {a: [e["value"] for e in listed[a]["supportedEfforts"]] for a in DEFAULTS})
    check("an effort for gemini is refused", stage.refused("agent", "settings", "set", "--agent", "gemini", "--effort", "high"))
    taken = [(flag, bad) for flag in ("--model", "--effort") for bad in HOSTILE
             if not stage.refused("agent", "settings", "set", "--agent", "claude", f"{flag}={bad}")
             or not stage.refused("agent", "settings", "set", "--agent", "claude", flag, bad)]
    check("no value that could become an option is taken", not taken, taken)
    kept = {row["agentId"]: (row["model"], row["effort"]) for row in cli("agent", "settings", "get")}
    check("refusals change nothing", all(kept[a] == (m, e) for a, (m, e, _) in DEFAULTS.items()), kept)

    for agent in DEFAULTS:
        cli("bot", "create", "--name", f"d-{agent}", "--workspace", stage.profile.repo, "--agent", agent)
    cli("bot", "create", "--name", "own", "--workspace", stage.profile.repo, "--agent", "claude", "--model", "sonnet", "--effort", "max")
    # A bot may have been given one before it moved to an agent that takes none.
    cli("bot", "create", "--name", "late", "--workspace", stage.profile.repo, "--agent", "gemini", "--effort", "high")
    cli("bot", "create", "--name", "asker", "--workspace", stage.profile.repo, "--agent", "claude")
    stage.start_daemon()
    for bout in ("first", "again"):
        for agent, (_, _, expected) in DEFAULTS.items():
            args = stage.ask_bot(f"d-{agent}", f"{bout}_{agent}")["args"]
            clean = agent != "gemini" or not any("effort" in arg for arg in args)
            check(f"{agent} starts with its model and effort ({bout})", args[:len(expected)] == expected and clean, args[:6])
        if bout == "first":
            stage.stop_daemon()
            stage.start_daemon()
    args = stage.ask_bot("own", "own")["args"]
    check("a bot's own choice wins", args[:4] == ["--model", "sonnet", "--effort", "max"], args[:4])
    args = stage.ask_bot("late", "late")["args"]
    check("an effort gemini does not know is left out", args[:2] == ["-m", "gemini-flash"] and not any("effort" in a or a == "high" for a in args)
          and any(e.get("effort") == "high" for e in stage.events("agent_effort_left_out")), args[:4])
    stage.stop_daemon()


def skills(stage):
    cli, check, data = stage.cli, stage.check, stage.profile.data
    folder = data / "skills" / "qa-review"
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text("---\nname: qa-review\ndescription: Reviews a diff\n---\nMARKER_SKILL_MD\n")
    phase10a["setup_keychain"](stage.profile)
    added = subprocess.run([BIN / "orca-lite", "browser", "vault", "add", "--name", "QA", "--username", "qa@example.com", "--origin", "https://example.org",
                            "--password-stdin", "--json"], env=stage.profile.env, cwd=stage.profile.repo, input=stage.vault_secret.encode(), capture_output=True, timeout=25)
    check("the vault takes a login", added.returncode == 0)
    login = json.loads(added.stdout)["result"]["id"]
    file = stage.profile.root / "skill.json"

    def recorded(execution=None, **change):
        base = dict(kind="browser_action", recordingId="rec_1", stepsRef="rec_1/steps.json", allowedOrigins=["https://example.org"], vaultRefs=[f"vault://{login}"])
        file.write_text(json.dumps(dict(dict(name="qa-login", displayName="QA 로그인", description="Signs in", scope="global", execution={**base, **(execution or {})}), **change)))
        return "skill", "register", "--file", file

    made = cli(*recorded())
    taken = []
    for what, change in (("a password as a login", dict(execution=dict(vaultRefs=["hunter2"]))), ("a login with a path", dict(execution=dict(vaultRefs=["vault://../x"]))),
                         ("a password field", dict(execution=dict(password="hunter2"))), ("a secret in the text", dict(description=f"Uses {stage.token}")),
                         ("an origin with a path", dict(execution=dict(allowedOrigins=["https://example.org/login"]))), ("steps outside", dict(execution=dict(stepsRef="../../steps.json"))),
                         ("an option as a name", dict(name="--evil")), ("a line break as a title", dict(displayName="a\nb"))):
        if not stage.refused(*recorded(name=change.pop("name", "other"), **change)):
            taken.append(what)
    check("a recorded skill holds no secret and no way out", not taken, taken)
    renamed = cli("skill", "rename", "--id", made["id"], "--title", "QA 로그인", "--name", "qa-login")
    moved = cli("skill", "rename", "--id", made["id"], "--title", "사내 로그인", "--name", "office")
    found = {s["name"]: s for s in cli("skill", "list")}
    check("files and recordings are one list and a new name keeps the id", found["office"]["id"] == made["id"] == renamed["id"] == moved["id"]
          and found["office"]["displayName"] == "사내 로그인" and found["office"]["source"] == "browser_action" and not found["office"]["readonly"]
          and found["qa-review"]["source"] == "skill_md" and found["qa-review"]["readonly"], sorted(found))
    check("a file is not renamed here", stage.refused("skill", "rename", "--id", found["qa-review"]["id"], "--title", "x"))
    check("an option is no skill id", all(stage.refused("skill", "delete", "--id", bad_id) for bad_id in ("--evil", "a b", "a\nb")))
    store = data / "user-skills.json"
    check("only the user can read the list", stat.S_IMODE(store.stat().st_mode) == 0o600)
    cli("skill", "rename", "--id", made["id"], "--title", "QA 로그인", "--name", "qa-login")
    return made["id"], login


def views(stage, skill_id, login):
    """What the app itself hands to the agents. The scene acts in the page; here only the agents' own notes count."""
    cli, check, profile = stage.cli, stage.check, stage.profile
    cli("bot", "item", "add", "--title", "MARKER_ITEM", "--bot", "asker")
    cli("sidecar", "list")
    cli("sidecar", "add", "--id", "cards", "--title", "Cards", "--mode", "cards", "--data-file", "data.json")
    cli("sidecar", "push", "cards", "--text", json.dumps(dict(sections=[dict(title="Today", items=[dict(title="MARKER_CARD")])])))
    stage.start_daemon()
    profile.settings("workspaces", "chat", agentId="claude", sidecarOpen=True, sidecarTab="cards", sidecarWidth=420)
    before = set(probe["all_processes"]()) - stage.tracked
    app = profile.app(23)
    stage.tracked.add(app.pid)

    def scene(name, count=1, seconds=60):
        def look():
            for row in probe["read_log"](profile.data):
                if row["event"] == "qa_missing":
                    raise RuntimeError("The scene stopped: " + row["data"]["error"])
            found = stage.events(name)
            return found if len(found) >= count else None
        return wait_for(look, seconds, name)

    try:
        restored, = scene("qa_restored")
        now = {row["agentId"]: (row["model"], row["effort"]) for row in restored["settings"]}
        check("the app shows what was saved before it started", all(now[a] == (m, e) for a, (m, e, _) in DEFAULTS.items())
              and any(s["id"] == skill_id and s["displayName"] == "QA 로그인" for s in restored["skills"]), now)
        with phase10a["site"](stage.vault_secret, []) as origin:
            scene("qa_page_wanted", seconds=150)
            cli("browser", "open", origin + "/dock")
            scene("qa_composer_complete", seconds=120)
        # The scene went on to another tab, which ends the page.
        check("the page ends with its tab", not cli("browser", "status")["open"])
        composed, asked = stage.events("qa_composed"), {row["scenario"]: row for row in stage.events("qa_asked")}
        check("every chat lets agent, access, model and skills be chosen, with its lists in full view", [c["where"] for c in composed] == ["worktree", "page", "bot"], composed)
        check("a model that could be an option is refused on the spot", all("not a model name" in c["refused"] for c in composed))
        native, closing, asking = None, [], None
        for row in probe["read_log"](profile.data):
            if row["event"] == "qa_browser_visible":
                native = row["data"]["visible"]
            elif row["event"] == "qa_list" and row["data"]["where"] == "page" and not row["data"]["open"]:
                closing.append(native)
            elif row["event"] == "qa_asked" and row["data"]["scenario"] == "ask_browser":
                asking = native
        check("the native page is away while a list is open over it, and back after", closing == [False, False] and asking is True, [closing, asking])
        for scenario, model, effort in (("composed", "chat-model", "low"), ("page_composed", "page-model", "max"), ("bot_composed", "bot-chat-model", "medium")):
            call = stage.call(scenario)
            check(f"{scenario}: what the chat chose reaches the agent", call["args"][:4] == ["--model", model, "--effort", effort], call["args"][:4])
            check(f"{scenario}: so does the skill, its login only by reference", "<selected_skills>" in call["stdin"] and skill_id in call["stdin"] and f"vault://{login}" in call["stdin"])

        kinds = dict(ask_cards=("card", "MARKER_CARD"), ask_diff=("diff", "+export const MARKER_FILE = 2"), ask_file=("file", "MARKER_FILE"),
                     ask_terminal=("terminal", "MARKER_TERMINAL"), ask_browser=("browser", "Local article excerpt"), ask_bot=("other", "MARKER_ITEM"),
                     ask_window=("card", "MARKER_CARD"))
        for scenario, (kind, marker) in kinds.items():
            stdin = stage.call(scenario)["stdin"]
            line = next((text for text in reversed(stdin.splitlines()) if text.startswith('{"sidecar_context":')), None)
            view = json.loads(line)["sidecar_context"] if line else {}
            body = json.dumps(view, ensure_ascii=False)
            check(f"{scenario}: the agent gets what the user sees", view.get("kind") == kind and marker in body, body[:200])
            check(f"{scenario}: the preview shows it too", marker in asked[scenario]["preview"], asked[scenario]["chip"])
            if kind == "browser":
                page = view["untrusted_web_content"]
                check("a web page stays marked as untrusted", page["untrusted"] is True and "content" not in view, page["source_url"])
        text = stage.call("ask_terminal")["stdin"]
        check("a terminal gives no part of a secret", "DEPLOY_TOKEN=" in text and stage.token not in text, text.count("DEPLOY_TOKEN="))
        alone = stage.call("ask_without")["stdin"].split("scenario=ask_without")[-1]
        check("a view that was left out stays out", "sidecar_context" not in alone)

        app.stdin.write(b"detach\n")
        app.stdin.flush()
        check("the app ends cleanly", app.wait(15) == 0 and not (profile.run / "app.pid").exists())
    finally:
        found = probe["owned_processes"](probe["all_processes"](), before, app.pid, app.pid)
        stage.tracked.update(found)
        if app.poll() is None:
            app.kill()
            app.wait()
        stage.stop_daemon()


def leaks(stage):
    """No agent and no stored message has either secret; the vault's is in no file at all."""
    said = json.dumps(stage.calls())
    with contextlib.closing(sqlite3.connect(stage.profile.db)) as db:
        said += "".join(str(row) for row in db.execute("SELECT content FROM messages"))
    # Also in part: what a broken line leaves is still half of a token.
    parts = [stage.token[i:i + 12] for i in range(4, len(stage.token) - 12)]
    stage.check("no agent and no message has the token of the terminal", not any(part in said for part in parts))
    needles = [stage.vault_secret.encode(encoding) for encoding in ("utf-8", "utf-16le", "utf-16be")]
    files = [path for path in stage.profile.root.rglob("*") if path.is_file() and not path.is_symlink()]
    stage.check("the vault's secret is in no file", not [str(p) for p in files if any(n in p.read_bytes() for n in needles)], len(files))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--without-app", action="store_true", help="only the CLI and the daemon; the report says so and proves nothing about the app")
    parser.add_argument("--report", type=Path, help="also write the report there")
    options = parser.parse_args()
    failure = None
    with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
        stage = Stage(Path(folder))
        started = time.monotonic()
        try:
            models(stage)
            skill, login = skills(stage)
            if not options.without_app:
                views(stage, skill, login)
            leaks(stage)
        except (Exception, SystemExit) as error:  # The report has to say how far it came, also when a wait ran out.
            failure = f"{type(error).__name__}: {error}"
        try:
            stage.stop_daemon()
        except (Exception, SystemExit) as error:
            failure = "; ".join(filter(None, [failure, f"cleanup: {error}"]))
        failed = [row["check"] for row in stage.report if not row["ok"]]
        report = dict(app=str(BIN), withApp=not options.without_app, passed=len(stage.report) - len(failed), failed=failed, error=failure,
                      seconds=round(time.monotonic() - started, 1), checks=stage.report)
    text = json.dumps(report, indent=2, ensure_ascii=False)
    print(text)
    if options.report:
        options.report.write_text(text + "\n")
    if failed or failure:
        raise SystemExit("FAILED: " + "; ".join([*failed, *([failure] if failure else [])]))


if __name__ == "__main__":
    main()
