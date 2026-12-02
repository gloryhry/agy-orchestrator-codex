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

from bundle_base import DISPLAY_NAME, PROJECT_ROOT
from bundled_resources import ZH_ROOT, bundled_server, read_manifest
from installer_dependencies import prepare_dependencies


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
        machine_apps = os.environ.get("ProgramW6432") or os.environ.get("ProgramFiles")
        return [DEFAULT_SOURCE, Path(machine_apps) / "Antigravity"] if machine_apps else [DEFAULT_SOURCE]
    from platform_linux import DEFAULT_SOURCE
    entries = [DEFAULT_SOURCE, PROJECT_ROOT.parent / "Antigravity-x64", Path("/opt/Antigravity"), Path("/opt/antigravity")]
    executable = shutil.which("antigravity")
    if executable:
        entries.insert(0, Path(executable).resolve().parent)
    return entries


def application_file():
    if sys.platform == "darwin":
        return Path("Contents/Resources/app.asar")
    return Path("resources/app.asar")


def find_source(requested):
    candidates = [requested.expanduser()] if requested else source_candidates()
    for source in candidates:
        if (source / application_file()).is_file():
            return source.resolve()
    if requested or not sys.stdin.isatty():
        raise RuntimeError("找不到原版 Antigravity。请通过 --source 指定已安装或解压的应用目录。")
    entered = input("未检测到原版。请输入 Antigravity 应用目录（回车取消）：").strip()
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
            subprocess.run(["codesign", "--verify", "--strict", staged], check=True)
        else:
            shutil.copytree(built, staged, symlinks=True)
        if os.path.lexists(target):
            raise FileExistsError(f"目标已存在：{target}")
        staged.rename(target)


def install_standalone(source, parent, zh=None, linux_server=None, ssh=True):
    if PROJECT_ROOT.is_relative_to(source):
        raise RuntimeError("请将安装器解压到原版 Antigravity 应用目录之外。")
    target = destination_for(source, parent)
    version = source_version(source)
    print(f"原版：Antigravity {version}（{source}）\n安装位置：{target}", flush=True)
    if ssh and linux_server is None and read_manifest().get("ssh_disabled"):
        ssh = False
    if ssh and linux_server is None and sys.platform != "linux":
        linux_server = bundled_server(version)
    archive, checksums, build_env = prepare_dependencies(source)
    dist = PROJECT_ROOT / "dist"
    dist.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".agy-installer-", dir=dist) as directory:
        built = Path(directory) / target.name
        command = [sys.executable, PROJECT_ROOT / "scripts/build_app.py", "--source", source,
                   "--electron-archive", archive, "--electron-checksums", checksums, "--output", built]
        if zh:
            command.extend(["--zh", zh])
        if linux_server:
            command.extend(["--linux-server", linux_server])
        if not ssh:
            command.append("--no-ssh")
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


def bundled_zh():
    """Return the bundled Chinese UI checkout, or None when the package has none."""
    path = PROJECT_ROOT / ZH_ROOT
    return path if all((path / name).is_dir() for name in ("src", "runtime", "locales")) else None


def ask_chinese():
    """Ask interactively whether to enable the bundled Chinese UI. Defaults to no."""
    if not sys.stdin.isatty():
        return False
    try:
        answer = input("是否启用中文界面？[y/N]：").strip().lower()
    except (EOFError, KeyboardInterrupt):
        return False
    return answer in {"y", "yes", "是"}


def main():
    parser = argparse.ArgumentParser(description="Antigravity Lab 安装器")
    parser.add_argument("--source", type=Path, help="原版 Antigravity 的安装目录")
    parser.add_argument("--install-dir", type=Path, help="独立版的安装位置（父目录）")
    parser.add_argument("--zh", type=Path, help="可选：antigravity-zh 项目目录（覆盖安装包内置资源）")
    parser.add_argument("--no-zh", action="store_true", help="不启用中文界面，即使安装包已内置")
    parser.add_argument("--linux-server", type=Path, help="可选：同版本 Linux x64 语言服务（macOS / Windows）")
    parser.add_argument("--no-ssh", action="store_true", help="构建不支持 SSH 远程主机的版本")
    args = parser.parse_args()
    if sys.version_info < (3, 10):
        parser.exit(1, "安装器需要 Python 3.10 或更高版本。请使用安装包内的启动脚本。\n")
    if sys.platform not in {"darwin", "win32", "linux"}:
        parser.exit(1, f"不支持的平台：{sys.platform}\n")
    if args.linux_server and sys.platform == "linux":
        parser.error("Linux 桌面版已经包含语言服务。")
    zh = args.zh
    if zh is None and not args.no_zh and bundled_zh():
        zh = bundled_zh() if ask_chinese() else None
    parent = args.install_dir or install_parent()
    if sys.platform == "darwin" and not args.install_dir and (Path("/Applications") / f"{DISPLAY_NAME}.app").exists():
        parent = Path("/Applications")
    executable = install_standalone(find_source(args.source), parent, zh, args.linux_server, not args.no_ssh)
    if sys.stdin.isatty():
        reveal_installed(executable)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError) as error:
        sys.exit(f"安装未完成：{error}")
    except (EOFError, KeyboardInterrupt):
        sys.exit("已取消安装。")
