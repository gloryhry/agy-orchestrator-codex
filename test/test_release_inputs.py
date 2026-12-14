import hashlib
import io
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from bundle_context import MACOS_CAP_OFFSETS, WINDOWS_X64_CAP_PATCHES
from bundle_linux import VERSIONS
from bundle_login import MACOS_LAYOUTS, WINDOWS_X64_LAYOUTS
from platform_linux import LINUX_APP_SHA256
from platform_windows import WINDOWS_INPUT_SHA256
from release_inputs import (
    download_verified, extract_tar_safely, extract_zip_safely,
    latest_supported_antigravity_version, load_manifest, prepare_inputs, prepare_linux_source,
    prepare_windows_source, validate_electron_checksums,
    validate_macos_image,
)


class ReleaseInputsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def tar(self, entries):
        archive = self.root / 'source.tar.gz'
        with tarfile.open(archive, 'w:gz') as stream:
            for name, kind, contents in entries:
                member = tarfile.TarInfo(name)
                member.mode = 0o755
                if kind == 'file':
                    member.size = len(contents)
                    stream.addfile(member, io.BytesIO(contents))
                else:
                    member.type = kind
                    if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                        member.linkname = contents
                    stream.addfile(member)
        return archive

    def test_download_is_atomic_and_cache_is_reverified(self):
        target = self.root / 'tool.zip'
        digest = hashlib.sha256(b'official bytes').hexdigest()
        with patch('release_inputs.urlopen', return_value=io.BytesIO(b'official bytes')) as network:
            self.assertEqual(download_verified('https://example.test/tool.zip', target, digest), target)
            self.assertEqual(target.read_bytes(), b'official bytes')
            download_verified('https://example.test/tool.zip', target, digest)
            self.assertEqual(network.call_count, 1)
            target.write_bytes(b'corrupted cache')
            with self.assertRaisesRegex(RuntimeError, 'SHA-256'):
                download_verified('https://example.test/tool.zip', target, digest)
            self.assertEqual(network.call_count, 1)

    def test_bad_download_never_becomes_a_cached_input(self):
        target = self.root / 'installer.exe'
        with patch('release_inputs.urlopen', return_value=io.BytesIO(b'bad')):
            with self.assertRaisesRegex(RuntimeError, 'SHA-256'):
                download_verified('https://example.test/installer.exe', target, '0' * 64)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_interrupted_download_does_not_leave_a_partial_cache_file(self):
        class Interrupted(io.BytesIO):
            def read(self, size=-1):
                if self.tell():
                    raise OSError('connection reset')
                return super().read(1)
        with patch('release_inputs.urlopen', return_value=Interrupted(b'partial')):
            with self.assertRaisesRegex(OSError, 'connection reset'):
                download_verified('https://example.test/tool.zip', self.root / 'tool.zip', '0' * 64)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_signature_validation_runs_for_downloads_and_cached_inputs(self):
        target = self.root / 'installer.exe'
        checked = []
        def validate(path):
            checked.append(path.read_bytes())
            if path.read_bytes() != b'signed':
                raise RuntimeError('Invalid publisher signature')
        with patch('release_inputs.urlopen', return_value=io.BytesIO(b'signed')):
            download_verified('https://example.test/installer.exe', target, verify=validate)
        download_verified('https://example.test/installer.exe', target, verify=validate)
        self.assertEqual(checked, [b'signed', b'signed'])
        target.write_bytes(b'tampered')
        with self.assertRaisesRegex(RuntimeError, 'publisher'):
            download_verified('https://example.test/installer.exe', target, verify=validate)

    def test_inputs_cannot_be_downloaded_without_a_trust_check(self):
        with self.assertRaisesRegex(ValueError, 'verification'):
            download_verified('https://example.test/unverified', self.root / 'unverified')
        self.assertEqual(list(self.root.iterdir()), [])

    def test_tar_extracts_regular_files_and_preserves_executability(self):
        archive = self.tar([('Antigravity-x64/resources/bin/language_server', 'file', b'fixture')])
        target = self.root / 'source'
        extract_tar_safely(archive, target)
        server = target / 'Antigravity-x64/resources/bin/language_server'
        self.assertEqual(server.read_bytes(), b'fixture')
        self.assertEqual(server.stat().st_mode & 0o777, 0o755)

    def test_tar_rejects_escaping_paths_links_and_special_files_before_writing(self):
        entries = [('../escape', 'file', b'bad'), ('/absolute', 'file', b'bad'),
                   ('root/link', tarfile.SYMTYPE, '../../escape'),
                   ('root/link', tarfile.LNKTYPE, '../escape'),
                   ('root/pipe', tarfile.FIFOTYPE, '')]
        for index, entry in enumerate(entries):
            with self.subTest(entry=entry):
                archive = self.tar([('root/good', 'file', b'good'), entry])
                target = self.root / f'extract-{index}'
                with self.assertRaisesRegex(RuntimeError, 'Unsafe'):
                    extract_tar_safely(archive, target)
                self.assertFalse((target / 'root/good').exists())
        self.assertFalse((self.root / 'escape').exists())

    def test_zip_rejects_traversal_and_windows_aliases(self):
        for index, name in enumerate(['../escape', 'C:/escape', 'root\\escape', 'root/NUL', 'root/file:stream']):
            archive = self.root / f'bad-{index}.zip'
            with zipfile.ZipFile(archive, 'w') as stream:
                stream.writestr(name, b'bad')
            with self.assertRaisesRegex(RuntimeError, 'Unsafe'):
                extract_zip_safely(archive, self.root / f'out-{index}')

    def test_zip_rejects_case_collisions(self):
        archive = self.root / 'duplicate.zip'
        with zipfile.ZipFile(archive, 'w') as stream:
            stream.writestr('Root/Tool.exe', b'one')
            stream.writestr('root/tool.exe', b'two')
        with self.assertRaisesRegex(RuntimeError, 'Unsafe'):
            extract_zip_safely(archive, self.root / 'out')

    def test_zip_extracts_the_tool_layout(self):
        archive = self.root / 'nsis.zip'
        with zipfile.ZipFile(archive, 'w') as stream:
            stream.writestr('nsis-3.13/makensis.exe', b'compiler fixture')
            stream.writestr('nsis-3.13/Include/MUI2.nsh', b'macro fixture')
        target = extract_zip_safely(archive, self.root / 'nsis')
        self.assertEqual((target / 'nsis-3.13/makensis.exe').read_bytes(), b'compiler fixture')
        self.assertEqual((target / 'nsis-3.13/Include/MUI2.nsh').read_bytes(), b'macro fixture')

    def test_manifest_antigravity_version_is_registered_for_all_release_targets(self):
        manifest = load_manifest()
        version = manifest['antigravity_version']
        self.assertEqual(version, latest_supported_antigravity_version())
        self.assertIn(version, LINUX_APP_SHA256)
        linux = manifest['platforms']['linux']
        self.assertRegex(linux['source_sha256'], r'^[0-9a-f]{64}$')
        if version in VERSIONS:
            self.assertEqual(VERSIONS[version]['source_url'], linux['source_url'])
            self.assertEqual(VERSIONS[version]['archive_sha256'], linux['source_sha256'])
        for name, registry in (
                ('Windows inputs', WINDOWS_INPUT_SHA256),
                ('Windows credential layout', WINDOWS_X64_LAYOUTS),
                ('Windows context patch', WINDOWS_X64_CAP_PATCHES),
                ('macOS credential layout', MACOS_LAYOUTS),
                ('macOS context patch', MACOS_CAP_OFFSETS)):
            with self.subTest(registry=name):
                self.assertIn(version, registry)
        for target in ('linux', 'windows', 'macos'):
            with self.subTest(target=target):
                item = manifest['platforms'][target]
                self.assertIn(version, item['source_filename'])
                self.assertIn(f'/{version}-', item['source_url'])

    def test_release_uses_reviewed_powertools_sources_and_only_native_targets(self):
        from bundled_resources import POWERTOOLS_GIT_RELEASE_SHA256, POWERTOOLS_RELEASE_SHA256
        from release_common import PACKAGES, EDITIONS
        manifest = load_manifest()
        version = manifest['addons']['powertools_version']
        self.assertEqual(POWERTOOLS_GIT_RELEASE_SHA256[version][0], POWERTOOLS_RELEASE_SHA256[version][0])
        self.assertEqual(set(manifest['platforms']), set(PACKAGES))
        self.assertEqual({target: arch for target, (arch, _) in PACKAGES.items()},
                         {'windows': 'x64', 'linux': 'amd64', 'macos': 'arm64'})
        self.assertEqual(set(EDITIONS), {'basic', 'enhanced'})

    def test_rejects_an_old_pin_when_every_platform_supports_a_newer_version(self):
        with patch('release_inputs.latest_supported_antigravity_version', return_value='99.0.0'):
            with self.assertRaisesRegex(RuntimeError, 'latest supported Antigravity 99.0.0'):
                load_manifest()

    def test_latest_version_uses_numeric_order_and_requires_all_patch_registries(self):
        with patch('release_inputs.supported_antigravity_versions', return_value={'2.9.0', '2.10.0'}):
            self.assertEqual(latest_supported_antigravity_version(), '2.10.0')
        with patch.dict(WINDOWS_X64_CAP_PATCHES, {}, clear=True):
            with self.assertRaisesRegex(RuntimeError, 'every native release target'):
                latest_supported_antigravity_version()

    def test_checksum_manifest_must_match_the_pinned_electron_hashes(self):
        manifest = load_manifest()
        path = self.root / 'SHASUMS256.txt'
        path.write_text('\n'.join(f"{item['electron_sha256']}  {item['electron_filename']}"
                                  for item in manifest['platforms'].values()))
        validate_electron_checksums(path, manifest)
        path.write_text(path.read_text().replace('994bc366', '00000000'))
        with self.assertRaisesRegex(RuntimeError, 'Electron checksum'):
            validate_electron_checksums(path, manifest)

    def test_linux_preparation_rejects_a_different_supported_source_version(self):
        archive = self.tar([('Antigravity-x64/resources/app.asar', 'file', b'fixture')])
        with patch('release_inputs.identify_linux_source', return_value='2.35.2'):
            with self.assertRaisesRegex(RuntimeError, '2.35.2.*2.36.0'):
                prepare_linux_source(archive, self.root / 'source', '2.36.0')

    def test_windows_signature_is_verified_before_running_the_installer(self):
        installer = self.root / 'source.exe'
        installer.write_bytes(b'not a signed installer')
        invalid = {'Status': 'NotSigned', 'Subject': '', 'ProductVersion': '2.36.0'}
        with patch('subprocess.run', return_value=subprocess.CompletedProcess([], 0,
                   stdout=json.dumps(invalid), stderr='')) as processes:
            with self.assertRaisesRegex(RuntimeError, 'Google LLC signature'):
                prepare_windows_source(installer, self.root / 'source', '2.36.0')
        self.assertEqual(processes.call_count, 1)
        self.assertEqual(processes.call_args.args[0][0], 'powershell')

    def test_preparation_rejects_wrong_host_before_creating_files(self):
        with patch('release_inputs.sys.platform', 'linux'):
            with self.assertRaisesRegex(RuntimeError, 'Windows'):
                prepare_inputs('windows', self.root / 'new-directory')
        self.assertFalse((self.root / 'new-directory').exists())

    def test_macos_detaches_an_image_when_google_signature_verification_fails(self):
        commands = []
        def native(command, **kwargs):
            commands.append(command)
            if command[:2] == ['hdiutil', 'attach']:
                mount = Path(command[command.index('-mountpoint') + 1])
                (mount / 'Antigravity.app').mkdir()
            elif command[0] == 'codesign':
                raise subprocess.CalledProcessError(1, command, stderr='invalid publisher')
            return subprocess.CompletedProcess(command, 0)
        with patch('release_inputs.subprocess.run', side_effect=native):
            with self.assertRaises(subprocess.CalledProcessError):
                validate_macos_image(self.root / 'original.dmg', '2.36.0')
        self.assertEqual(commands[-1][:2], ['hdiutil', 'detach'])
        self.assertIn('-readonly', commands[0])
        self.assertIn('-R', commands[1])

    def test_macos_rejects_a_signed_but_different_source_version(self):
        commands = []
        def native(command, **kwargs):
            commands.append(command)
            if command[:2] == ['hdiutil', 'attach']:
                mount = Path(command[command.index('-mountpoint') + 1])
                contents = mount / 'Antigravity.app/Contents'
                contents.mkdir(parents=True)
                (contents / 'Info.plist').write_bytes(plistlib.dumps({'CFBundleShortVersionString': '2.35.2'}))
            return subprocess.CompletedProcess(command, 0)
        with patch('release_inputs.subprocess.run', side_effect=native):
            with self.assertRaisesRegex(RuntimeError, '2.35.2.*2.36.0'):
                validate_macos_image(self.root / 'original.dmg', '2.36.0')
        self.assertEqual(commands[-1][:2], ['hdiutil', 'detach'])


if __name__ == '__main__':
    unittest.main()
