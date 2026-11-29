from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from bundle_base import PROJECT_ROOT, install_lab


class BundleFeaturesTest(unittest.TestCase):
    def test_basic_excludes_optional_startup_code_and_local_zh_builds_still_work(self):
        for chinese, panel in [(False, False), (True, False), (True, True)]:
            with self.subTest(chinese=chinese, panel=panel), tempfile.TemporaryDirectory() as temporary:
                app = Path(temporary)
                patches = [patch('bundle_base.' + name) for name in
                           ('patch_main', 'patch_paths', 'patch_language_server', 'patch_wsl', 'patch_menu', 'patch_updater')]
                for mock in patches:
                    mock.start()
                    self.addCleanup(mock.stop)
                with patch('bundle_ssh.patch_ssh') as patch_ssh:
                    install_lab(app, PROJECT_ROOT / 'lab', chinese=chinese, context_speed=panel)
                patch_ssh.assert_called_once_with(app, enabled=True)
                main = (app / 'dist/lab/main.cjs').read_text()
                self.assertEqual((app / 'dist/lab/zh.cjs').is_file(), chinese)
                self.assertEqual((app / 'dist/lab/context-speed.cjs').is_file(), panel)
                self.assertEqual("require('./zh.cjs').enableChinese" in main, chinese)
                self.assertEqual("require('./context-speed.cjs').install" in main, panel)
