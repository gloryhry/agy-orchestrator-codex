#!/usr/bin/env python3
"""Install or uninstall a locally built AGY Lab for the current user (Python 3.10+)."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile

APP_ID = 'com.local.agy-lab'
DESKTOP = APP_ID + '.desktop'
STATE = '.agy-lab-install.json'
DESKTOP_ACTIONS = (
    ('Connections', '账号与模型连接…', '--agy-lab-open-connections'),
    ('CloudInventory', '显示云端请求清单', '--agy-lab-show-cloud-inventory'),
    ('ExportErrors', '导出错误信息…', '--agy-lab-export-errors'),
    ('CheckForUpdates', '检查更新…', '--agy-lab-check-for-updates'),
)


def xdg_path(name, default):
    value = os.environ.get(name)
    return Path(value) if value and Path(value).is_absolute() else default


def digest(path):
    if path.is_symlink():
        return 'link:' + os.readlink(path)
    return hashlib.sha256(path.read_bytes()).hexdigest()


def inventory(root):
    return {str(p.relative_to(root)): digest(p) for p in sorted(root.rglob('*'))
            if (p.is_file() or p.is_symlink()) and p != root / STATE}


def desktop_quote(value):
    # Desktop Entry Exec quoting has two layers: key-file escapes, then Exec escapes.
    value = str(value).replace('%', '%%')
    for char in ['\\', '"', '`', '$']:
        value = value.replace(char, '\\' + char)
    return '"' + value.replace('\\', '\\\\') + '"'


def desktop_actions(command):
    names = ''.join(f'{action};' for action, _, _ in DESKTOP_ACTIONS)
    shortcuts = '\n'.join(
        f'[Desktop Action {action}]\nName={label}\nExec={command} {flag}\n'
        for action, label, flag in DESKTOP_ACTIONS)
    return f'Actions={names}\n\n{shortcuts}'


def desktop_entry(destination):
    # GLib checks the first Exec token before expanding %%: env keeps paths with
    # percent signs in an argument, where field-code expansion works correctly.
    icon = str(destination / 'icon.png').replace('\\', '\\\\')
    command = f'/usr/bin/env {desktop_quote(destination / "agy-lab")}'
    return ('[Desktop Entry]\nType=Application\nName=Antigravity Lab\n'
            f'Exec={command} %u\nIcon={icon}\n'
            f'Terminal=false\nStartupWMClass=agy-lab\nCategories=Development;\n'
            f'MimeType=x-scheme-handler/agy-lab;\nX-AGY-Lab-Owner={APP_ID}\n'
            + desktop_actions(command))


def apparmor_profile(destination):
    executable = str(destination / 'agy-lab-bin')
    for char in ['\\', '"', '*', '?', '[', ']', '{', '}', '^']:
        executable = executable.replace(char, '\\' + char)
    return (f'abi <abi/4.0>,\ninclude <tunables/global>\n'
            f'profile {APP_ID} "{executable}" flags=(unconfined) {{\n  userns,\n}}\n')


def mime_query():
    result = subprocess.run(['xdg-mime', 'query', 'default', 'x-scheme-handler/agy-lab'],
                            capture_output=True, text=True, check=True)
    return result.stdout.strip()


def check_owned(destination):
    if destination.is_symlink() or not (destination / STATE).is_file():
        raise RuntimeError(f'Refusing to change an unowned installation: {destination}')
    state = json.loads((destination / STATE).read_text())
    if state.get('id') != APP_ID or state.get('destination') != str(destination):
        raise RuntimeError('Installation ownership mismatch')
    if inventory(destination) != state['files']:
        raise RuntimeError('Installation contains changed or additional files; preserve them before reinstalling/uninstalling')
    for name, expected in state['external'].items():
        path = Path(name)
        if (path.exists() or path.is_symlink()) and digest(path) != expected:
            raise RuntimeError(f'Installed entry was replaced by another owner: {path}')
    return state


def install(source, destination, data_home, bin_home, register=True):
    source = source.resolve(strict=True)
    if destination.is_symlink():
        raise RuntimeError('Installation destination cannot be a symbolic link')
    destination = destination.resolve()
    data_home = data_home.resolve(); bin_home = bin_home.resolve()
    for path in [source, destination, data_home, bin_home]:
        if any(c in str(path) for c in '\r\n\t'):
            raise RuntimeError('Installation paths cannot contain control characters')
    if destination == source or source.is_relative_to(destination) or destination.is_relative_to(source):
        raise RuntimeError('Installation and source directories must be separate')
    build = json.loads((source / '.agy-lab-build.json').read_text())
    if build.get('id') != APP_ID or build.get('platform') != 'linux' or build.get('arch') != 'x64':
        raise RuntimeError('Expected a built Linux x86_64 Lab directory')
    if register and not shutil.which('xdg-mime'):
        raise RuntimeError('xdg-mime is required; install xdg-utils')
    desktop = data_home / 'applications' / DESKTOP; command = bin_home / 'agy-lab'
    old = check_owned(destination) if destination.exists() or destination.is_symlink() else None
    for p in [desktop, command]:
        if (p.exists() or p.is_symlink()) and (not old or str(p) not in old['external']):
            raise RuntimeError(f'Refusing to overwrite an unowned file: {p}')
    previous = old['previous_handler'] if old else (mime_query() if register else '')
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.agy-install-', dir=destination.parent) as temp:
        staged = Path(temp) / 'app'
        shutil.copytree(source, staged, symlinks=True, ignore=shutil.ignore_patterns(STATE))
        (staged / 'agy-lab.apparmor').write_text(apparmor_profile(destination))
        state = {'id': APP_ID, 'destination': str(destination), 'previous_handler': previous,
                 'files': inventory(staged), 'external': {}}
        # Validate/copy everything before replacing the old installation.
        if old:
            destination.rename(Path(temp) / 'previous')
        staged.rename(destination)
    desktop.parent.mkdir(parents=True, exist_ok=True); bin_home.mkdir(parents=True, exist_ok=True)
    desktop.write_text(desktop_entry(destination)); desktop.chmod(0o644)
    if command.is_symlink() or command.exists():
        command.unlink()
    command.symlink_to(destination / 'agy-lab')
    state['external'] = {str(p): digest(p) for p in [desktop, command]}
    (destination / STATE).write_text(json.dumps(state, indent=2) + '\n')
    if register:
        subprocess.run(['xdg-mime', 'default', DESKTOP, 'x-scheme-handler/agy-lab'], check=True)
        if mime_query() != DESKTOP:
            raise RuntimeError('Files installed, but URL handler registration failed; rerun install.py in a desktop session')
    if shutil.which('update-desktop-database'):
        subprocess.run(['update-desktop-database', str(desktop.parent)], check=True)
    print(f'Installed {destination}\nLaunch: {command}')
    profile = shlex.quote(str(destination / 'agy-lab.apparmor'))
    print('If AppArmor blocks the Chromium sandbox, review the generated profile and run:\n'
          f'  sudo install -m 644 {profile} /etc/apparmor.d/{APP_ID}\n'
          f'  sudo apparmor_parser -r /etc/apparmor.d/{APP_ID}')


def uninstall(destination, register=True):
    if destination.is_symlink():
        raise RuntimeError('Installation destination cannot be a symbolic link')
    destination = destination.resolve(); state = check_owned(destination)
    if register and mime_query() == DESKTOP:
        if state['previous_handler'] and state['previous_handler'] != DESKTOP:
            subprocess.run(['xdg-mime', 'default', state['previous_handler'], 'x-scheme-handler/agy-lab'], check=True)
        else:
            # Remove only our scheme assignment from user MIME files, preserving others.
            config = xdg_path('XDG_CONFIG_HOME', Path.home() / '.config')
            data = xdg_path('XDG_DATA_HOME', Path.home() / '.local/share')
            for parent in [config, data / 'applications']:
                for path in parent.glob('*mimeapps.list'):
                    lines = path.read_text().splitlines(keepends=True)
                    updated = []
                    for line in lines:
                        if line.startswith('x-scheme-handler/agy-lab='):
                            handlers = [x for x in line.split('=', 1)[1].strip().split(';') if x and x != DESKTOP]
                            if handlers:
                                updated.append('x-scheme-handler/agy-lab=' + ';'.join(handlers) + ';\n')
                        else:
                            updated.append(line)
                    path.write_text(''.join(updated))
    for name in state['external']:
        path = Path(name)
        if path.exists() or path.is_symlink():
            path.unlink()
    if shutil.which('update-desktop-database'):
        for name in state['external']:
            if Path(name).name == DESKTOP:
                subprocess.run(['update-desktop-database', str(Path(name).parent)], check=True)
    shutil.rmtree(destination)
    print('Uninstalled Lab. User configuration and credentials were preserved.')
    print(f'If installed, remove the Lab AppArmor profile:\n  sudo apparmor_parser -R /etc/apparmor.d/{APP_ID}\n  sudo rm /etc/apparmor.d/{APP_ID}')


def main():
    data = xdg_path('XDG_DATA_HOME', Path.home() / '.local/share')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prefix', type=Path, default=data / 'agy-lab')
    parser.add_argument('--uninstall', action='store_true')
    args = parser.parse_args()
    try:
        if os.geteuid() == 0:
            raise RuntimeError('Run this installer as your desktop user, not root')
        if args.uninstall:
            uninstall(args.prefix)
        else:
            install(Path(__file__).resolve().parent, args.prefix, data, Path.home() / '.local/bin')
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
