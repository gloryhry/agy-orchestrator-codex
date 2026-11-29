import plistlib
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from package_macos import set_release_version
from verify_macos import descendants
from platform_macos import sign_electron_host


class MacReleaseMetadataTest(unittest.TestCase):
    def test_native_code_is_sealed_before_its_enclosing_framework_and_apps(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            original = root / "original/Electron.app"
            target = root / "staged/Electron.app"
            native = [
                "Contents/MacOS/Electron",
                "Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework",
                "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libEGL.dylib",
                "Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper",
            ]
            for name in native:
                path = target / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"\xcf\xfa\xed\xfe" + b"fixture")
            (target / "Contents/resource.txt").write_text("not native code")
            calls = []
            with patch("platform_macos.sign_item", side_effect=lambda source, dest, _: calls.append((source, dest))), \
                    patch("platform_macos.run"):
                sign_electron_host(original, target, root)
            destinations = [dest for _, dest in calls]
            framework = target / "Contents/Frameworks/Electron Framework.framework"
            helper = target / "Contents/Frameworks/Electron Helper.app"
            for name in native:
                self.assertIn(target / name, destinations)
            self.assertLess(destinations.index(target / native[2]), destinations.index(framework))
            self.assertLess(destinations.index(target / native[3]), destinations.index(helper))
            self.assertEqual(destinations[-1], target)
            self.assertNotIn(target / "Contents/resource.txt", destinations)
            self.assertTrue(all(source == original / dest.relative_to(target) for source, dest in calls))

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
            set_release_version(app, 'v0.3.0-rc.1', 'enhanced')
            enhanced = plistlib.loads(info_file.read_bytes())
            self.assertEqual(enhanced['AGYLabEdition'], 'enhanced')
            self.assertEqual(enhanced['CFBundleIdentifier'], actual['CFBundleIdentifier'])
            self.assertEqual(enhanced['CFBundleURLTypes'], actual['CFBundleURLTypes'])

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
