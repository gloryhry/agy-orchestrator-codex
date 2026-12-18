import ctypes
import hashlib
import io
import os
import ssl
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch


sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import installer_host  # noqa: E402
import installer_node  # noqa: E402


def release_archive(target):
    folder = f"node-v{installer_node.NODE_VERSION}-{target}"
    data = io.BytesIO()
    if target.startswith("win-"):
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(folder + "/node.exe", b"node fixture")
            archive.writestr(folder + "/npm.cmd", b"npm fixture")
            archive.writestr(folder + "/node_modules/npm/bin/npm-cli.js", b"cli fixture")
    else:
        with tarfile.open(fileobj=data, mode="w:gz") as archive:
            for name in ("bin/node", "lib/node_modules/npm/bin/npm-cli.js"):
                content = b"node fixture"
                entry = tarfile.TarInfo(folder + "/" + name)
                entry.mode = 0o755
                entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))
            link = tarfile.TarInfo(folder + "/bin/npm")
            link.type = tarfile.SYMTYPE
            link.linkname = "../lib/node_modules/npm/bin/npm-cli.js"
            archive.addfile(link)
    return data.getvalue()


class NodePreparationTest(unittest.TestCase):
    def test_macos_uses_system_certificates_only_without_python_or_custom_trust_paths(self):
        with patch.object(installer_node.platform, "system", return_value="Darwin"), \
                patch.dict(os.environ, {}, clear=True), \
                patch.object(ssl, "get_default_verify_paths", return_value=Mock(cafile=None, capath=None)) as paths, \
                patch.object(installer_node, "MACOS_CA_BUNDLE", Path(__file__)), \
                patch.object(ssl, "create_default_context") as create:
            self.assertIs(installer_node._download_context(), create.return_value)
            create.assert_called_once_with(cafile=str(installer_node.MACOS_CA_BUNDLE))
            for key in ("SSL_CERT_FILE", "SSL_CERT_DIR"):
                with patch.dict(os.environ, {key: "/custom/trust"}):
                    self.assertIsNone(installer_node._download_context())
            paths.return_value.cafile = "/python/trust.pem"
            self.assertIsNone(installer_node._download_context())
            create.assert_called_once()

    def test_download_reports_certificate_failures_without_exposing_the_full_url(self):
        error = installer_node.urllib.error.URLError(ssl.SSLCertVerificationError("fixture"))
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(installer_node.urllib.request, "urlopen", side_effect=error):
            target = Path(temp) / "node.tar.gz"
            with self.assertRaisesRegex(RuntimeError, r"nodejs\.org.*证书") as caught:
                installer_node.download("https://nodejs.org/dist?token=private", target, "Node.js")
            self.assertIs(caught.exception.__cause__, error)
            self.assertNotIn("private", str(caught.exception))
            self.assertFalse(target.exists())

    def test_platform_names_match_official_distributions(self):
        cases = [
            ("Darwin", "arm64", "darwin-arm64"),
            ("Darwin", "x86_64", "darwin-x64"),
            ("Linux", "x86_64", "linux-x64"),
            ("Linux", "aarch64", "linux-arm64"),
            ("Windows", "AMD64", "win-x64"),
            ("Windows", "ARM64", "win-arm64"),
        ]
        for system, machine, expected in cases:
            with self.subTest(system=system, machine=machine), \
                    patch.object(installer_node.platform, "system", return_value=system), \
                    patch.object(installer_host.platform, "machine", return_value=machine), \
                    patch.object(installer_host, "_windows_native_machine", return_value=None), \
                    patch.object(installer_host.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "")):
                self.assertEqual(installer_node.node_platform(), expected)

    def test_windows_x64_emulation_uses_native_arm64_node(self):
        kernel = Mock()
        kernel.GetCurrentProcess.return_value = -1

        def probe(_handle, process_arch, native_arch):
            ctypes.cast(process_arch, ctypes.POINTER(ctypes.c_ushort)).contents.value = 0x8664
            ctypes.cast(native_arch, ctypes.POINTER(ctypes.c_ushort)).contents.value = 0xAA64
            return 1

        kernel.IsWow64Process2.side_effect = probe
        with patch.object(ctypes, "WinDLL", return_value=kernel, create=True), \
             patch.object(installer_node.platform, "system", return_value="Windows"), \
             patch.object(installer_host.platform, "machine", return_value="AMD64"):
            self.assertEqual(installer_node.node_platform(), "win-arm64")

    def test_macos_rosetta_uses_native_arm64_node(self):
        with patch.object(installer_node.platform, "system", return_value="Darwin"), \
             patch.object(installer_host.platform, "machine", return_value="x86_64"), \
             patch.object(installer_host.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "1\n", "")) as probe:
            self.assertEqual(installer_node.node_platform(), "darwin-arm64")
            probe.assert_called_once_with(["/usr/sbin/sysctl", "-in", "sysctl.proc_translated"], capture_output=True, text=True)

    def test_reuses_system_node_with_asar_or_usable_npm(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            node = root / ("node.exe" if os.name == "nt" else "node")
            npm = root / ("npm.cmd" if os.name == "nt" else "npm")
            node.touch()
            npm.touch()
            node.chmod(0o755)
            npm.chmod(0o755)
            with patch.dict(os.environ, {"PATH": str(root)}), \
                    patch.object(installer_node.urllib.request, "urlopen", side_effect=AssertionError("unexpected download")), \
                    patch.object(installer_node.subprocess, "check_output", return_value="v22.23.2\n"), \
                    patch.object(installer_node.subprocess, "run", lambda args, **kwargs: subprocess.CompletedProcess(args, 0)):
                self.assertEqual(installer_node.prepare_node_environment(True, root / "cache")["PATH"], str(root))
                npm.unlink()
                self.assertEqual(installer_node.prepare_node_environment(False, root / "cache")["PATH"], str(root))
                self.assertFalse((root / "cache").exists())

    @unittest.skipIf(os.name == "nt", "POSIX executable fixtures")
    def test_macos_finder_uses_an_installed_pair_when_path_is_missing_old_or_incomplete(self):
        def executable(path, command):
            path.write_text("#!/bin/sh\n" + command + "\n")
            path.chmod(0o755)

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            missing, old, incomplete, broken, good = [root / name for name in (
                "missing", "old", "incomplete", "broken", "brew bin",
            )]
            for directory in (old, incomplete, broken, good):
                directory.mkdir()
                executable(directory / "node", "echo v22.23.2")
            executable(old / "node", "echo v18.0.0")
            executable(broken / "npm", "exit 1")
            executable(good / "npm", 'test "$(command -v node)" = "$EXPECTED_NODE"')
            with patch.object(installer_node.platform, "system", return_value="Darwin"), \
                    patch.object(installer_node, "MACOS_NODE_BIN_DIRS", (str(incomplete), str(broken), str(good))), \
                    patch.object(installer_node, "prepare_project_node", side_effect=AssertionError("download")), \
                    patch.dict(os.environ, {"EXPECTED_NODE": str(good / "node")}):
                for path in ("", str(missing), str(old), str(incomplete), str(broken)):
                    with self.subTest(path=path):
                        os.environ["PATH"] = path
                        env = installer_node.prepare_node_environment(True, root / "cache")
                        self.assertEqual(env["PATH"], str(good) + (":" + path if path else ""))
                        self.assertEqual(os.environ["PATH"], path)
                os.environ["PATH"] = str(missing)
                env = installer_node.prepare_node_environment(False, root / "cache")
                self.assertEqual(env["PATH"], f"{incomplete}:{missing}")

    @patch.object(installer_node, "MACOS_NODE_BIN_DIRS", ())
    def test_downloads_and_reuses_private_node_without_changing_process_path(self):
        target = installer_node.node_platform()
        extension, _ = installer_node.NODE_ARCHIVES[target]
        data = release_archive(target)
        archives = dict(installer_node.NODE_ARCHIVES)
        archives[target] = (extension, hashlib.sha256(data).hexdigest())
        requests = []

        def open_download(url, timeout, context=None):
            requests.append((url, timeout))
            return io.BytesIO(data)

        def command(args, **kwargs):
            return subprocess.CompletedProcess(args, 0)

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            empty = root / "empty-path"
            empty.mkdir()
            with patch.dict(os.environ, {"PATH": str(empty)}), \
                    patch.object(installer_node, "NODE_ARCHIVES", archives), \
                    patch.object(installer_node.urllib.request, "urlopen", open_download), \
                    patch.object(installer_node.subprocess, "check_output", return_value="v22.23.2\n") as node_version, \
                    patch.object(installer_node.subprocess, "run", command):
                environment = installer_node.prepare_node_environment(True, root / "cache")
                second = installer_node.prepare_node_environment(True, root / "cache")
                bin_dir = Path(environment["PATH"].split(os.pathsep)[0])
                self.assertTrue(bin_dir.is_dir())
                self.assertEqual(environment, second)
                self.assertEqual(os.environ["PATH"], str(empty))
                old_node = empty / ("node.exe" if os.name == "nt" else "node")
                old_node.touch()
                old_node.chmod(0o755)
                node_version.side_effect = lambda args, **_kwargs: (
                    "v18.0.0\n" if Path(args[0]) == old_node else "v22.23.2\n"
                )
                self.assertEqual(installer_node.prepare_node_environment(False, root / "cache")["PATH"],
                                 environment["PATH"])
            expected_file = f"node-v{installer_node.NODE_VERSION}-{target}.{extension}"
            self.assertEqual(requests, [(installer_node.NODE_RELEASE + "/" + expected_file, 60)])

    def test_bad_checksum_leaves_existing_runtime_and_retry_succeeds(self):
        target = installer_node.node_platform()
        extension, _ = installer_node.NODE_ARCHIVES[target]
        data = release_archive(target)
        archives = dict(installer_node.NODE_ARCHIVES)
        archives[target] = (extension, "0" * 64)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            existing = root / f"node-v{installer_node.NODE_VERSION}-{target}"
            existing.mkdir()
            marker = existing / "partial"
            marker.write_text("unfinished")
            with patch.object(installer_node, "NODE_ARCHIVES", archives), \
                    patch.object(installer_node.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(data)), \
                    patch.object(installer_node.subprocess, "check_output", return_value="v22.23.2\n"), \
                    patch.object(installer_node.subprocess, "run", lambda args, **kwargs: subprocess.CompletedProcess(args, 0)):
                with self.assertRaisesRegex(RuntimeError, "Node.js 校验失败"):
                    installer_node.prepare_project_node(root)
                self.assertEqual(marker.read_text(), "unfinished")
                archives[target] = (extension, hashlib.sha256(data).hexdigest())
                bin_dir = installer_node.prepare_project_node(root)
                self.assertTrue(bin_dir.is_dir())
                self.assertFalse(marker.exists())

    def test_windows_npm_cli_uses_node_directly(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            npm = root / "npm.cmd"
            npm.touch()
            cli = root / "node_modules" / "npm" / "bin" / "npm-cli.js"
            cli.parent.mkdir(parents=True)
            cli.touch()
            self.assertEqual(installer_node.npm_command(npm, root / "node.exe"), [
                str(root / "node.exe"), str(cli),
            ])

    def test_windows_arm64_private_node_uses_windows_layout(self):
        data = release_archive("win-arm64")
        archives = dict(installer_node.NODE_ARCHIVES)
        archives["win-arm64"] = ("zip", hashlib.sha256(data).hexdigest())
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with patch.object(installer_node, "node_platform", return_value="win-arm64"), \
                    patch.object(installer_node, "NODE_ARCHIVES", archives), \
                    patch.object(installer_node.urllib.request, "urlopen", lambda *_args, **_kwargs: io.BytesIO(data)), \
                    patch.object(installer_node.subprocess, "check_output", return_value="v22.23.2\n"), \
                    patch.object(installer_node.subprocess, "run", lambda args, **kwargs: subprocess.CompletedProcess(args, 0)):
                bin_dir = installer_node.prepare_project_node(root)
            self.assertEqual(bin_dir, root / f"node-v{installer_node.NODE_VERSION}-win-arm64")
            self.assertTrue((bin_dir / "node.exe").is_file())
            self.assertTrue((bin_dir / "npm.cmd").is_file())


if __name__ == "__main__":
    unittest.main()
