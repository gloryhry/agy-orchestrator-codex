"""Shared release identity and checksums, independent of the native packager."""

import hashlib
import re
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
EDITIONS = ('basic', 'enhanced')
PACKAGES = {
    'linux': ('amd64', 'linux-amd64.deb'),
    'macos': ('arm64', 'macos-arm64.dmg'),
    'windows': ('x64', 'windows-x64-setup.exe'),
}
_NUMBER = r"(?:0|[1-9][0-9]*)"
_IDENTIFIER = r"[0-9A-Za-z-]+"
_VERSION = re.compile(
    rf"v?(?P<core>{_NUMBER}\.{_NUMBER}\.{_NUMBER})"
    rf"(?:-(?P<pre>{_IDENTIFIER}(?:\.{_IDENTIFIER})*))?"
    rf"(?:\+(?P<build>{_IDENTIFIER}(?:\.{_IDENTIFIER})*))?"
)


def parse_version(value):
    """Map one SemVer release identity to each installer version convention."""
    match = _VERSION.fullmatch(value) if isinstance(value, str) else None
    if not match:
        raise ValueError("Expected a SemVer version such as v1.2.3 or 1.2.3-rc.1")
    core, pre, build = match.group("core", "pre", "build")
    if any(int(part) > 65535 for part in core.split(".")):
        raise ValueError("Version components must fit Windows installer fields (0..65535)")
    if pre and any(part.isdigit() and len(part) > 1 and part.startswith("0") for part in pre.split(".")):
        raise ValueError("Numeric prerelease identifiers must not have leading zeroes")
    version = core + ("-" + pre if pre else "") + ("+" + build if build else "")
    return {
        "version": version,
        "core": core,
        "windows": core + ".0",
        "debian": core + ("~" + pre if pre else "") + ("+" + build if build else ""),
        "prerelease": bool(pre),
    }


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def package_filename(target, version, edition='basic'):
    if target not in PACKAGES or edition not in EDITIONS:
        raise ValueError('Expected a release platform and basic or enhanced edition')
    version = parse_version(version)['version']
    suffix = '-enhanced' if edition == 'enhanced' else ''
    return f'agy-lab-{version}{suffix}-{PACKAGES[target][1]}'
