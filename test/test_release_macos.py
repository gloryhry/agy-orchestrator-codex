import plistlib
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from package_macos import set_release_version
from verify_macos import descendants


class MacReleaseMetadataTest(unittest.TestCase):
    def test_startup_cleanup_tracks_orphans_without_other_processes(self):
        table = {10: (1, "S"), 11: (10, "S"), 12: (11, "S"), 20: (1, "S")}
        self.assertEqual(descendants(10, table), {10, 11, 12})
        orphaned = {11: (1, "S"), 12: (11, "S"), 20: (1, "S")}
        self.assertEqual(descendants(10, orphaned, {11}), {10, 11, 12})

    def test_lab_version_preserves_bundle_identity_and_other_metadata(self):
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary) / "Antigravity Lab.app"
            info_file = app / "Contents/Info.plist"
            info_file.parent.mkdir(parents=True)
            original = {"CFBundleIdentifier": "com.local.agy-lab", "CFBundleVersion": "2.36.0",
                        "CFBundleURLTypes": [{"CFBundleURLSchemes": ["agy-lab"]}]}
            info_file.write_bytes(plistlib.dumps(original))
            set_release_version(app, "v0.3.0-rc.1")
            actual = plistlib.loads(info_file.read_bytes())
            self.assertEqual(actual["CFBundleShortVersionString"], "0.3.0")
            self.assertEqual(actual["CFBundleVersion"], "0.3.0")
            self.assertEqual(actual["AGYLabReleaseVersion"], "0.3.0-rc.1")
            self.assertEqual(actual["CFBundleURLTypes"], original["CFBundleURLTypes"])

    def test_other_bundles_are_not_modified(self):
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary)
            info = app / "Contents/Info.plist"
            info.parent.mkdir()
            original = plistlib.dumps({"CFBundleIdentifier": "com.google.antigravity"})
            info.write_bytes(original)
            with self.assertRaises(ValueError):
                set_release_version(app, "0.3.0")
            self.assertEqual(info.read_bytes(), original)
