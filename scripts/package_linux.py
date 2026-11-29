#!/usr/bin/env python3
"""Wrap an existing verified Linux directory in a system-wide amd64 DEB."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from release_common import package_filename, parse_version


ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = ROOT / 'packaging/linux'
APP_ID = 'com.local.agy-lab'
DEPENDENCIES = (
    'ca-certificates', 'libc6 (>= 2.35)', 'libgcc-s1', 'libstdc++6',
    'libgtk-3-0t64 | libgtk-3-0', 'libglib2.0-0t64 | libglib2.0-0',
    'libatk-bridge2.0-0t64 | libatk-bridge2.0-0', 'libatspi2.0-0t64 | libatspi2.0-0',
    'libasound2t64 | libasound2', 'libcups2t64 | libcups2',
    'libnss3', 'libnspr4', 'libgbm1', 'libdrm2', 'libsecret-1-0', 'libdbus-1-3',
    'libx11-6', 'libxcb1', 'libxcomposite1', 'libxdamage1', 'libxext6',
    'libxfixes3', 'libxkbcommon0', 'libxrandr2', 'libpango-1.0-0', 'libcairo2',
    'xdg-utils', 'desktop-file-utils',
)


def validate_app(app, edition='basic'):
    app = app.resolve(strict=True)
    if not app.is_dir():
        raise ValueError('Expected a built Linux app directory')
    metadata = json.loads((app / '.agy-lab-build.json').read_text())
    if (metadata.get('id'), metadata.get('platform'), metadata.get('arch')) != (APP_ID, 'linux', 'x64'):
        raise ValueError('Expected a verified Linux x64 Lab build')
    if metadata.get('edition', 'basic') != edition:
        raise ValueError(f'Expected a verified Linux {edition} Lab build')
    if (app / '.agy-lab-install.json').exists():
        raise ValueError('Package a clean build, not a user-managed installation')
    for name in ('agy-lab', 'agy-lab-bin', 'resources/bin/language_server', 'resources/app.asar', 'icon.png'):
        target = app / name
        if not target.is_file() or target.is_symlink():
            raise ValueError(f'Missing or linked app input: {name}')
    for name in ('agy-lab', 'agy-lab-bin', 'resources/bin/language_server'):
        if not (app / name).stat().st_mode & 0o111:
            raise ValueError(f'App input is not executable: {name}')
    for target in app.rglob('*'):
        if target.is_symlink():
            if os.path.isabs(os.readlink(target)) or not target.resolve(strict=True).is_relative_to(app):
                raise ValueError(f'App symlink escapes the package: {target.relative_to(app)}')
        elif not (target.is_dir() or target.is_file()):
            raise ValueError(f'Unsupported app input: {target.relative_to(app)}')
    return app


def desktop_entry():
    return (
        '[Desktop Entry]\nType=Application\nName=Antigravity Lab\n'
        'Exec=/opt/agy-lab/agy-lab %u\nIcon=com.local.agy-lab\n'
        'Terminal=false\nStartupWMClass=agy-lab\nCategories=Development;\n'
        'MimeType=x-scheme-handler/agy-lab;\nX-AGY-Lab-Owner=com.local.agy-lab\n'
        'Actions=Connections;\n\n[Desktop Action Connections]\nName=账号与模型连接…\n'
        'Exec=/opt/agy-lab/agy-lab --agy-lab-open-connections\n'
    )


def package_linux(app: Path, version: str, output: Path, edition='basic') -> Path:
    if edition not in ('basic', 'enhanced'):
        raise ValueError('edition must be basic or enhanced')
    parsed = parse_version(version)
    app = validate_app(app, edition)
    output = output.resolve()
    if output == app or output.is_relative_to(app):
        raise ValueError('Package output must be outside the app directory')
    output.mkdir(parents=True, exist_ok=True)
    artifact = output / package_filename('linux', parsed['version'], edition)
    if artifact.exists() or artifact.is_symlink():
        raise FileExistsError(f'Refusing to overwrite {artifact}')
    if not shutil.which('dpkg-deb'):
        raise RuntimeError('dpkg-deb is required to create Linux packages')
    with tempfile.TemporaryDirectory(prefix='.agy-deb-', dir=output) as temporary:
        stage = Path(temporary) / 'root'
        payload = stage / 'opt/agy-lab'
        payload.parent.mkdir(parents=True)
        excluded = {'install.py', '.agy-lab-install.json', 'agy-lab.apparmor'}
        shutil.copytree(app, payload, symlinks=True,
                        ignore=lambda directory, names: excluded.intersection(names) if Path(directory) == app else ())
        (stage / 'usr/bin').mkdir(parents=True)
        (stage / 'usr/bin/agy-lab').symlink_to('/opt/agy-lab/agy-lab')
        desktop = stage / f'usr/share/applications/{APP_ID}.desktop'
        desktop.parent.mkdir(parents=True)
        desktop.write_text(desktop_entry())
        icons = stage / 'usr/share/pixmaps'
        icons.mkdir(parents=True)
        (icons / f'{APP_ID}.png').symlink_to('/opt/agy-lab/icon.png')
        profile = stage / 'usr/share/agy-lab/apparmor/com.local.agy-lab.deb'
        profile.parent.mkdir(parents=True)
        shutil.copyfile(TEMPLATES / 'apparmor.profile', profile)
        documentation = stage / 'usr/share/doc/agy-lab'
        documentation.mkdir(parents=True)
        shutil.copyfile(ROOT / 'LICENSE', documentation / 'copyright')
        controls = stage / 'DEBIAN'
        controls.mkdir()
        size = sum(path.stat().st_size for path in stage.rglob('*') if path.is_file() and not path.is_symlink())
        (controls / 'control').write_text(
            'Package: agy-lab\n'
            f'Version: {parsed["debian"]}\n'
            'Section: devel\nPriority: optional\nArchitecture: amd64\n'
            'Maintainer: AGY Lab contributors\n'
            f'Installed-Size: {(size + 1023) // 1024}\n'
            f'Depends: {", ".join(DEPENDENCIES)}\n'
            'Recommends: gnome-keyring | kwalletmanager, dbus-user-session, apparmor, '
            'python3, python3-gi, gir1.2-secret-1\n'
            'Homepage: https://github.com/gloryhry/agy-orchestrator-codex\n'
            'Description: Antigravity Lab with isolated accounts and model connections\n'
            ' System-wide Linux build with Chromium sandboxing and an isolated user profile.\n'
        )
        for name in ('postinst', 'prerm', 'postrm'):
            shutil.copyfile(TEMPLATES / name, controls / name)
            (controls / name).chmod(0o755)
        for target in [stage, *stage.rglob('*')]:
            if not target.is_symlink():
                target.chmod(0o755 if target.is_dir() or target.stat().st_mode & 0o111 else 0o644)
        candidate = Path(temporary) / artifact.name
        subprocess.run(['dpkg-deb', '--build', '--root-owner-group', '--uniform-compression',
                        '-Zxz', '-z6', str(stage), str(candidate)], check=True,
                       env={**os.environ, 'DPKG_DEB_THREADS_MAX': '2'})
        candidate.rename(artifact)
    return artifact


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', required=True, type=Path)
    parser.add_argument('--version', required=True)
    parser.add_argument('--output', type=Path, default=ROOT / 'dist/release')
    parser.add_argument('--edition', choices=('basic', 'enhanced'), default='basic')
    args = parser.parse_args()
    try:
        print(package_linux(args.app, args.version, args.output, args.edition))
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
