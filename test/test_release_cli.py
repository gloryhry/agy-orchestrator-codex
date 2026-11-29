import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from release import release_version


class ReleaseCommandTest(unittest.TestCase):
    def test_tag_is_authoritative_without_editing_package_version(self):
        self.assertEqual(release_version(tag="v7.2.1-rc.1")["version"], "7.2.1-rc.1")
        with self.assertRaises(ValueError):
            release_version("7.2.0", "v7.2.1")
        with self.assertRaises(ValueError):
            release_version(tag="7.2.1")

    def test_invalid_tag_fails_before_creating_any_output(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "must-not-exist"
            result = subprocess.run([sys.executable, str(ROOT / "scripts/release.py"),
                                     "--tag", "v../bad", "--output", str(output)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(output.exists())

    def test_validate_only_emits_workflow_outputs_without_downloading(self):
        with tempfile.TemporaryDirectory() as temporary:
            outputs = Path(temporary) / "outputs"
            result = subprocess.run([sys.executable, str(ROOT / "scripts/release.py"),
                                     "--validate-only", "--tag", "v1.2.3-rc.2",
                                     "--github-output", str(outputs)], capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(result.stdout)["version"], "1.2.3-rc.2")
            self.assertEqual(outputs.read_text(), "version=1.2.3-rc.2\nprerelease=true\ntag=v1.2.3-rc.2\n")
