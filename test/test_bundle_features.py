from contextlib import ExitStack
import json
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from bundle_base import PROJECT_ROOT, install_lab


class BundleFeaturesTest(unittest.TestCase):
    def test_oauth_configuration_and_cache_exclusions_survive_optional_feature_bundling(self):
        for chinese, panel in [(False, False), (True, False), (True, True)]:
            for client in (None, {'client_id': 'fixture-client', 'client_secret': 'fixture-secret'}):
                with self.subTest(chinese=chinese, panel=panel, configured=client is not None), \
                        tempfile.TemporaryDirectory() as temporary, ExitStack() as contexts:
                    root = Path(temporary)
                    lab = root / 'lab'
                    shutil.copytree(PROJECT_ROOT / 'lab', lab,
                                    ignore=shutil.ignore_patterns('__pycache__', '*.pyc', 'google-oauth-client.json'))
                    (lab / 'google-oauth-client.json').write_text('stale source configuration')
                    (lab / '__pycache__').mkdir()
                    (lab / '__pycache__/cached.pyc').touch()
                    (lab / 'cached.pyc').touch()
                    (lab / 'cli-runtime.cjs').write_text('standalone CLI only')
                    for name in ('patch_main', 'patch_paths', 'patch_language_server', 'patch_error_backend', 'patch_wsl', 'patch_menu', 'patch_updater', 'patch_preload_lab', 'patch_ipc_updater', 'patch_lab_pick_retention'):
                        contexts.enter_context(patch('bundle_base.' + name))
                    contexts.enter_context(patch('bundle_ssh.patch_ssh'))
                    contexts.enter_context(patch('bundle_base.read_google_oauth_client', return_value=client))
                    app = root / 'app'
                    install_lab(app, lab, chinese=chinese, context_speed=panel)
                    bundled = app / 'dist/lab'
                    config = bundled / 'google-oauth-client.json'
                    self.assertEqual(config.is_file(), client is not None)
                    if client is not None:
                        self.assertEqual(json.loads(config.read_text()), client)
                    self.assertFalse((bundled / '__pycache__').exists())
                    self.assertFalse((bundled / 'cached.pyc').exists())
                    self.assertFalse((bundled / 'cli-runtime.cjs').exists())

    def test_basic_excludes_optional_startup_code_and_local_zh_builds_still_work(self):
        for chinese, panel in [(False, False), (True, False), (True, True)]:
            with self.subTest(chinese=chinese, panel=panel), tempfile.TemporaryDirectory() as temporary:
                app = Path(temporary)
                patches = [patch('bundle_base.' + name) for name in
                           ('patch_main', 'patch_paths', 'patch_language_server', 'patch_error_backend', 'patch_wsl', 'patch_menu', 'patch_updater', 'patch_preload_lab', 'patch_ipc_updater', 'patch_lab_pick_retention')]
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
                # Exercise the installed desktop dependency chain, not the source tree.
                loaded = subprocess.run(
                    ['node', '-e', 'require(process.argv[1])', str(app / 'dist/lab/native-signatures.cjs')],
                    text=True, capture_output=True,
                )
                self.assertEqual(loaded.returncode, 0, loaded.stderr)
                self.assertFalse((app / 'dist/lab/cli-runtime.cjs').exists())
