#!/usr/bin/env python3
"""Prepare fixed, verified upstream inputs on each native release runner."""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path, PurePosixPath
import platform
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
import zipfile

from bundle_base import OFFICIAL_REQUIREMENT, sha256_file, verified_electron_archive
from bundle_context import MACOS_CAP_OFFSETS, WINDOWS_X64_CAP_PATCHES
from bundle_linux_server import LINUX_X64_CAP_PATCHES, LINUX_X64_LAYOUTS, LINUX_X64_SERVER_SHA256
from bundle_login import MACOS_LAYOUTS, WINDOWS_X64_LAYOUTS
from platform_linux import LINUX_APP_SHA256
from platform_windows import WINDOWS_INPUT_SHA256
from platform_linux import identify_verified_source as identify_linux_source
from platform_windows import identify_verified_source as identify_windows_source, validate_installer


MANIFEST_PATH = Path(__file__).with_name('release-inputs.json')
ADDON_PATCH = Path(__file__).parents[1] / 'plugins' / 'agy-context-speed.lab.patch'


def supported_antigravity_versions():
    """Versions with source verification and every patch required by all release targets."""
    registries = (
        LINUX_APP_SHA256, LINUX_X64_SERVER_SHA256, LINUX_X64_LAYOUTS, LINUX_X64_CAP_PATCHES,
        WINDOWS_INPUT_SHA256, WINDOWS_X64_LAYOUTS, WINDOWS_X64_CAP_PATCHES,
        MACOS_LAYOUTS, MACOS_CAP_OFFSETS,
    )
    return set.intersection(*(set(registry) for registry in registries))


def latest_supported_antigravity_version():
    versions = supported_antigravity_versions()
    if not versions:
        raise RuntimeError('No Antigravity version is supported by every native release target')
    return max(versions, key=lambda value: tuple(map(int, value.split('.'))))


def load_manifest():
    manifest = json.loads(MANIFEST_PATH.read_text(encoding='utf-8'))
    latest = latest_supported_antigravity_version()
    if manifest.get('antigravity_version') != latest:
        raise RuntimeError(
            f"Release inputs must use latest supported Antigravity {latest}; "
            f"found {manifest.get('antigravity_version')!r}. Update and verify the official inputs "
            "in scripts/release-inputs.json before building or publishing."
        )
    return manifest


def download_verified(url, destination, expected_sha256=None, verify=None):
    """Validate before atomic publication, including every cache hit."""
    if expected_sha256 is None and verify is None:
        raise ValueError('A pinned digest or signature verification is required')
    if urlsplit(url).scheme != 'https':
        raise ValueError('Release inputs must be downloaded over HTTPS')
    destination = Path(destination)
    if destination.is_symlink():
        raise RuntimeError(f'Refusing linked cached input: {destination}')

    def validate(path):
        if expected_sha256 is not None:
            actual = sha256_file(path)
            if actual != expected_sha256:
                raise RuntimeError(f'SHA-256 mismatch for {destination.name}: expected {expected_sha256}, found {actual}')
        if verify is not None:
            verify(path)

    if destination.exists():
        if not destination.is_file():
            raise RuntimeError(f'Cached input is not a file: {destination}')
        validate(destination)
        return destination
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(prefix=f'.{destination.stem}-', suffix=destination.suffix,
                                        dir=destination.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            request = Request(url, headers={'User-Agent': 'agy-lab-release-inputs/1'})
            with urlopen(request, timeout=90) as response:
                shutil.copyfileobj(response, stream, length=1024 * 1024)
        validate(temporary)
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)
    return destination


def _safe_parts(name, windows=False):
    raw = name.rstrip('/')
    parts = raw.split('/')
    if (not raw or PurePosixPath(raw).is_absolute() or '\\' in raw
            or any(part in ('', '.', '..') for part in parts)):
        raise RuntimeError(f'Unsafe archive path: {name!r}')
    if windows:
        reserved = {'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(1, 10)),
                    *(f'LPT{i}' for i in range(1, 10))}
        if any(':' in part or part.endswith(('.', ' ')) or part.split('.')[0].upper() in reserved
               for part in parts):
            raise RuntimeError(f'Unsafe Windows archive path: {name!r}')
    return parts


def _empty_directory(destination):
    destination = Path(destination)
    if destination.is_symlink() or (destination.exists() and
                                   (not destination.is_dir() or any(destination.iterdir()))):
        raise RuntimeError(f'Extraction needs a new or empty directory: {destination}')
    destination.mkdir(parents=True, exist_ok=True)
    return destination


def extract_tar_safely(archive, destination):
    """The fixed official Linux archives contain only directories and files."""
    destination = _empty_directory(destination)
    with tarfile.open(archive, 'r:*') as stream:
        entries = []
        seen = set()
        for member in stream.getmembers():
            parts = _safe_parts(member.name)
            key = '/'.join(parts)
            if key in seen or not (member.isdir() or member.isfile()):
                raise RuntimeError(f'Unsafe tar entry: {member.name!r}')
            seen.add(key)
            entries.append((member, destination.joinpath(*parts)))
        for member, target in entries:
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with stream.extractfile(member) as source, target.open('wb') as output:
                    shutil.copyfileobj(source, output)
                target.chmod(member.mode & 0o777)
    return destination


def extract_zip_safely(archive, destination):
    """Extract the portable Windows tool without links or Windows path aliases."""
    destination = _empty_directory(destination)
    with zipfile.ZipFile(archive) as stream:
        entries = []
        seen = set()
        for member in stream.infolist():
            parts = _safe_parts(member.filename, windows=True)
            key = '/'.join(parts).casefold()
            kind = stat.S_IFMT(member.external_attr >> 16)
            if key in seen or kind not in (0, stat.S_IFREG, stat.S_IFDIR):
                raise RuntimeError(f'Unsafe ZIP entry: {member.filename!r}')
            seen.add(key)
            entries.append((member, destination.joinpath(*parts)))
        for member, target in entries:
            if member.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with stream.open(member) as source, target.open('wb') as output:
                    shutil.copyfileobj(source, output)
    return destination


def validate_electron_checksums(path, manifest):
    rows = [line.split() for line in Path(path).read_text(encoding='utf-8').splitlines()]
    for item in manifest['platforms'].values():
        digests = [row[0].lower() for row in rows if len(row) == 2 and
                   row[1].lstrip('*') == item['electron_filename']]
        if digests != [item['electron_sha256']]:
            raise RuntimeError(f"Electron checksum manifest does not match pinned {item['electron_filename']}")


def _require_version(actual, expected):
    if actual != expected:
        raise RuntimeError(f'Official source version {actual!r} does not match requested {expected}')


def prepare_linux_source(archive, destination, version):
    destination = extract_tar_safely(archive, destination)
    candidates = [path for path in [destination, *destination.iterdir()]
                  if path.is_dir() and (path / 'resources/app.asar').is_file()]
    if len(candidates) != 1:
        raise RuntimeError('Expected exactly one official Antigravity Linux application directory')
    source = candidates[0]
    _require_version(identify_linux_source(source), version)
    return source


def prepare_windows_source(installer, destination, version):
    # Check the signed original before executing any of its code.
    validate_installer(installer, version)
    destination = Path(destination)
    if destination.exists() or destination.is_symlink():
        raise RuntimeError(f'Original installation destination already exists: {destination}')
    destination.parent.mkdir(parents=True, exist_ok=True)
    # NSIS requires /D= to be the final, unquoted remainder of the command line.
    command = subprocess.list2cmdline([str(installer), '/S']) + ' /D=' + str(destination)
    subprocess.run(command, check=True, timeout=600)
    if not (destination / 'Antigravity.exe').is_file():
        raise RuntimeError('The official installer did not create Antigravity.exe')
    _require_version(identify_windows_source(destination), version)
    return destination


@contextmanager
def _mounted_macos_app(image, version):
    with tempfile.TemporaryDirectory(prefix='agy-original-dmg-') as temporary:
        mount = Path(temporary) / 'mount'
        mount.mkdir()
        subprocess.run(['hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', str(mount),
                        str(image)], check=True, capture_output=True, text=True, timeout=180)
        try:
            apps = [path for path in mount.iterdir() if path.is_dir() and path.suffix == '.app']
            if len(apps) != 1:
                raise RuntimeError('Expected exactly one official application in the Antigravity DMG')
            app = apps[0]
            subprocess.run(['codesign', '--verify', '--deep', '--strict', '-R', OFFICIAL_REQUIREMENT,
                            str(app)], check=True, capture_output=True, text=True, timeout=180)
            subprocess.run(['codesign', '--verify', '--strict', str(app / 'Contents/Resources/bin/language_server')],
                           check=True, capture_output=True, text=True, timeout=90)
            with (app / 'Contents/Info.plist').open('rb') as stream:
                _require_version(plistlib.load(stream).get('CFBundleShortVersionString'), version)
            yield app
        finally:
            subprocess.run(['hdiutil', 'detach', str(mount)], check=True,
                           capture_output=True, text=True, timeout=90)


def validate_macos_image(image, version):
    with _mounted_macos_app(image, version):
        pass


def prepare_macos_source(image, destination, version):
    if Path(destination).exists() or Path(destination).is_symlink():
        raise RuntimeError(f'Original application destination already exists: {destination}')
    with _mounted_macos_app(image, version) as app:
        subprocess.run(['ditto', str(app), str(destination)], check=True, timeout=180)
    return Path(destination)


def _require_native_host(platform_key):
    expected = {'windows': 'win32', 'linux': 'linux', 'macos': 'darwin'}
    if platform_key not in expected:
        raise ValueError(f'Unsupported release platform: {platform_key}')
    if sys.platform != expected[platform_key]:
        labels = {'windows': 'Windows', 'linux': 'Linux', 'macos': 'macOS'}
        raise RuntimeError(f'{labels[platform_key]} release inputs require their native runner')
    architecture = platform.machine().lower()
    supported = ('arm64', 'aarch64') if platform_key == 'macos' else ('x86_64', 'amd64')
    if architecture not in supported:
        raise RuntimeError(f'Unsupported {platform_key} release host architecture: {architecture}')


def prepare_inputs(platform_key, directory):
    _require_native_host(platform_key)
    manifest = load_manifest()
    version = manifest['antigravity_version']
    item = manifest['platforms'][platform_key]
    directory = Path(directory).resolve()
    downloads = directory / 'downloads'
    downloads.mkdir(parents=True, exist_ok=True)
    checksums = download_verified(manifest['electron_checksums_url'],
        downloads / f"electron-{manifest['electron_version']}-SHASUMS256.txt",
        verify=lambda path: validate_electron_checksums(path, manifest))
    electron_url = (f"https://github.com/electron/electron/releases/download/v{manifest['electron_version']}/"
                    + item['electron_filename'])
    electron = download_verified(electron_url, downloads / item['electron_filename'], item['electron_sha256'])
    verified_electron_archive(electron, checksums)
    verify = None
    if platform_key == 'windows':
        verify = lambda path: validate_installer(path, version)
    elif platform_key == 'macos':
        verify = lambda path: validate_macos_image(path, version)
    original = download_verified(item['source_url'], downloads / item['source_filename'],
                                 item.get('source_sha256'), verify)
    scratch = Path(tempfile.mkdtemp(prefix=f'{platform_key}-source-', dir=directory))
    try:
        extra = {}
        if platform_key == 'linux':
            source = prepare_linux_source(original, scratch / 'unpacked', version)
        elif platform_key == 'windows':
            source = prepare_windows_source(original, scratch / 'antigravity', version)
            nsis = manifest['nsis']
            archive = download_verified(nsis['url'], downloads / nsis['filename'], nsis['sha256'])
            extract_zip_safely(archive, scratch / 'nsis')
            makensis = scratch / 'nsis' / f"nsis-{nsis['version']}" / 'makensis.exe'
            result = subprocess.run([str(makensis), '/VERSION'], check=True, capture_output=True,
                                    text=True, timeout=30)
            if (result.stdout + result.stderr).strip() not in (nsis['version'], 'v' + nsis['version']):
                raise RuntimeError('Unexpected portable NSIS compiler version')
            extra = {'installer': str(original), 'makensis': str(makensis)}
        else:
            source = prepare_macos_source(original, scratch / 'Antigravity.app', version)
        return {'source': str(source), 'electron_archive': str(electron), 'checksums': str(checksums), **extra}
    except BaseException:
        shutil.rmtree(scratch)
        raise


ADDON_KEYS = ('agy-powertools', 'agy-context-speed')


def addon_sources(manifest):
    addons = manifest['addons']
    return {
        'agy-powertools': addons['powertools_url'],
        'agy-context-speed': addons['context_speed_url'],
    }


def validate_addon_revisions(revisions):
    if (not isinstance(revisions, dict) or set(revisions) != set(ADDON_KEYS)
            or any(not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{40}', value)
                   or value == '0' * 40 for value in revisions.values())):
        raise ValueError('Expected exact agy-powertools and agy-context-speed commit SHAs')
    return revisions


def resolve_addon_revisions(manifest=None):
    """Use the same reviewed source commits on branches, tags, and every platform."""
    addons = (load_manifest() if manifest is None else manifest)['addons']
    return validate_addon_revisions({
        'agy-powertools': addons['powertools_commit'],
        'agy-context-speed': addons['context_speed_commit'],
    })


def _git_checkout(url, destination, revision):
    destination = Path(destination)
    if destination.exists() or destination.is_symlink():
        raise RuntimeError(f'Addon checkout destination already exists: {destination}')
    destination.mkdir(parents=True)
    subprocess.run(['git', 'init', '--quiet', str(destination)], check=True)
    subprocess.run(['git', 'fetch', '--quiet', '--depth=1', url, revision], cwd=destination,
                   check=True, timeout=180)
    # Do not let runner autocrlf settings change patch anchors or shipped bytes.
    subprocess.run(['git', '-c', 'core.autocrlf=false', 'checkout', '--quiet', '--detach', 'FETCH_HEAD'],
                   cwd=destination, check=True, timeout=90)
    actual = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=destination, text=True).strip()
    if actual != revision:
        raise RuntimeError('Addon checkout differs from the pinned commit')


def prepare_addons(directory, revisions=None):
    """Fetch the two pinned addons; reject unexpected source bytes and patch drift."""
    from bundled_resources import powertools_source_paths, verified_powertools_payload

    manifest = load_manifest()
    pinned = resolve_addon_revisions(manifest)
    if revisions is not None and validate_addon_revisions(revisions) != pinned:
        raise ValueError('Addon commits must match the release manifest')
    directory = Path(directory).resolve()
    for name, url in addon_sources(manifest).items():
        _git_checkout(url, directory / name, pinned[name])
    powertools = directory / 'agy-powertools'
    context = directory / 'agy-context-speed'
    version, _ = verified_powertools_payload(
        set(powertools_source_paths(powertools)), lambda name: (powertools / name).read_bytes(), git_checkout=True)
    if version != manifest['addons']['powertools_version']:
        raise ValueError('Powertools version must match the release manifest')
    subprocess.run(['git', 'apply', '--check', str(ADDON_PATCH)], cwd=context, check=True)
    subprocess.run(['git', 'apply', str(ADDON_PATCH)], cwd=context, check=True)
    for path in (context / 'plugin.json', context / 'README.md', context / 'sidecars/monitor/sidecar.json'):
        if not path.is_file() or path.is_symlink():
            raise RuntimeError(f'Addon checkout is missing a safe required path: {path}')
    return {'powertools_project': str(powertools), 'powertools_version': version,
            'context_speed_project': str(context), 'commits': pinned,
            'context_speed_patch_sha256': sha256_file(ADDON_PATCH)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--platform', choices=['windows', 'linux', 'macos'])
    parser.add_argument('--output', type=Path, help='download cache and fresh source directory')
    parser.add_argument('--resolve-addons', action='store_true')
    parser.add_argument('--github-output', type=Path)
    args = parser.parse_args()
    try:
        if args.resolve_addons:
            revisions = resolve_addon_revisions()
            if args.github_output:
                with args.github_output.open('a', encoding='utf-8') as stream:
                    stream.write('revisions=' + json.dumps(revisions, separators=(',', ':')) + '\n')
            print(json.dumps(revisions))
        else:
            if args.platform is None or args.output is None:
                parser.error('--platform and --output are required to prepare native inputs')
            print(json.dumps(prepare_inputs(args.platform, args.output), indent=2))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
