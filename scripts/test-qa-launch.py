"""Safety and accounting contracts of the isolated launch probe."""
import runpy
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

qa = runpy.run_path(str(Path(__file__).with_name("qa-launch.py")))


class LaunchChecks(unittest.TestCase):
    def test_owned_processes_include_daemon_and_exclude_preexisting_views(self):
        processes = {7: "OrcaLite", 8: "com.apple.WebKit.WebContent", 9: "com.apple.WebKit.GPU",
                     10: "orca-lite-daemon", 11: "com.apple.WebKit.WebContent", 12: "other"}
        found = qa["owned_processes"](processes, {8}, 7, 10, lambda pid: 2 if pid == 11 else 1)
        self.assertEqual(set(found), {7, 9, 10})

    def test_hidden_start_requires_rendered_snapshot(self):
        self.assertTrue(qa["render_confirmed"]({"painted": True, "renderSource": "wk_snapshot"}))
        self.assertFalse(qa["render_confirmed"]({"painted": False, "renderSource": "wk_snapshot"}))
        self.assertFalse(qa["render_confirmed"]({"painted": True, "renderSource": "timer"}))

    def test_lsof_empty_is_distinct_from_probe_failure(self):
        with patch("subprocess.run", return_value=CompletedProcess([], 1, "", "")) as probe:
            self.assertEqual(qa["network_sockets"]([4, 6, 9]), 0)
            self.assertIn("4,6,9", probe.call_args.args[0])
        with patch("subprocess.run", return_value=CompletedProcess([], 1, "", "permission error")):
            with self.assertRaises(RuntimeError):
                qa["network_sockets"]([4])
        with patch("subprocess.run", return_value=CompletedProcess([], 0, "p4\nf1\nf7\np6\nf9\n", "")):
            self.assertEqual(qa["network_sockets"]([4, 6]), 3)


if __name__ == "__main__":
    unittest.main()
