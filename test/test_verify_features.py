import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from verify_features import verify_payload
import verify_features

CORE_MODULES = ('main.cjs', 'native-signatures.cjs', 'desktop-signatures.cjs',
                'cli-signatures.cjs', 'canonical-json.cjs')


def write_asar(path, files):
    tree = {'files': {}}
    payload = bytearray()
    for name, data in files.items():
        node = tree
        parts = name.split('/')
        for part in parts[:-1]:
            node = node['files'].setdefault(part, {'files': {}})
        node['files'][parts[-1]] = {'offset': str(len(payload)), 'size': len(data)}
        payload.extend(data)
    header = json.dumps(tree).encode()
    padding = b'\0' * (-len(header) % 4)
    prefix = struct.pack('<4I', 4, len(header) + len(padding) + 8,
                         len(header) + len(padding) + 4, len(header))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(prefix + header + padding + payload)


class InstalledPayloadTest(unittest.TestCase):
    def create_payload(self, app, edition='basic'):
        root = Path(__file__).resolve().parents[1]
        identity = {'edition': edition}
        if edition == 'enhanced':
            identity['powertools_version'] = '2.20.0'
        (app / '.agy-lab-release.json').write_text(json.dumps(identity))
        files = {'dist/lab/' + name: (root / 'lab' / name).read_bytes() for name in CORE_MODULES}
        if edition == 'enhanced':
            files['dist/lab/main.cjs'] += b"\nrequire('./context-speed.cjs').install();\n"
            files['dist/preload.js'] = b'// AGY Lab Powertools IPC bridge (no CDP port).'
            files['dist/lab/powertools/package.json'] = b'{"version":"2.20.0"}'
            files['dist/lab/powertools/declared-names.json'] = b'{"powertoolsVersion":"2.20.0","names":["Hub"]}'
            for name in ('powertools/LICENSE', 'powertools/lib/native-host.mjs',
                         'powertools/lib/session-parser.mjs', 'powertools/lib/native-cache.mjs', 'context-speed.cjs',
                         'context-speed-payload/plugin.json', 'context-speed-payload/sidecars/monitor/main.mjs',
                         'context-speed-payload/sidecars/monitor/sidecar.json',
                         'context-speed-payload/sidecars/monitor/lab-bootstrap.mjs',
                         'context-speed-payload/sidecars/monitor/panel-controls.js'):
                files['dist/lab/' + name] = b'present fixture payload'
        return files

    def test_rejects_missing_signature_dependency_even_when_basic_features_match(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary)
            (app / '.agy-lab-release.json').write_text(json.dumps({'edition': 'basic'}))
            files = {'dist/lab/main.cjs': b"require('./native-signatures.cjs');"}
            for name in ('native-signatures.cjs', 'desktop-signatures.cjs', 'canonical-json.cjs'):
                files['dist/lab/' + name] = (root / 'lab' / name).read_bytes()
            write_asar(app / 'resources/app.asar', files)
            with self.assertRaisesRegex(ValueError, 'cli-signatures.cjs'):
                verify_payload(app, 'basic')

    def test_required_desktop_modules_are_checked_in_both_editions(self):
        for edition in ('basic', 'enhanced'):
            for name in CORE_MODULES:
                with self.subTest(edition=edition, missing=name), tempfile.TemporaryDirectory() as temporary:
                    app = Path(temporary)
                    files = self.create_payload(app, edition)
                    del files['dist/lab/' + name]
                    write_asar(app / 'resources/app.asar', files)
                    with self.assertRaisesRegex(ValueError, name):
                        verify_payload(app, edition)

    def test_both_editions_accept_core_modules_without_optional_wsl_helpers(self):
        for edition in ('basic', 'enhanced'):
            with self.subTest(edition=edition), tempfile.TemporaryDirectory() as temporary:
                app = Path(temporary)
                files = self.create_payload(app, edition)
                write_asar(app / 'resources/app.asar', files)
                self.assertEqual(verify_payload(app, edition)['edition'], edition)

    def test_rejects_missing_or_wrong_powertools_in_enhanced_and_leaks_into_basic(self):
        for edition, path, data in (
            ('enhanced', 'dist/lab/powertools/lib/native-host.mjs', None),
            ('enhanced', 'dist/lab/powertools/package.json', b'{"version":"9.9.9"}'),
            ('basic', 'dist/lab/powertools/LICENSE', b'Unexpected bundled Powertools'),
        ):
            with self.subTest(edition=edition, path=path), tempfile.TemporaryDirectory() as temporary:
                app = Path(temporary)
                files = self.create_payload(app, edition)
                if data is None:
                    del files[path]
                else:
                    files[path] = data
                write_asar(app / 'resources/app.asar', files)
                with self.assertRaisesRegex(ValueError, 'powertools|Powertools'):
                    verify_payload(app, edition)


class InstalledStartupTest(unittest.TestCase):
    def test_visible_application_process_cannot_hide_a_module_load_failure(self):
        with tempfile.TemporaryDirectory() as temporary:
            log = Path(temporary) / 'application.log'
            log.write_text("[agy-lab] startup failed: Error: Cannot find module './cli-signatures.cjs'\n"
                           "Require stack:\n- resources/app.asar/dist/lab/native-signatures.cjs\n")
            with self.assertRaisesRegex(ValueError, 'startup failed'):
                verify_features.verify_startup([log], ['AGY Lab'])

    def test_electron_main_process_failure_and_startup_error_dialog_are_rejected(self):
        for text in ('A JavaScript error occurred in the main process\nError: Cannot find module',
                     "Uncaught Exception:\nError: Cannot find module './cli-signatures.cjs'"):
            with self.subTest(log=text), tempfile.TemporaryDirectory() as temporary:
                log = Path(temporary) / 'stderr.log'
                log.write_text(text)
                with self.assertRaisesRegex(ValueError, 'startup failed'):
                    verify_features.verify_startup([log], ['Error'])
        with self.assertRaisesRegex(ValueError, 'startup error dialog'):
            verify_features.verify_startup([], ['AGY Lab 无法启动'])

    def test_provider_errors_are_not_treated_as_main_process_startup_failures(self):
        with tempfile.TemporaryDirectory() as temporary:
            log = Path(temporary) / 'application.log'
            log.write_text("[agy-lab] provider failed: Cannot find module 'provider-tool'\n"
                           "Google account unavailable: network error\n")
            verify_features.verify_startup([log, Path(temporary) / 'not-created.log'], ['Error', 'AGY Lab'])

    def test_installed_acceptance_cli_rejects_fatal_log_after_valid_payload(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as temporary:
            app = Path(temporary) / 'app'
            app.mkdir()
            write_asar(app / 'resources/app.asar', InstalledPayloadTest().create_payload(app))
            log = Path(temporary) / 'stderr.log'
            log.write_text('Application window is still alive\n')
            command = [sys.executable, '-B', str(root / 'scripts/verify_features.py'),
                       '--app', str(app), '--edition', 'basic', '--startup-log', str(log),
                       '--window-title', 'AGY Lab']
            healthy = subprocess.run(command, text=True, capture_output=True)
            self.assertEqual(healthy.returncode, 0, healthy.stderr)
            log.write_text("[agy-lab] startup failed: Error: Cannot find module './cli-signatures.cjs'\n")
            failed = subprocess.run(command, text=True, capture_output=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn('startup failed', failed.stderr)


if __name__ == '__main__':
    unittest.main()
