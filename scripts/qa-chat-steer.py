#!/usr/bin/env python3
"""Exercise the hidden app with a synthetic Codex stdio peer and no account credentials."""
import argparse
from contextlib import closing
import json
import math
import re
import os
from pathlib import Path
import sqlite3
import struct
import subprocess
import sys
import tempfile
import zlib

from qa_profile import BIN, Profile, probe


PEER = r'''import json, re, sys
from pathlib import Path

if "--version" in sys.argv:
    print("codex-cli 0.0.0")
    raise SystemExit
if sys.argv[1] != "app-server":
    raise SystemExit("Synthetic peer requires app-server")
root = Path(__file__).parent
chat = "qa577-thread"
turn = None
steered = set()

def send(**value):
    print(json.dumps(value), flush=True)

def event(method, **params):
    send(method=method, params={"threadId": chat, **params})

def log(action, label):
    with (root / "calls.jsonl").open("a") as stream:
        stream.write(json.dumps({"action": action, "label": label, "thread": chat, "turn": turn}) + "\n")

def finish(label):
    event("item/completed", turnId=turn, item={
        "id": "reply-" + label, "type": "agentMessage", "text": "Item577 fixture answer " + label,
    })
    log("finish", label)
    event("turn/completed", turn={"id": turn, "status": "completed"})

for line in sys.stdin:
    request = json.loads(line)
    method, params = request["method"], request.get("params", {})
    reqid = request.get("id")
    if method == "initialize":
        send(id=reqid, result={})
    elif method == "initialized":
        continue
    elif method in {"thread/start", "thread/resume"}:
        if method == "thread/resume" and params["threadId"] != chat:
            raise SystemExit("Wrong resumed thread")
        send(id=reqid, result={"thread": {"id": chat}})
    elif method in {"turn/start", "turn/steer"}:
        prompt = params["input"][0]["text"]
        label = re.findall(r"^Item577-([A-E])\b", prompt, re.MULTILINE)[-1]
        if method == "turn/start":
            turn = "qa577-turn-" + label
            log("start", label)
            send(id=reqid, result={"turn": {"id": turn, "status": "inProgress"}})
            if label == "A":
                event("item/completed", turnId=turn, item={
                    "id": "held", "type": "agentMessage", "text": "Item577 fixture active",
                })
            else:
                finish(label)
        else:
            if params["threadId"] != chat or params["expectedTurnId"] != turn or label in steered:
                send(id=reqid, error={"code": -32600, "message": "Invalid synthetic steer"})
                continue
            steered.add(label)
            log("steer", label)
            send(id=reqid, result={"turnId": turn})
            if steered == {"C", "E"}:
                finish("A")
'''


def png_dimensions(data):
    """Validate the native PNG container and complete non-interlaced scanlines."""
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise RuntimeError("Expected a PNG capture")
    offset, header, compressed = 8, None, bytearray()
    while offset + 12 <= len(data):
        size, kind = struct.unpack_from(">I4s", data, offset)
        end = offset + 8 + size
        if end + 4 > len(data):
            break
        payload = data[offset + 8:end]
        if zlib.crc32(kind + payload) != struct.unpack_from(">I", data, end)[0]:
            raise RuntimeError("Invalid PNG chunk checksum")
        offset = end + 4
        if header is None:
            if kind != b"IHDR" or size != 13:
                raise RuntimeError("Missing PNG header")
            header = struct.unpack(">IIBBBBB", payload)
        elif kind == b"IDAT":
            compressed.extend(payload)
        elif kind == b"IEND" and size == 0 and offset == len(data) and compressed:
            width, height, depth, color, compression, filtering, interlace = header
            channels, depths = {
                0: (1, {1, 2, 4, 8, 16}), 2: (3, {8, 16}), 3: (1, {1, 2, 4, 8}),
                4: (2, {8, 16}), 6: (4, {8, 16}),
            }.get(color, (0, set()))
            if not (0 < width <= 8192 and 0 < height <= 8192 and depth in depths) or any(
                (compression, filtering, interlace)
            ):
                raise RuntimeError("Unsupported native PNG dimensions or encoding")
            stride = 1 + (width * depth * channels + 7) // 8
            expected = stride * height
            decoder = zlib.decompressobj()
            try:
                pixels = decoder.decompress(compressed, expected + 1)
            except zlib.error as error:
                raise RuntimeError("Invalid PNG image data") from error
            if len(pixels) != expected or not decoder.eof or decoder.unused_data or any(
                mode > 4 for mode in pixels[::stride]
            ):
                raise RuntimeError("Invalid PNG scanlines")
            return width, height
    raise RuntimeError("Incomplete PNG capture")


def read_native_frames(root):
    """The one intermediate frame uses the native OPNG envelope; the exit frame stays a raw PNG."""
    data = (root / "frames.bin").read_bytes()
    if len(data) < 12 or data[:4] != b"OPNG":
        raise RuntimeError("Missing native waiting PNG frame")
    sequence, length = struct.unpack_from(">II", data, 4)
    if sequence != 30 or not 0 < length < len(data) - 12:
        raise RuntimeError("Invalid native waiting PNG frame")
    waiting, final = data[12:12 + length], data[12 + length:]
    png_dimensions(waiting)
    png_dimensions(final)
    (root / "waiting.png").write_bytes(waiting)
    (root / "viewport.png").write_bytes(final)


def verify_inputs(root, events, thread, viewport, dimensions, final_png):
    def named(name):
        return [(index, event["data"]) for index, event in enumerate(events) if event["event"] == name]

    dom = named("qa_chat_observed_input")
    visible = named("qa_chat_waiting_visible")
    captures = named("qa_snapshot_sent")
    if len(dom) != 1 or len(visible) != 1 or len(captures) != 1:
        raise RuntimeError("Missing or duplicate Scene 30 input evidence or waiting capture")
    snapshot_at, shot = visible[0]
    captured_at, capture = captures[0]
    if not snapshot_at < captured_at < dom[0][0] or capture.get("seq") != 30:
        raise RuntimeError("Unexpected waiting capture order")
    image = (root / "waiting.png").read_bytes()
    if (image == final_png or len(image) != capture.get("bytes") or png_dimensions(image) != dimensions
            or shot.get("viewport") != viewport):
        raise RuntimeError("Unexpected waiting PNG or viewport")
    visible_rows = shot.get("entries", [])
    if [row.get("label") for row in visible_rows] != list("BCD"):
        raise RuntimeError("Unexpected waiting row order")

    def contained(rect, outer):
        x, y, w, h = rect
        left, top, width, height = outer
        return (all(type(n) in (int, float) and math.isfinite(n) for n in rect)
                and w > 0 and h > 0 and left <= x <= x + w <= left + width
                and top <= y <= y + h <= top + height)

    previous_bottom = 0
    for row in visible_rows:
        bounds, button = row.get("bounds", []), row.get("steerBounds", [])
        if (len(bounds) != 4 or len(button) != 4 or not contained(bounds, [0, 0, *viewport])
                or not contained(button, bounds) or bounds[1] < previous_bottom):
            raise RuntimeError("Waiting row or Steer control outside the capture or overlapping another row")
        previous_bottom = bounds[1] + bounds[3]

    requests = named("qa_chat_queue")
    stages = {}
    slots = {}
    for index, event in requests:
        key, queued = event.get("requestId"), event.get("queued")
        if (event.get("thread") != thread or not isinstance(key, str)
                or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", key)
                or type(queued) is not int or queued < 1 or slots.setdefault(key, queued) != queued):
            raise RuntimeError("Invalid Scene 30 queue identity")
        stages.setdefault(key, []).append((index, event.get("stage")))
    order = [key for key in stages if stages[key][0][1] == "waiting"]
    extra = [key for key in stages if key not in order]
    if len(order) != 4 or len(extra) != 1 or [row.get("requestId") for row in visible_rows] != order[1:]:
        raise RuntimeError("Queue receipt IDs do not match the waiting rows")
    keys = dict(zip("ABCDE", order + extra))
    expected_stages = {
        "A": ["waiting", "starting", "started"], "B": ["waiting", "starting", "started"],
        "C": ["waiting", "steering", "steered"], "D": ["waiting", "starting", "started"],
        "E": ["steering", "steered"],
    }
    if len(set(slots[keys[label]] for label in "BCDE")) != 4 or any(
        [stage for _, stage in stages[keys[label]]] != expected_stages[label] for label in keys
    ):
        raise RuntimeError("Unexpected or duplicate Scene 30 queue receipts")

    def indexed(label, stage):
        return dict((name, index) for index, name in stages[keys[label]])[stage]

    if not (indexed("D", "waiting") < snapshot_at < captured_at < indexed("C", "steering")
            < indexed("C", "steered") < indexed("E", "steering") < dom[0][0]
            and indexed("B", "started") < indexed("D", "starting")):
        raise RuntimeError("Input evidence and queue receipt order disagree")
    accepted = [(index, data) for index, data in named("chat_steer_result") if data.get("outcome") == "accepted"]
    if len(accepted) != 2 or any(
        not indexed(label, "steering") < received < indexed(label, "steered")
        for label, (received, _) in zip("CE", accepted)
    ):
        raise RuntimeError("Steer acknowledgement does not match the input receipts")

    inputs = dom[0][1].get("inputs", [])
    expected = [
        ("A", "keydown", "Enter", True, False, False, "composer", None),
        ("B", "keydown", "Enter", False, True, False, "composer", None),
        ("B", "keydown", "Enter", True, False, True, "composer", None),
        ("B", "click", None, False, False, False, "queue-send", None),
        ("B", "submit", None, False, False, False, "queue-form", None),
        ("C", "keydown", "Enter", False, False, False, "composer", None),
        ("D", "keydown", "Enter", False, False, False, "composer", None),
        ("C", "click", None, False, False, False, "waiting-steer", keys["C"]),
        ("E", "keydown", "Enter", True, False, False, "composer", None),
    ]
    fields = ("label", "type", "key", "ctrl", "shift", "composing", "target", "requestId")
    times = [event.get("time") for event in inputs]
    generated = [[keys["A"]], [], [], [], [keys["B"]], [keys["C"]], [keys["D"]], [], [keys["E"]]]
    if ([tuple(event.get(field) for field in fields) for event in inputs] != expected
            or any(type(t) not in (int, float) or not math.isfinite(t) or t < 0 for t in times)
            or times != sorted(times)
            or [event.get("sequence") for event in inputs] != list(range(1, len(expected) + 1))
            or [event.get("generatedIds") for event in inputs] != generated
            or any(event.get(key) is not False for event in inputs for key in ("alt", "meta", "repeat"))
            or any(type(event.get("trusted")) is not bool or (event.get("type") != "submit" and event["trusted"])
                   for event in inputs)
            or any(type(event.get(key)) is not bool for event in inputs for key in ("ctrl", "shift", "composing"))):
        raise RuntimeError("Unexpected, missing or duplicate Scene 30 DOM input evidence")
    return {"waitingPng": {"dimensions": list(dimensions), "bytes": len(image)},
            "waiting": visible_rows, "inputs": inputs, "requestIds": keys}


def verify_evidence(root, database, events, exit_code, sidebar=None):
    if exit_code != 0:
        raise RuntimeError(f"Scene 30 exited {exit_code}")
    if any(event["event"] == "qa_snapshot_failed" for event in events):
        raise RuntimeError("Scene 30 native snapshot failed")
    completions = [event["data"] for event in events if event["event"] == "qa_chat_steer_done"]
    if len(completions) != 1 or not all(completions[0].get(field) is True for field in (
        "firstSubmitReady", "shiftEnterReleased", "compositionEnterReleased", "fifoDrained",
    )):
        raise RuntimeError("Missing or invalid Scene 30 completion event")
    ui = completions[0]
    viewport = ui.get("viewport")
    if not isinstance(viewport, list) or len(viewport) != 2 or not all(
        type(size) is int and size > 0 for size in viewport
    ):
        raise RuntimeError("Missing Scene 30 viewport")
    capture = (root / "viewport.png").read_bytes()
    dimensions = png_dimensions(capture)

    calls = [json.loads(line) for line in (root / "calls.jsonl").read_text().splitlines()]
    expected = [("start", "A", "A"), ("steer", "C", "A"), ("steer", "E", "A"),
                ("finish", "A", "A"), ("start", "B", "B"), ("finish", "B", "B"),
                ("start", "D", "D"), ("finish", "D", "D")]
    if [(row["action"], row["label"], row["thread"], row["turn"]) for row in calls] != [
        (action, label, "qa577-thread", f"qa577-turn-{turn}") for action, label, turn in expected
    ]:
        raise RuntimeError("Unexpected Scene 30 Codex trace")

    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        threads = db.execute("SELECT id FROM threads").fetchall()
        messages = db.execute("SELECT id, thread_id, role, content, status, steered_reply_id FROM messages ORDER BY id").fetchall()
        waiting = db.execute("SELECT COUNT(*) FROM queued_turns").fetchone()[0]
    if sidebar is not None:
        observed = [event["data"] for event in events if event["event"] == "qa_chat_sidebar"]
        if observed != [sidebar] or {row[0] for row in threads} != set(sidebar["before"] + sidebar["otherOrder"]):
            raise RuntimeError("Unexpected sidebar UI or synthetic chat identities")
        unrelated = [row[1:] for row in messages if row[1] != sidebar["active"]]
        if unrelated != [(sidebar["sameBot"], "assistant", "Sidebar earlier reply", "done", None)]:
            raise RuntimeError("Unexpected saved chat data outside the selected sidebar row")
        messages = [row for row in messages if row[1] == sidebar["active"]]
        threads = [(sidebar["active"],)]
    users = [row for row in messages if row[2] == "user"]
    replies = [row for row in messages if row[2] == "assistant"]
    if len(threads) != 1 or waiting or len(messages) != 8 or len(replies) != 3 or any(
        row[1] != threads[0][0] or row[4] != "done" for row in messages
    ) or [row[3] for row in users] != ["Item577-A", "Item577-C", "Item577-E", "Item577-B 한글", "Item577-D"] or [
        row[5] for row in users
    ] != [None, replies[0][0], replies[0][0], None, None] or any(
        f"Item577 fixture answer {label}" not in reply[3] for label, reply in zip("ABD", replies)
    ):
        raise RuntimeError("Unexpected saved chat or FIFO state")

    first = (threads[0][0], replies[0][0], "qa577-turn-A")

    def identity(event):
        return tuple(event["data"].get(key) for key in ("thread", "message", "codexTurnId"))

    prepared = [event for event in events if event["event"] == "codex_turn_steerable" and identity(event) == first]
    accepted = [identity(event) for event in events if event["event"] == "chat_steer_result"
                and event["data"].get("outcome") == "accepted"]
    if len(prepared) != 1 or accepted != [first, first]:
        raise RuntimeError("Expected two same-turn Codex acknowledgements")
    input_evidence = verify_inputs(root, events, first[0], viewport, dimensions, capture)
    return {"ok": True, "provider": "synthetic", "ui": ui, "inputEvidence": input_evidence, "calls": calls, "evidence": str(root),
            "png": {"dimensions": list(dimensions), "bytes": len(capture)},
            "sameTurn": {"thread": first[0], "message": first[1], "codexTurnId": first[2]},
            **({"sidebar": sidebar} if sidebar is not None else {})}


def collect_scene(app, profile, root, sidebar=None):
    requested_snapshot = False

    def scene_finished():
        nonlocal requested_snapshot
        if app.poll() is not None:
            return True
        for line in probe["read_log"](profile.data):
            if line["event"] == "qa_missing" and line["data"].get("scene") == 30:
                raise RuntimeError(line["data"]["error"])
            if line["event"] == "qa_chat_waiting_visible" and not requested_snapshot:
                app.stdin.write(b"snapshot 30\n")
                app.stdin.flush()
                requested_snapshot = True
            if line["event"] == "qa_chat_steer_done":
                return True
        return False

    probe["wait_for"](scene_finished, 50, "hidden chat steering scene")
    # Positive scenes write PNG bytes to stdout and exit from the native snapshot callback.
    exit_code = app.wait(timeout=10)
    events = probe["read_log"](profile.data)
    if exit_code == 0 and not any(event["event"] == "qa_snapshot_failed" for event in events):
        read_native_frames(root)
    return verify_evidence(root, profile.db, events, exit_code, sidebar=sidebar)


def seed_sidebar(profile, cli):
    def run(*args):
        result = subprocess.run([cli, *args], cwd=profile.repo, env=profile.env,
                                check=True, capture_output=True, text=True, timeout=15)
        return json.loads(result.stdout)["result"]

    chats = []
    for suffix in ("a", "b"):
        slug = "steer-qa-" + suffix
        run("bot", "create", "--name", "Steer QA " + suffix.upper(), "--slug", slug, "--agent", "codex", "--workspace", profile.repo)
        chats.append([run("bot", "chats", "open", "--bot", slug)["id"] for _ in range(3)])
    a, b = chats
    with closing(sqlite3.connect(profile.db)) as db, db:
        for ids in chats:
            db.executemany("UPDATE threads SET title=?, created_at=?, updated_at=? WHERE id=?",
                           [("Same title" if index < 2 else "Unanswered", 3-index, 3-index, chat)
                            for index, chat in enumerate(ids)])
        db.execute("INSERT INTO messages(thread_id,role,content,status,created_at,finished_at) "
                   "VALUES (?,'assistant','Sidebar earlier reply','done',4,5)", (a[1],))
    return {"active": a[0], "sameBot": a[1], "otherBot": b[0],
            "before": [a[1], a[0], a[2]], "after": a, "otherOrder": b}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--bundle-bin", type=Path, default=BIN, help="Built app's Contents/MacOS directory")
    ap.add_argument("--with-sidebar", action="store_true", help="Seed two bots and route Scene 30 through their chat list")
    args = ap.parse_args()
    app_binary, cli = (args.bundle_bin.resolve() / name for name in ("OrcaLite", "orca-lite"))
    if not all(path.is_file() for path in (app_binary, cli)):
        ap.error("A built app and its sibling CLI are required")
    root = Path(tempfile.mkdtemp(prefix="orca-lite-qa-", dir="/private/tmp"))
    profile = Profile(root, root / "work")
    profile.repo.mkdir()
    fake = root / "codex"
    fake.write_text(f"#!{sys.executable}\n" + PEER, encoding="utf-8")
    fake.chmod(0o700)
    path = f"{root}:/usr/bin:/bin:/usr/sbin:/sbin"
    profile.env = {
        "HOME": str(root), "TMPDIR": str(root), "PATH": path, "SHELL": "/bin/zsh",
        "USER": os.environ.get("USER", "qa"), "GIT_CONFIG_GLOBAL": os.devnull,
        "ORCA_BACKGROUND_LAUNCH": "1", "ORCA_LITE_DATA_DIR": str(profile.data),
        "ORCA_LITE_SHARED_SKILLS_DIR": str(root / "shared"), "ORCA_LITE_QA_SCENE": "30",
    }
    (root / ".zprofile").write_text(f'export PATH="{path}"\n')
    found = subprocess.check_output(["/bin/zsh", "-ilc", "command -v codex"], env=profile.env, text=True).strip()
    if found != str(fake):
        raise SystemExit("Synthetic Codex is not first on PATH")
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=profile.repo, env=profile.env, check=True)
    subprocess.run(["git", "-c", "user.name=QA", "-c", "user.email=qa@example.com",
                    "commit", "--allow-empty", "-qm", "Synthetic chat workspace"],
                   cwd=profile.repo, env=profile.env, check=True)
    subprocess.run([cli, "agent", "settings", "get"], cwd=profile.repo, env=profile.env, check=True,
                   stdout=subprocess.DEVNULL, timeout=15)
    sidebar = seed_sidebar(profile, cli) if args.with_sidebar else None
    profile.settings(page="bots" if sidebar else "workspaces", tab="chat", mode="read", sidecarOpen=False)
    with (root / "frames.bin").open("wb") as image, (root / "app.stderr").open("wb") as stderr:
        with subprocess.Popen([app_binary], cwd=profile.repo, env=profile.env, stdin=subprocess.PIPE,
                              stdout=image, stderr=stderr) as app:
            try:
                print(json.dumps(collect_scene(app, profile, root, sidebar=sidebar)))
            finally:
                if app.poll() is None:
                    app.terminate()
                    app.wait(timeout=15)


if __name__ == "__main__":
    main()
