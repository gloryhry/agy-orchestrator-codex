"""Prepare the build tools and official Electron archive for the installer."""

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from bundle_base import DEFAULT_CHECKSUMS, PROJECT_ROOT, find_asar, has_linux_source_launcher, sha256_file, verified_electron_archive
from bundle_binary import elf_arch
from bundle_linux_server import BUNDLED_SERVER_NAMES, LINUX_ARM64_SERVER_SHA256, LINUX_X64_SERVER_SHA256
from bundle_login import pe_arch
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
        server = source / "resources" / "bin" / "language_server.exe"
        arch = pe_arch(server) if server.is_file() else "x64"
        return f"electron-v44.9.1-win32-{arch}.zip"
    from platform_linux import has_linux_executable
    if has_linux_executable(source):
        server = source / "resources" / "bin" / "language_server"
        arch = elf_arch(server) if server.is_file() else "x64"
        return f"electron-v44.9.1-linux-{arch}.zip"
    raise RuntimeError("找不到 Antigravity 安装目录，请选择已安装或已解压的官方应用。")


def check_build_tools(source):
    if (Path(source) / "Contents" / "Resources" / "bin" / "language_server").is_file():
        missing = [tool for tool in ("ditto", "codesign") if not shutil.which(tool)]
        if missing:
            raise RuntimeError(f"macOS 构建缺少系统工具：{', '.join(missing)}。")


def cached_asar_path(cache_dir):
    lockfile = PROJECT_ROOT / "package-lock.json"
    if not lockfile.is_file():
        return None
    lock_hash = sha256_file(lockfile)[:16]
    return Path(cache_dir) / "asar" / lock_hash / "node_modules" / "@electron" / "asar" / "bin" / "asar.mjs"


def _linux_hashes(arch):
    if arch == "x64":
        return LINUX_X64_SERVER_SHA256
    if arch == "arm64":
        return LINUX_ARM64_SERVER_SHA256
    raise ValueError(f"unsupported Linux server architecture: {arch!r}")


def cached_linux_server(version, cache_dir, arch="x64"):
    expected = _linux_hashes(arch).get(version)
    if not expected:
        return None
    candidate = Path(cache_dir) / "linux-server" / version / BUNDLED_SERVER_NAMES[arch]
    if not candidate.is_file():
        return None
    if sha256_file(candidate) == expected:
        return candidate
    try:
        candidate.unlink()
    except OSError:
        pass
    return None


def cache_linux_server(server_path, version, cache_dir, arch=None):
    source = Path(server_path)
    if not source.is_file():
        return None
    actual = sha256_file(source)
    if arch is None:
        try:
            arch = elf_arch(source)
        except ValueError:
            matches = [candidate for candidate in ("x64", "arm64")
                       if _linux_hashes(candidate).get(version) == actual]
            if len(matches) != 1:
                return None
            arch = matches[0]
    expected = _linux_hashes(arch).get(version)
    if not expected or actual != expected:
        return None
    target_dir = Path(cache_dir) / "linux-server" / version
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / BUNDLED_SERVER_NAMES[arch]
    if target.is_file() and sha256_file(target) == expected:
        return target
    with tempfile.TemporaryDirectory(prefix=".linux-server-", dir=target_dir) as temporary:
        staged = Path(temporary) / BUNDLED_SERVER_NAMES[arch]
        shutil.copy2(source, staged)
        if sha256_file(staged) != expected:
            return None
        staged.replace(target)
    return target


def prepare_asar(environment, cache_dir=None):
    search_path = environment.get("PATH", "")
    if cache_dir is None:
        try:
            find_asar(search_path, environment)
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
                [*npm_command(npm, node), "ci", "--include=dev", "--ignore-scripts"],
                cwd=PROJECT_ROOT,
                env=environment,
                check=True,
            )
        except (OSError, subprocess.CalledProcessError) as error:
            raise RuntimeError("安装构建工具失败，请检查网络后重新运行安装器。") from error
        find_asar(search_path, environment)
        return

    cached_mjs = cached_asar_path(cache_dir)
    if cached_mjs is None:
        prepare_asar(environment, cache_dir=None)
        return
    if cached_mjs.is_file():
        environment["AGY_LAB_ASAR_MJS"] = str(cached_mjs)
        find_asar(search_path, environment)
        return
    npm = npm_path(search_path)
    if not npm:
        raise RuntimeError("找不到 npm，无法安装 AGY Lab 的构建工具。")
    node = shutil.which("node", path=search_path)
    asar_root = cached_mjs.parents[4]
    asar_root.parent.mkdir(parents=True, exist_ok=True)
    print("正在安装本项目的构建工具…", flush=True)
    with tempfile.TemporaryDirectory(prefix=".asar-install-", dir=asar_root.parent) as temporary:
        stage = Path(temporary) / "work"
        stage.mkdir()
        shutil.copy2(PROJECT_ROOT / "package.json", stage / "package.json")
        shutil.copy2(PROJECT_ROOT / "package-lock.json", stage / "package-lock.json")
        try:
            subprocess.run(
                [*npm_command(npm, node), "ci", "--include=dev", "--ignore-scripts"],
                cwd=stage,
                env=environment,
                check=True,
            )
        except (OSError, subprocess.CalledProcessError) as error:
            raise RuntimeError("安装构建工具失败，请检查网络后重新运行安装器。") from error
        if not (stage / "node_modules" / "@electron" / "asar" / "bin" / "asar.mjs").is_file():
            raise RuntimeError("安装构建工具失败：缺少 @electron/asar。")
        if asar_root.exists():
            shutil.rmtree(asar_root, ignore_errors=True)
        stage.rename(asar_root)
    environment["AGY_LAB_ASAR_MJS"] = str(cached_mjs)
    find_asar(search_path, environment)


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


def prepare_dependencies(source, cache_dir=DEFAULT_CHECKSUMS.parent, *, persistent_asar=False):
    check_build_tools(source)
    archive_name = archive_for_source(source)
    if persistent_asar:
        cached_mjs = cached_asar_path(cache_dir)
        need_npm = cached_mjs is None or not cached_mjs.is_file()
    else:
        try:
            find_asar()
            need_npm = False
        except RuntimeError:
            need_npm = True
    environment = prepare_node_environment(need_npm, cache_dir)
    prepare_asar(environment, cache_dir=cache_dir if persistent_asar else None)
    archive, checksums = prepare_electron(archive_name, cache_dir)
    return archive, checksums, environment
