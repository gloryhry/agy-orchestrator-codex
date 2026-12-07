import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from package_linux import APP_ID, TEMPLATES, desktop_entry, package_linux
from install_linux import desktop_entry as user_desktop_entry
from verify_linux import protocol_evidence, verify_linux


class FixtureTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)


class DesktopActionParityTest(unittest.TestCase):
    def test_user_and_deb_launchers_expose_the_desktop_menu_actions(self):
        project = Path(__file__).resolve().parents[1]
        actions = json.loads(subprocess.check_output(
            ['node', '-p', 'JSON.stringify(require("./lab/menu-actions.cjs"))'],
            cwd=project, encoding='utf-8'))
        expected = 'Actions=' + ''.join(action['actionId'] + ';' for action in actions) + '\n'
        for entry in (desktop_entry(), user_desktop_entry(Path('/tmp/Lab 中文 a% b$'))):
            self.assertIn(expected, entry)
            for action in actions:
                self.assertIn('[Desktop Action ' + action['actionId'] + ']\n', entry)
                self.assertIn('Name=' + action['label'] + '\n', entry)
                self.assertIn(' ' + action['flag'] + '\n', entry)


@unittest.skipUnless(shutil.which('dpkg-deb'), 'dpkg-deb is unavailable')
class LinuxPackageTest(FixtureTest):
    def setUp(self):
        super().setUp()
        self.app = self.root / 'App 中文'
        self.app.mkdir()
        self.metadata = self.app / '.agy-lab-build.json'
        self.metadata.write_text(json.dumps({'id': APP_ID, 'platform': 'linux', 'arch': 'x64', 'version': '2.36.0'}))
        for name in ('agy-lab', 'agy-lab-bin', 'resources/bin/language_server', 'resources/app.asar', 'icon.png'):
            path = self.app / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'fixture\n')
            path.chmod(0o755 if name in ('agy-lab', 'agy-lab-bin', 'resources/bin/language_server') else 0o644)
        (self.app / 'install.py').write_text('user installer stays outside the DEB\n')
        (self.app / 'agy-lab.apparmor').write_text('user installer profile stays outside the DEB\n')

    def package(self, version='v1.2.3'):
        return package_linux(self.app, version, self.root / 'release')

    def test_enhanced_package_uses_the_same_debian_identity_and_install_path(self):
        metadata = json.loads(self.metadata.read_text())
        metadata['edition'] = 'enhanced'
        self.metadata.write_text(json.dumps(metadata))
        artifact = package_linux(self.app, '1.2.3', self.root / 'release', 'enhanced')
        self.assertEqual(artifact.name, 'agy-lab-1.2.3-enhanced-linux-amd64.deb')
        for field, expected in [('Package', 'agy-lab'), ('Version', '1.2.3'), ('Architecture', 'amd64')]:
            self.assertEqual(subprocess.check_output(['dpkg-deb', '--field', str(artifact), field], text=True).strip(), expected)
        listed = subprocess.check_output(['dpkg-deb', '--contents', str(artifact)], text=True)
        self.assertIn('./opt/agy-lab/', listed)
        with self.assertRaisesRegex(ValueError, 'basic'):
            package_linux(self.app, '1.2.4', self.root / 'release')

    def test_metadata_layout_and_root_owned_unprivileged_modes(self):
        # Privileged and world-writable source bits must not leak into the package.
        (self.app / 'agy-lab-bin').chmod(0o4777)
        (self.app / 'library').write_bytes(b'library')
        (self.app / 'current-library').symlink_to('library')
        nested_installer = self.app / 'resources/install.py'
        nested_installer.write_text('a bundled runtime dependency, not the root user installer\n')
        artifact = self.package('v1.2.3-rc.2')
        self.assertEqual(artifact.name, 'agy-lab-1.2.3-rc.2-linux-amd64.deb')
        for field, expected in [('Package', 'agy-lab'), ('Version', '1.2.3~rc.2'), ('Architecture', 'amd64')]:
            self.assertEqual(subprocess.check_output(['dpkg-deb', '--field', str(artifact), field], text=True).strip(), expected)
        dependencies = subprocess.check_output(['dpkg-deb', '--field', str(artifact), 'Depends'], text=True)
        for name in ('libgtk-3-0t64 | libgtk-3-0', 'libasound2t64 | libasound2',
                     'libatk-bridge2.0-0t64 | libatk-bridge2.0-0'):
            self.assertIn(name, dependencies)
        extracted = self.root / 'extracted'
        subprocess.run(['dpkg-deb', '--raw-extract', str(artifact), str(extracted)], check=True)
        self.assertEqual(os.readlink(extracted / 'usr/bin/agy-lab'), '/opt/agy-lab/agy-lab')
        self.assertEqual(os.readlink(extracted / 'usr/share/pixmaps/com.local.agy-lab.png'), '/opt/agy-lab/icon.png')
        self.assertEqual(os.readlink(extracted / 'opt/agy-lab/current-library'), 'library')
        self.assertFalse((extracted / 'opt/agy-lab/install.py').exists())
        self.assertEqual((extracted / 'opt/agy-lab/resources/install.py').read_text(), nested_installer.read_text())
        self.assertFalse((extracted / 'opt/agy-lab/agy-lab.apparmor').exists())
        self.assertFalse((extracted / 'etc/apparmor.d').exists())
        profile = (extracted / 'usr/share/agy-lab/apparmor/com.local.agy-lab.deb').read_text()
        self.assertIn('profile com.local.agy-lab.deb "/opt/agy-lab/agy-lab-bin"', profile)
        self.assertNotIn('/opt/agy-lab/*', profile)
        for name in ('postinst', 'prerm', 'postrm'):
            self.assertEqual((extracted / 'DEBIAN' / name).stat().st_mode & 0o777, 0o755)
        tar = subprocess.check_output(['dpkg-deb', '--fsys-tarfile', str(artifact)])
        with tarfile.open(fileobj=io.BytesIO(tar)) as archive:
            for member in archive.getmembers():
                self.assertEqual((member.uid, member.gid), (0, 0), member.name)
                if not member.issym():
                    self.assertEqual(member.mode & 0o7022, 0, member.name)
        self.assertEqual((self.app / 'agy-lab-bin').stat().st_mode & 0o7777, 0o4777)

    def test_rejects_overwrite_and_unowned_or_external_inputs(self):
        artifact = self.package()
        before = artifact.read_bytes()
        with self.assertRaises(FileExistsError):
            self.package()
        self.assertEqual(artifact.read_bytes(), before)
        (self.app / 'external').symlink_to('/etc/passwd')
        with self.assertRaisesRegex(ValueError, 'escapes'):
            self.package('1.2.4')
        (self.app / 'external').unlink()
        (self.app / '.agy-lab-install.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'user-managed'):
            self.package('1.2.4')

    def test_desktop_file_is_valid_and_uses_system_launcher_and_protocol(self):
        text = desktop_entry()
        self.assertIn('Exec=/opt/agy-lab/agy-lab %u\n', text)
        self.assertIn('MimeType=x-scheme-handler/agy-lab;', text)
        self.assertIn('Actions=Connections;CloudInventory;ExportErrors;CheckForUpdates;\n\n[Desktop Action Connections]\n', text)
        self.assertIn('Exec=/opt/agy-lab/agy-lab --agy-lab-open-connections\n', text)
        self.assertNotIn('--no-sandbox', text)
        if shutil.which('desktop-file-validate'):
            filename = self.root / 'com.local.agy-lab.desktop'
            filename.write_text(text)
            subprocess.run(['desktop-file-validate', str(filename)], check=True)


class LinuxMaintainerScriptsTest(FixtureTest):
    def setUp(self):
        super().setUp()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.log = self.root / 'commands.log'
        self.env = dict(os.environ, PATH=str(self.bin) + ':/usr/bin:/bin',
                        FAKE_LOG=str(self.log), FAKE_MAJOR='4', FAKE_LOAD_STATUS='0', FAKE_SYNTAX_STATUS='0')
        parser = self.bin / 'apparmor_parser'
        parser.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$FAKE_LOG"\n'
                          'case "$1" in\n'
                          ' --version) echo "AppArmor parser version $FAKE_MAJOR.0.0";;\n'
                          ' --skip-kernel-load) exit "$FAKE_SYNTAX_STATUS";;\n'
                          ' --replace) exit "$FAKE_LOAD_STATUS";;\n'
                          'esac\n')
        parser.chmod(0o755)
        desktop = self.bin / 'update-desktop-database'
        desktop.write_text('#!/bin/sh\nexit 0\n')
        desktop.chmod(0o755)
        self.profile = self.root / 'etc/apparmor.d/com.local.agy-lab.deb'
        self.template = self.root / 'usr/share/agy-lab/apparmor/com.local.agy-lab.deb'
        self.template.parent.mkdir(parents=True)
        self.template.write_text((TEMPLATES / 'apparmor.profile').read_text())
        self.state = self.root / 'var/lib/agy-lab/apparmor.loaded'
        enabled = self.root / 'sys/module/apparmor/parameters/enabled'
        enabled.parent.mkdir(parents=True)
        enabled.write_text('Y\n')
        profiles = self.root / 'sys/kernel/security/apparmor/profiles'
        profiles.parent.mkdir(parents=True)
        profiles.write_text('com.local.agy-lab.deb (unconfined)\n')
        self.sentinel = self.root / 'home/desktop-user/.config/AGY Lab/account-fixture'
        self.sentinel.parent.mkdir(parents=True)
        self.sentinel.write_text('preserve this account fixture')
        self.scripts = {}
        for name in ('postinst', 'prerm', 'postrm'):
            source = (TEMPLATES / name).read_text()
            for prefix in ('/usr/share/agy-lab', '/usr/share/applications', '/etc/apparmor.d',
                           '/var/lib/agy-lab', '/sys/module/apparmor', '/sys/kernel/security/apparmor'):
                source = source.replace(prefix, str(self.root) + prefix)
            filename = self.root / name
            filename.write_text(source)
            self.scripts[name] = filename

    def run_script(self, name, action, check=True):
        return subprocess.run(['/bin/sh', str(self.scripts[name]), action], env=self.env,
                              check=check, text=True, capture_output=True)

    def test_new_parser_loads_and_upgrade_remove_purge_are_scoped(self):
        self.run_script('postinst', 'configure')
        self.assertEqual(os.readlink(self.profile), str(self.template))
        self.assertTrue(self.state.is_file())
        self.assertIn('--replace ' + str(self.profile), self.log.read_text())
        self.run_script('prerm', 'upgrade')
        self.run_script('postrm', 'upgrade')
        self.assertTrue(self.state.exists())
        self.assertTrue(self.profile.is_symlink())
        self.run_script('postinst', 'configure')
        self.run_script('prerm', 'remove')
        self.assertIn('--remove ' + str(self.template), self.log.read_text())
        self.run_script('postrm', 'remove')
        self.run_script('postrm', 'purge')
        self.assertFalse(self.profile.is_symlink())
        self.assertFalse(self.state.exists())
        self.assertEqual(self.sentinel.read_text(), 'preserve this account fixture')

    def test_old_parser_skips_abi4_and_removes_only_its_managed_link(self):
        self.env['FAKE_MAJOR'] = '3'
        self.profile.parent.mkdir(parents=True)
        self.profile.symlink_to(self.template)
        self.run_script('postinst', 'configure')
        self.assertFalse(self.profile.is_symlink())
        self.assertNotIn('--skip-kernel-load', self.log.read_text())
        self.assertNotIn('--replace', self.log.read_text())
        self.profile.write_text('administrator content')
        self.run_script('postinst', 'configure')
        self.run_script('postrm', 'purge')
        self.assertEqual(self.profile.read_text(), 'administrator content')

    def test_real_load_or_syntax_failure_is_not_swallowed(self):
        self.env['FAKE_SYNTAX_STATUS'] = '7'
        self.assertEqual(self.run_script('postinst', 'configure', check=False).returncode, 7)
        self.assertFalse(self.profile.is_symlink())
        self.env['FAKE_SYNTAX_STATUS'] = '0'
        self.env['FAKE_LOAD_STATUS'] = '23'
        self.assertEqual(self.run_script('postinst', 'configure', check=False).returncode, 23)
        self.assertFalse(self.state.exists())

    def test_refuses_administrator_profile_without_overwriting_it(self):
        self.profile.parent.mkdir(parents=True)
        self.profile.write_text('administrator content')
        self.assertNotEqual(self.run_script('postinst', 'configure', check=False).returncode, 0)
        self.assertEqual(self.profile.read_text(), 'administrator content')


class LinuxVerificationSafetyTest(unittest.TestCase):
    def test_deep_link_receipt_survives_electron_argv_rewrite_and_preserves_encoding(self):
        uri = 'agy-lab://release-verification/?value=a%20b&literal=%25&state=not-an-auth-session'
        actual = f'03:54:30.952 › Launched with deep link: {uri}\n'
        self.assertEqual(protocol_evidence(uri, [b'agy-lab-bin'], actual), 'application-deep-link-log')
        self.assertEqual(protocol_evidence(uri, [b'/opt/agy-lab/agy-lab-bin', uri.encode()], ''), 'process-arguments')
        for changed in (uri.replace('%20', ' '), uri.replace('%25', '%'),
                        uri.split('&state=')[0], uri + '&extra=unexpected'):
            with self.subTest(received=changed):
                self.assertIsNone(protocol_evidence(uri, [b'agy-lab-bin'], actual.replace(uri, changed)))

    def test_refuses_root_before_any_package_or_system_operation(self):
        with patch('verify_linux.os.geteuid', return_value=0), patch('verify_linux.subprocess.run') as run:
            with self.assertRaisesRegex(RuntimeError, 'non-root'):
                verify_linux(Path('/not-a-real-package.deb'), '1.2.3', Path('/not-a-real-log-directory'))
            run.assert_not_called()

    def test_refuses_container_as_native_acceptance_before_installing(self):
        with patch('verify_linux.os.geteuid', return_value=1000), \
             patch('verify_linux.platform.freedesktop_os_release', return_value={'ID': 'ubuntu', 'VERSION_ID': '24.04'}), \
             patch('verify_linux.platform.machine', return_value='x86_64'), \
             patch('verify_linux.shutil.which', return_value='/usr/bin/systemd-detect-virt'), \
             patch('verify_linux.subprocess.run', return_value=subprocess.CompletedProcess([], 0)) as run:
            with self.assertRaisesRegex(RuntimeError, 'Container'):
                verify_linux(Path('/not-a-real-package.deb'), '1.2.3', Path('/not-a-real-log-directory'))
            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args.args[0][1:], ['--container', '--quiet'])


if __name__ == '__main__':
    unittest.main()
