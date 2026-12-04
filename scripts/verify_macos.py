"""Verify and launch an unsigned release on a disposable macOS CI host."""

import argparse
from contextlib import contextmanager
import json
import os
import platform
import plistlib
import signal
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from bundle_base import BUNDLE_ID, DISPLAY_NAME
from release_common import parse_version, sha256_file
from verify_features import verify_payload, verify_profile, verify_startup


def process_table():
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,stat="], text=True)
    return {int(pid): (int(parent), status)
            for pid, parent, status in (row.split(None, 2) for row in rows.splitlines())}


def descendants(root, table, known=()):
    owned = {root, *known}
    while True:
        children = {pid for pid, (parent, _) in table.items() if parent in owned}
        if children.issubset(owned):
            return owned
        owned.update(children)


def stop_tree(process, known):
    # NSTask children can have their own process groups. Track their identities
    # before terminating the launcher, while their parent links are still intact.
    owned = descendants(process.pid, process_table(), known)
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    for signum in (signal.SIGTERM, signal.SIGKILL):
        table = process_table()
        owned = descendants(process.pid, table, owned)
        running = {pid for pid in owned if pid in table and not table[pid][1].startswith("Z")}
        for pid in running:
            try:
                os.kill(pid, signum)
            except ProcessLookupError:
                pass
        for _ in range(30):
            process.poll()  # Reap the launcher so it cannot remain a zombie.
            table = process_table()
            if not any(pid in table and not table[pid][1].startswith("Z") for pid in owned):
                process.wait(timeout=5)
                return
            time.sleep(0.2)
    raise RuntimeError("Some native startup processes did not exit; installation was not cleaned")


def verify(package, version, logs, edition='basic', alternate=None):
    if sys.platform != "darwin" or platform.machine().lower() not in {"arm64", "aarch64"}:
        raise RuntimeError("Verification requires Apple Silicon macOS")
    if os.environ.get("GITHUB_ACTIONS") != "true":
        raise RuntimeError("Native install/startup verification is intended for disposable GitHub runners")
    if alternate is not None and edition != 'basic':
        raise ValueError('Round-trip replacement starts from the basic edition')
    values = parse_version(version)
    package = Path(package).resolve(strict=True)
    alternate = Path(alternate).resolve(strict=True) if alternate else None
    logs = Path(logs).resolve()
    logs.mkdir(parents=True, exist_ok=True)
    profile = Path.home() / 'Library/Application Support/AGY Lab'
    profile.mkdir(parents=True, exist_ok=True)
    sentinel = profile / 'release-preservation.sentinel'
    if sentinel.exists():
        raise FileExistsError('Use a clean disposable runner for macOS acceptance')
    sentinel.write_text('Synthetic user data must survive application replacement and removal.\n')
    sentinels = {sentinel: sha256_file(sentinel)}
    checks = []
    with (logs / "macos-validation.log").open("w") as log:
        def run(*args):
            subprocess.run([str(arg) for arg in args], check=True, stdout=log, stderr=subprocess.STDOUT)

        def preserved():
            if any(not path.is_file() or sha256_file(path) != digest for path, digest in sentinels.items()):
                raise RuntimeError('Application replacement or startup changed user/plugin data')

        @contextmanager
        def mounted(image, root):
            run('hdiutil', 'verify', image)
            mount = root / 'volume'
            mount.mkdir()
            run('hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', mount, image)
            try:
                yield mount
            finally:
                run('hdiutil', 'detach', mount)
                mount.rmdir()

        def install(image, current_edition, root, installed):
            with mounted(image, root) as mount:
                app = mount / f'{DISPLAY_NAME}.app'
                with (app / 'Contents/Info.plist').open('rb') as stream:
                    info = plistlib.load(stream)
                if (info.get('CFBundleIdentifier') != BUNDLE_ID
                        or info.get('AGYLabReleaseVersion') != values['version']
                        or info.get('CFBundleShortVersionString') != values['core']
                        or info.get('AGYLabEdition') != current_edition):
                    raise RuntimeError('DMG application identity/version/edition does not match the release')
                if not (mount / 'Applications').is_symlink() or os.readlink(mount / 'Applications') != '/Applications':
                    raise RuntimeError('DMG has no Applications drop target')
                run('codesign', '--verify', '--deep', '--strict', app)
                for name in ['Contents/MacOS/AGYLabLauncher',
                             'Contents/Resources/Electron.app/Contents/MacOS/Electron',
                             'Contents/Resources/bin/language_server']:
                    run('lipo', app / name, '-verify_arch', 'arm64')
                # Finder replaces the .app as a unit; only touch the verifier's copy.
                if installed.exists():
                    shutil.rmtree(installed)
                run('ditto', app, installed)
            run('codesign', '--verify', '--deep', '--strict', installed)
            verify_payload(installed, current_edition)
            preserved()

        def startup(installed, current_edition, step, enabled=True):
            with (logs / f'{step}-startup.log').open('w') as output:
                process = subprocess.Popen([str(installed / 'Contents/MacOS/AGYLabLauncher')],
                                           stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
                known = set()
                try:
                    for _ in range(20):
                        known.update(descendants(process.pid, process_table()))
                        verify_startup([logs / f'{step}-startup.log'])
                        if process.poll() is not None:
                            raise RuntimeError(f'Lab exited during startup (exit={process.returncode})')
                        time.sleep(1)
                    if not subprocess.check_output(['pgrep', '-P', str(process.pid)], text=True).split():
                        raise RuntimeError('Launcher has no running Electron host')
                    verify_startup([logs / f'{step}-startup.log'])
                    verify_profile(profile, current_edition, enabled)
                    run('ps', '-axo', 'pid,ppid,command')
                finally:
                    stop_tree(process, known)
            preserved()
            checks.append(step)

        with tempfile.TemporaryDirectory(prefix='agy-dmg-check-') as temporary:
            root = Path(temporary)
            installed = root / 'Installed' / f'{DISPLAY_NAME}.app'
            installed.parent.mkdir()
            install(package, edition, root, installed)
            startup(installed, edition, 'install')
            install(package, edition, root, installed)
            startup(installed, edition, 'reinstall')
            if alternate:
                install(alternate, 'enhanced', root, installed)
                startup(installed, 'enhanced', 'switch-to-enhanced')
                install(alternate, 'enhanced', root, installed)
                startup(installed, 'enhanced', 'enhanced-reinstall')
                config_file = profile / 'gemini/config/config.json'
                config = json.loads(config_file.read_text())
                config['sidecars']['agy-context-speed/monitor']['enabled'] = False
                config_file.write_text(json.dumps(config) + '\n')
                plugin = profile / 'gemini/config/plugins/agy-context-speed'
                (plugin / 'user-added.sentinel').write_text('Retain user plugin changes across editions\n')
                for path in [config_file, *(path for path in plugin.rglob('*') if path.is_file())]:
                    sentinels[path] = sha256_file(path)
                startup(installed, 'enhanced', 'enhanced-disabled', enabled=False)
                install(package, 'basic', root, installed)
                startup(installed, 'basic', 'switch-back-to-basic')
            shutil.rmtree(installed)
            preserved()
            checks.append('remove-preserves-user-data')
    (logs / 'summary.json').write_text(json.dumps({'checks': checks, 'edition': edition,
        'edition_round_trip': bool(alternate), 'real_login_tested': False}, indent=2) + '\n')
    print('macOS DMGs, signatures, startup, replacement and user-data preservation verified')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--logs", type=Path, required=True)
    parser.add_argument("--edition", choices=("basic", "enhanced"), default="basic")
    parser.add_argument('--alternate-package', type=Path)
    args = parser.parse_args()
    verify(args.package, args.version, args.logs, args.edition, args.alternate_package)


if __name__ == "__main__":
    main()
