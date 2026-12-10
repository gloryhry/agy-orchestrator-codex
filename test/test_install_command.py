import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


INSTALLER = Path(__file__).resolve().parents[1] / "Install.command"


@unittest.skipUnless(Path("/bin/sh").is_file(), "POSIX shell fixture")
class InstallCommandTest(unittest.TestCase):
    def setUp(self):
        # TestCase.enterContext requires Python 3.11; CI also runs Ubuntu 22.04's Python 3.10.
        temporary = tempfile.TemporaryDirectory(prefix="agy install ")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        (self.bin / "dirname").symlink_to(shutil.which("dirname"))
        (self.bin / "sh").symlink_to("/bin/sh")
        self.installer = self.root / INSTALLER.name
        shutil.copyfile(INSTALLER, self.installer)
        self.scripts = self.root / "scripts"
        self.scripts.mkdir()
        self.env = {"HOME": str(self.root), "PATH": str(self.bin)}

    @staticmethod
    def script(file, code):
        file.write_text(f"#!/bin/sh\n{code}\n", encoding="utf-8")
        file.chmod(0o755)

    def run_installer(self, system, *args):
        self.script(self.bin / "uname", f"printf '%s\\n' {system}")
        self.script(self.bin / "python3", "exit 1")
        return subprocess.run(["/bin/sh", self.installer, *args], env=self.env, cwd=self.root,
                              check=True, capture_output=True, text=True).stdout.splitlines()

    def test_macos_uses_standalone_python_with_restricted_path(self):
        python = self.root / "Library/Frameworks/Python.framework/Versions/Current/bin/python3"
        python.parent.mkdir(parents=True)
        self.script(python, "[ \"$1\" = -c ] && exit 0\nprintf '%s\\n' 'framework python' \"$@\"")

        output = self.run_installer("Darwin", "--source", "Original App")

        self.assertEqual(output, ["framework python", str(self.scripts / "install.py"), "--source", "Original App"])

    def test_linux_keeps_its_portable_python_fallback(self):
        python = self.root / "portable python"
        self.script(python, "printf '%s\\n' 'portable python' \"$@\"")
        self.script(self.scripts / "linux_python.sh", "printf '%s\\n' \"$HOME/portable python\"")

        output = self.run_installer("Linux", "--no-ssh")

        self.assertEqual(output, ["portable python", str(self.scripts / "install.py"), "--no-ssh"])
