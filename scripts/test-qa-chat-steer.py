"""Evidence contract for the hidden scene, exercised with local synthetic files."""
from contextlib import closing
import io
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


def png(channels=b"\x01\x02\x03"):
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + png_chunk(b"IDAT", zlib.compress(b"\x00" + channels)) + png_chunk(b"IEND", b""))


class SceneEvidence(unittest.TestCase):
    def setUp(self):
        area = tempfile.TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.root = Path(area.name)
        self.db = self.root / "test.sqlite"
        self.keys = {label: f"00000000-0000-4000-8000-00000000000{n}" for n, label in enumerate("ABCDE", 1)}

        def queue(label, stage):
            return {"event": "qa_chat_queue", "data": {
                "thread": 1, "requestId": self.keys[label], "queued": "ABCDE".index(label) + 1, "stage": stage,
            }}

        def event(label, *, target="composer", event_type="keydown", ctrl=False, shift=False, composing=False, generates=False):
            return {"label": label, "type": event_type, "target": target,
                    "key": "Enter" if event_type == "keydown" else None, "ctrl": ctrl, "shift": shift, "composing": composing,
                    "alt": False, "meta": False, "repeat": False, "trusted": event_type == "submit",
                    "requestId": self.keys[label] if target == "waiting-steer" else None,
                    "generatedIds": [self.keys[label]] if generates else []}

        self.inputs = [
            event("A", ctrl=True, generates=True), event("B", shift=True), event("B", ctrl=True, composing=True),
            event("B", target="queue-send", event_type="click"),
            event("B", target="queue-form", event_type="submit", generates=True),
            event("C", generates=True), event("D", generates=True),
            event("C", target="waiting-steer", event_type="click"), event("E", ctrl=True, generates=True),
        ]
        for n, row in enumerate(self.inputs, 1):
            row.update(sequence=n, time=n * 4)
        accept = {"event": "chat_steer_result", "data": {
            "thread": 1, "message": 2, "codexTurnId": "qa577-turn-A", "outcome": "accepted",
        }}
        self.events = [
            queue("A", "waiting"), queue("A", "starting"), queue("A", "started"),
            {"event": "codex_turn_steerable", "data": {"thread": 1, "message": 2, "codexTurnId": "qa577-turn-A"}},
            *[queue(label, "waiting") for label in "BCD"],
            {"event": "qa_chat_waiting_visible", "data": {"viewport": [1360, 860], "entries": [
                {"label": label, "requestId": self.keys[label], "bounds": [0, index * 40, 100, 40],
                 "steerBounds": [60, index * 40, 40, 40]} for index, label in enumerate("BCD")
            ]}},
            {"event": "qa_snapshot_sent", "data": {"seq": 30, "bytes": len(png())}},
            queue("C", "steering"), accept, queue("C", "steered"),
            queue("E", "steering"), {"event": accept["event"], "data": accept["data"].copy()}, queue("E", "steered"),
            queue("B", "starting"), queue("B", "started"), queue("D", "starting"), queue("D", "started"),
            {"event": "qa_chat_observed_input", "data": {"inputs": self.inputs}},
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
        waiting = png(b"\x03\x02\x01")
        (self.root / "waiting.png").write_bytes(waiting)
        (self.root / "frames.bin").write_bytes(b"OPNG" + struct.pack(">II", 30, len(waiting)) + waiting + png())
        (self.root / "calls.jsonl").write_text("".join(json.dumps(row) + "\n" for row in self.calls))
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.executescript("""
                CREATE TABLE threads(id INTEGER PRIMARY KEY);
                INSERT INTO threads VALUES (1);
                CREATE TABLE messages(id INTEGER PRIMARY KEY, thread_id INTEGER, role TEXT, content TEXT, status TEXT, steered_reply_id INTEGER);
                CREATE TABLE queued_turns(id INTEGER PRIMARY KEY);
                INSERT INTO messages VALUES
                  (1,1,'user','Item577-A','done',NULL),
                  (2,1,'assistant','Item577 fixture active\nItem577 fixture answer A','done',NULL),
                  (3,1,'user','Item577-C','done',2), (4,1,'user','Item577-E','done',2),
                  (5,1,'user','Item577-B 한글','done',NULL), (6,1,'assistant','Item577 fixture answer B','done',NULL),
                  (7,1,'user','Item577-D','done',NULL), (8,1,'assistant','Item577 fixture answer D','done',NULL);
            """)

    def check(self, status=0):
        return verify(self.root, self.db, self.events, status)

    def test_sidebar_requires_distinct_ids_and_keeps_delivery_in_the_selected_chat(self):
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.executemany("INSERT INTO threads VALUES (?)", [(i,) for i in range(2, 7)])
            db.execute("INSERT INTO messages VALUES (20,2,'assistant','Sidebar earlier reply','done',NULL)")
        sidebar = {"active": 1, "sameBot": 2, "otherBot": 4, "before": [2, 1, 3], "after": [1, 2, 3], "otherOrder": [4, 5, 6]}
        checks = {"event": "qa_chat_sidebar", "data": sidebar.copy()}
        self.events.insert(-1, checks)

        def verify_sidebar():
            return verify(self.root, self.db, self.events, 0, sidebar=sidebar)

        self.assertEqual(verify_sidebar()["sidebar"], sidebar)
        checks["data"]["after"] = [2, 1, 3]
        with self.assertRaisesRegex(RuntimeError, "sidebar"):
            verify_sidebar()
        checks["data"]["after"] = sidebar["after"]
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.execute("UPDATE messages SET thread_id=4 WHERE id=3")
        with self.assertRaisesRegex(RuntimeError, "saved chat"):
            verify_sidebar()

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

        app = SimpleNamespace(poll=lambda: None, wait=wait, stdin=io.BytesIO())
        profile = SimpleNamespace(data=data, db=self.db)
        result = scene["collect_scene"](app, profile, self.root)
        self.assertEqual(waits, [10])
        self.assertEqual(app.stdin.getvalue(), b"snapshot 30\n")
        self.assertEqual(result["inputEvidence"]["requestIds"], self.keys)
        self.assertEqual(result["sameTurn"]["codexTurnId"], "qa577-turn-A")

    def test_rejects_complete_turns_without_attributable_input(self):
        self.events = [event for event in self.events if event["event"] != "qa_chat_observed_input"]
        with self.assertRaisesRegex(RuntimeError, "input evidence"):
            self.check()

    def test_rejects_a_different_input_key_modifier_target_order_or_duplicate(self):
        for index, key, value in [(5, "key", "Other"), (8, "ctrl", False), (7, "type", "keydown"),
                                  (7, "requestId", self.keys["B"]), (3, "time", 0), (5, "sequence", 2),
                                  (4, "generatedIds", []), (8, "generatedIds", [self.keys["D"]])]:
            with self.subTest(index=index, key=key):
                prior = self.inputs[index][key]
                self.inputs[index][key] = value
                with self.assertRaisesRegex(RuntimeError, "input evidence"):
                    self.check()
                self.inputs[index][key] = prior
        self.inputs.append(self.inputs[-1])
        with self.assertRaisesRegex(RuntimeError, "input evidence"):
            self.check()

    def test_rejects_receipt_reordering_and_row_binding_errors(self):
        self.events[8], self.events[9] = self.events[9], self.events[8]
        with self.assertRaisesRegex(RuntimeError, "receipt order"):
            self.check()
        self.events[8], self.events[9] = self.events[9], self.events[8]
        self.events[7]["data"]["entries"][0]["requestId"] = self.keys["C"]
        with self.assertRaisesRegex(RuntimeError, "receipt IDs"):
            self.check()

    def test_rejects_wrong_saved_reply_attribution(self):
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.execute("UPDATE messages SET steered_reply_id=6 WHERE id=3")
        with self.assertRaisesRegex(RuntimeError, "saved chat"):
            self.check()

    def test_rejects_a_truncated_intermediate_frame_and_capture_geometry(self):
        raw = self.root / "frames.bin"
        raw.write_bytes(raw.read_bytes()[:13] + png())
        with self.assertRaisesRegex(RuntimeError, "PNG"):
            scene["read_native_frames"](self.root)
        row = self.events[7]["data"]["entries"][2]
        row["steerBounds"][0] = 1500
        with self.assertRaisesRegex(RuntimeError, "outside the capture"):
            self.check()
        row["steerBounds"][0] = 60
        row["bounds"][1] = row["steerBounds"][1] = 0
        with self.assertRaisesRegex(RuntimeError, "overlapping another row"):
            self.check()
        (self.root / "waiting.png").write_bytes(self.frames.read_bytes())
        with self.assertRaisesRegex(RuntimeError, "waiting PNG"):
            self.check()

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
        next(event for event in self.events if event["event"] == "chat_steer_result")["data"]["message"] = 6
        with self.assertRaisesRegex(RuntimeError, "acknowledgements"):
            self.check()

    def test_rejects_a_duplicate_initial_send_or_wrong_saved_fifo(self):
        trace = self.root / "calls.jsonl"
        original = trace.read_text()
        trace.write_text(json.dumps(self.calls[0]) + "\n" + original)
        with self.assertRaisesRegex(RuntimeError, "trace"):
            self.check()
        trace.write_text(original)
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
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
        with closing(sqlite3.connect(self.db, isolation_level=None)) as db:
            db.execute("UPDATE messages SET status='running' WHERE id=8")
        with self.assertRaisesRegex(RuntimeError, "saved chat"):
            self.check()


if __name__ == "__main__":
    unittest.main()
