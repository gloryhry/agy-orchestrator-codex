#!/usr/bin/env python3
"""Exercise a release DEB on a disposable native Ubuntu desktop runner."""
import argparse
import json
import os
from pathlib import Path
import platform
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid

from release_common import parse_version, sha256_file
from verify_features import verify_payload, verify_profile, verify_startup


PACKAGE = 'agy-lab'
DESKTOP = Path('/usr/share/applications/com.local.agy-lab.desktop')
PROFILE = Path('/etc/apparmor.d/com.local.agy-lab.deb')
TEMPLATE = Path('/usr/share/agy-lab/apparmor/com.local.agy-lab.deb')


class Commands:
    def __init__(self, logs):
        self.logs = logs
        self.index = 0

    def run(self, command, *, check=True, env=None):
        self.index += 1
        filename = self.logs / f'{self.index:02d}-{Path(command[0]).name}.log'
        print(f'[{self.index:02d}] {shlex.join(map(str, command))}', flush=True)
        result = subprocess.run(list(map(str, command)), text=True, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, env=env)
        filename.write_text('$ ' + shlex.join(map(str, command)) + '\n' + result.stdout)
        if check and result.returncode:
            raise RuntimeError(f'Command failed ({result.returncode}); see {filename}')
        return result


def apt(commands, *arguments):
    return commands.run(['sudo', '-n', 'env', 'DEBIAN_FRONTEND=noninteractive',
                         'apt-get', '-y', *arguments])


def installed_version(commands):
    result = commands.run(['dpkg-query', '-W', '-f=${Status}\n${Version}\n', PACKAGE], check=False)
    rows = result.stdout.splitlines()
    return rows[1] if result.returncode == 0 and rows and rows[0] == 'install ok installed' else None


def assert_preserved(sentinels):
    for filename, expected in sentinels.items():
        if not filename.is_file() or sha256_file(filename) != expected:
            raise RuntimeError(f'Package lifecycle changed user data: {filename}')


def apparmor_state(commands):
    parser = shutil.which('apparmor_parser')
    if not parser:
        raise RuntimeError('AppArmor parser was not installed for acceptance checks')
    result = commands.run([parser, '--version'])
    match = re.search(r'\b(\d+)\.', result.stdout)
    if not match:
        raise RuntimeError('Cannot determine AppArmor parser version')
    major = int(match[1])
    enabled_file = Path('/sys/module/apparmor/parameters/enabled')
    enabled = enabled_file.is_file() and enabled_file.read_text().lower().startswith('y')
    if major < 4:
        if PROFILE.exists() or PROFILE.is_symlink():
            raise RuntimeError('An ABI4 profile was registered with an older parser')
        return {'parser_major': major, 'kernel_enabled': enabled, 'profile_loaded': False}
    if not PROFILE.is_symlink() or os.readlink(PROFILE) != str(TEMPLATE):
        raise RuntimeError('The package AppArmor link is missing or points outside its template')
    commands.run([parser, '--skip-kernel-load', '--skip-cache', str(TEMPLATE)])
    loaded = False
    if enabled:
        result = commands.run(['sudo', '-n', 'cat', '/sys/kernel/security/apparmor/profiles'])
        loaded = any(line.startswith('com.local.agy-lab.deb ') for line in result.stdout.splitlines())
        if not loaded:
            raise RuntimeError('AppArmor is enabled but the package profile was not loaded')
    return {'parser_major': major, 'kernel_enabled': enabled, 'profile_loaded': loaded}


def stop_smoke_processes(token):
    marker = f'AGY_LAB_RELEASE_SMOKE={token}'.encode()
    owned = []
    for directory in Path('/proc').iterdir():
        if not directory.name.isdigit() or int(directory.name) == os.getpid():
            continue
        try:
            if marker in (directory / 'environ').read_bytes().split(b'\0'):
                owned.append(int(directory.name))
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            pass
    for signum in (signal.SIGTERM, signal.SIGKILL):
        for pid in reversed(owned):
            try:
                os.kill(pid, signum)
            except ProcessLookupError:
                pass
        if signum == signal.SIGTERM:
            time.sleep(1)


def protocol_evidence(uri, arguments, application_log):
    """Require the complete URI at process entry or the app's deep-link handler.

    Electron can rewrite the browser process title/argv before its first mapped
    window. The application receipt is still available after that rewrite.
    """
    marker = 'Launched with deep link: '
    if any(marker in line and line.split(marker, 1)[1].strip() == uri
           for line in application_log.splitlines()):
        return 'application-deep-link-log'
    if uri.encode() in arguments:
        return 'process-arguments'
    return None


def smoke_child(logs, home, edition='basic', expected_enabled=True):
    """Run inside a fresh Xvfb/D-Bus session, as the ordinary runner user."""
    if os.geteuid() == 0:
        raise RuntimeError('The GUI smoke test must run as a non-root desktop user')
    token = uuid.uuid4().hex
    env = os.environ.copy()
    env.update(HOME=str(home), XDG_CONFIG_HOME=str(home / '.config'),
               XDG_DATA_HOME=str(home / '.local/share'), XDG_CACHE_HOME=str(home / '.cache'),
               XDG_STATE_HOME=str(home / '.local/state'), AGY_LAB_RELEASE_SMOKE=token)
    runtime = home / '.runtime'
    runtime.mkdir(mode=0o700, exist_ok=True)
    env['XDG_RUNTIME_DIR'] = str(runtime)
    # A non-OAuth route exercises field-code expansion without exchanging a token.
    uri = 'agy-lab://release-verification/?value=a%20b&literal=%25&state=not-an-auth-session'
    with (logs / 'application.log').open('w') as stream:
        process = subprocess.Popen(['gio', 'launch', str(DESKTOP), uri],
                                   env=env, stdout=stream, stderr=subprocess.STDOUT)
        found = None
        candidate = None
        try:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                verify_startup([logs / 'application.log'])
                if process.poll() not in (None, 0):
                    raise RuntimeError('Desktop launch failed before a visible application window appeared')
                windows = subprocess.run(['xdotool', 'search', '--onlyvisible', '--class', '.'],
                                         text=True, capture_output=True)
                for window in windows.stdout.splitlines():
                    result = subprocess.run(['xdotool', 'getwindowpid', window], text=True, capture_output=True)
                    try:
                        pid = int(result.stdout.strip())
                        executable = os.readlink(f'/proc/{pid}/exe')
                    except (ValueError, FileNotFoundError, PermissionError):
                        continue
                    if executable != '/opt/agy-lab/agy-lab-bin':
                        continue
                    name = subprocess.run(['xdotool', 'getwindowname', window], text=True, capture_output=True)
                    verify_startup([logs / 'application.log'], [name.stdout.strip()])
                    arguments = Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0')
                    candidate = {'window': window, 'pid': pid, 'title': name.stdout.strip(), 'executable': executable,
                                 'arguments': [value.decode(errors='replace') for value in arguments if value]}
                    (logs / 'protocol-observation.json').write_text(json.dumps(candidate, indent=2) + '\n')
                    if b'--no-sandbox' in arguments:
                        raise RuntimeError('The application was launched without the Chromium sandbox')
                    evidence = protocol_evidence(uri, arguments, (logs / 'application.log').read_text())
                    if not evidence:
                        continue
                    found = {**candidate, 'protocol_evidence': evidence}
                    break
                if found:
                    break
                time.sleep(0.5)
            if not found:
                if candidate:
                    raise RuntimeError('Visible installed window has no complete protocol receipt; see protocol-observation.json')
                raise RuntimeError('No visible installed application window appeared within 60 seconds')
            time.sleep(5)
            os.kill(found['pid'], 0)
            verify_startup([logs / 'application.log'], [found['title']])
            verify_profile(home / '.config/AGY Lab', edition, expected_enabled)
            result = {'uid': os.geteuid(), 'fresh_user_profile': str(home), 'visible_window': found,
                      'protocol_uri': uri, 'protocol_argument_preserved': True,
                      'sandbox_disabled': False, 'real_login_tested': False}
            (logs / 'smoke.json').write_text(json.dumps(result, indent=2) + '\n')
        finally:
            stop_smoke_processes(token)
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def verify_linux(package, version, logs, edition='basic', alternate=None):
    if os.geteuid() == 0:
        raise RuntimeError('Use a non-root account with passwordless sudo on a disposable native Ubuntu runner')
    release = platform.freedesktop_os_release()
    if release.get('ID') != 'ubuntu' or release.get('VERSION_ID') not in ('22.04', '24.04', '26.04'):
        raise RuntimeError('Native release acceptance supports Ubuntu 22.04, 24.04, and 26.04 only')
    if platform.machine().lower() not in ('x86_64', 'amd64'):
        raise RuntimeError('Native release acceptance requires an amd64 host')
    detector = shutil.which('systemd-detect-virt')
    container = detector and subprocess.run([detector, '--container', '--quiet'], check=False).returncode == 0
    if container or Path('/.dockerenv').exists() or Path('/run/.containerenv').exists():
        raise RuntimeError('Container checks cannot replace native Ubuntu installation and GUI acceptance')
    package = package.resolve(strict=True)
    logs = logs.resolve()
    logs.mkdir(parents=True, exist_ok=True)
    if (logs / 'summary.json').exists():
        raise FileExistsError('Use a fresh logs directory for each acceptance run')
    commands = Commands(logs)
    expected = parse_version(version)['debian']
    info = commands.run(['dpkg-deb', '--field', str(package), 'Package', 'Version', 'Architecture']).stdout
    fields = dict(line.split(': ', 1) for line in info.splitlines() if ': ' in line)
    if fields != {'Package': PACKAGE, 'Version': expected, 'Architecture': 'amd64'}:
        raise RuntimeError(f'Unexpected DEB metadata: {fields}')
    if alternate is not None and edition != 'basic':
        raise ValueError('Round-trip replacement starts from the basic edition')
    alternate = Path(alternate).resolve(strict=True) if alternate else None
    if installed_version(commands) is not None:
        raise RuntimeError('Refusing to replace an existing agy-lab installation during acceptance')
    for path in (Path('/opt/agy-lab'), Path('/usr/bin/agy-lab'), DESKTOP, PROFILE):
        if path.exists() or path.is_symlink():
            raise RuntimeError(f'Acceptance requires a clean disposable runner: {path} already exists')
    home = logs / 'desktop-home'
    sentinel_files = (home / '.config/AGY Lab/release-preservation-sentinel',
                      home / '.local/share/agy-lab-release-acceptance/credential-preservation-sentinel')
    for path in sentinel_files:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('synthetic acceptance data; contains no account credentials\n')
    sentinels = {path: sha256_file(path) for path in sentinel_files}
    summary = {'package': str(package), 'sha256': sha256_file(package), 'version': expected, 'edition': edition,
               'uid': os.geteuid(), 'ubuntu': release['VERSION_ID'], 'native_container_detected': False,
               'checks': [], 'real_login_tested': False,
               'real_keyring_credentials_tested': False}
    attempted = False
    failure = None
    try:
        commands.run(['sudo', '-n', 'true'])
        commands.run(['uname', '-a'])
        commands.run(['cat', '/etc/os-release'])
        apt(commands, 'update')
        apt(commands, 'install', '--no-install-recommends', 'xvfb', 'xauth', 'dbus-x11',
            'xdotool', 'libglib2.0-bin', 'desktop-file-utils', 'apparmor')
        # A lower-version package with identical payload exercises a real dpkg upgrade,
        # without implying compatibility with an untested historical application build.
        with tempfile.TemporaryDirectory(prefix='.agy-prior-', dir=logs.parent) as temporary:
            root = Path(temporary) / 'root'
            commands.run(['dpkg-deb', '--raw-extract', str(package), str(root)])
            control = root / 'DEBIAN/control'
            prior = '0~release-verification'
            control.write_text(re.sub(r'^Version: .*$', f'Version: {prior}', control.read_text(), flags=re.MULTILINE))
            older = Path(temporary) / 'prior.deb'
            commands.run(['dpkg-deb', '--build', '--root-owner-group', str(root), str(older)])
            attempted = True
            apt(commands, 'install', '--no-install-recommends', str(older))
            if installed_version(commands) != prior:
                raise RuntimeError('The lower-version lifecycle fixture did not install')
            assert_preserved(sentinels)
            apt(commands, 'install', '--no-install-recommends', str(package))
        if installed_version(commands) != expected:
            raise RuntimeError('The release package did not upgrade the lifecycle fixture')
        summary['checks'].append('lower-version-to-release-upgrade-with-identical-app-payload')
        apt(commands, 'install', '--reinstall', '--no-install-recommends', str(package))
        if installed_version(commands) != expected:
            raise RuntimeError('Reinstall changed the installed package version')
        assert_preserved(sentinels)
        summary['checks'].append('same-version-reinstall-and-user-data-preservation')
        commands.run(['dpkg', '-L', PACKAGE])
        commands.run(['desktop-file-validate', str(DESKTOP)])
        for binary in ('/opt/agy-lab/agy-lab-bin', '/opt/agy-lab/resources/bin/language_server'):
            if 'not found' in commands.run(['ldd', binary]).stdout:
                raise RuntimeError(f'Missing a dynamic library for {binary}')
        summary['apparmor'] = apparmor_state(commands)
        summary['checks'].append('desktop-file-dynamic-libraries-and-apparmor')

        def smoke(current_edition, name, enabled=True):
            verify_payload(Path('/opt/agy-lab'), current_edition)
            smoke_logs = logs / name
            smoke_logs.mkdir()
            command = ['xvfb-run', '-a', '-s', '-screen 0 1280x900x24', 'dbus-run-session',
                       sys.executable, str(Path(__file__).resolve()), '--smoke-child',
                       '--edition', current_edition, '--logs', str(smoke_logs), '--home', str(home)]
            if not enabled:
                command.append('--expect-disabled')
            commands.run(command)
            assert_preserved(sentinels)

        smoke(edition, 'startup')
        summary['checks'].append('non-root-fresh-profile-window-and-real-desktop-protocol-argument')
        if alternate:
            apt(commands, 'install', '--reinstall', '--no-install-recommends', str(alternate))
            smoke('enhanced', 'switch-to-enhanced')
            config_file = home / '.config/AGY Lab/gemini/config/config.json'
            config = json.loads(config_file.read_text())
            config['sidecars']['agy-context-speed/monitor']['enabled'] = False
            config_file.write_text(json.dumps(config) + '\n')
            plugin = home / '.config/AGY Lab/gemini/config/plugins/agy-context-speed'
            (plugin / 'user-added.sentinel').write_text('Retain user plugin changes across editions\n')
            for path in [config_file, *(path for path in plugin.rglob('*') if path.is_file())]:
                sentinels[path] = sha256_file(path)
            smoke('enhanced', 'enhanced-disabled', enabled=False)
            apt(commands, 'install', '--reinstall', '--no-install-recommends', str(package))
            smoke('basic', 'switch-back-to-basic')
            if installed_version(commands) != expected:
                raise RuntimeError('Edition replacement changed the package version')
            summary['checks'].append('basic-enhanced-basic-replacement-retains-plugin-files-and-disabled-setting')
    except Exception as error:
        failure = error
    finally:
        if attempted:
            try:
                apt(commands, 'remove', PACKAGE)
                assert_preserved(sentinels)
                for path in (Path('/opt/agy-lab'), Path('/usr/bin/agy-lab'), DESKTOP, PROFILE):
                    if path.exists() or path.is_symlink():
                        raise RuntimeError(f'Package removal left an installed entry: {path}')
                summary['checks'].append('remove-preserves-user-data-and-removes-system-entries')
                apt(commands, 'purge', PACKAGE)
                assert_preserved(sentinels)
                summary['checks'].append('purge-preserves-user-data')
            except Exception as error:
                if failure is None:
                    failure = error
                else:
                    summary['cleanup_error'] = str(error)
        summary['passed'] = failure is None
        if failure:
            summary['error'] = str(failure)
        (logs / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    if failure:
        raise RuntimeError(f'{failure}; acceptance details: {logs / "summary.json"}') from failure
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--package', type=Path)
    parser.add_argument('--version')
    parser.add_argument('--logs', required=True, type=Path)
    parser.add_argument('--edition', choices=('basic', 'enhanced'), default='basic')
    parser.add_argument('--alternate-package', type=Path)
    parser.add_argument('--expect-disabled', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--smoke-child', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--home', type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    try:
        if args.smoke_child:
            if args.home is None:
                parser.error('--home is required for the internal GUI smoke check')
            smoke_child(args.logs.resolve(), args.home.resolve(), args.edition, not args.expect_disabled)
        else:
            if args.package is None or args.version is None:
                parser.error('--package and --version are required')
            print(json.dumps(verify_linux(args.package, args.version, args.logs, args.edition,
                                         args.alternate_package), indent=2))
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
