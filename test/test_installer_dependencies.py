import hashlib
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import installer_dependencies  # noqa: E402
import installer_node  # noqa: E402
import bundle_base  # noqa: E402


class ElectronRelease:
    def __init__(self, archive_name):
        self.archive_name = archive_name
        self.archive = b"official electron fixture"
        self.good_checksum = True
        self.requests = []
    def open(self, url, timeout):
        self.requests.append((url, timeout))
        if url.endswith("/SHASUMS256.txt"):
            content = self.archive if self.good_checksum else b"other"
            digest = hashlib.sha256(content).hexdigest()
            return io.BytesIO(f"{digest}  {self.archive_name}\n".encode())
        if url.endswith("/" + self.archive_name):
            return io.BytesIO(self.archive)
        raise AssertionError(f"Unexpected URL: {url}")


class ElectronPreparationTest(unittest.TestCase):
    name = "electron-v44.9.1-win32-x64.zip"

    def test_downloads_and_reuses_verified_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            release = ElectronRelease(self.name)
            with patch.object(installer_node.urllib.request, "urlopen", release.open):
                archive, checksums = installer_dependencies.prepare_electron(self.name, temporary)
                self.assertEqual(archive.read_bytes(), release.archive)
                self.assertIn(self.name, checksums.read_text())
                self.assertEqual(release.requests, [
                    (installer_dependencies.ELECTRON_RELEASE + "/SHASUMS256.txt", 60),
                    (installer_dependencies.ELECTRON_RELEASE + "/" + self.name, 60),
                ])
                installer_dependencies.prepare_electron(self.name, temporary)
                self.assertEqual(len(release.requests), 2)

    def test_replaces_an_incomplete_or_corrupt_cached_archive_after_verification(self):
        for with_manifest in (False, True):
            with self.subTest(with_manifest=with_manifest):
                with tempfile.TemporaryDirectory() as temporary:
                    release = ElectronRelease(self.name)
                    cache = Path(temporary)
                    (cache / self.name).write_bytes(b"interrupted download")
                    if with_manifest:
                        (cache / installer_dependencies.DEFAULT_CHECKSUMS.name).write_text("invalid manifest")
                    with patch.object(installer_node.urllib.request, "urlopen", release.open):
                        archive, _ = installer_dependencies.prepare_electron(self.name, cache)
                    self.assertEqual(archive.read_bytes(), release.archive)

    def test_bad_download_preserves_existing_cache_and_can_be_retried(self):
        with tempfile.TemporaryDirectory() as temporary:
            release = ElectronRelease(self.name)
            cache = Path(temporary)
            archive = cache / self.name
            archive.write_bytes(b"existing archive")
            release.good_checksum = False
            with patch.object(installer_node.urllib.request, "urlopen", release.open):
                with self.assertRaisesRegex(RuntimeError, "校验失败"):
                    installer_dependencies.prepare_electron(self.name, cache)
                self.assertEqual(archive.read_bytes(), b"existing archive")
                self.assertFalse((cache / installer_dependencies.DEFAULT_CHECKSUMS.name).exists())
                release.good_checksum = True
                installer_dependencies.prepare_electron(self.name, cache)
            self.assertEqual(archive.read_bytes(), release.archive)

    def test_archive_names_match_the_platform_builders(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            with self.assertRaisesRegex(RuntimeError, "找不到 Antigravity"):
                installer_dependencies.archive_for_source(source)
            (source / "Antigravity.exe").touch()
            self.assertEqual(installer_dependencies.archive_for_source(source), self.name)
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            (source / "antigravity").touch()
            self.assertEqual(installer_dependencies.archive_for_source(source), "electron-v44.9.1-linux-x64.zip")

    def test_installs_missing_asar_in_the_project(self):
        with tempfile.TemporaryDirectory() as temporary:
            project = Path(temporary)
            commands = []
            environment = {"PATH": "/fixture"}

            def executable(name, path=None):
                return {"node": "/fixture/node", "npm": "/fixture/npm", "npm.cmd": "/fixture/npm.cmd"}.get(name)

            def install(args, *, cwd, env, check):
                commands.append((args, cwd, env, check))
                executable = project / "node_modules" / "@electron" / "asar" / "bin" / "asar.mjs"
                executable.parent.mkdir(parents=True)
                executable.touch()

            with patch.object(bundle_base, "PROJECT_ROOT", project), \
                    patch.object(installer_dependencies, "PROJECT_ROOT", project), \
                    patch.object(installer_dependencies.shutil, "which", executable), \
                    patch.object(installer_dependencies.subprocess, "run", install):
                installer_dependencies.prepare_asar(environment)
                installer_dependencies.prepare_asar(environment)
            self.assertEqual(commands, [(
                ["/fixture/npm.cmd" if sys.platform == "win32" else "/fixture/npm",
                 "install", "--include=dev", "--no-save", "--no-package-lock", "--ignore-scripts"],
                project, environment, True,
            )])


if __name__ == "__main__":
    unittest.main()
