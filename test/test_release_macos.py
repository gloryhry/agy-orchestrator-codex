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
            target = Path(temporary) / "Antigravity Lab.app"
            frameworks = "Contents/Frameworks"
            framework_binary = f"{frameworks}/Electron Framework.framework/Versions/A/Electron Framework"
            library = f"{frameworks}/Electron Framework.framework/Versions/A/Libraries/libEGL.dylib"
            helper_binary = f"{frameworks}/Antigravity Lab Helper.app/Contents/MacOS/Antigravity Lab Helper"
            for name in ["Contents/MacOS/Antigravity Lab", "Contents/Resources/bin/language_server",
                         framework_binary, library, helper_binary]:
                path = target / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"\xcf\xfa\xed\xfe" + b"fixture")
            (target / "Contents/Resources/resource.txt").write_text("not native code")
            current = target / frameworks / "Electron Framework.framework/Versions/Current"
            current.symlink_to("A", target_is_directory=True)
            calls = []
            with patch("platform_macos.run", side_effect=lambda *args: calls.append(args)):
                sign_electron_host(target)

            *signing, verify = calls
            self.assertEqual(verify, ("codesign", "--verify", "--deep", "--strict", target))
            for call in signing:
                self.assertEqual(call[:-1], ("codesign", "--force", "--sign", "-", "--timestamp=none"))
                self.assertNotIn("runtime", call)
            signed = [call[-1] for call in signing]
            framework = target / frameworks / "Electron Framework.framework"
            helper = target / frameworks / "Antigravity Lab Helper.app"
            self.assertLess(signed.index(target / library), signed.index(framework))
            self.assertLess(signed.index(target / framework_binary), signed.index(framework))
            self.assertLess(signed.index(target / helper_binary), signed.index(helper))
            self.assertEqual(signed[-1], target)
            self.assertEqual(len(signed), len(set(signed)))
            for skipped in ["Contents/Resources/bin/language_server", "Contents/Resources/resource.txt"]:
                self.assertNotIn(target / skipped, signed)
            self.assertFalse(any(item.is_symlink() or "Versions/Current" in str(item) for item in signed))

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
