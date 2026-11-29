import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from release_inputs import prepare_addons, resolve_addon_revisions, validate_addon_revisions


@unittest.skipUnless(shutil.which('git'), 'git is needed for local addon checkout acceptance')
class AddonCheckoutTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.zh = self.repository('zh', {
            'src/ui-compatibility.mjs': 'compatibility fixture', 'src/runtime-script.mjs': 'runtime fixture',
            'src/app-page.mjs': 'page fixture', 'LICENSE': 'upstream license fixture',
        })
        self.context = self.repository('context', {
            'plugin.json': '{"name":"agy-context-speed"}', 'README.md': 'plugin readme',
            'sidecars/monitor/sidecar.json': '{"command":"node"}', 'sidecars/monitor/main.mjs': 'original\n',
        })
        self.patch_file = self.root / 'lab.patch'
        self.patch_file.write_text('diff --git a/sidecars/monitor/main.mjs b/sidecars/monitor/main.mjs\n'
                                  '--- a/sidecars/monitor/main.mjs\n+++ b/sidecars/monitor/main.mjs\n'
                                  '@@ -1 +1 @@\n-original\n+lab-patched\n')
        manifest = {'addons': {'antigravity_zh_url': str(self.zh), 'context_speed_url': str(self.context)}}
        for mock in (patch('release_inputs.load_manifest', return_value=manifest),
                     patch('release_inputs.ADDON_PATCH', self.patch_file)):
            mock.start()
            self.addCleanup(mock.stop)

    def git(self, root, *args):
        return subprocess.check_output(['git', '-c', 'user.name=Release Test', '-c',
            'user.email=release-test@example.invalid', *args], cwd=root, text=True, stderr=subprocess.PIPE).strip()

    def repository(self, name, files):
        root = self.root / name
        root.mkdir()
        self.git(root, 'init', '--quiet', '--initial-branch=main')
        for name, contents in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(contents)
        self.git(root, 'add', '.')
        self.git(root, 'commit', '--quiet', '-m', 'fixture')
        return root

    def test_latest_default_branches_resolve_once_and_checkout_the_same_commits(self):
        revisions = resolve_addon_revisions()
        self.assertEqual(revisions['antigravity-zh'], self.git(self.zh, 'rev-parse', 'HEAD'))
        (self.context / 'sidecars/monitor/main.mjs').write_text('new incompatible upstream\n')
        self.git(self.context, 'commit', '-am', 'new upstream')
        self.assertNotEqual(resolve_addon_revisions(), revisions)
        prepared = prepare_addons(self.root / 'prepared', revisions)
        self.assertEqual(prepared['commits'], revisions)
        context = Path(prepared['context_speed_project'])
        self.assertEqual((context / 'sidecars/monitor/main.mjs').read_text(), 'lab-patched\n')
        self.assertEqual(self.git(context, 'rev-parse', 'HEAD'), revisions['agy-context-speed'])
        self.assertEqual(len(prepared['context_speed_patch_sha256']), 64)

    def test_latest_incompatible_plugin_fails_patch_instead_of_shipping_unpatched(self):
        (self.context / 'sidecars/monitor/main.mjs').write_text('incompatible\n')
        self.git(self.context, 'commit', '-am', 'incompatible upstream')
        with self.assertRaises(subprocess.CalledProcessError):
            prepare_addons(self.root / 'prepared')

    def test_invalid_revision_input_fails_before_creating_a_checkout(self):
        for value in [None, {}, {'antigravity-zh': 'main', 'agy-context-speed': 'a' * 40},
                      {'antigravity-zh': '0' * 40, 'agy-context-speed': 'b' * 40}]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_addon_revisions(value)

    def test_lab_patch_stays_lf_when_windows_checkout_converts_other_files_to_crlf(self):
        attributes = Path(__file__).resolve().parents[1] / '.gitattributes'
        rules = attributes.read_text() if attributes.exists() else ''
        patch_text = self.patch_file.read_text()
        root = self.repository('release-rules', {'.gitattributes': rules,
            'plugins/fixture.patch': patch_text, 'plain.txt': 'ordinary text\n'})
        (root / 'plain.txt').unlink()
        (root / 'plugins/fixture.patch').unlink()
        self.git(root, '-c', 'core.autocrlf=true', 'checkout-index', '--force', '--all')
        self.assertIn(b'\r\n', (root / 'plain.txt').read_bytes())
        checked_out = root / 'plugins/fixture.patch'
        self.assertEqual(checked_out.read_bytes(), patch_text.encode())
        subprocess.run(['git', 'apply', '--check', str(checked_out)], cwd=self.context,
                       check=True, capture_output=True, text=True)
