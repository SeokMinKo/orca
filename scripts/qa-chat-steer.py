#!/usr/bin/env python3
"""Exercise the hidden app with a synthetic Codex stdio peer and no account credentials."""
import argparse
import json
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


def verify_evidence(root, database, events, exit_code):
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

    with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as db:
        threads = db.execute("SELECT id FROM threads").fetchall()
        messages = db.execute("SELECT id, thread_id, role, content, status FROM messages ORDER BY id").fetchall()
        waiting = db.execute("SELECT COUNT(*) FROM queued_turns").fetchone()[0]
    users = [content for _, _, role, content, _ in messages if role == "user"]
    replies = [row for row in messages if row[2] == "assistant"]
    if len(threads) != 1 or waiting or len(messages) != 8 or len(replies) != 3 or any(
        row[1] != threads[0][0] or row[4] != "done" for row in messages
    ) or users != ["Item577-A", "Item577-C", "Item577-E", "Item577-B 한글", "Item577-D"] or any(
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
    return {"ok": True, "provider": "synthetic", "ui": ui, "calls": calls, "evidence": str(root),
            "png": {"dimensions": list(dimensions), "bytes": len(capture)},
            "sameTurn": {"thread": first[0], "message": first[1], "codexTurnId": first[2]}}


def collect_scene(app, profile, root):
    def scene_finished():
        if app.poll() is not None:
            return True
        for line in probe["read_log"](profile.data):
            if line["event"] == "qa_missing" and line["data"].get("scene") == 30:
                raise RuntimeError(line["data"]["error"])
            if line["event"] == "qa_chat_steer_done":
                return True
        return False

    probe["wait_for"](scene_finished, 50, "hidden chat steering scene")
    # Positive scenes write PNG bytes to stdout and exit from the native snapshot callback.
    exit_code = app.wait(timeout=10)
    events = probe["read_log"](profile.data)
    return verify_evidence(root, profile.db, events, exit_code)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--bundle-bin", type=Path, default=BIN, help="Built app's Contents/MacOS directory")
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
    profile.settings(tab="chat", mode="read", sidecarOpen=False)
    with (root / "viewport.png").open("wb") as image, (root / "app.stderr").open("wb") as stderr:
        app = subprocess.Popen([app_binary], cwd=profile.repo, env=profile.env, stdout=image, stderr=stderr)
        try:
            print(json.dumps(collect_scene(app, profile, root)))
        finally:
            if app.poll() is None:
                app.terminate()
                app.wait(timeout=15)


if __name__ == "__main__":
    main()
