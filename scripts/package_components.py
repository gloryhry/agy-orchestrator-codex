"""Build a complete component release in a new directory using local inputs and Git HEAD."""

import argparse
import gzip
import json
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

import release_manifest as release
from bundle_base import PROJECT_ROOT, read_google_oauth_client, sha256_file
from bundled_resources import (
    MANIFEST, powertools_source_paths, resolve_ssh_server,
    resolve_ssh_server_arm64, ssh_server_version, verified_powertools_payload,
)
from package_cli_installer import PACKAGE, package_cli_installer
from package_installer import INSTALLER_PREFIX, archive_installer, resolve_powertools_project

CORE = release.CORE_ASSET
STANDARD = "Antigravity-Lab-Installer.zip"
LITE = release.LITE_ASSET
GOOGLE = release.GOOGLE_ASSET


def release_revision():
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=PROJECT_ROOT, text=True).strip()
    # Python imports the working copy of the packaging code and its platform registries.
    changes = subprocess.check_output([
        "git", "status", "--porcelain", "--", "package.json", "scripts", "lab/linux-server-hashes.json",
        "lab/windows-helper-hashes.json", ":(exclude)scripts/AGENTS.md",
    ], cwd=PROJECT_ROOT)
    if changes:
        raise RuntimeError("请先提交打包脚本、版本或平台校验表的改动，再从 Git HEAD 发布。")
    return revision


def write_ui(directory, powertools):
    if powertools is not None:
        version, payload = verified_powertools_payload(
            set(powertools_source_paths(powertools)), lambda name: (powertools / name).read_bytes(),
        )
        target = directory / f"agy-component-powertools-{version}.zip"
        with zipfile.ZipFile(target, "x", zipfile.ZIP_DEFLATED) as archive:
            for name, data in sorted(payload.items()):
                archive.writestr(name, data)


def write_servers(directory, x64, arm64):
    primary = {}
    for arch, paths in (("x64", x64), ("arm64", arm64)):
        if not paths:
            source = resolve_ssh_server() if arch == "x64" else resolve_ssh_server_arm64(default_version=primary["x64"])
            if source is None:
                raise RuntimeError("缺少 Linux ARM64 语言服务，请指定 --linux-server-arm64。")
            paths = [source]
        for source in paths:
            version = ssh_server_version(source, arch=arch)
            if not version:
                raise RuntimeError(f"Linux {arch} 语言服务哈希未登记：{source}")
            primary.setdefault(arch, version)
            target = directory / f"agy-component-linux-server-{version}-{arch}.gz"
            with source.open("rb") as raw, target.open("xb") as out:
                with gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=0, compresslevel=6) as stream:
                    shutil.copyfileobj(raw, stream, 1024 * 1024)
    return {"ssh_server_version": primary["x64"], "ssh_server_arm64_version": primary["arm64"]}


def component_index(paths, version):
    assets, components = {}, {}
    for path in paths:
        info = release.inspect_component_asset(path)
        if info is None:
            raise RuntimeError(f"无法识别发布组件：{path.name}")
        kind, server_version, arch, meta = info
        entry = {"asset": path.name, **meta}
        if kind == "linuxServer":
            components.setdefault(kind, {}).setdefault(server_version, {})[arch] = entry
        else:
            components[kind] = entry
        assets[path.name] = {"sha256": sha256_file(path), "size": path.stat().st_size}
    return {"labVersion": version, "assets": assets, "components": components}


def write_desktop(directory, base, index, servers, powertools_compatible):
    common = {"component_bootstrap": True}
    if powertools_compatible is not None:
        common["powertools_compatible"] = release.sorted_versions(set(powertools_compatible))
    for name, options in (
        (CORE, {}), (STANDARD, servers), (LITE, {"ssh_disabled": True}), (GOOGLE, {**servers, "google_import": True}),
    ):
        target = directory / name
        shutil.copyfile(base, target)
        with zipfile.ZipFile(target, "a", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(INSTALLER_PREFIX + MANIFEST.as_posix(), json.dumps({**common, **options}))
            archive.writestr(INSTALLER_PREFIX + "bundled/components.json", json.dumps(index))


def package_components(output, *, linux_server=(), linux_server_arm64=(), powertools_project=None,
                       powertools_compatible=None, notes=""):
    if output.exists() or output.is_symlink():
        raise RuntimeError("发布输出必须为尚不存在的新目录。")
    output = output.absolute()
    revision = release_revision()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        base = Path(temporary) / "base.zip"
        archive_installer(base, revision=revision)
        with zipfile.ZipFile(base) as archive:
            package = release.read_zip_json(archive, INSTALLER_PREFIX + "package.json")
            version = release.normalized_version(package.get("version"), "Git HEAD package.json")
        directory = Path(temporary) / "release"
        directory.mkdir()
        write_ui(directory, powertools_project)
        client = read_google_oauth_client()
        if client is None:
            raise RuntimeError("缺少 Google 导入组件配置，请设置 AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE。")
        (directory / release.COMPONENT_GOOGLE_OAUTH_ASSET).write_text(json.dumps({"installed": client}), encoding="utf-8")
        servers = write_servers(directory, linux_server, linux_server_arm64)
        index = component_index(sorted(directory.iterdir()), version)
        write_desktop(directory, base, index, servers, powertools_compatible)
        package_cli_installer(directory / f"{PACKAGE}.zip")
        manifest = release.build_manifest(
            sorted(directory.iterdir()), lab_version=version, core_asset=CORE, notes=notes,
            powertools_compatible=powertools_compatible,
        )
        (directory / "update-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        if release_revision() != revision:
            raise RuntimeError("打包期间 Git HEAD 发生变化，请重新打包。")
        directory.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="New release directory")
    for suffix in ("", "-arm64"):
        parser.add_argument("--linux-server" + suffix, type=Path, action="append", help="Repeat for additional versions; first is default")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--powertools-project", type=Path)
    group.add_argument("--no-powertools", action="store_true")
    parser.add_argument("--powertools-compatible", nargs="*")
    parser.add_argument("--notes-file", type=Path)
    args = parser.parse_args()
    try:
        powertools = None if args.no_powertools else resolve_powertools_project(args.powertools_project)
        package_components(
            args.output, linux_server=args.linux_server, linux_server_arm64=args.linux_server_arm64,
            powertools_project=powertools,
            powertools_compatible=args.powertools_compatible,
            notes=args.notes_file.read_text(encoding="utf-8") if args.notes_file else "",
        )
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(f"已生成组件发布目录：{args.output}")


if __name__ == "__main__":
    main()
