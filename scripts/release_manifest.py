#!/usr/bin/env python3
"""Generate update-manifest.json for a GitHub Release of AGY Lab."""

import argparse
import json
import re
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_base import PROJECT_ROOT, read_lab_version, sha256_file  # noqa: E402
from bundle_login import MACOS_LAYOUTS  # noqa: E402
from bundle_macos_x64 import MACOS_X64_LAYOUTS  # noqa: E402
from bundled_resources import MANIFEST as BUNDLED_MANIFEST, POWERTOOLS_ROOT, verified_powertools_payload  # noqa: E402
from install_cli import SUPPORTED_CLI_VERSION, SUPPORTED_CLI_VERSIONS  # noqa: E402
from package_cli_installer import PACKAGE as CLI_PACKAGE  # noqa: E402
from platform_linux import EXPECTED_ELECTRON_VERSION, LINUX_APP_SHA256, LINUX_ARM64_APP_SHA256  # noqa: E402
from platform_windows import WINDOWS_ARM64_INPUT_SHA256, WINDOWS_INPUT_SHA256  # noqa: E402


REPO_SLUG = "Fanch-hui/agy-lab"
SSH_DESKTOP_ASSETS = {"Antigravity-Lab-Installer.zip", "Antigravity-Lab-Installer-Google-Import.zip"}
# Single-version updaters require this exact version. Keep it until their update path is retired.
LEGACY_CLI_SUPPORTED_VERSION = "1.5.16"


def version_key(value):
    return tuple(int(part) for part in value.split("."))


def sorted_versions(values):
    return sorted(values, key=version_key)


def normalized_version(value, source):
    normalized = re.sub(r"^[vV]", "", value.strip()) if isinstance(value, str) else ""
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?", normalized):
        raise RuntimeError(f"{source} 缺少有效的版本号。")
    return normalized


def read_zip_json(archive, filename):
    data = json.loads(archive.read(filename))
    if not isinstance(data, dict):
        raise ValueError(f"{filename} 必须包含一个 JSON 对象。")
    return data


def installer_root(names):
    # Match the updater: a single non-hidden top-level directory is unwrapped.
    entries = {name.split("/", 1)[0] for name in names if not name.startswith(".")}
    if len(entries) == 1:
        prefix = next(iter(entries)) + "/"
        if any(name.startswith(prefix) for name in names):
            return prefix
    return ""


def inspect_release_zip(path, version):
    try:
        with zipfile.ZipFile(path) as archive:
            names = archive.namelist()
            prefix = installer_root(names)
            filename = prefix + "package.json"
            if names.count(filename) != 1:
                raise RuntimeError("发布 ZIP 必须恰好包含一个安装器根目录的 package.json。")
            actual = normalized_version(read_zip_json(archive, filename).get("version"), filename)
            if actual != version:
                raise RuntimeError(f"ZIP 内 Lab 版本 {actual} 与发布版本 {version} 不一致。")
            if path.name == f"{CLI_PACKAGE}.zip":
                return None
            metadata = prefix + BUNDLED_MANIFEST.as_posix()
            if names.count(metadata) > 1:
                raise RuntimeError("发布 ZIP 包含重复的 bundled/manifest.json。")
            bundle = read_zip_json(archive, metadata) if metadata in names else {}
            pt_prefix = prefix + POWERTOOLS_ROOT.as_posix() + "/"
            pt_files = [name.removeprefix(pt_prefix) for name in names if name.startswith(pt_prefix) and not name.endswith("/")]
            check_powertools_zip(archive, pt_prefix, pt_files, bundle.get("powertools_version"))
            return bundle
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile) as error:
        raise RuntimeError(f"无法验证发布资产 {path.name}：{error}") from error


def check_powertools_zip(archive, prefix, filenames, declared_version):
    if not filenames and declared_version is None:
        return
    if len(filenames) != len(set(filenames)):
        raise RuntimeError("发布 ZIP 包含重复的 Powertools 资源文件。")
    actual, _ = verified_powertools_payload(set(filenames), lambda name: archive.read(prefix + name))
    if actual != declared_version:
        raise RuntimeError("发布 ZIP 的 Powertools 清单版本与实际资源不一致。")


def shared_ssh_version(bundles, metadata_key, arch):
    versions = set()
    for bundle in bundles:
        version = bundle.get(metadata_key)
        if version is not None and (not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version)):
            raise RuntimeError(f"桌面安装包声明的 Linux {arch} 语言服务版本无效。")
        versions.add(version)
    if len(versions) > 1:
        raise RuntimeError(f"桌面标准版与 Google 导入版的 Linux {arch} 语言服务版本不一致。")
    return next(iter(versions), None)


def build_manifest(
    asset_paths,
    *,
    lab_version=None,
    tag_name=None,
    notes="",
    zh_compatible=None,
    powertools_compatible=None,
    min_updater_version=None,
    repo_slug=REPO_SLUG,
):
    version = normalized_version(read_lab_version() if lab_version is None else lab_version, "Lab 清单")
    tag = f"v{version}" if tag_name is None else tag_name
    if normalized_version(tag, "发布标签") != version:
        raise RuntimeError(f"发布标签 {tag} 与 Lab 版本 {version} 不一致。")
    assets = {}
    desktop_bundles = []
    ssh_bundles = []
    for item in asset_paths:
        path = Path(item).resolve()
        if not path.is_file():
            raise RuntimeError(f"找不到发布资产：{path}")
        if path.name in assets:
            raise RuntimeError(f"发布资产重名：{path.name}")
        if path.suffix.lower() == ".zip":
            bundle = inspect_release_zip(path, version)
            if bundle is not None:
                desktop_bundles.append(bundle)
                if path.name in SSH_DESKTOP_ASSETS:
                    ssh_bundles.append(bundle)
        assets[path.name] = {
            "name": path.name,
            "size": path.stat().st_size,
            "sha256": sha256_file(path),
            "url": f"https://github.com/{repo_slug}/releases/download/{tag}/{path.name}",
        }
    powertools_versions = {bundle.get("powertools_version") for bundle in desktop_bundles}
    if len(powertools_versions) > 1:
        raise RuntimeError("同一发布的桌面安装包必须全部关闭 Powertools，或使用相同的 Powertools 资源版本。")
    pt_version = next(iter(powertools_versions), None)
    if desktop_bundles:
        bundled_zh = desktop_bundles[0].get("zh_compatible")
        if any(bundle.get("zh_compatible") != bundled_zh for bundle in desktop_bundles):
            raise RuntimeError("桌面安装包的中文界面兼容版本不一致。")
        if bundled_zh is not None:
            if zh_compatible is not None and set(zh_compatible) != set(bundled_zh):
                raise RuntimeError("更新清单的中文界面兼容版本与安装包不一致。")
            zh_compatible = bundled_zh
    if desktop_bundles and not pt_version and powertools_compatible:
        raise RuntimeError("桌面安装包未包含 Powertools，不能声明兼容版本。")
    ssh_version = shared_ssh_version(ssh_bundles, "ssh_server_version", "x64")
    ssh_arm64_version = shared_ssh_version(ssh_bundles, "ssh_server_arm64_version", "ARM64")
    manifest = {
        "schemaVersion": 1,
        "labVersion": version,
        "tagName": tag,
        "releaseUrl": f"https://github.com/{repo_slug}/releases/tag/{tag}",
        "electronVersion": EXPECTED_ELECTRON_VERSION,
        "supportedAntigravity": {
            "darwin-arm64": sorted_versions(MACOS_LAYOUTS.keys()),
            "darwin-x64": sorted_versions(MACOS_X64_LAYOUTS.keys()),
            "win32-x64": sorted_versions(WINDOWS_INPUT_SHA256.keys()),
            "win32-arm64": sorted_versions(WINDOWS_ARM64_INPUT_SHA256.keys()),
            "linux-x64": sorted_versions(LINUX_APP_SHA256.keys()),
            "linux-arm64": sorted_versions(LINUX_ARM64_APP_SHA256.keys()),
        },
        "cliSupportedVersion": LEGACY_CLI_SUPPORTED_VERSION,
        "cliSupportedVersions": sorted_versions(SUPPORTED_CLI_VERSIONS),
        "cliRecommendedVersion": SUPPORTED_CLI_VERSION,
        "notes": notes.strip(),
        "assets": assets,
    }
    if ssh_version:
        manifest["sshServerVersion"] = ssh_version
    if ssh_arm64_version:
        manifest["sshServerArm64Version"] = ssh_arm64_version
    if pt_version:
        manifest["powertoolsVersion"] = pt_version
    if zh_compatible is not None:
        manifest["zhCompatible"] = sorted_versions(zh_compatible)
    if powertools_compatible is not None:
        manifest["powertoolsCompatible"] = sorted_versions(powertools_compatible)
    elif desktop_bundles and not pt_version:
        manifest["powertoolsCompatible"] = []
    if min_updater_version:
        manifest["minUpdaterVersion"] = min_updater_version.lstrip("v")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, nargs="+", required=True, help="Release ZIP files to index")
    parser.add_argument("--output", type=Path, required=True, help="Output update-manifest.json path")
    parser.add_argument("--version", help="Override Lab version (defaults to package.json)")
    parser.add_argument("--tag", help="Override release tag (defaults to v<version>)")
    parser.add_argument("--notes-file", type=Path, help="Optional release notes markdown file")
    parser.add_argument("--zh-compatible", nargs="*", help="Antigravity versions verified compatible with bundled zh")
    parser.add_argument("--powertools-compatible", nargs="*", help="Antigravity versions verified compatible with bundled Agy Powertools")
    parser.add_argument("--min-updater-version", help="Optional minimum in-app updater version required")
    args = parser.parse_args()
    notes = args.notes_file.read_text(encoding="utf-8") if args.notes_file else ""
    try:
        manifest = build_manifest(
            args.assets,
            lab_version=args.version,
            tag_name=args.tag,
            notes=notes,
            zh_compatible=args.zh_compatible,
            powertools_compatible=args.powertools_compatible,
            min_updater_version=args.min_updater_version,
        )
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(1, f"{error}\n")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已生成更新清单：{args.output}")


if __name__ == "__main__":
    main()
