import plistlib
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from platform_macos import brand_app  # noqa: E402


class MacBundleTest(unittest.TestCase):
    def test_brands_electron_as_the_only_main_app(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            app = root / "Antigravity Lab.app"
            contents = app / "Contents"
            resources = contents / "Resources"
            resources.mkdir(parents=True)
            (contents / "MacOS").mkdir()
            (contents / "MacOS" / "Electron").write_bytes(b"electron runtime")
            (resources / "default_app.asar").write_bytes(b"default app")
            (resources / "electron.icns").write_bytes(b"default icon")
            (contents / "Info.plist").write_bytes(plistlib.dumps({
                "CFBundleIdentifier": "com.github.Electron",
                "CFBundleExecutable": "Electron",
                "LSMinimumSystemVersion": "13.0",
                "LSUIElement": True,
                "ElectronAsarIntegrity": {"Resources/default_app.asar": {"hash": "fixture"}},
            }))
            frameworks = contents / "Frameworks"
            variants = (("", ""), (" (GPU)", ".gpu"), (" (Plugin)", ".plugin"), (" (Renderer)", ".renderer"))
            for suffix, _ in variants:
                name = f"Electron Helper{suffix}"
                helper = frameworks / f"{name}.app" / "Contents"
                (helper / "MacOS").mkdir(parents=True)
                (helper / "MacOS" / name).write_bytes(name.encode())
                (helper / "Info.plist").write_bytes(plistlib.dumps({"LSUIElement": True}))

            original = root / "original-resources"
            (original / "bin").mkdir(parents=True)
            (original / "bin" / "language_server").write_bytes(b"server")
            (original / "icon.icns").write_bytes(b"icon")
            (original / "Assets.car").write_bytes(b"assets")

            helpers = brand_app(app, {"CFBundleIconName": "AppIcon"}, "2.39.0", original)

            self.assertEqual(list((contents / "MacOS").iterdir()), [contents / "MacOS" / "Antigravity Lab"])
            self.assertEqual((contents / "MacOS" / "Antigravity Lab").read_bytes(), b"electron runtime")
            for removed in ("default_app.asar", "electron.icns", "Electron.app"):
                self.assertFalse((resources / removed).exists(), removed)
            for name, value in (("icon.icns", b"icon"), ("Assets.car", b"assets"), ("bin/language_server", b"server")):
                self.assertEqual((resources / name).read_bytes(), value)

            info = plistlib.loads((contents / "Info.plist").read_bytes())
            self.assertEqual(info["CFBundleIdentifier"], "com.local.agy-lab")
            self.assertEqual(info["CFBundleExecutable"], "Antigravity Lab")
            self.assertEqual(info["CFBundleDisplayName"], "Antigravity Lab")
            self.assertEqual(info["CFBundleIconName"], "AppIcon")
            self.assertEqual(info["CFBundleIconFile"], "icon.icns")
            self.assertEqual(info["CFBundleVersion"], "2.39.0")
            self.assertEqual(info["LSMinimumSystemVersion"], "13.0")
            self.assertEqual([item["CFBundleURLSchemes"] for item in info["CFBundleURLTypes"]], [["agy-lab"]])
            self.assertNotIn("LSUIElement", info)
            self.assertNotIn("ElectronAsarIntegrity", info)

            self.assertEqual(set(helpers), set(frameworks.iterdir()))
            self.assertEqual(len(helpers), 4)
            for suffix, id_suffix in variants:
                name = f"Antigravity Lab Helper{suffix}"
                helper = frameworks / f"{name}.app" / "Contents"
                self.assertEqual((helper / "MacOS" / name).read_bytes(), f"Electron Helper{suffix}".encode())
                helper_info = plistlib.loads((helper / "Info.plist").read_bytes())
                self.assertEqual(helper_info["CFBundleExecutable"], name)
                self.assertEqual(helper_info["CFBundleDisplayName"], name)
                self.assertEqual(helper_info["CFBundleIdentifier"], f"com.local.agy-lab.helper{id_suffix}")
                self.assertEqual(helper_info["CFBundleVersion"], "2.39.0")
                self.assertTrue(helper_info["LSUIElement"])
