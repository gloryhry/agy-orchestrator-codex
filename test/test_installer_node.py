import hashlib
import io
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import installer_node  # noqa: E402


def release_archive(target):
    folder = f"node-v{installer_node.NODE_VERSION}-{target}"
    data = io.BytesIO()
    if target == "win-x64":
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
    def test_platform_names_match_official_distributions(self):
        cases = [
            ("Darwin", "arm64", "darwin-arm64"),
            ("Darwin", "x86_64", "darwin-x64"),
            ("Linux", "x86_64", "linux-x64"),
            ("Windows", "AMD64", "win-x64"),
        ]
        for system, machine, expected in cases:
            with self.subTest(system=system, machine=machine), \
                    patch.object(installer_node.platform, "system", return_value=system), \
                    patch.object(installer_node.platform, "machine", return_value=machine):
                self.assertEqual(installer_node.node_platform(), expected)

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

    def test_downloads_and_reuses_private_node_without_changing_process_path(self):
        target = installer_node.node_platform()
        extension, _ = installer_node.NODE_ARCHIVES[target]
        data = release_archive(target)
        archives = dict(installer_node.NODE_ARCHIVES)
        archives[target] = (extension, hashlib.sha256(data).hexdigest())
        requests = []

        def open_download(url, timeout):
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


if __name__ == "__main__":
    unittest.main()
