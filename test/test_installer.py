import errno
import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import bundled_resources
import install
import package_installer
from bundled_resources import MANIFEST, SSH_SERVER, SSH_SERVER_ARM64, bundled_server
from package_installer import resolve_bundles
from test_platform_windows import minimal_pe


class StandaloneInstallTest(unittest.TestCase):
    def test_linux_source_discovery_and_published_launcher(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            source = project / 'build/source/Antigravity-x64'
            resources = source / 'resources'
            resources.mkdir(parents=True)
            (resources / 'app.asar').write_bytes(b'official')
            server = resources / 'bin/language_server'
            server.parent.mkdir(parents=True)
            server.write_bytes(b'\x7fELF\x02\x01' + bytes(12) + struct.pack('<H', 62))
            (source / 'antigravity').touch()
            commands = []

            def build(command, *, check, env):
                commands.append(command)
                output = Path(command[command.index('--output') + 1])
                output.mkdir()
                (output / 'agy-lab').touch()

            with patch.object(sys, 'platform', 'linux'), \
                    patch.object(install, 'PROJECT_ROOT', project), \
                    patch('platform_linux.DEFAULT_SOURCE', source), \
                    patch.object(install, 'native_architecture', return_value='x64'), \
                    patch.object(install.shutil, 'which', return_value=None), \
                    patch.object(install, 'source_version', return_value='2.36.0'), \
                    patch.object(install, 'prepare_dependencies', return_value=('electron.zip', 'checksums', {})), \
                    patch.object(install.subprocess, 'run', side_effect=build):
                self.assertEqual(install.find_source(None), source.resolve())
                launcher = install.install_standalone(source, project / 'applications')
            self.assertEqual(launcher.resolve(), (project / 'applications/Antigravity Lab/agy-lab').resolve())
            self.assertTrue(launcher.is_file())
            self.assertIn(source, commands[0])
            self.assertEqual((resources / 'app.asar').read_bytes(), b'official')

    def test_linux_discovers_renamed_executable_in_path_alongside_legacy_binary(self):
        with tempfile.TemporaryDirectory() as directory, patch("sys.platform", "linux"):
            root = Path(directory)
            for name, machine in (("antigravity", 62), ("antigravity-app", 183)):
                source = root / name
                (source / "resources/bin").mkdir(parents=True)
                (source / "resources/app.asar").touch()
                (source / name).touch(mode=0o755)
                header = b"\x7fELF\x02\x01" + bytes(12) + struct.pack("<H", machine)
                (source / "resources/bin/language_server").write_bytes(header)
            search = os.pathsep.join(str(root / name) for name in ("antigravity", "antigravity-app"))
            with patch.dict(os.environ, {"PATH": search}):
                for arch, name in (("x64", "antigravity"), ("arm64", "antigravity-app")):
                    with self.subTest(arch=arch), patch.object(install, "native_architecture", return_value=arch):
                        self.assertEqual(install.find_source(None), (root / name).resolve())

    def test_linux_auto_discovery_checks_elf_arch_and_explicit_source_still_works(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            x64, arm64 = root / "Antigravity-x64", root / "Antigravity-arm64"
            for candidate, machine in ((x64, 62), (arm64, 183)):
                (candidate / "resources/bin").mkdir(parents=True)
                (candidate / "resources/app.asar").touch()
                (candidate / "antigravity").touch()
                header = b"\x7fELF\x02\x01" + bytes(12) + struct.pack("<H", machine)
                (candidate / "resources/bin/language_server").write_bytes(header)
            with patch("sys.platform", "linux"), patch.object(install, "PROJECT_ROOT", root / "installer"), \
                 patch.object(install.shutil, "which", return_value=str(x64 / "antigravity")):
                with patch.object(install, "native_architecture", return_value="x64"):
                    self.assertEqual(install.find_source(None), x64.resolve())
                with patch.object(install, "native_architecture", return_value="arm64"):
                    self.assertEqual(install.find_source(None), arm64.resolve())
                    self.assertEqual(install.find_source(x64), x64.resolve())
                    (arm64 / "resources/bin/language_server").write_bytes(b"incomplete")
                    with patch("sys.stdin.isatty", return_value=False):
                        with self.assertRaisesRegex(RuntimeError, "与本机架构匹配"):
                            install.find_source(None)

    def test_installer_searches_named_linux_desktops_in_both_install_locations(self):
        with patch.object(sys, "platform", "linux"):
            candidates = install.source_candidates()
            for prefix in (Path("/opt"), install.install_parent()):
                self.assertIn(prefix / "Antigravity-arm64", candidates)
                self.assertIn(prefix / "Antigravity-x64", candidates)

    def test_win_and_mac_auto_discovery_prefer_the_native_original_on_arm(self):
        for platform in ("win32", "darwin"):
            with self.subTest(platform=platform), tempfile.TemporaryDirectory() as directory, \
                 patch.object(sys, "platform", platform), \
                 patch.object(install, "native_architecture", return_value="arm64"):
                x64, arm64 = (Path(directory) / arch for arch in ("x64", "arm64"))
                for source, arch in ((x64, "x64"), (arm64, "arm64")):
                    archive = source / install.application_file()
                    archive.parent.mkdir(parents=True)
                    archive.touch()
                    bin_dir = archive.parent / "bin"
                    bin_dir.mkdir()
                    if platform == "win32":
                        (source / "Antigravity.exe").touch()
                        (bin_dir / "language_server.exe").write_bytes(minimal_pe(0xAA64 if arch == "arm64" else 0x8664))
                    else:
                        header = "cffaedfe0c000001" if arch == "arm64" else "cffaedfe07000001"
                        (bin_dir / "language_server").write_bytes(bytes.fromhex(header))
                with patch.object(install, "source_candidates", return_value=[x64, arm64]):
                    self.assertEqual(install.find_source(None), arm64.resolve())
                    self.assertEqual(install.find_source(x64), x64.resolve())
                    (arm64 / install.application_file()).unlink()
                    self.assertEqual(install.find_source(None), x64.resolve())

    def test_existing_destination_and_original_directory_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "official"
            archive = source / install.application_file()
            archive.parent.mkdir(parents=True)
            archive.write_bytes(b"official")
            existing = root / "installed" / ("Antigravity Lab.app" if sys.platform == "darwin" else "Antigravity Lab")
            existing.mkdir(parents=True)
            (existing / "previous").write_text("keep")
            for parent in [existing.parent, source]:
                with self.subTest(parent=parent):
                    result = subprocess.run([sys.executable, install.__file__, "--source", source,
                                             "--install-dir", parent], capture_output=True, stdin=subprocess.DEVNULL)
                    self.assertNotEqual(result.returncode, 0)
            self.assertEqual((existing / "previous").read_text(), "keep")
            self.assertEqual(archive.read_bytes(), b"official")

    def test_ssh_disabled_manifest_builds_without_ssh(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest = root / MANIFEST
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"ssh_disabled": True}), encoding="utf-8")
            commands = []
            with patch.object(bundled_resources, "PROJECT_ROOT", root), \
                 patch.object(install, "PROJECT_ROOT", root), \
                 patch.object(install, "source_version", return_value="2.36.0"), \
                 patch.object(install, "destination_for", return_value=root / "installed"), \
                 patch.object(install, "prepare_dependencies", return_value=(root / "a", root / "b", {})), \
                 patch.object(install, "publish"), \
                 patch.object(install.subprocess, "run", side_effect=lambda command, **kw: commands.append(command)):
                install.install_standalone(root / "official", root / "apps")
            self.assertEqual(len(commands), 1)
            self.assertIn("--no-ssh", commands[0])
            self.assertNotIn("--linux-server", commands[0])

    def test_failed_cross_volume_install_does_not_publish_partial_application(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            built, target = root / "built", root / "applications" / "Lab"
            built.mkdir()
            with patch.object(Path, "rename", side_effect=OSError(errno.EXDEV, os.strerror(errno.EXDEV))), \
                 patch.object(sys, "platform", "linux"), \
                 patch.object(install.shutil, "copytree", side_effect=OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))):
                with self.assertRaises(OSError):
                    install.publish(built, target)
            self.assertTrue(built.exists())
            self.assertEqual(list(target.parent.iterdir()), [])


class BundledResourcesTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def write_manifest(self, version="2.36.0"):
        manifest = self.root / MANIFEST
        manifest.parent.mkdir(parents=True, exist_ok=True)
        manifest.write_text(json.dumps({"ssh_server_version": version}), encoding="utf-8")

    def test_standard_package_uses_the_latest_server_unless_an_older_one_is_requested(self):
        def server_path(version):
            return self.root / "build" / "source" / f"linux-server-{version}" / SSH_SERVER.name

        old, current = server_path("2.36.0"), server_path("2.37.0")
        digests = {version: hashlib.sha256(version.encode()).hexdigest() for version in ("2.36.0", "2.37.0")}
        old.parent.mkdir(parents=True)
        old.write_bytes(b"2.36.0")
        with patch.object(bundled_resources, "PROJECT_ROOT", self.root), \
             patch.dict(bundled_resources.LINUX_X64_SERVER_SHA256, digests, clear=True), \
             patch.dict(os.environ, {bundled_resources.LINUX_SERVER_ENV: ""}):
            with self.assertRaisesRegex(RuntimeError, "linux-server-2.37.0"):
                resolve_bundles()
            current.parent.mkdir()
            current.write_bytes(old.read_bytes())
            with self.assertRaisesRegex(RuntimeError, "哈希"):
                resolve_bundles()
            current.write_bytes(b"2.37.0")
            self.assertEqual(resolve_bundles(), current)
            self.assertEqual(resolve_bundles(ssh_server=old), old)

    def test_bundled_server_only_matches_the_manifest_version(self):
        server = self.root / SSH_SERVER
        server.parent.mkdir(parents=True)
        server.touch()
        self.write_manifest()
        with patch.object(bundled_resources, "PROJECT_ROOT", self.root):
            self.assertEqual(bundled_server("2.36.0"), server)
            self.assertIsNone(bundled_server("2.35.1"))
            server.unlink()
            self.assertIsNone(bundled_server("2.36.0"))

    def test_installer_packaging_preserves_explicit_arm64_with_another_x64_version(self):
        x64 = self.root / "x64"
        x64.write_bytes(b"x64")
        arm64 = self.root / "build/source/linux-server-2.39.0" / SSH_SERVER_ARM64.name
        arm64.parent.mkdir(parents=True)
        arm64.write_bytes(b"arm64")
        x64_hash = hashlib.sha256(x64.read_bytes()).hexdigest()
        arm64_hash = hashlib.sha256(arm64.read_bytes()).hexdigest()
        common = [
            "package_installer.py", "--linux-server", str(x64), "--no-powertools",
            "--output", str(self.root / "installer.zip"),
        ]
        with patch.dict(bundled_resources.LINUX_X64_SERVER_SHA256, {"2.38.0": x64_hash}, clear=True), \
             patch.dict(bundled_resources.LINUX_ARM64_SERVER_SHA256, {"2.39.0": arm64_hash}, clear=True), \
             patch.object(bundled_resources, "PROJECT_ROOT", self.root):
            for option, override, expected in (
                ([], "", None),
                ([], str(arm64), arm64),
                (["--linux-server-arm64", str(arm64)], str(self.root / "ignored"), arm64),
            ):
                with self.subTest(option=option, override=override), \
                     patch.object(sys, "argv", common + option), \
                     patch.dict(os.environ, {bundled_resources.LINUX_SERVER_ARM64_ENV: override}), \
                     patch("package_installer.package_installer") as pack:
                    package_installer.main()
                    self.assertEqual(pack.call_args.kwargs["ssh_server_arm64"], expected)

    def test_bundled_server_absent_without_manifest(self):
        with patch.object(bundled_resources, "PROJECT_ROOT", self.root):
            self.assertIsNone(bundled_server("2.36.0"))

    def test_ask_chinese_is_removed(self):
        self.assertFalse(hasattr(install, "ask_chinese"))
        self.assertFalse(hasattr(install, "bundled_zh"))

    def test_package_installer_appends_bundled_resources_with_deflate_compression(self):
        import zipfile
        server = self.root / "language_server-linux-x64"
        server.write_bytes(b"A" * 4096)
        digest = hashlib.sha256(server.read_bytes()).hexdigest()
        out = self.root / "out.zip"
        with patch.object(package_installer.subprocess, "run") as git_archive:
            def write_base(cmd, **_kwargs):
                staged = Path(cmd[cmd.index("-o") + 1])
                with zipfile.ZipFile(staged, "w") as zf:
                    zf.writestr("Antigravity-Lab-Installer/package.json", '{"version":"1.4.0"}')
                    zf.writestr("Antigravity-Lab-Installer/scripts/powertools-required.json", "[]")

            git_archive.side_effect = write_base
            with patch.object(package_installer, "PROJECT_ROOT", self.root), \
                 patch.dict(bundled_resources.LINUX_X64_SERVER_SHA256, {"2.42.0": digest}, clear=True):
                from package_installer import package_installer as pack
                pack(out, ssh_server=server, ssh=True)
        with zipfile.ZipFile(out) as z:
            info = z.getinfo("Antigravity-Lab-Installer/bundled/linux-server/language_server-linux-x64")
            self.assertEqual(info.compress_type, zipfile.ZIP_DEFLATED)
            self.assertLess(info.compress_size, info.file_size)


if __name__ == "__main__":
    unittest.main()
