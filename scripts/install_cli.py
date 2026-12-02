#!/usr/bin/env python3
"""Install the independent Antigravity Lab terminal command."""

import argparse
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_cli import google_login_target, patch_cli  # noqa: E402

SUPPORTED_CLI_VERSION = "1.5.16"
PRODUCT = "Antigravity Lab CLI"
PROJECT_ROOT = Path(__file__).resolve().parents[1]
STAGING_PREFIX = ".agy-cli-install-"
LAUNCHER = PROJECT_ROOT / "lab" / "cli-launcher.cjs"


def default_install_dir():
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "AGY Lab CLI"
    if sys.platform == "win32":
        return Path(os.environ["LOCALAPPDATA"]) / "AGY Lab CLI"
    data = os.environ.get("XDG_DATA_HOME")
    return (Path(data) if data else Path.home() / ".local" / "share") / "agy-lab"


def default_bin_dir():
    if sys.platform == "win32":
        return Path(os.environ["LOCALAPPDATA"]) / "agy-lab" / "bin"
    return Path.home() / ".local" / "bin"


def find_executable(requested, name):
    result = str(requested.expanduser()) if requested else shutil.which(name)
    if not result or not Path(result).is_file():
        raise RuntimeError(f"找不到 {name}。请先安装它或指定其路径。")
    return Path(os.path.abspath(result))


def check_node(node):
    result = subprocess.run([str(node), "--version"], capture_output=True, text=True, timeout=10, check=True)
    version = result.stdout.strip().lstrip("v").split(".")
    if not version[0].isdigit() or int(version[0]) < 22:
        raise RuntimeError("agy-lab 需要 Node.js 22 或更新版本。")


def check_cli(source):
    # --version runs with an empty user profile, not the user's authenticated CLI state.
    with tempfile.TemporaryDirectory(prefix="agy-lab-version-") as temporary:
        env = {
            "HOME": temporary, "USERPROFILE": temporary, "APPDATA": temporary,
            "LOCALAPPDATA": temporary, "XDG_CONFIG_HOME": temporary,
            "TEMP": temporary, "TMP": temporary, "TMPDIR": temporary,
            "PATH": os.environ.get("PATH", ""), "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
        }
        if "SYSTEMROOT" in os.environ:
            env["SYSTEMROOT"] = os.environ["SYSTEMROOT"]
        result = subprocess.run([str(source), "--version"], cwd=temporary, env=env,
                                capture_output=True, text=True, timeout=10, check=True)
    version = result.stdout.strip()
    if version != SUPPORTED_CLI_VERSION:
        raise RuntimeError(f"目前支持 agy {SUPPORTED_CLI_VERSION}，检测到 {version!r}。")


def entry_text(node, launcher, windows):
    if windows:
        def batch_path(value):
            text = str(value)
            if any(char in text for char in '"\r\n'):
                raise RuntimeError("安装路径含有无法用于命令脚本的字符。")
            return text.replace("%", "%%")

        node_path, launcher_path = batch_path(node), batch_path(launcher)
        lines = [f"@rem {PRODUCT}", "@echo off"]
        if not (node_path.isascii() and launcher_path.isascii()):
            # Batch reads UTF-8 paths in the console's code page. Restore the user's
            # code page before Node starts so the interactive session keeps its encoding.
            lines += [
                "setlocal DisableDelayedExpansion",
                'set "AGY_LAB_SAVED_CP="',
                "for /f \"tokens=2 delims=:.\" %%C in ('chcp') do set \"AGY_LAB_SAVED_CP=%%C\"",
                "chcp 65001 >nul",
                f'set "AGY_LAB_NODE_PATH={node_path}"',
                f'set "AGY_LAB_LAUNCHER_PATH={launcher_path}"',
                "if defined AGY_LAB_SAVED_CP chcp %AGY_LAB_SAVED_CP% >nul",
            ]
            node_path, launcher_path = "%AGY_LAB_NODE_PATH%", "%AGY_LAB_LAUNCHER_PATH%"
        return "\r\n".join([*lines, f'"{node_path}" "{launcher_path}" %*', "exit /b %errorlevel%", ""])
    return f"#!/bin/sh\n# {PRODUCT}\nexec {shlex.quote(str(node))} {shlex.quote(str(launcher))} \"$@\"\n"


def portable_entry_text(windows):
    if windows:
        return f"@rem {PRODUCT}\r\n@echo off\r\nnode \"%~dp0cli-launcher.cjs\" %*\r\nexit /b %errorlevel%\r\n"
    return f'#!/bin/sh\n# {PRODUCT}\nexec node "$(dirname "$0")/cli-launcher.cjs" "$@"\n'


REQUIRE = re.compile(r"""\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)""")
BUILTINS = {"buffer", "child_process", "crypto", "events", "fs", "http", "https", "os",
            "path", "process", "readline", "stream", "string_decoder", "url", "util", "zlib"}


def cli_modules(launcher):
    """Collect local dependencies needed by the CLI, excluding desktop-only modules."""
    root = launcher.parent.resolve()
    pending = [launcher.resolve()]
    files = {}
    while pending:
        current = pending.pop()
        if not current.is_relative_to(root):
            raise RuntimeError("CLI 模块必须位于同一源码目录。")
        relative = Path("cli-launcher.cjs") if current == launcher.resolve() else current.relative_to(root)
        if relative in files:
            continue
        if not current.is_file():
            raise RuntimeError(f"缺少 CLI 模块：{relative}")
        files[relative] = current
        for dependency in REQUIRE.findall(current.read_text(encoding="utf-8")):
            if dependency.startswith("./") or dependency.startswith("../"):
                candidate = (current.parent / dependency).resolve()
                if not candidate.suffix:
                    candidate = candidate.with_suffix(".cjs")
                pending.append(candidate)
            elif not dependency.startswith("node:") and dependency not in BUILTINS:
                raise RuntimeError(f"CLI 包含不支持的模块依赖：{dependency}")
    return files


def is_owned_entry(file, windows):
    with file.open("r", encoding="utf-8") as stream:
        first = stream.readline().rstrip("\r\n")
        if windows:
            return first == f"@rem {PRODUCT}"
        return first == "#!/bin/sh" and stream.readline().rstrip("\r\n") == f"# {PRODUCT}"


def check_existing(cli_dir, entry, source, windows):
    if source == cli_dir or cli_dir in source.parents:
        raise RuntimeError("请选择原版 agy，不能将 Lab 副本作为安装源。")
    marker = cli_dir / "install.json"
    if marker.exists():
        with marker.open(encoding="utf-8") as stream:
            if json.load(stream).get("product") != PRODUCT:
                raise RuntimeError(f"无法覆盖未知目录：{cli_dir}")
    elif cli_dir.exists() and any(not path.name.startswith(STAGING_PREFIX) for path in cli_dir.iterdir()):
        # An installer killed during its first run leaves only its staging directory.
        raise RuntimeError(f"无法覆盖未知目录：{cli_dir}")
    if entry and os.path.lexists(entry) and (entry.is_symlink() or not entry.is_file() or not is_owned_entry(entry, windows)):
        raise RuntimeError(f"命令已存在，已保留：{entry}")


def install(source, cli_dir, bin_dir, node, launcher_source=LAUNCHER, *, portable=False):
    target = google_login_target(source, SUPPORTED_CLI_VERSION)
    foreign = target is not None and target != sys.platform
    if foreign and not portable:
        raise RuntimeError("不同平台的 CLI 只能用 --output 构建为独立目录。")
    windows = (target or sys.platform) == "win32"
    executable = cli_dir / "bin" / ("agy.exe" if windows else "agy")
    launcher = cli_dir / "cli-launcher.cjs"
    marker = cli_dir / "install.json"
    command = "agy-lab.cmd" if windows else "agy-lab"
    entry = None if portable else bin_dir / command
    if portable and cli_dir.exists() and any(cli_dir.iterdir()):
        raise RuntimeError(f"构建目录必须为空：{cli_dir}")
    check_existing(cli_dir, entry, source, windows)
    check_node(node)
    # For a foreign target the exact official executable digest identifies the version.
    if not foreign:
        check_cli(source)
    modules = cli_modules(launcher_source)

    cli_dir.mkdir(parents=True, exist_ok=True)
    if entry:
        bin_dir.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=STAGING_PREFIX, dir=cli_dir))
    pending_entry = None
    installed = []
    keep_staging = False
    try:
        staged_executable = staging / executable.name
        shutil.copy2(source, staged_executable)
        staged_executable.chmod(staged_executable.stat().st_mode | stat.S_IXUSR)
        if target:
            patch_cli(staged_executable, SUPPORTED_CLI_VERSION, target)
            if not foreign:
                check_cli(staged_executable)
        staged_modules = staging / "modules"
        staged_modules.mkdir()
        module_targets = []
        for relative, module in modules.items():
            staged_module = staged_modules / relative
            staged_module.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(module, staged_module)
            module_targets.append((staged_module, cli_dir / relative))
        staged_command = staging / "command"
        with staged_command.open("w", encoding="utf-8", newline="") as stream:
            stream.write(portable_entry_text(windows))
        staged_command.chmod(0o755)
        staged_marker = staging / "marker"
        staged_marker.write_text(json.dumps({"product": PRODUCT, "version": SUPPORTED_CLI_VERSION,
                                             "googleLogin": target is not None}) + "\n", encoding="utf-8")
        targets = [(staged_executable, executable), *module_targets,
                   (staged_command, cli_dir / command), (staged_marker, marker)]
        if entry:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="", delete=False,
                                             prefix=".agy-lab-", dir=bin_dir) as stream:
                pending_entry = Path(stream.name)
                stream.write(entry_text(node, launcher, windows))
            pending_entry.chmod(0o755)
            targets.append((pending_entry, entry))
        for index, (staged, target) in enumerate(targets):
            backup = staging / f"previous-{index}"
            existed = target.exists()
            if existed:
                shutil.copy2(target, backup)
            target.parent.mkdir(parents=True, exist_ok=True)
            os.replace(staged, target)
            installed.append((target, backup if existed else None))
        pending_entry = None
    except (Exception, KeyboardInterrupt) as error:
        failures = []
        for target, backup in reversed(installed):
            try:
                if backup:
                    os.replace(backup, target)
                else:
                    target.unlink()
            except OSError as undo_error:
                failures.append(f"{target}: {undo_error}")
        if failures:
            keep_staging = True
            raise RuntimeError(f"安装失败且回滚未完成，备份保留在 {staging}：{'; '.join(failures)}") from error
        raise
    finally:
        if pending_entry:
            pending_entry.unlink(missing_ok=True)
        if not keep_staging:
            shutil.rmtree(staging)
    return entry or (cli_dir / command)


def interrupt_on_termination():
    """Let closing the terminal or a plain kill run the installer's rollback and cleanup."""
    def interrupt(_signal, _frame):
        raise KeyboardInterrupt

    for name in ("SIGTERM", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), interrupt)


def main():
    interrupt_on_termination()
    parser = argparse.ArgumentParser(description="安装独立的 agy-lab 终端命令")
    parser.add_argument("--source", type=Path, help="官方 agy 可执行文件；默认从 PATH 查找")
    parser.add_argument("--bin-dir", type=Path, help="agy-lab 命令存放目录")
    parser.add_argument("--output", type=Path, help="构建到空目录；该目录可复制到有 Node.js 22 的同平台机器")
    args = parser.parse_args()
    try:
        source = find_executable(args.source, "agy").resolve()
        # The command keeps the path as found: package managers replace the versioned target.
        node = find_executable(None, "node")
        if args.output and args.bin_dir:
            raise RuntimeError("--output 与 --bin-dir 不能同时指定。")
        directory = (args.output or default_install_dir()).expanduser().resolve()
        entry = install(source, directory, (args.bin_dir or default_bin_dir()).expanduser().resolve(),
                        node, portable=bool(args.output))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"安装失败：{error}\n")
    if args.output:
        print(f"已构建：{entry}")
        print("可复制目录到同平台的其他机器；运行时需要 Node.js 22 或更新版本。")
    else:
        print(f"已安装：{entry}")
        print("请确保该目录在 PATH 中，然后运行 agy-lab。")


if __name__ == "__main__":
    main()
