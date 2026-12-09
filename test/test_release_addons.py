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
from bundled_resources import POWERTOOLS_REQUIRED, powertools_inventory_sha256, powertools_payload_sha256


@unittest.skipUnless(shutil.which('git'), 'git is needed for local addon checkout acceptance')
class AddonCheckoutTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        powertools_files = {name: 'fixture runtime' for name in POWERTOOLS_REQUIRED}
        powertools_files['package.json'] = '{"name":"agy-powertools","version":"2.20.0"}'
        self.powertools = self.repository('powertools', powertools_files)
        self.context = self.repository('context', {
            'plugin.json': '{"name":"agy-context-speed"}', 'README.md': 'plugin readme',
            'sidecars/monitor/sidecar.json': '{"command":"node"}', 'sidecars/monitor/main.mjs': 'original\n',
        })
        self.patch_file = self.root / 'lab.patch'
        self.patch_file.write_text('diff --git a/sidecars/monitor/main.mjs b/sidecars/monitor/main.mjs\n'
                                  '--- a/sidecars/monitor/main.mjs\n+++ b/sidecars/monitor/main.mjs\n'
                                  '@@ -1 +1 @@\n-original\n+lab-patched\n')
        self.manifest = {'addons': {
            'powertools_url': str(self.powertools), 'context_speed_url': str(self.context),
            'powertools_commit': self.git(self.powertools, 'rev-parse', 'HEAD'),
            'context_speed_commit': self.git(self.context, 'rev-parse', 'HEAD'),
            'powertools_version': '2.20.0',
        }}
        pin = (powertools_inventory_sha256(powertools_files),
               powertools_payload_sha256({name: data.encode() for name, data in powertools_files.items()}))
        for mock in (patch('release_inputs.load_manifest', return_value=self.manifest),
                     patch('release_inputs.ADDON_PATCH', self.patch_file),
                     patch.dict('bundled_resources.POWERTOOLS_GIT_RELEASE_SHA256', {'2.20.0': pin})):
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

    def test_pins_keep_unchanged_even_when_upstream_heads_move(self):
        revisions = resolve_addon_revisions()
        self.assertEqual(revisions['agy-powertools'], self.git(self.powertools, 'rev-parse', 'HEAD'))
        (self.context / 'sidecars/monitor/main.mjs').write_text('new incompatible upstream\n')
        self.git(self.context, 'commit', '-am', 'new upstream')
        self.assertEqual(resolve_addon_revisions(), revisions)
        prepared = prepare_addons(self.root / 'prepared', revisions)
        self.assertEqual(prepared['commits'], revisions)
        self.assertEqual(prepared['powertools_version'], '2.20.0')
        context = Path(prepared['context_speed_project'])
        self.assertEqual((context / 'sidecars/monitor/main.mjs').read_text(), 'lab-patched\n')
        self.assertEqual(self.git(context, 'rev-parse', 'HEAD'), revisions['agy-context-speed'])
        self.assertEqual(len(prepared['context_speed_patch_sha256']), 64)

    def test_latest_incompatible_plugin_fails_patch_instead_of_shipping_unpatched(self):
        (self.context / 'sidecars/monitor/main.mjs').write_text('incompatible\n')
        self.git(self.context, 'commit', '-am', 'incompatible upstream')
        self.manifest['addons']['context_speed_commit'] = self.git(self.context, 'rev-parse', 'HEAD')
        with self.assertRaises(subprocess.CalledProcessError):
            prepare_addons(self.root / 'prepared')

    def test_valid_but_unpinned_revisions_fail_before_checkout(self):
        revisions = {**resolve_addon_revisions(), 'agy-powertools': 'f' * 40}
        target = self.root / 'prepared'
        with self.assertRaisesRegex(ValueError, 'match the release manifest'):
            prepare_addons(target, revisions)
        self.assertFalse(target.exists())

    def test_manifest_pin_with_unreviewed_payload_fails(self):
        package = self.powertools / 'package.json'
        package.write_text('{"name":"agy-powertools","version":"2.20.0","modified":true}')
        self.git(self.powertools, 'commit', '-am', 'modified upstream payload')
        self.manifest['addons']['powertools_commit'] = self.git(self.powertools, 'rev-parse', 'HEAD')
        with self.assertRaisesRegex(RuntimeError, 'SHA-256'):
            prepare_addons(self.root / 'prepared')

    def test_invalid_revision_input_fails_before_creating_a_checkout(self):
        for value in [None, {}, {'agy-powertools': 'main', 'agy-context-speed': 'a' * 40},
                      {'agy-powertools': '0' * 40, 'agy-context-speed': 'b' * 40}]:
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
