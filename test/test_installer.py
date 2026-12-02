import errno
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import bundled_resources
import install
from bundled_resources import MANIFEST, SSH_SERVER, ZH_ROOT, bundled_server
from package_installer import resolve_bundles


class StandaloneInstallTest(unittest.TestCase):
    def test_linux_source_discovery_and_published_launcher(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            source = project / 'build/source/Antigravity-x64'
            resources = source / 'resources'
            resources.mkdir(parents=True)
            (resources / 'app.asar').write_bytes(b'official')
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
                    patch.object(install.shutil, 'which', return_value=None), \
                    patch.object(install, 'source_version', return_value='2.36.0'), \
                    patch.object(install, 'prepare_dependencies', return_value=('electron.zip', 'checksums', {})), \
                    patch.object(install.subprocess, 'run', side_effect=build):
                self.assertEqual(install.find_source(None), source.resolve())
                launcher = install.install_standalone(source, project / 'applications')
            self.assertEqual(launcher, project / 'applications/Antigravity Lab/agy-lab')
            self.assertTrue(launcher.is_file())
            self.assertIn(source, commands[0])
            self.assertEqual((resources / 'app.asar').read_bytes(), b'official')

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
                resolve_bundles(zh_project=self.root)
            current.parent.mkdir()
            current.write_bytes(old.read_bytes())
            with self.assertRaisesRegex(RuntimeError, "哈希"):
                resolve_bundles(zh_project=self.root)
            current.write_bytes(b"2.37.0")
            self.assertEqual(resolve_bundles(zh_project=self.root)[0], current)
            self.assertEqual(resolve_bundles(ssh_server=old, zh_project=self.root)[0], old)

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

    def test_bundled_server_absent_without_manifest(self):
        with patch.object(bundled_resources, "PROJECT_ROOT", self.root):
            self.assertIsNone(bundled_server("2.36.0"))

    def test_bundled_zh_requires_all_resource_directories(self):
        zh = self.root / ZH_ROOT
        for name in ("src", "runtime", "locales"):
            (zh / name).mkdir(parents=True)
        with patch.object(install, "PROJECT_ROOT", self.root):
            self.assertEqual(install.bundled_zh(), zh)
            (zh / "locales").rmdir()
            self.assertIsNone(install.bundled_zh())

    def test_ask_chinese_defaults_to_no_without_tty(self):
        with patch.object(install.sys.stdin, "isatty", return_value=False):
            self.assertFalse(install.ask_chinese())
        with patch.object(install.sys.stdin, "isatty", return_value=True), \
             patch("builtins.input", return_value="Y"):
            self.assertTrue(install.ask_chinese())
        with patch.object(install.sys.stdin, "isatty", return_value=True), \
             patch("builtins.input", return_value=""):
            self.assertFalse(install.ask_chinese())


if __name__ == "__main__":
    unittest.main()
