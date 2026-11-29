import hashlib
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import build_app  # noqa: E402
from bundle_base import extract_zip_safely, patch_main  # noqa: E402
from bundle_linux import VERSIONS  # noqa: E402
from bundle_linux_server import LINUX_X64_SERVER_SHA256  # noqa: E402
from platform_linux import identify_verified_source  # noqa: E402
from test_linux import elf_fixture  # noqa: E402


class BuildDispatchTest(unittest.TestCase):
    def test_native_platform_defaults_and_macos_windows_source(self):
        with tempfile.TemporaryDirectory() as temporary:
            windows_source = Path(temporary) / "Antigravity Windows"
            windows_source.mkdir()
            (windows_source / "Antigravity.exe").touch()
            for platform, args, expected in (
                ("linux", [], "linux"),
                ("win32", [], "windows"),
                ("darwin", [], "macos"),
                ("darwin", ["--source", "/Applications/Antigravity.app"], "macos"),
                ("darwin", [f"--source={windows_source}"], "windows"),
            ):
                with self.subTest(platform=platform, args=args):
                    with (
                        patch("sys.platform", platform),
                        patch("sys.argv", ["build_app.py", *args]),
                        patch(f"platform_{expected}.main") as main,
                    ):
                        build_app.main()
                    main.assert_called_once_with()


class DesktopMainPatchTest(unittest.TestCase):
    def test_linux_installer_owns_protocol_registration_and_deep_links_still_dispatch(self):
        original = """\"use strict\";
        await (0, ideInstall_1.maybeShowIdeInstallWizard)(storageManager);
const PROTOCOL = (0, signInReturn_1.protocolSchemeFor)(electron_1.app.getName());
if (!electron_1.app.isDefaultProtocolClient(PROTOCOL, ...protocolClientArgs)) {
    electron_1.app.setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);
}
electron_1.app.on('second-instance', (_event, commandLine) => {
    const url = commandLine.find((arg) => arg.startsWith(`${PROTOCOL}://`));
    handleDeepLink(url);
});
        });
        // The app menu bar isn't reachable on Windows (hidden title bar), so"""
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary)
            main = app / "dist" / "main.js"
            main.parent.mkdir()
            for linux_desktop in (False, True):
                with self.subTest(linux_desktop=linux_desktop):
                    main.write_text(original, encoding="utf-8")
                    patch_main(app, linux_desktop=linux_desktop)
                    patched = main.read_text(encoding="utf-8")
                    self.assertIn("const PROTOCOL = 'agy-lab';", patched)
                    self.assertIn("    handleDeepLink(url);", patched)
                    if linux_desktop:
                        self.assertNotIn("setAsDefaultProtocolClient", patched)
                        self.assertIn("The Linux installers own the desktop entry and URL handler.", patched)
                        self.assertIn("if (!url && !HEADLESS && require('./lab/main.cjs').linuxDesktopAction.handle(commandLine)) return;", patched)
                        self.assertIn("lab.addTrayMenu(tray_1.insertTrayMenuItem);\n        lab.linuxDesktopAction.ready();", patched)
                    else:
                        self.assertIn("setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);", patched)
                        self.assertNotIn("linuxDesktopAction", patched)


class LinuxSourceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.source = Path(directory.name)
        self.archive = self.write("app.asar", b"official archive")
        self.server = self.write("bin/language_server", elf_fixture())
        self.unpacked = self.write("app.asar.unpacked/assets/data.bin", b"official asset")
        tree_stream = b"assets/data.bin\0" + hashlib.sha256(self.unpacked.read_bytes()).digest()
        registry = patch.dict(VERSIONS, {"2.36.0": {
            "files": {
                "app.asar": hashlib.sha256(self.archive.read_bytes()).hexdigest(),
                "bin/language_server": hashlib.sha256(self.server.read_bytes()).hexdigest(),
            },
            "unpacked_sha256": hashlib.sha256(tree_stream).hexdigest(),
        }}, clear=True)
        registry.start()
        self.addCleanup(registry.stop)

    def write(self, relative, data):
        path = self.source / "resources" / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_accepts_exact_official_inputs(self):
        self.assertEqual(identify_verified_source(self.source), "2.36.0")

    def test_rejects_changed_asar(self):
        self.archive.write_bytes(b"tampered")
        with self.assertRaisesRegex(RuntimeError, r"app\.asar does not match"):
            identify_verified_source(self.source)

    def test_rejects_changed_language_server(self):
        self.server.write_bytes(b"tampered")
        with self.assertRaisesRegex(RuntimeError, "SHA-256 mismatch: bin/language_server"):
            identify_verified_source(self.source)

    def test_rejects_changed_unpacked_tree(self):
        self.unpacked.write_bytes(b"tampered")
        with self.assertRaisesRegex(RuntimeError, r"app\.asar\.unpacked SHA-256 tree mismatch"):
            identify_verified_source(self.source)


class LinuxVersionAndArchiveTest(unittest.TestCase):
    def test_registered_ssh_servers_match_the_native_linux_inputs(self):
        for version, digest in LINUX_X64_SERVER_SHA256.items():
            self.assertEqual(VERSIONS[version]["files"]["bin/language_server"], digest)

    @unittest.skipUnless(sys.platform.startswith("linux"), "requires Unix executable modes")
    def test_extracts_electron_executable_modes_without_privileged_bits(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "electron.zip"
            with zipfile.ZipFile(archive, "w") as zip_file:
                for name, mode in (("electron", 0o755), ("chrome-sandbox", 0o4755), ("version", 0o644)):
                    member = zipfile.ZipInfo(name)
                    member.create_system = 3
                    member.external_attr = (stat.S_IFREG | mode) << 16
                    zip_file.writestr(member, b"file content")
            output = root / "extract"
            extract_zip_safely(archive, output, preserve_unix_modes=True)
            self.assertEqual(stat.S_IMODE((output / "electron").stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE((output / "chrome-sandbox").stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE((output / "version").stat().st_mode), 0o644)


if __name__ == "__main__":
    unittest.main()
