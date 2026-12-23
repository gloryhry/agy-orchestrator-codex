#!/usr/bin/env python3
"""Generate update-manifest.json for a GitHub Release of AGY Lab."""

import argparse
import gzip
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_base import PROJECT_ROOT, WSL_HELPER_FILES, read_lab_version, sha256_file  # noqa: E402
from bundle_linux_server import LINUX_ARM64_SERVER_SHA256, LINUX_X64_SERVER_SHA256  # noqa: E402
from bundle_login import MACOS_LAYOUTS  # noqa: E402
from bundle_macos_x64 import MACOS_X64_LAYOUTS  # noqa: E402
from bundled_resources import (  # noqa: E402
    MANIFEST as BUNDLED_MANIFEST, POWERTOOLS_ROOT, verified_powertools_payload,
)
from install_cli import SUPPORTED_CLI_VERSION, SUPPORTED_CLI_VERSIONS  # noqa: E402
from package_cli_installer import PACKAGE as CLI_PACKAGE  # noqa: E402
from platform_linux import EXPECTED_ELECTRON_VERSION, LINUX_APP_SHA256, LINUX_ARM64_APP_SHA256  # noqa: E402
from platform_windows import WINDOWS_ARM64_INPUT_SHA256, WINDOWS_INPUT_SHA256  # noqa: E402


REPO_SLUG = "Fanch-hui/agy-lab"
CORE_ASSET = "Antigravity-Lab-Core.zip"
LITE_ASSET = "Antigravity-Lab-Installer-Lite.zip"
GOOGLE_ASSET = "Antigravity-Lab-Installer-Google-Import.zip"
SSH_DESKTOP_ASSETS = {"Antigravity-Lab-Installer.zip", GOOGLE_ASSET}
BOOTSTRAP_FILES = ("scripts/install.py", "scripts/installer_components.py", "scripts/installer_bootstrap.py",
                   "bundled/components.json")
# Single-version updaters require this exact version. Keep it until their update path is retired.
LEGACY_CLI_SUPPORTED_VERSION = "1.5.16"
COMPONENT_LINUX_SERVER_RE = re.compile(r"^agy-component-linux-server-(\d+\.\d+\.\d+)-(x64|arm64)\.gz$")
COMPONENT_POWERTOOLS_RE = re.compile(r"^agy-component-powertools-(\d+(?:\.\d+)+)\.zip$")
COMPONENT_GOOGLE_OAUTH_ASSET = "agy-component-google-oauth.json"
MAX_COMPONENT_LINUX_SERVER_BYTES = 512 * 1024 * 1024
MAX_COMPONENT_GOOGLE_OAUTH_BYTES = 64 * 1024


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


def verify_core_files(path, catalog=None):
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        prefix = installer_root(names)
        required = ("scripts/update_build.py", *(f"lab/{file}" for file in WSL_HELPER_FILES))
        if catalog is not None:
            required += BOOTSTRAP_FILES
        for name in required:
            filename = prefix + name
            if names.count(filename) != 1 or not archive.getinfo(filename).file_size:
                raise RuntimeError(f"核心安装包 {path.name} 必须恰好包含一个非空的 {name}。")

        if catalog is not None:
            actual = read_zip_json(archive, prefix + "bundled/components.json")
            # JSON numbers must also retain their type (e.g. true != 1 and 1.0 != 1).
            if json.dumps(actual, sort_keys=True) != json.dumps(catalog, sort_keys=True):
                raise RuntimeError(f"{path.name} 的 bundled/components.json 与发布组件不一致。")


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
            if bundle.get("component_bootstrap") is True and (pt_files or "powertools_version" in bundle):
                raise RuntimeError("引导包的 Powertools 资源与版本应由独立组件提供。")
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


def strip_single_root(filenames):
    files = [name for name in filenames if not name.endswith("/")]
    if not files:
        return "", files
    roots = {name.split("/", 1)[0] for name in files}
    if len(roots) == 1 and all("/" in name for name in files):
        root = next(iter(roots))
        return root + "/", [name[len(root) + 1:] for name in files]
    return "", files


def verify_gzip_raw_sha256(path, expected_sha256):
    digest = hashlib.sha256()
    total = 0
    with gzip.open(path, "rb") as stream:
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_COMPONENT_LINUX_SERVER_BYTES:
                raise RuntimeError("Linux 语言服务组件解压后体积超过上限。")
            digest.update(chunk)
    actual = digest.hexdigest()
    if actual != expected_sha256:
        raise RuntimeError("Linux 语言服务组件解压后的 SHA-256 与登记值不一致。")
    return actual


def verify_google_oauth_component(path):
    if path.stat().st_size > MAX_COMPONENT_GOOGLE_OAUTH_BYTES:
        raise RuntimeError("Google 导入组件文件体积过大。")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or "web" in data:
        raise RuntimeError("Google 导入组件必须包含有效的 installed 客户端配置。")
    installed = data.get("installed") if isinstance(data.get("installed"), dict) else data
    client_id = installed.get("client_id")
    if not isinstance(client_id, str) or not client_id.strip():
        raise RuntimeError("Google 导入组件的 client_id 无效。")
    if "client_secret" in installed and (not isinstance(installed["client_secret"], str) or not installed["client_secret"].strip()):
        raise RuntimeError("Google 导入组件的 client_secret 无效。")


def verify_powertools_component(path, declared_version):
    with zipfile.ZipFile(path) as archive:
        prefix, names = strip_single_root(archive.namelist())
        if len(names) != len(set(names)):
            raise RuntimeError("Powertools 组件包含重复文件。")
        actual, _ = verified_powertools_payload(set(names), lambda name: archive.read(prefix + name))
    if actual != declared_version:
        raise RuntimeError("Powertools 组件版本与文件名不一致。")
    return {"format": "zip", "version": actual}


def inspect_component_asset(path):
    name = path.name
    match = COMPONENT_LINUX_SERVER_RE.match(name)
    if match:
        version, arch = match.groups()
        registry = LINUX_X64_SERVER_SHA256 if arch == "x64" else LINUX_ARM64_SERVER_SHA256
        expected = registry.get(version)
        if not expected:
            raise RuntimeError(f"Linux {arch} 语言服务版本 {version} 未登记，无法打包组件。")
        raw_sha256 = verify_gzip_raw_sha256(path, expected)
        return ("linuxServer", version, arch, {"format": "gzip", "rawSha256": raw_sha256})
    if name == COMPONENT_GOOGLE_OAUTH_ASSET:
        verify_google_oauth_component(path)
        return ("googleOAuth", None, None, {"format": "json"})
    match = COMPONENT_POWERTOOLS_RE.match(name)
    if match:
        version = match.group(1)
        return ("powertools", version, None, verify_powertools_component(path, version))
    return None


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


def verify_bootstrap_release(bundles, paths, assets, catalog, core_asset):
    if core_asset not in (None, CORE_ASSET):
        raise RuntimeError(f"组件引导发布的核心安装包必须是 {CORE_ASSET}。")
    required = {CORE_ASSET, LITE_ASSET, *SSH_DESKTOP_ASSETS}
    missing = (required - bundles.keys()) | ({f"{CLI_PACKAGE}.zip"} - assets.keys())
    if missing:
        raise RuntimeError(f"组件引导发布缺少安装包：{', '.join(sorted(missing))}。")
    components = catalog["components"]
    if "googleOAuth" not in components:
        raise RuntimeError("Google 导入引导包缺少 googleOAuth 组件。")
    for name in required:
        bundle = bundles[name]
        for key, expected in (("component_bootstrap", True), ("google_import", name == GOOGLE_ASSET),
                              ("ssh_disabled", name == LITE_ASSET)):
            if bundle.get(key, False) is not expected:
                raise RuntimeError(f"{name} 的 {key} 标识不正确。")
        verify_core_files(paths[name], catalog)


def build_manifest(
    asset_paths,
    *,
    lab_version=None,
    tag_name=None,
    notes="",
    powertools_compatible=None,
    min_updater_version=None,
    core_asset=None,
    repo_slug=REPO_SLUG,
):
    version = normalized_version(read_lab_version() if lab_version is None else lab_version, "Lab 清单")
    tag = f"v{version}" if tag_name is None else tag_name
    if normalized_version(tag, "发布标签") != version:
        raise RuntimeError(f"发布标签 {tag} 与 Lab 版本 {version} 不一致。")
    assets = {}
    desktop_bundles = {}
    desktop_paths = {}
    ssh_bundles = []
    components = {}
    linux_server_components = {}
    component_assets = {}
    for item in asset_paths:
        path = Path(item).resolve()
        if not path.is_file():
            raise RuntimeError(f"找不到发布资产：{path}")
        if path.name in assets:
            raise RuntimeError(f"发布资产重名：{path.name}")
        component_info = inspect_component_asset(path)
        if component_info is not None:
            kind, comp_version, comp_arch, meta = component_info
            entry = {"asset": path.name, **meta}
            if kind == "linuxServer":
                linux_server_components.setdefault(comp_version, {})[comp_arch] = entry
            elif kind in components:
                raise RuntimeError(f"同一发布不能包含多个 {kind} 组件：{components[kind]['asset']}、{path.name}。")
            else:
                components[kind] = entry
        elif path.suffix.lower() == ".zip":
            bundle = inspect_release_zip(path, version)
            if bundle is not None:
                desktop_bundles[path.name] = bundle
                desktop_paths[path.name] = path
                if path.name in SSH_DESKTOP_ASSETS:
                    ssh_bundles.append(bundle)
        assets[path.name] = {
            "name": path.name,
            "size": path.stat().st_size,
            "sha256": sha256_file(path),
            "url": f"https://github.com/{repo_slug}/releases/download/{tag}/{path.name}",
        }
        if component_info is not None:
            component_assets[path.name] = {key: assets[path.name][key] for key in ("size", "sha256")}
    if linux_server_components:
        components["linuxServer"] = linux_server_components
    bootstrap = any(bundle.get("component_bootstrap") is True for bundle in desktop_bundles.values())
    if bootstrap:
        if min_updater_version:
            raise RuntimeError("兼容引导发布不能设置最低更新器版本。")
        if repo_slug != REPO_SLUG:
            raise RuntimeError("组件引导包仅支持内置的官方发布仓库。")
        if tag != f"v{version}":
            raise RuntimeError(f"组件引导发布标签必须是 v{version}。")
        catalog = {"labVersion": version, "assets": component_assets, "components": components}
        verify_bootstrap_release(desktop_bundles, desktop_paths, assets, catalog, core_asset)
        bundled_pt = desktop_bundles[CORE_ASSET].get("powertools_compatible")
        if any(bundle.get("powertools_compatible") != bundled_pt for bundle in desktop_bundles.values()):
            raise RuntimeError("引导包的 Powertools 兼容版本不一致。")
        if bundled_pt is not None:
            if powertools_compatible is not None and set(powertools_compatible) != set(bundled_pt):
                raise RuntimeError("更新清单的 Powertools 兼容版本与安装包不一致。")
            powertools_compatible = bundled_pt
        core_asset = CORE_ASSET
    has_components = bool(components) or core_asset is not None
    pt_bundles = list(desktop_bundles.values())
    if has_components:
        core_name = "Antigravity-Lab-Installer.zip" if core_asset is None else core_asset
        if core_name not in desktop_paths:
            raise RuntimeError(f"发布清单包含组件资产，但缺少有效的核心安装包：{core_name}。请检查 --core-asset。")
        if not bootstrap:
            verify_core_files(desktop_paths[core_name])
        components["core"] = core_name
        core = desktop_bundles[core_name]
        # Only a separate core may omit UI resources supplied by components.
        if not bootstrap and core_name not in SSH_DESKTOP_ASSETS and core_name != LITE_ASSET:
            legacy = [bundle for name, bundle in desktop_bundles.items() if name != core_name]
            if "powertools" in components and "powertools_version" not in core:
                pt_bundles = legacy
    powertools_versions = {bundle.get("powertools_version") for bundle in pt_bundles}
    if len(powertools_versions) > 1:
        raise RuntimeError("同一发布的桌面安装包必须全部关闭 Powertools，或使用相同的 Powertools 资源版本。")
    pt_version = next(iter(powertools_versions), None)
    component_pt_version = components.get("powertools", {}).get("version")
    if pt_version and component_pt_version and pt_version != component_pt_version:
        raise RuntimeError("桌面安装包与独立 Powertools 组件版本不一致。")
    effective_pt_version = pt_version or component_pt_version
    if desktop_bundles and not effective_pt_version and powertools_compatible:
        raise RuntimeError("桌面安装包未包含 Powertools，不能声明兼容版本。")
    ssh_version = shared_ssh_version(ssh_bundles, "ssh_server_version", "x64")
    ssh_arm64_version = shared_ssh_version(ssh_bundles, "ssh_server_arm64_version", "ARM64")
    if bootstrap:
        for arch, server_version in (("x64", ssh_version), ("arm64", ssh_arm64_version)):
            if arch not in linux_server_components.get(server_version, {}):
                raise RuntimeError(f"引导包声明的 Linux {arch} 语言服务版本没有对应组件。")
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
    if effective_pt_version:
        manifest["powertoolsVersion"] = effective_pt_version
    if desktop_bundles:
        # Keep empty zhCompatible so pre-v1.4 --zh installs trigger the legacy native-UI update prompt.
        manifest["zhCompatible"] = []
    if powertools_compatible is not None:
        manifest["powertoolsCompatible"] = sorted_versions(powertools_compatible)
    elif desktop_bundles and not effective_pt_version:
        manifest["powertoolsCompatible"] = []
    if min_updater_version:
        manifest["minUpdaterVersion"] = min_updater_version.lstrip("v")
    if has_components:
        manifest["components"] = components
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, nargs="+", required=True, help="Release ZIP files to index")
    parser.add_argument("--output", type=Path, required=True, help="Output update-manifest.json path")
    parser.add_argument("--version", help="Override Lab version (defaults to package.json)")
    parser.add_argument("--tag", help="Override release tag (defaults to v<version>)")
    parser.add_argument("--notes-file", type=Path, help="Optional release notes markdown file")
    parser.add_argument("--powertools-compatible", nargs="*", help="Antigravity versions verified compatible with bundled Agy Powertools")
    parser.add_argument("--min-updater-version", help="Optional minimum in-app updater version required")
    parser.add_argument("--core-asset", help="Core installer asset name for component-based releases")
    args = parser.parse_args()
    notes = args.notes_file.read_text(encoding="utf-8") if args.notes_file else ""
    try:
        manifest = build_manifest(
            args.assets,
            lab_version=args.version,
            tag_name=args.tag,
            notes=notes,
            powertools_compatible=args.powertools_compatible,
            min_updater_version=args.min_updater_version,
            core_asset=args.core_asset,
        )
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(1, f"{error}\n")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已生成更新清单：{args.output}")


if __name__ == "__main__":
    main()
