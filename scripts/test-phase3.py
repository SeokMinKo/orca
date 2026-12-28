"""Runs the built app, daemon and CLI of Phase 3 end to end in disposable profiles: sidecars, and bots that fall back.

The agents are stand-ins called `claude` and `codex` that speak the streams of the real ones; no provider is asked.
"""
import argparse
import contextlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

from qa_profile import BIN, Profile, probe

wait_for = probe["wait_for"]
AGENT = r'''#!%(python)s
import json, os, re, sys, time
from pathlib import Path
name, args, prompt = Path(sys.argv[0]).name, sys.argv[1:], ""
if "--version" in args:
    sys.exit(print("0.0.0 stand-in"))
prompt = sys.stdin.read()
scenario = re.findall(r"scenario=(\w+)", prompt)[-1]
config = next((a.split("=", 1)[1] for a in args if a.startswith("--mcp-config=")), None)
with open(Path(sys.argv[0]).parent / "calls.jsonl", "a") as log:
    log.write(json.dumps(dict(agent=name, scenario=scenario, args=args, prompt=prompt, cwd=os.getcwd(),
        mcp=config and json.loads(Path(config).read_text()), bot=os.environ.get("ORCA_LITE_BOT"))) + "\n")
def say(**event):
    print(json.dumps(event), flush=True)
def fail(text):
    say(type="result", is_error=True, result=text)
    sys.exit(1)
if name == "codex":
    say(type="thread.started", thread_id="codex-session")
    if scenario == "exhausted":
        say(type="turn.failed", error=dict(message="503 service unavailable"))
        sys.exit(1)
    say(type="item.completed", item=dict(type="agent_message", text="codex answered " + scenario))
    sys.exit()
say(type="system", subtype="init", session_id="claude-session")
if scenario == "denied":
    fail("Permission denied by the user")
if scenario == "readonly":
    fail("Blocked: this session is read-only")
if scenario == "effect":
    Path("effect.txt").open("a").write("x")
    say(type="assistant", message=dict(content=[dict(type="tool_use", id="1", name="Write", input=dict(file_path="effect.txt"))]))
say(type="stream_event", event=dict(type="content_block_delta", delta=dict(type="text_delta", text="claude began")))
if scenario == "slow":
    time.sleep(60)
if scenario == "fine":
    sys.exit()
fail("429: you have reached your 5-hour limit")
'''


class Stage:
    """A profile whose only agents are the stand-ins."""

    def __init__(self, root):
        self.profile = profile = Profile(root, root / "atlas")
        self.agents = root / "agents"
        self.agents.mkdir()
        for name in ("claude", "codex"):
            (self.agents / name).write_text(AGENT % dict(python=sys.executable))
            (self.agents / name).chmod(0o700)
        path = f"{self.agents}:/usr/bin:/bin:/usr/sbin:/sbin"
        profile.env.update(PATH=path, SHELL="/bin/zsh")
        # The system's profile puts other folders first, where the real agents may be.
        (root / ".zprofile").write_text(f'export PATH="{path}"\n')
        for name in ("claude", "codex"):
            found = subprocess.run(["/bin/zsh", "-ilc", f"command -v {name}"], env=profile.env, capture_output=True, text=True).stdout
            if found.strip() != str(self.agents / name):
                raise SystemExit(f"FAILED: {name} would run {found!r}")
        repo = profile.repo
        repo.mkdir()
        (repo / "total.ts").write_text("export const total = 0\n")
        for args in (["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "Start"]):
            subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.com", *args], cwd=repo, env=profile.env, check=True)
        self.cli = profile.cli
        self.tracked = set()

    def refused(self, *args):
        try:
            self.cli(*args)
        except RuntimeError as error:
            return str(error)
        raise AssertionError(f"{args[:3]} was accepted")

    def calls(self, scenario):
        file = self.agents / "calls.jsonl"
        found = [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []
        return [call for call in found if call["scenario"] == scenario]

    def agents_asked(self, scenario):
        return [call["agent"] for call in self.calls(scenario)]

    def events(self, name):
        return [e["data"] for e in probe["read_log"](self.profile.data) if e["event"] == name]

    def rows(self, query, *params):
        with contextlib.closing(sqlite3.connect(self.profile.db)) as db:
            db.row_factory = sqlite3.Row
            return [dict(row) for row in db.execute(query, params)]

    def reply(self, scenario, count=1):
        """The answer that ended the turn of this scenario."""
        query = """SELECT a.*, t.scope FROM messages a JOIN threads t ON t.id=a.thread_id
                   WHERE a.role='assistant' AND a.status NOT IN ('running') AND (SELECT content FROM messages u
                   WHERE u.thread_id=a.thread_id AND u.role='user' AND u.id<a.id ORDER BY u.id DESC LIMIT 1) LIKE ? ORDER BY a.id"""
        rows = wait_for(lambda: (lambda found: found if len(found) >= count else None)(self.rows(query, f"%scenario={scenario}%")), 20, f"the {scenario} reply")
        row = rows[-1]
        row["fallback"] = json.loads(row["fallback_json"]) if row["fallback_json"] else None
        return row

    def bot(self, name, *more):
        return self.cli("bot", "create", "--name", name, "--workspace", self.profile.repo, *more)

    def stop(self):
        if (self.profile.run / "daemon.sock").exists():
            self.tracked.add(int((self.profile.run / "daemon.pid").read_text()))
            self.profile.stop(self.tracked)


CHAIN = ("--agent", "claude", "--model", "opus", "--effort", "high", "--fallback", "codex,gpt-mock,high")


def check(report, name, truth, detail=None):
    report.append(dict(check=name, ok=bool(truth), detail=detail))
    print(("ok    " if truth else "FAIL  ") + name + (f"  {detail}" if detail is not None else ""), flush=True)


def switched(row, primary="claude", category="rate_limit"):
    trace = row["fallback"]
    return (row["status"] == "done" and trace["fellBack"] and trace["primary"]["agentId"] == primary and trace["actual"]["agentId"] == "codex"
            and [(a["agentId"], a["category"]) for a in trace["attempts"]] == [(primary, category)])


def fallback(root, report):
    stage = Stage(root)
    cli, profile = stage.cli, stage.profile

    def ask(bot, scenario):
        return cli("orchestration", "send", "--type", "handoff", "--to", f"bot:{bot}", "--body", f"scenario={scenario}", "--chat", "new")

    try:
        for folder, name in ((profile.data / "skills", "local"), (root / "shared", "shared"), (profile.repo / "skills", "project")):
            (folder / name).mkdir(parents=True)
            (folder / name / "SKILL.md").write_text(f"---\nname: {name}\ndescription: skill-{name}\n---\n")
        entry = root / "entry.json"
        entry.write_text(json.dumps(dict(name="tools", command="/bin/cat", args=["--tools"])))
        entry.chmod(0o600)
        cli("mcp", "put", "--file", entry)
        stage.bot("Keeper", *CHAIN, "--soul", "soul-fixture")
        home = profile.data / "bots/keeper"
        (home / "MEMORY.md").write_text("- memory-fixture\n")
        (home / "memory").mkdir(exist_ok=True)
        (home / "memory/topic.md").write_text("topic-fixture")
        (home / "skills/private").mkdir(parents=True)
        (home / "skills/private/SKILL.md").write_text("---\nname: private\ndescription: skill-private\n---\n")
        cli("bot", "item", "add", "--title", "item-fixture", "--bot", "keeper")

        # Path 1: a local bot's chat, run by the daemon.
        ask("keeper", "limit")
        row = stage.reply("limit")
        check(report, "bot chat: 429 moves the turn to codex", switched(row) and row["content"] == "codex answered limit", row["fallback"])
        first, second = stage.calls("limit")
        needed = ["soul-fixture", "memory-fixture", "topic-fixture", "item-fixture", "skill-local", "skill-shared", "skill-project", "skill-private"]
        missing = [text for text in needed for call in (first, second) if text not in call["prompt"]]
        check(report, "soul, memory, topic, open item and four skill layers reach both", not missing and first["prompt"] == second["prompt"], missing)
        check(report, "each gets the MCP servers its own way", "tools" in first["mcp"]["mcpServers"]
              and any(a.startswith("mcp_servers.tools.command=") for a in second["args"]))
        check(report, "read only stays read only", first["args"][first["args"].index("--permission-mode") + 1] == "plan"
              and second["args"][second["args"].index("--sandbox") + 1] == "read-only")
        check(report, "each gets its own model and effort", first["args"][:4] == ["--model", "opus", "--effort", "high"]
              and "gpt-mock" in second["args"] and "model_reasoning_effort=high" in second["args"])
        check(report, "no session crosses over", "resume" not in second["args"] and "claude-session" not in str(second["args"]))
        switch = stage.events("bot_fallback_switch")
        check(report, "the switch is logged", len(switch) == 1 and switch[0]["category"] == "rate_limit", switch)
        cooling = cli("cooldown", "list")
        check(report, "a 429 puts claude into cooldown",
              any(c["agentId"] == "claude" and c["model"] == "opus" and c["reason"] == "rate_limit" and c["remainingMs"] > 0 for c in cooling),
              cooling)
        ask("keeper", "cooling")
        row = stage.reply("cooling")
        check(report, "a cooling primary skips straight to codex",
              switched(row, "claude", "cooldown") and stage.agents_asked("cooling") == ["codex"] and row["content"] == "codex answered cooling",
              row["fallback"])

        stage.bot("Absent", "--agent", "gemini", "--fallback", "codex")
        ask("absent", "missing")
        row = stage.reply("missing")
        check(report, "a CLI that is not installed moves to codex", switched(row, "gemini", "cli_unavailable"), row["fallback"])

        cli("cooldown", "reset", "--all")
        for scenario in ("denied", "readonly"):
            ask("keeper", scenario)
            row = stage.reply(scenario)
            check(report, f"{scenario}: nobody else is asked", row["status"] == "failed" and stage.agents_asked(scenario) == ["claude"], row["error"])

        stage.bot("Editor", *CHAIN, "--mode", "edit")
        ask("editor", "effect")
        row = stage.reply("effect")
        effect = (profile.repo / "effect.txt").read_text()
        check(report, "after a change in edit mode nobody else is asked", row["status"] == "failed" and effect == "x"
              and stage.agents_asked("effect") == ["claude"], dict(effect=effect, error=row["error"]))

        cli("cooldown", "reset", "--all")
        ask("keeper", "exhausted")
        row = stage.reply("exhausted")
        check(report, "when all fail every reason is told", row["status"] == "failed" and stage.agents_asked("exhausted") == ["claude", "codex"]
              and "5-hour limit" in row["error"] and "503" in row["error"], row["error"])
        check(report, "the end of the chain is logged", len(stage.events("bot_fallback_exhausted")) == 1, stage.events("bot_fallback_exhausted"))

        cli("cooldown", "reset", "--all")
        ask("keeper", "fine")
        row = stage.reply("fine")
        check(report, "a first answer records no fallback", row["status"] == "done" and not (row["fallback"] or {}).get("fellBack")
              and stage.agents_asked("fine") == ["claude"])

        # Path 2: a worker, and a later message to it.
        cli("orchestration", "run-create", "--title", "Phase 3")
        worker = str(cli("orchestration", "worker-start", *CHAIN, "--spec", "scenario=worker")["id"])
        row = stage.reply("worker")
        check(report, "a worker moves to codex", switched(row), row["fallback"])
        wait_for(lambda: cli("orchestration", "worker-show", worker)["status"] == "done", 10, "the worker")
        cli("cooldown", "reset", "--all")
        cli("orchestration", "send", "--to", f"dispatch:{worker}", "--body", "scenario=followup")
        row = stage.reply("followup")
        check(report, "so does a later message to it", switched(row) and stage.agents_asked("followup") == ["claude", "codex"], row["fallback"])
        wait_for(lambda: cli("orchestration", "worker-show", worker)["status"] == "done", 10, "the worker again")

        cli("cooldown", "reset", "--all")
        slow = str(cli("orchestration", "worker-start", *CHAIN, "--spec", "scenario=slow")["id"])
        wait_for(lambda: stage.calls("slow"), 10, "the slow agent")
        cli("orchestration", "worker-stop", slow)
        wait_for(lambda: cli("orchestration", "worker-show", slow)["status"] == "stopped", 10, "the stop")
        time.sleep(1)
        check(report, "a stopped worker asks nobody else", stage.agents_asked("slow") == ["claude"])

        # Path 3: the daemon's own schedule.
        cli("cooldown", "reset", "--all")
        cli("automations", "create", "--name", "later", "--once", "--by", "2s", "--bot", "keeper", "--prompt", "scenario=scheduled")
        row = stage.reply("scheduled")
        wait_for(lambda: stage.rows("SELECT 1 FROM automation_runs WHERE status='done'"), 10, "the scheduled run")
        check(report, "a scheduled turn moves to codex", switched(row), row["fallback"])
    finally:
        stage.stop()
    check(report, "the daemon leaves nothing behind", not (profile.run / "daemon.sock").exists())


def sidecars(root, report):
    stage = Stage(root)
    cli, profile = stage.cli, stage.profile
    app = None
    cards = []

    def push(*titles, prompt=None):
        cards[:] = titles
        items = [dict(title=title, **(dict(promptForBot=prompt) if prompt else {})) for title in titles]
        cli("sidecar", "push", "live", "--text", json.dumps(dict(sections=[dict(title="Live", items=items)])))

    def sees(window, truth, what):
        return wait_for(lambda: next((s for s in reversed(stage.events("qa_live")) if s["window"] == window and truth(s)), None), 15, f"{what} in {window}")

    def start():
        app = profile.app(20)
        stage.tracked.add(app.pid)
        wait_for(lambda: (profile.run / "app.pid").exists(), 10, "the app")
        return app

    def end(app):
        found = probe["owned_processes"](probe["all_processes"](), before, app.pid, app.pid)
        stage.tracked.update(found)
        app.stdin.write(b"detach\n")
        app.stdin.flush()
        code = app.wait(15)
        wait_for(lambda: not set(found) & probe["all_processes"]().keys(), 10, "the app's processes to end")
        return code, sorted(p.name for p in profile.run.iterdir() if p.name.startswith(("app.", "sidecar-window-")))

    before = set(probe["all_processes"]())
    try:
        stage.bot("Atlas", *CHAIN)
        cli("sidecar", "list")
        cli("sidecar", "add", "--id", "live", "--title", "Live", "--mode", "cards", "--data-file", "data.json", "--bot", "atlas")
        cli("sidecar", "add", "--id", "page", "--title", "Page", "--mode", "html", "--data-file", "page.html")
        push("Push 1")
        cli("sidecar", "push", "page", "--text", '<h1 onclick="alert(1)">Status</h1><script>fetch("https://example.com")</script>'
            '<img src="https://example.com/a.png"><div style="height:200px">Ready</div>')
        cli("daemon", "start")
        stage.tracked.add(int((profile.run / "daemon.pid").read_text()))
        profile.settings("workspaces", "chat", sidecarOpen=True, sidecarTab="briefing-sample")
        app = start()

        sample = lambda s: s["sample"] and "분기 보고서 검토 요청" in s["titles"]
        sees("main", sample, "the sample")
        cli("sidecar", "toggle-window", "--show")
        # The first sidecar by name is the sample's.
        sees("sidecar", sample, "the sample")
        check(report, "the sample briefing shows in the dock and in the window", True)

        profile_tab = lambda window: f"Press {window}: Live"
        # The sample sidecar gives way to the live one: its own cards name the tab to press.
        file = profile.data / "sidecars/briefing-sample/briefing.json"
        file.write_text(json.dumps(dict(isSample=True, sections=[dict(title="Tabs", items=[dict(title=profile_tab(w)) for w in ("main", "sidecar")])])))
        for window in ("main", "sidecar"):
            sees(window, lambda s: s["titles"] == ["Push 1"], "the live cards")
        started = time.monotonic()
        push("Push 2")
        for window in ("main", "sidecar"):
            sees(window, lambda s: s["titles"] == ["Push 2"], "the pushed cards")
        check(report, "a push reaches both at once", True, f"within {time.monotonic() - started:.2f} s, CLI included")

        edges = [cli("sidecar", "toggle-window", "--edge", edge)["edge"] for edge in ("left", "right", "left")]
        push("Press sidecar: Always on top")
        wait_for(lambda: len(stage.events("qa_pressed")) >= 3, 10, "the pin")
        states = [cli("sidecar", "toggle-window", flag) for flag in ("--hide", "--show")]
        check(report, "edge and pin outlive the window", edges == ["left", "right", "left"] and [s["visible"] for s in states] == [False, True]
              and all(s["edge"] == "left" and s["alwaysOnTop"] for s in states), [edges, *states])
        sees("sidecar", lambda s: s["titles"] == cards, "the same sidecar again")
        check(report, "all of it on an app without terminals or schedules", not stage.rows("SELECT 1 FROM automations"))

        push("Press sidecar: Ask Bot", prompt="scenario=asked")
        row = stage.reply("asked")
        check(report, "Ask Bot sends through the app's chat, which moves to codex", row["scope"] == "atlas" and switched(row)
              and row["content"] == "codex answered asked", row["fallback"])
        shown = sees("main", lambda s: s["fallback"], "the badge")["fallback"][-1]
        check(report, "the chat shows who answered", shown == "Fallback: claude → codex (usage limit reached)", shown)

        cli("cooldown", "reset", "--all")
        push("Press sidecar: Ask Bot #2", prompt="scenario=slow")
        wait_for(lambda: stage.calls("slow"), 15, "the slow agent")
        push("Press main: Stop")
        row = stage.reply("slow")
        time.sleep(1)
        check(report, "Stop asks nobody else", row["status"] == "cancelled" and stage.agents_asked("slow") == ["claude"], row["status"])

        push("Press main: Page")
        frame = sees("main", lambda s: s["frame"] and s["frame"]["height"] > 100, "the page")["frame"]
        check(report, "HTML shows sealed and without its script, link or handler", frame["sandbox"] == "" and frame["sealed"] and not frame["hostile"], frame)

        marker = profile.data / "sidecars/task/ran"
        add = lambda text: cli("sidecar", "add", "--id", "task", "--title", "Task", "--mode", "markdown", "--data-file", "out.md", "--refresh-command", text)
        add("echo one > ran; echo one > out.md")
        refusal = stage.refused("sidecar", "refresh", "task")
        check(report, "an unknown command does not run", not marker.exists(), refusal[:160])
        cli("sidecar", "trust", "task", "--approve", cli("sidecar", "trust", "task")["sha256"])
        cli("sidecar", "refresh", "task")
        check(report, "a trusted one does", marker.read_text() == "one\n")
        meta = profile.data / "sidecars/task/sidecar.json"
        meta.write_text(meta.read_text().replace("echo one > ran", "echo two > ran"))
        refusal = stage.refused("sidecar", "refresh", "task")
        check(report, "a changed one has to be trusted again", marker.read_text() == "one\n", refusal[:160])

        code, left = end(app)
        check(report, "the app ends cleanly with its window open", code == 0 and not left, dict(exit=code, left=left))
        app = start()
        state = cli("sidecar", "toggle-window", "--show")
        check(report, "edge and pin outlive the app", state["edge"] == "left" and state["alwaysOnTop"], state)
        code, left = end(app)
        check(report, "and ends cleanly again", code == 0 and not left, dict(exit=code, left=left))
        problems = [e for e in probe["read_log"](profile.data) if e["level"] == "error" or e["event"] in ("csp_violation", "action_failed")]
        check(report, "no error and no CSP violation in the log", not problems, problems)
    finally:
        if app and app.poll() is None:
            app.kill()
            app.wait()
        stage.stop()
    orphans = {pid: path for pid, path in probe["all_processes"]().items() if pid in stage.tracked or str(root) in path}
    check(report, "no process is left", not orphans, orphans)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, help="write the result as JSON")
    options = parser.parse_args()
    reports = dict(fallback=[], sidecars=[])
    failures = {}

    def run(area):
        with tempfile.TemporaryDirectory(prefix="orca-lite-qa-", dir="/private/tmp") as folder:
            try:
                area(Path(folder), reports[area.__name__])
            except BaseException as error:
                failures[area.__name__] = f"{type(error).__name__}: {error}"

    threads = [threading.Thread(target=run, args=(area,)) for area in (fallback, sidecars)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    checks = [row for rows in reports.values() for row in rows]
    failed = [row["check"] for row in checks if not row["ok"]] + [f"{area}: {error}" for area, error in failures.items()]
    result = dict(app=str(BIN), passed=sum(row["ok"] for row in checks), failed=failed, **reports)
    if options.out:
        options.out.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    print(f"{result['passed']} passed, {len(failed)} failed {failed}")
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main()
