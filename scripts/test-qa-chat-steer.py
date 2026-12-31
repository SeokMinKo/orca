"""Evidence contract for the hidden scene, exercised with local synthetic files."""
import json
from pathlib import Path
import runpy
import sqlite3
import struct
import tempfile
from types import SimpleNamespace
import unittest
import zlib

scene = runpy.run_path(str(Path(__file__).with_name("qa-chat-steer.py")))
verify = scene["verify_evidence"]


def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def png():
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + png_chunk(b"IDAT", zlib.compress(b"\x00\x01\x02\x03")) + png_chunk(b"IEND", b""))


class SceneEvidence(unittest.TestCase):
    def setUp(self):
        area = tempfile.TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.root = Path(area.name)
        self.db = self.root / "test.sqlite"
        self.events = [
            {"event": "codex_turn_steerable", "data": {"thread": 1, "message": 2, "codexTurnId": "qa577-turn-A"}},
            *[{"event": "chat_steer_result", "data": {
                "thread": 1, "message": 2, "codexTurnId": "qa577-turn-A", "outcome": "accepted",
            }} for _ in range(2)],
            {"event": "qa_chat_steer_done", "data": {
                "viewport": [1360, 860], "firstSubmitReady": True, "shiftEnterReleased": True,
                "compositionEnterReleased": True, "fifoDrained": True,
            }},
        ]
        self.calls = [
            {"action": action, "label": label, "thread": "qa577-thread", "turn": f"qa577-turn-{turn}"}
            for action, label, turn in [("start", "A", "A"), ("steer", "C", "A"), ("steer", "E", "A"),
                                        ("finish", "A", "A"), ("start", "B", "B"), ("finish", "B", "B"),
                                        ("start", "D", "D"), ("finish", "D", "D")]
        ]
        self.frames = self.root / "viewport.png"
        self.frames.write_bytes(png())
        (self.root / "calls.jsonl").write_text("".join(json.dumps(row) + "\n" for row in self.calls))
        with sqlite3.connect(self.db) as db:
            db.executescript("""
                CREATE TABLE threads(id INTEGER PRIMARY KEY);
                INSERT INTO threads VALUES (1);
                CREATE TABLE messages(id INTEGER PRIMARY KEY, thread_id INTEGER, role TEXT, content TEXT, status TEXT);
                CREATE TABLE queued_turns(id INTEGER PRIMARY KEY);
                INSERT INTO messages VALUES
                  (1,1,'user','Item577-A','done'),
                  (2,1,'assistant','Item577 fixture active\nItem577 fixture answer A','done'),
                  (3,1,'user','Item577-C','done'), (4,1,'user','Item577-E','done'),
                  (5,1,'user','Item577-B 한글','done'), (6,1,'assistant','Item577 fixture answer B','done'),
                  (7,1,'user','Item577-D','done'), (8,1,'assistant','Item577 fixture answer D','done');
            """)

    def check(self, status=0):
        return verify(self.root, self.db, self.events, status)

    def test_accepts_the_positive_scene_exit_and_png_without_ui_ready(self):
        result = self.check()
        self.assertEqual(result["png"]["dimensions"], [1, 1])
        self.assertEqual(result["calls"], self.calls)

    def test_native_scene_completion_uses_process_exit_and_its_own_event(self):
        data = self.root / "data"
        (data / "logs").mkdir(parents=True)
        (data / "logs" / "runtime.jsonl").write_text("".join(json.dumps(row) + "\n" for row in self.events))
        waits = []

        def wait(timeout):
            waits.append(timeout)
            return 0

        app = SimpleNamespace(poll=lambda: None, wait=wait)
        profile = SimpleNamespace(data=data, db=self.db)
        result = scene["collect_scene"](app, profile, self.root)
        self.assertEqual(waits, [10])
        self.assertEqual(result["sameTurn"]["codexTurnId"], "qa577-turn-A")

    def test_rejects_a_failed_exit_or_truncated_capture_even_with_success_events(self):
        with self.assertRaisesRegex(RuntimeError, "exited"):
            self.check(1)
        original = self.frames.read_bytes()
        self.frames.write_bytes(original[:-1])
        with self.assertRaisesRegex(RuntimeError, "PNG"):
            self.check()
        corrupt = bytearray(original)
        corrupt[31] ^= 1
        self.frames.write_bytes(corrupt)
        with self.assertRaisesRegex(RuntimeError, "PNG"):
            self.check()

    def test_rejects_a_missing_or_misbound_ack(self):
        self.events[1]["data"]["message"] = 6
        with self.assertRaisesRegex(RuntimeError, "acknowledgements"):
            self.check()

    def test_rejects_a_duplicate_initial_send_or_wrong_saved_fifo(self):
        trace = self.root / "calls.jsonl"
        original = trace.read_text()
        trace.write_text(json.dumps(self.calls[0]) + "\n" + original)
        with self.assertRaisesRegex(RuntimeError, "trace"):
            self.check()
        trace.write_text(original)
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE messages SET content='Item577-D' WHERE id=5")
        with self.assertRaisesRegex(RuntimeError, "saved chat"):
            self.check()

    def test_rejects_starting_the_waiting_reply_before_a_finishes(self):
        overlap = self.calls.copy()
        overlap[3], overlap[4] = overlap[4], overlap[3]
        (self.root / "calls.jsonl").write_text("".join(json.dumps(row) + "\n" for row in overlap))
        with self.assertRaisesRegex(RuntimeError, "trace"):
            self.check()

    def test_rejects_missing_completion_or_unfinished_reply(self):
        done = self.events.pop()
        with self.assertRaisesRegex(RuntimeError, "completion"):
            self.check()
        self.events.append(done)
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE messages SET status='running' WHERE id=8")
        with self.assertRaisesRegex(RuntimeError, "saved chat"):
            self.check()


if __name__ == "__main__":
    unittest.main()
