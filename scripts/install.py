#!/usr/bin/env python3
"""Install a locally built, independent Antigravity Lab for the current user."""

import argparse
import errno
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_base import DISPLAY_NAME, PROJECT_ROOT, normalize_ssh_arches  # noqa: E402
from bundled_resources import POWERTOOLS_ROOT, bundled_server, has_powertools_files, read_manifest  # noqa: E402
from installer_bootstrap import open_bootstrap  # noqa: E402
from installer_dependencies import prepare_dependencies  # noqa: E402
from installer_host import native_architecture  # noqa: E402

USE_BUNDLED_POWERTOOLS = object()


def install_parent():
    if sys.platform == "darwin":
        return Path.home() / "Applications"
    if sys.platform == "win32":
        from platform_windows import LOCAL_APP_DATA
        return LOCAL_APP_DATA / "Programs"
    return Path.home() / ".local" / "opt"


def source_candidates():
    if sys.platform == "darwin":
        from platform_macos import DEFAULT_SOURCE
        return [DEFAULT_SOURCE, Path.home() / "Applications" / DEFAULT_SOURCE.name]
    if sys.platform == "win32":
        from platform_windows import DEFAULT_SOURCE
        machine_apps = dict.fromkeys(os.environ.get(key) for key in ("ProgramW6432", "ProgramFiles"))
        return [DEFAULT_SOURCE, *(Path(directory) / "Antigravity" for directory in machine_apps if directory)]
    from platform_linux import DEFAULT_SOURCE, LINUX_EXECUTABLE_NAMES
    entries = [DEFAULT_SOURCE, DEFAULT_SOURCE.with_name("Antigravity-arm64"),
               PROJECT_ROOT.parent / "Antigravity-x64", PROJECT_ROOT.parent / "Antigravity-arm64",
               Path("/opt/antigravity")]
    for prefix in (Path("/opt"), install_parent()):
        entries.extend(prefix / name for name in ("Antigravity", "Antigravity-x64", "Antigravity-arm64"))
    path_entries = []
    for name in LINUX_EXECUTABLE_NAMES:
        executable = shutil.which(name)
        if executable:
            path_entries.append(Path(executable).resolve().parent)
    return list(dict.fromkeys(path_entries + entries))


def application_file():
    if sys.platform == "darwin":
        return Path("Contents/Resources/app.asar")
    return Path("resources/app.asar")


def source_arch(source):
    if sys.platform == "darwin":
        from platform_macos import macho_arch
        return macho_arch(source / "Contents" / "Resources" / "bin" / "language_server")
    if sys.platform == "win32":
        from bundle_login import pe_arch
        if (source / "Antigravity.exe").is_file():
            return pe_arch(source / "resources" / "bin" / "language_server.exe")
        return None
    from bundle_binary import elf_arch
    from bundle_linux_server import LINUX_SERVER_NAME
    from platform_linux import has_linux_executable
    if has_linux_executable(source):
        return elf_arch(source / "resources" / "bin" / LINUX_SERVER_NAME)
    return None


def find_native_source(candidates):
    system = {"darwin": "Darwin", "linux": "Linux", "win32": "Windows"}[sys.platform]
    host_arch = native_architecture(system)
    fallback = None
    for source in candidates:
        if not (source / application_file()).is_file():
            continue
        try:
            arch = source_arch(source)
        except (OSError, RuntimeError, ValueError):
            continue
        if arch and arch == host_arch:
            return source.resolve()
        if fallback is None and arch == "x64" and host_arch == "arm64" and system != "Linux":
            fallback = source.resolve()
    return fallback


def find_source(requested):
    if requested is None:
        source = find_native_source(source_candidates())
        if source:
            return source
        missing = "未检测到与本机架构匹配的原版 Antigravity。"
    else:
        source = requested.expanduser()
        if (source / application_file()).is_file():
            return source.resolve()
        missing = "未检测到原版 Antigravity。"
    if requested or not sys.stdin.isatty():
        raise RuntimeError(f"{missing}请通过 --source 指定已安装或解压的应用目录。")
    entered = input(f"{missing}请输入 Antigravity 应用目录（回车取消）：").strip()
    if not entered:
        raise SystemExit("已取消安装。")
    if len(entered) > 1 and entered[0] == entered[-1] and entered[0] in {"'", '"'}:
        entered = entered[1:-1]
    return find_source(Path(entered))


def source_version(source):
    if sys.platform == "darwin":
        from platform_macos import MACOS_LAYOUTS, MACOS_X64_LAYOUTS, macho_arch
        with (source / "Contents/Info.plist").open("rb") as stream:
            info = plistlib.load(stream)
        if info.get("CFBundleIdentifier") != "com.google.antigravity":
            raise RuntimeError("请选择原版 Antigravity.app。")
        arch = macho_arch(source / "Contents/Resources/bin/language_server")
        layouts = MACOS_LAYOUTS if arch == "arm64" else MACOS_X64_LAYOUTS
        version = info.get("CFBundleShortVersionString")
        if version not in layouts:
            raise RuntimeError(f"暂不支持此版本：{version}（{arch}）。")
        return version
    if sys.platform == "win32":
        from platform_windows import identify_source_version
    else:
        from platform_linux import identify_source_version
    return identify_source_version(source)


def check_destination(source, target):
    if target == source or source in target.parents or target in source.parents:
        raise RuntimeError("独立版必须安装在原版应用目录之外。")
    if os.path.lexists(target):
        raise RuntimeError(f"已保留现有目录：{target}\n请用 --install-dir 选择其他安装位置。")


def destination_for(source, parent):
    name = DISPLAY_NAME + (".app" if sys.platform == "darwin" else "")
    target = parent.expanduser().resolve() / name
    if sys.stdin.isatty() and os.path.lexists(target):
        print(f"安装位置已有文件：{target}")
        alternate = input("要并排安装，请输入另一个父目录；按回车保留现有安装并退出：").strip()
        if not alternate:
            print("已保留现有安装。")
            raise SystemExit(0)
        target = Path(alternate).expanduser().resolve() / name
    check_destination(source, target)
    return target


def publish(built, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(target):
        raise FileExistsError(f"目标已存在：{target}")
    try:
        built.rename(target)
        return
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
    # A cross-volume copy can fail part-way through. Publish it only once complete.
    with tempfile.TemporaryDirectory(prefix=".agy-install-", dir=target.parent) as directory:
        staged = Path(directory) / target.name
        if sys.platform == "darwin":
            subprocess.run(["ditto", built, staged], check=True)
            subprocess.run(["codesign", "--verify", "--deep", "--strict", staged], check=True)
        else:
            shutil.copytree(built, staged, symlinks=True)
        if os.path.lexists(target):
            raise FileExistsError(f"目标已存在：{target}")
        staged.rename(target)


def install_standalone(source, parent, linux_server=None, ssh=True, powertools=None, *,
                       version=None, linux_server_arm64=None, bootstrap=None, ssh_arches=None):
    if PROJECT_ROOT.is_relative_to(source):
        raise RuntimeError("请将安装器解压到原版 Antigravity 应用目录之外。")
    target = destination_for(source, parent)
    if version is None:
        version = source_version(source)
    print(f"原版：Antigravity {version}（{source}）\n安装位置：{target}", flush=True)
    if ssh and linux_server is None and linux_server_arm64 is None and read_manifest().get("ssh_disabled"):
        ssh = False
    if bootstrap and ssh:
        supplied = {"x64": linux_server, "arm64": linux_server_arm64}
        native_linux = source_arch(source) if sys.platform == "linux" else None
        arches = ssh_arches or ["x64", "arm64"]
        if sys.platform == "win32":
            # Windows also needs its native WSL helper even when SSH targets a different CPU.
            wsl_arch = native_architecture("Windows") or source_arch(source)
            arches = normalize_ssh_arches([*arches, wsl_arch])
        servers = bootstrap.install_servers(version, supplied, arches, native_linux)
        linux_server, linux_server_arm64 = servers.get("x64"), servers.get("arm64")
    elif ssh and sys.platform != "linux":
        if linux_server is None:
            linux_server = bundled_server(version, "x64")
        if linux_server_arm64 is None:
            linux_server_arm64 = bundled_server(version, "arm64")
    elif ssh:
        from platform_linux import detect_source_arch
        arch = detect_source_arch(source)
        if arch == "arm64" and linux_server is None:
            linux_server = bundled_server(version, "x64")
        elif arch == "x64" and linux_server_arm64 is None:
            linux_server_arm64 = bundled_server(version, "arm64")
    if bootstrap:
        archive, checksums, build_env = prepare_dependencies(source, cache_dir=bootstrap.cache_dir, persistent_asar=True)
        bootstrap.configure_build(build_env, updating=False)
    else:
        archive, checksums, build_env = prepare_dependencies(source)
    dist = PROJECT_ROOT / "dist"
    dist.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".agy-installer-", dir=dist) as directory:
        built = Path(directory) / target.name
        command = [sys.executable, PROJECT_ROOT / "scripts/build_app.py", "--source", source,
                   "--electron-archive", archive, "--electron-checksums", checksums, "--output", built]
        if powertools:
            command.extend(["--powertools", powertools])
        if linux_server:
            command.extend(["--linux-server", linux_server])
        if linux_server_arm64:
            command.extend(["--linux-server-arm64", linux_server_arm64])
        if not ssh:
            command.append("--no-ssh")
        elif ssh_arches and sys.platform == "win32":
            command.extend(["--ssh-arches", ",".join(ssh_arches)])
        subprocess.run(command, check=True, env=build_env)
        publish(built, target)
    executable = target if sys.platform == "darwin" else target / (DISPLAY_NAME + ".exe" if sys.platform == "win32" else "agy-lab")
    print(f"安装完成。打开：{executable}", flush=True)
    return executable


def reveal_installed(executable):
    if sys.platform == "darwin":
        command = ["open", "-R", str(executable)]
    elif sys.platform == "win32":
        command = ["explorer.exe", "/select,", str(executable)]
    elif os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
        command = ["xdg-open", str(executable.parent)]
    else:
        return
    if shutil.which(command[0]):
        try:
            subprocess.Popen(command)
        except OSError as error:
            print(f"无法打开安装位置：{error}", file=sys.stderr)


def bundled_powertools():
    """Return the bundled Agy Powertools checkout, or None when the package has none."""
    path = PROJECT_ROOT / POWERTOOLS_ROOT
    return path if has_powertools_files(path) else None


def ask_powertools():
    """Ask interactively whether to enable the bundled Agy Powertools UI. Defaults to no."""
    if not sys.stdin.isatty():
        return False
    try:
        answer = input("是否启用 Agy Powertools 增强界面？[y/N]：").strip().lower()
    except EOFError:
        return False
    return answer in {"y", "yes", "是"}


def ask_ui_choice(*, has_powertools=True):
    """Ask interactively between native official multi-language UI and Agy Powertools."""
    if not sys.stdin.isatty() or not has_powertools:
        return "default"
    print("请选择界面模式：")
    print("  1. 原版原生界面（默认，已内置官方多语言自动识别）")
    print("  2. Agy Powertools 增强界面（用量统计、会话分支、官方多语言切换等）")
    while True:
        try:
            answer = input("请输入选项 [1/2]（默认 1）：").strip().lower()
        except EOFError:
            return "default"
        if answer in {"", "1", "en", "default"}:
            return "default"
        if answer in {"2", "powertools", "pt"}:
            return "powertools"
        print("请输入 1 或 2。")


def resolve_ui_selection(args, version=None, bootstrap=None):
    """Resolve the optional Agy Powertools path from CLI args and bundled resources."""
    powertools = args.powertools
    if bootstrap:
        if powertools is USE_BUNDLED_POWERTOOLS:
            return bootstrap.ui("powertools", version)
        if powertools is not None:
            return powertools
        if not args.no_powertools and bootstrap.ui_available("powertools", version):
            if ask_ui_choice(has_powertools=True) == "powertools":
                return bootstrap.ui("powertools", version)
        return None
    if powertools is USE_BUNDLED_POWERTOOLS:
        powertools = bundled_powertools()
        if powertools is None:
            raise RuntimeError("当前安装包未内置 Agy Powertools 资源。请通过 --powertools <目录> 指定。")
    elif powertools is None and not args.no_powertools:
        pt_dir = bundled_powertools()
        if pt_dir is not None and ask_ui_choice(has_powertools=True) == "powertools":
            powertools = pt_dir
    return powertools


def main():
    parser = argparse.ArgumentParser(description="Antigravity Lab 安装器")
    parser.add_argument("--source", type=Path, help="原版 Antigravity 的安装目录")
    parser.add_argument("--install-dir", type=Path, help="独立版的安装位置（父目录）")
    parser.add_argument(
        "--powertools", nargs="?", const=USE_BUNDLED_POWERTOOLS, default=None, type=Path,
        help="可选：启用 Agy Powertools 增强界面（可附带项目目录）",
    )
    parser.add_argument("--no-powertools", action="store_true", help="不启用 Agy Powertools，即使安装包已内置")
    parser.add_argument("--linux-server", type=Path, help="可选：同版本 Linux x64 语言服务")
    parser.add_argument("--linux-server-arm64", type=Path, help="可选：同版本 Linux ARM64 语言服务")
    parser.add_argument("--no-ssh", action="store_true", help="构建不支持 SSH 远程主机的版本")
    parser.add_argument("--ssh-arches", help="组件安装包按需选择 SSH 架构：x64、arm64 或 x64,arm64")
    args = parser.parse_args()
    if sys.version_info < (3, 10):
        parser.exit(1, "安装器需要 Python 3.10 或更高版本。请使用安装包内的启动脚本。\n")
    if sys.platform not in {"darwin", "win32", "linux"}:
        parser.exit(1, f"不支持的平台：{sys.platform}\n")
    source = find_source(args.source)
    version = source_version(source)
    parent = args.install_dir or install_parent()
    if sys.platform == "darwin" and not args.install_dir and (Path("/Applications") / f"{DISPLAY_NAME}.app").exists():
        parent = Path("/Applications")
    try:
        with open_bootstrap() as bootstrap:
            arches = None
            if args.ssh_arches is not None:
                arches = normalize_ssh_arches(args.ssh_arches)
                if not arches or not bootstrap or args.no_ssh or bootstrap.manifest.get("ssh_disabled"):
                    parser.error("--ssh-arches 需要支持 SSH 的组件安装包及非空架构列表。")
            powertools = resolve_ui_selection(args, version, bootstrap)
            executable = install_standalone(
                source, parent, args.linux_server, not args.no_ssh, powertools=powertools, version=version,
                linux_server_arm64=args.linux_server_arm64, bootstrap=bootstrap, ssh_arches=arches,
            )
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"安装失败：{error}\n")
    if sys.stdin.isatty():
        reveal_installed(executable)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError) as error:
        sys.exit(f"安装未完成：{error}")
    except (EOFError, KeyboardInterrupt):
        sys.exit("已取消安装。")
