import errno
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import install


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


if __name__ == "__main__":
    unittest.main()
