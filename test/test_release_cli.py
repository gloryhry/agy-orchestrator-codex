import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import release
from release import release_version


class ReleaseCommandTest(unittest.TestCase):
    def test_tag_is_authoritative_without_editing_package_version(self):
        self.assertEqual(release_version(tag="v7.2.1-rc.1")["version"], "7.2.1-rc.1")
        with self.assertRaises(ValueError):
            release_version("7.2.0", "v7.2.1")
        with self.assertRaises(ValueError):
            release_version(tag="7.2.1")

    def test_invalid_tag_fails_before_creating_any_output(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "must-not-exist"
            result = subprocess.run([sys.executable, str(ROOT / "scripts/release.py"),
                                     "--tag", "v../bad", "--output", str(output)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(output.exists())

    def test_validate_only_emits_workflow_outputs_without_downloading(self):
        with tempfile.TemporaryDirectory() as temporary:
            outputs = Path(temporary) / "outputs"
            result = subprocess.run([sys.executable, str(ROOT / "scripts/release.py"),
                                     "--validate-only", "--tag", "v1.2.3-rc.2",
                                     "--github-output", str(outputs)], capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(result.stdout)["version"], "1.2.3-rc.2")
            self.assertEqual(outputs.read_text(), "version=1.2.3-rc.2\nprerelease=true\ntag=v1.2.3-rc.2\n")


class DualReleaseBuildTest(unittest.TestCase):
    def test_validate_only_refuses_stale_antigravity_inputs_before_emitting_outputs(self):
        with tempfile.TemporaryDirectory() as temporary:
            outputs = Path(temporary) / 'github-output'
            with patch('release_inputs.latest_supported_antigravity_version', return_value='99.0.0'), \
                    patch('sys.argv', ['release.py', '--validate-only', '--github-output', str(outputs)]):
                with self.assertRaises(SystemExit):
                    release.main()
            self.assertFalse(outputs.exists())

    def test_each_native_build_reuses_inputs_and_records_both_editions(self):
        from unittest.mock import patch
        from release import build_release
        from release_common import package_filename
        for target, arch in [('linux', 'amd64'), ('windows', 'x64'), ('macos', 'arm64')]:
            with self.subTest(target=target), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                (root / 'scripts').mkdir()
                (root / 'scripts/release-inputs.json').write_bytes((ROOT / 'scripts/release-inputs.json').read_bytes())
                (root / 'LICENSE').write_text('license')
                output = root / 'release'
                prepared = {'source': 'verified-source', 'electron_archive': 'electron.zip', 'checksums': 'checksums',
                            'installer': 'official.exe', 'makensis': 'makensis.exe'}
                revisions = {'agy-powertools': 'c' * 40, 'agy-context-speed': 'd' * 40}
                addons = {'powertools_project': 'powertools-project', 'powertools_version': '2.20.0', 'context_speed_project': 'context-project',
                          'commits': revisions, 'context_speed_patch_sha256': 'e' * 64}
                commands = []

                def build(command, **kwargs):
                    if command[0] == 'node':
                        return
                    commands.append(command)
                    app = Path(command[command.index('--output') + 1])
                    (app / 'Contents/Resources' if target == 'macos' else app).mkdir(parents=True)

                def package(app, version, destination, *args):
                    edition = args[-1]
                    resources = app / 'Contents/Resources' if target == 'macos' else app
                    identity = json.loads((resources / '.agy-lab-release.json').read_text())
                    self.assertEqual(identity['edition'], edition)
                    self.assertTrue((resources / 'AGY-Lab-LICENSE.txt').is_file())
                    path = destination / package_filename(target, version, edition)
                    path.write_bytes(f'{target}-{edition}'.encode())
                    return path

                with patch('release.PROJECT_ROOT', root), patch('release.native_target', return_value=(target, arch)), \
                     patch('release.subprocess.check_output', side_effect=['a' * 40, '']), \
                     patch.dict('os.environ', {'GITHUB_ACTIONS': 'true', 'GITHUB_SHA': 'a' * 40}), \
                     patch('release_inputs.prepare_inputs', return_value=prepared) as inputs, \
                     patch('release_inputs.prepare_addons', return_value=addons) as prepare_addons, \
                     patch('release.subprocess.run', side_effect=build), \
                     patch(f'package_{target}.package_{target}', side_effect=package):
                    packages = build_release('0.2.0', output, 'v0.2.0', revisions)
                self.assertEqual(len(packages), 2)
                inputs.assert_called_once()
                prepare_addons.assert_called_once()
                self.assertEqual(prepare_addons.call_args.args[1], revisions)
                self.assertNotIn('--zh', commands[0])
                self.assertNotIn('--context-speed', commands[0])
                self.assertNotIn('--zh', commands[1])
                self.assertNotIn('--powertools', commands[0])
                self.assertEqual(commands[1][commands[1].index('--powertools') + 1], 'powertools-project')
                self.assertIn('--context-speed', commands[1])
                for edition in ('basic', 'enhanced'):
                    record = json.loads((output / f'build-info-{target}-{edition}.json').read_text())
                    self.assertEqual(record['edition'], edition)
                    self.assertEqual(record['addons'], revisions if edition == 'enhanced' else {})
                    self.assertEqual(record['filename'], package_filename(target, '0.2.0', edition))
