#!/usr/bin/env python3
"""Build and package the current native release, or validate its version only."""

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from release_common import PROJECT_ROOT, parse_version, sha256_file

TARGETS = {"win32": ("windows", "x64"), "linux": ("linux", "amd64"), "darwin": ("macos", "arm64")}


def release_version(version=None, tag=None):
    if tag:
        if not tag.startswith("v"):
            raise ValueError("Release tags must start with v")
        values = parse_version(tag)
        if version and parse_version(version)["version"] != values["version"]:
            raise ValueError("Tag and requested release version differ")
        return values
    if not version:
        version = json.loads((PROJECT_ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    return parse_version(version)


def native_target():
    if sys.platform not in TARGETS:
        raise RuntimeError(f"Unsupported release host: {sys.platform}")
    target, arch = TARGETS[sys.platform]
    machine = platform.machine().lower()
    expected = {"arm64", "aarch64"} if target == "macos" else {"amd64", "x86_64"}
    if machine not in expected:
        raise RuntimeError(f"{target} release requires {arch}, found {machine}")
    return target, arch


def build_release(version, output, tag=None):
    values = release_version(version, tag)
    target, arch = native_target()
    from release_inputs import prepare_inputs

    manifest = json.loads((PROJECT_ROOT / "scripts/release-inputs.json").read_text(encoding="utf-8"))
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=PROJECT_ROOT, text=True).strip()
    if os.environ.get("GITHUB_SHA") and os.environ["GITHUB_SHA"] != commit:
        raise RuntimeError("Checked-out commit differs from the workflow commit")
    dirty = bool(subprocess.check_output(
        ["git", "status", "--porcelain"], cwd=PROJECT_ROOT, text=True).strip())
    if os.environ.get("GITHUB_ACTIONS") == "true" and dirty:
        raise RuntimeError("Refusing to build release provenance from a modified CI checkout")
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    record_file = output / f"build-info-{target}.json"
    if record_file.exists():
        raise FileExistsError(record_file)
    prepared = prepare_inputs(target, PROJECT_ROOT / "build/release-inputs" / target)
    dist = PROJECT_ROOT / "dist"
    dist.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".agy-release-build-", dir=dist) as temporary:
        app = Path(temporary) / ("Antigravity Lab.app" if target == "macos" else "Antigravity Lab")
        command = [sys.executable, str(PROJECT_ROOT / "scripts/build_app.py"),
                   "--source", str(prepared["source"]),
                   "--electron-archive", str(prepared["electron_archive"]),
                   "--electron-checksums", str(prepared["checksums"]), "--output", str(app)]
        if target == "windows":
            command.extend(["--installer", str(prepared["installer"])])
        subprocess.run(command, cwd=PROJECT_ROOT, check=True)
        identity = {"schema_version": 1, "version": values["version"], "tag": tag,
                    "commit": commit, "source_dirty": dirty, "platform": target, "arch": arch,
                    "antigravity_version": manifest["antigravity_version"],
                    "electron_version": manifest["electron_version"]}
        resources = app / "Contents/Resources" if target == "macos" else app
        (resources / ".agy-lab-release.json").write_text(
            json.dumps(identity, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        shutil.copy2(PROJECT_ROOT / "LICENSE", resources / "AGY-Lab-LICENSE.txt")
        if target == "linux":
            from package_linux import package_linux
            package = package_linux(app, values["version"], output)
        elif target == "windows":
            from package_windows import package_windows
            package = package_windows(app, values["version"], output, Path(prepared["makensis"]))
        else:
            from package_macos import package_macos
            package = package_macos(app, values["version"], output)
    identity.update(filename=package.name, size=package.stat().st_size, sha256=sha256_file(package))
    record_file.write_text(json.dumps(identity, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"Release package: {package}")
    return package


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", help="SemVer release version (defaults to package.json for manual builds)")
    parser.add_argument("--tag", help="Existing v-prefixed release tag; never created by this command")
    parser.add_argument("--output", type=Path, default=PROJECT_ROOT / "dist/release")
    parser.add_argument("--validate-only", action="store_true")
    parser.add_argument("--github-output", type=Path)
    args = parser.parse_args()
    try:
        values = release_version(args.version, args.tag)
        if args.github_output:
            with args.github_output.open("a", encoding="utf-8") as stream:
                stream.write(f'version={values["version"]}\nprerelease={str(values["prerelease"]).lower()}\n')
                stream.write(f'tag={args.tag or ""}\n')
        if args.validate_only:
            print(json.dumps({**values, "tag": args.tag}))
        else:
            build_release(values["version"], args.output, args.tag)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
