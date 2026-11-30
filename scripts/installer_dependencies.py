"""Prepare the build tools and official Electron archive for the installer."""

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from bundle_base import DEFAULT_CHECKSUMS, PROJECT_ROOT, find_asar, verified_electron_archive
from installer_node import download, npm_command, npm_path, prepare_node_environment


ELECTRON_RELEASE = "https://github.com/electron/electron/releases/download/v44.9.1"


def archive_for_source(source):
    source = Path(source)
    server = source / "Contents" / "Resources" / "bin" / "language_server"
    if server.is_file():
        if sys.platform != "darwin":
            raise RuntimeError("macOS 安装包需要在 macOS 上构建。")
        from platform_macos import macho_arch

        return f"electron-v44.9.1-darwin-{macho_arch(server)}.zip"
    if (source / "Antigravity.exe").is_file():
        from platform_windows import DEFAULT_ARCHIVE

        return DEFAULT_ARCHIVE.name
    if (source / "antigravity").is_file():
        from platform_linux import DEFAULT_ARCHIVE

        return DEFAULT_ARCHIVE.name
    raise RuntimeError("找不到 Antigravity 安装目录，请选择已安装或已解压的官方应用。")


def check_build_tools(source):
    if (Path(source) / "Contents" / "Resources" / "bin" / "language_server").is_file():
        xcrun = shutil.which("xcrun")
        if not xcrun or subprocess.run(
            [xcrun, "--find", "clang"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        ).returncode:
            raise RuntimeError("请先安装 Xcode Command Line Tools：在终端运行 xcode-select --install。")


def prepare_asar(environment):
    search_path = environment.get("PATH", "")
    try:
        find_asar(search_path)
        return
    except RuntimeError:
        pass
    npm = npm_path(search_path)
    if not npm:
        raise RuntimeError("找不到 npm，无法安装 AGY Lab 的构建工具。")
    node = shutil.which("node", path=search_path)
    print("正在安装本项目的构建工具…", flush=True)
    try:
        subprocess.run(
            [*npm_command(npm, node), "install", "--include=dev", "--no-save", "--no-package-lock", "--ignore-scripts"],
            cwd=PROJECT_ROOT,
            env=environment,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise RuntimeError("安装构建工具失败，请检查网络后重新运行安装器。") from error
    find_asar(search_path)


def matches_manifest(archive, manifest):
    if not archive.is_file() or not manifest.is_file():
        return False
    try:
        verified_electron_archive(archive, manifest)
    except (RuntimeError, UnicodeError):
        return False
    return True


def prepare_electron(archive_name, cache_dir):
    cache_dir = Path(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    archive = cache_dir / archive_name
    checksums = cache_dir / DEFAULT_CHECKSUMS.name
    if matches_manifest(archive, checksums):
        return archive, checksums
    with tempfile.TemporaryDirectory(prefix=".electron-download-", dir=cache_dir) as temporary:
        fresh_manifest = Path(temporary) / checksums.name
        print("正在下载 Electron 校验清单…", flush=True)
        download(f"{ELECTRON_RELEASE}/SHASUMS256.txt", fresh_manifest)
        if not matches_manifest(archive, fresh_manifest):
            fresh_archive = Path(temporary) / archive_name
            print("正在下载 Electron，首次安装可能需要几分钟…", flush=True)
            download(f"{ELECTRON_RELEASE}/{archive_name}", fresh_archive)
            if not matches_manifest(fresh_archive, fresh_manifest):
                raise RuntimeError("Electron 校验失败，请检查网络并重新运行安装器。")
            fresh_archive.replace(archive)
        fresh_manifest.replace(checksums)
    return archive, checksums


def prepare_dependencies(source, cache_dir=DEFAULT_CHECKSUMS.parent):
    check_build_tools(source)
    archive_name = archive_for_source(source)
    try:
        find_asar()
        need_npm = False
    except RuntimeError:
        need_npm = True
    environment = prepare_node_environment(need_npm, cache_dir)
    prepare_asar(environment)
    archive, checksums = prepare_electron(archive_name, cache_dir)
    return archive, checksums, environment
