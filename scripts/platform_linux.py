#!/usr/bin/env python3
"""Build a verified Linux x86_64 Lab directory with an unmodified Electron host."""
import argparse
import hashlib
import json
import platform
import shutil
import tempfile
from pathlib import Path

from bundle_base import (PROJECT_ROOT, DISPLAY_NAME, DEFAULT_CHECKSUMS, find_asar,
                         extract_zip_safely, verified_electron_archive, sha256_file, install_lab, run,
                         bundle_chinese, bundle_context_speed, update_file, replace_once, assert_ui_exclusive,
                         bundle_powertools, patch_preload_powertools, write_build_info,
                         ANTIGRAVITY_2380_ASAR_SHA256, ANTIGRAVITY_2390_ASAR_SHA256, ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
                         ANTIGRAVITY_UNPACKED_TREE_SHA256, tree_sha256 as normalized_tree_sha256)
from bundle_source_check import source_asar_hash_hint, source_component_hash_hint
from bundle_linux import VERSIONS, ELF64Image
from bundle_linux_server import LINUX_X64_SERVER_SHA256, write_linux_server_metadata, patch_linux_server
from bundle_login import patch_login
from bundle_context import patch_context_cap
from renderer_patch import patch_renderer

DEFAULT_ARCHIVE = PROJECT_ROOT / 'build/source/electron-v44.9.1-linux-x64.zip'
DEFAULT_OUTPUT = PROJECT_ROOT / 'dist' / DISPLAY_NAME
DEFAULT_SOURCE = PROJECT_ROOT / 'build/source/Antigravity-x64'
EXPECTED_ELECTRON_VERSION = '44.9.1'
LINUX_APP_SHA256 = {
    **{version: entry['files']['app.asar'] for version, entry in VERSIONS.items()},
    '2.38.0': ANTIGRAVITY_2380_ASAR_SHA256,
    '2.39.0': ANTIGRAVITY_2390_ASAR_SHA256,
}
LINUX_UNPACKED_TREE_SHA256 = {
    **{version: entry['unpacked_sha256'] for version, entry in VERSIONS.items()},
    '2.38.0': ANTIGRAVITY_UNPACKED_TREE_SHA256,
    '2.39.0': ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
}


def discover_source():
    executable = shutil.which('antigravity')
    if executable:
        source = Path(executable).resolve().parent
        if (source / 'resources/app.asar').is_file() and (source / 'resources/bin/language_server').is_file():
            return source
    raise RuntimeError('Cannot find Antigravity App on PATH; specify --source with an extracted official App directory')


def tree_sha256(root):
    if not root.is_dir() or root.is_symlink():
        raise RuntimeError(f'Missing or linked input directory: {root}')
    digest = hashlib.sha256()
    for path in sorted(root.rglob('*')):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise RuntimeError(f'Unsupported input file type: {path}')
        if path.is_file():
            digest.update(path.relative_to(root).as_posix().encode() + b'\0')
            digest.update(bytes.fromhex(sha256_file(path)))
    return digest.hexdigest()


def identify_source_version(source):
    resources = source / 'resources'
    if resources.is_symlink() or (resources / 'app.asar').is_symlink():
        raise RuntimeError('Linked source resources are unsupported')
    digest = sha256_file(resources / 'app.asar')
    supported = {**LINUX_APP_SHA256, **{v: entry['files']['app.asar'] for v, entry in VERSIONS.items()}}
    versions = [v for v, expected in supported.items() if expected == digest]
    if len(versions) != 1:
        raise RuntimeError('app.asar does not match a supported official Linux x64 SHA-256\n'
                           + source_asar_hash_hint(resources / 'app.asar', supported, digest))
    return versions[0]


def identify_verified_source(source):
    version = identify_source_version(source)
    resources = source / 'resources'
    entry = VERSIONS.get(version, {
        'files': {'app.asar': LINUX_APP_SHA256.get(version),
                  'bin/language_server': LINUX_X64_SERVER_SHA256.get(version)},
        'unpacked_sha256': LINUX_UNPACKED_TREE_SHA256.get(version),
    })
    for name, expected in entry['files'].items():
        path = resources / name
        if path.is_symlink() or not path.is_file() or sha256_file(path) != expected:
            raise RuntimeError(f'Official input SHA-256 mismatch: {name}\n' + source_component_hash_hint())
    bin_dir = resources / 'bin'
    if bin_dir.is_symlink() or sorted(p.name for p in bin_dir.iterdir()) != ['language_server']:
        raise RuntimeError('Unexpected files in resources/bin')
    unpacked = resources / 'app.asar.unpacked'
    unpacked_digest = tree_sha256(unpacked)  # Also rejects linked or unsupported entries.
    if version not in VERSIONS:
        unpacked_digest = normalized_tree_sha256(unpacked)
    if unpacked_digest != entry['unpacked_sha256']:
        raise RuntimeError('app.asar.unpacked SHA-256 tree mismatch\n' + source_component_hash_hint())
    with (resources / 'bin/language_server').open('rb') as f:
        ELF64Image(f)
    return version


CUSTOM_WINDOW_CONTROLS_PATTERNS = (
    '    const customWindowControls = (0, customWindowControls_1.isCustomWindowControlsEnabled)() && !isSshWindow;',
    '    const customWindowControls = !isSshWindow && isCustomWindowControlsEnabled(storageManager);',
)


def patch_linux_runtime(app_root):
    def tray(source):
        return replace_once(source, '    tray = new electron_1.Tray(icon);',
            '    try { tray = new electron_1.Tray(icon); }\n    catch (error) { console.warn("[agy-lab] Tray unavailable:", error.message); return; }', 'tray creation')
    update_file(app_root / 'dist/tray.js', tray)
    def window(source):
        source = replace_once(source, "        titleBarStyle: 'hidden',",
                              "        titleBarStyle: 'default',", 'Linux native title bar')
        matches = [pattern for pattern in CUSTOM_WINDOW_CONTROLS_PATTERNS if pattern in source]
        if len(matches) != 1:
            raise RuntimeError(f'Unsupported runtime: expected one Linux window controls, found {len(matches)}')
        source = replace_once(source, matches[0],
            '    const customWindowControls = false; // Linux uses the native title bar and application menu.',
            'Linux window controls')
        return replace_once(source, '    let win;\n',
                            '    windowOptions.titleBarOverlay = false;\n    let win;\n',
                            'Linux title bar overlay')
    update_file(app_root / 'dist/utils.js', window)



def build(source, archive, checksums, output, zh_project=None, context_speed_project=None, edition='basic', *,
          ssh=True, powertools_project=None):
    assert_ui_exclusive(zh_project is not None, powertools_project is not None)
    if edition not in ('basic', 'enhanced'):
        raise ValueError('edition must be basic or enhanced')
    if edition == 'enhanced' and (context_speed_project is None or (zh_project is None and powertools_project is None)):
        raise ValueError('enhanced Linux builds require context-speed and either Chinese UI or Powertools sources')
    if platform.machine().lower() not in ('x86_64', 'amd64'):
        raise RuntimeError('Linux builds currently require x86_64')
    source = (source or discover_source()).resolve(strict=True)
    output = output.absolute()
    dist = (PROJECT_ROOT / 'dist').resolve()
    if not output.resolve().is_relative_to(dist) or output.resolve() == dist or output.exists() or output.is_symlink():
        raise RuntimeError('Output must be a new directory below dist/')
    archive = archive.resolve(strict=True)
    checksums = checksums.resolve(strict=True)
    if powertools_project is not None:
        powertools_project = powertools_project.resolve(strict=True)
    if output.resolve().is_relative_to(source):
        raise RuntimeError('Output must be outside the original Antigravity directory')
    version = identify_verified_source(source)
    ssh_enabled = ssh and version in LINUX_X64_SERVER_SHA256
    verified_electron_archive(archive, checksums)
    asar = find_asar()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.agy-linux-build-', dir=output.parent) as tmp:
        scratch = Path(tmp); staged = scratch / 'staged'; app_root = scratch / 'app'
        extract_zip_safely(archive, staged, preserve_unix_modes=True)
        if (staged / 'version').read_text().strip().lstrip('v') != '44.9.1':
            raise RuntimeError('Expected Electron 44.9.1')
        with (staged / 'electron').open('rb') as f:
            ELF64Image(f)
        (staged / 'electron').rename(staged / 'agy-lab-bin')
        (staged / 'agy-lab-bin').chmod(0o755)
        resources = staged / 'resources'
        (resources / 'default_app.asar').unlink(missing_ok=True)
        run(*asar, 'extract', source / 'resources/app.asar', app_root)
        package_file = app_root / 'package.json'
        package = json.loads(package_file.read_text())
        if package.get('version') != version or package.get('main') != 'dist/main.js':
            raise RuntimeError('Verified source package metadata mismatch')
        package['name'] = 'agy-lab'; package['productName'] = 'AGY Lab'
        package_file.write_text(json.dumps(package, indent=2) + '\n')
        install_lab(app_root, PROJECT_ROOT / 'lab', chinese=zh_project is not None,
                    context_speed=context_speed_project is not None, linux_desktop=True, ssh=ssh_enabled)
        patch_linux_runtime(app_root)
        (resources / 'bin').mkdir(exist_ok=True)
        server = resources / 'bin/language_server'
        shutil.copy2(source / 'resources/bin/language_server', server)
        server.chmod(0o755)
        if version in VERSIONS:
            patch_login(server, platform='linux', arch='x64', version=version)
            patch_context_cap(server, platform='linux', arch='x64', version=version)
        else:
            patch_linux_server(server, version)
        renderer = patch_renderer(server, powertools_scope_bridge=powertools_project is not None)
        if ssh_enabled:
            write_linux_server_metadata(server, app_root)
        if zh_project:
            bundle_chinese(zh_project.resolve(strict=True), renderer, scratch, app_root)
        if context_speed_project:
            bundle_context_speed(context_speed_project, app_root)
        if powertools_project is not None:
            bundle_powertools(powertools_project, renderer, scratch, app_root)
            patch_preload_powertools(app_root)
        write_build_info(
            app_root, antigravity_version=version, platform_name='linux', arch='x64',
            electron_version=EXPECTED_ELECTRON_VERSION, zh=zh_project is not None,
            powertools=powertools_project is not None, ssh=ssh_enabled, wsl=False,
            google_import=(app_root / 'dist/lab/google-oauth-client.json').is_file(),
        )
        shutil.copy2(app_root / 'icon.png', staged / 'icon.png')
        run(*asar, 'pack', app_root, resources / 'app.asar', '--unpack-dir', 'node_modules/chrome-devtools-mcp')
        shutil.copy2(PROJECT_ROOT / 'scripts/install_linux.py', staged / 'install.py')
        launcher = staged / 'agy-lab'
        launcher.write_text('#!/bin/sh\nset -eu\nAGY_LAB_DIR=$(dirname -- "$(readlink -f -- "$0")")\nexec "$AGY_LAB_DIR/agy-lab-bin" "$@"\n')
        launcher.chmod(0o755)
        (staged / '.agy-lab-build.json').write_text(json.dumps({
            'id': 'com.local.agy-lab', 'version': version, 'platform': 'linux', 'arch': 'x64', 'edition': edition,
        }) + '\n')
        staged.rename(output)
    print(f'Built {output}\nInstall: python3 "{output / "install.py"}"')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path)
    parser.add_argument('--electron-archive', type=Path, default=DEFAULT_ARCHIVE)
    parser.add_argument('--electron-checksums', type=Path, default=DEFAULT_CHECKSUMS)
    parser.add_argument('--output', type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument('--zh', type=Path)
    parser.add_argument('--powertools', type=Path, help='optional agy-powertools checkout (mutually exclusive with --zh)')
    parser.add_argument('--context-speed', type=Path)
    parser.add_argument('--edition', choices=('basic', 'enhanced'), default='basic')
    parser.add_argument('--no-ssh', dest='ssh', action='store_false', help='build without SSH remote hosts')
    args = parser.parse_args()
    try:
        build(args.source, args.electron_archive, args.electron_checksums, args.output, args.zh,
              args.context_speed, args.edition, ssh=args.ssh, powertools_project=args.powertools)
    except (ValueError, OSError, RuntimeError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
