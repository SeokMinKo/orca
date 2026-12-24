"""Reject false positives in the Phase 2 evidence."""
import importlib.util
from pathlib import Path
import unittest


def script(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Evidence(unittest.TestCase):
    def test_stream_rejects_missing_repeated_or_foreign_lines(self):
        verify = script("stress-phase2").verify
        valid = b"3:0:1\r\n3:1:2\r\n"
        self.assertEqual(verify(valid, 3), 2)
        for text in (valid[7:], valid + valid, valid.replace(b"3:", b"4:"), b""):
            with self.assertRaises(ValueError):
                verify(text, 3)

    def test_pty_producer_uses_the_same_epoch_as_reader(self):
        import subprocess
        import sys
        import time
        stress = script("stress-phase2")
        code = stress.PRODUCER.replace("range(7200)", "range(1)")
        start = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
        stamp = int(subprocess.check_output([sys.executable, "-c", code, "1"]).split(b":")[-1])
        self.assertLessEqual(start, stamp)
        self.assertLessEqual(stamp, time.clock_gettime_ns(time.CLOCK_MONOTONIC))

    def test_percentile_and_growth(self):
        stress = script("stress-phase2")
        self.assertEqual(stress.summary(list(range(1, 101)))["p95"], 95)
        self.assertFalse(stress.stable([20, 26, 32, 38, 44], 8))
        self.assertTrue(stress.stable([20, 22, 21, 22, 20], 8))

    def test_modal_requires_visible_card_and_dimmed_background(self):
        from PIL import Image
        screen = script("qa-screens")
        image = Image.new("RGB", (1360, 860), "white")
        with self.assertRaises(ValueError):
            screen.check_dialog(image)
        image.paste("#6e6e6e", (0, 0, 1360, 860))
        with self.assertRaises(ValueError):
            screen.check_dialog(image)
        image.paste("white", (455, 325, 905, 535))
        screen.check_dialog(image)

    def test_blank_image_is_not_a_screenshot(self):
        screen = script("qa-screens")
        from PIL import Image
        for fill in ("white", "black", (12, 12, 12, 0)):
            with self.assertRaises(ValueError):
                screen.check_pixels(Image.new("RGBA", (1360, 860), fill))


if __name__ == "__main__":
    unittest.main()
