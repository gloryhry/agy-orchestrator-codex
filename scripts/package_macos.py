"""Package the native Apple Silicon build as a drag-and-drop DMG."""

import argparse
import platform
import plistlib
import shutil
import sys
import tempfile
from pathlib import Path

from bundle_base import BUNDLE_ID, DISPLAY_NAME, run
from release_common import package_filename, parse_version


def set_release_version(app, version, edition='basic'):
    if edition not in ('basic', 'enhanced'):
        raise ValueError('edition must be basic or enhanced')
    values = parse_version(version)
    info_file = Path(app) / "Contents" / "Info.plist"
    with info_file.open("rb") as stream:
        info = plistlib.load(stream)
    if info.get("CFBundleIdentifier") != BUNDLE_ID:
        raise ValueError("Expected an AGY Lab application bundle")
    info.update(CFBundleShortVersionString=values["core"],
                CFBundleVersion=values["core"], AGYLabReleaseVersion=values["version"], AGYLabEdition=edition)
    with info_file.open("wb") as stream:
        plistlib.dump(info, stream, sort_keys=False)


def package_macos(app, version, output, edition='basic'):
    if edition not in ('basic', 'enhanced'):
        raise ValueError('edition must be basic or enhanced')
    values = parse_version(version)
    if sys.platform != "darwin" or platform.machine().lower() not in {"arm64", "aarch64"}:
        raise RuntimeError("DMG packaging requires a native Apple Silicon macOS host")
    app = Path(app).resolve(strict=True)
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    destination = output / package_filename('macos', values['version'], edition)
    if destination.exists():
        raise FileExistsError(destination)
    with tempfile.TemporaryDirectory(prefix=".agy-dmg-", dir=output) as temporary:
        scratch = Path(temporary)
        volume = scratch / "volume"
        volume.mkdir()
        staged = volume / f"{DISPLAY_NAME}.app"
        shutil.copytree(app, staged, symlinks=True)
        set_release_version(staged, values["version"], edition)
        (volume / "Applications").symlink_to("/Applications", target_is_directory=True)
        run("codesign", "--force", "--sign", "-", "--options", "runtime", "--timestamp=none", staged)
        run("codesign", "--verify", "--deep", "--strict", staged)
        for executable in [staged / "Contents/MacOS/AGYLabLauncher",
                           staged / "Contents/Resources/Electron.app/Contents/MacOS/Electron",
                           staged / "Contents/Resources/bin/language_server"]:
            run("lipo", executable, "-verify_arch", "arm64")
        image = scratch / "release.dmg"
        run("hdiutil", "create", "-volname", DISPLAY_NAME, "-srcfolder", volume,
            "-format", "UDZO", image)
        run("hdiutil", "verify", image)
        image.rename(destination)
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--edition", choices=("basic", "enhanced"), default="basic")
    args = parser.parse_args()
    print(package_macos(args.app, args.version, args.output, args.edition))


if __name__ == "__main__":
    main()
