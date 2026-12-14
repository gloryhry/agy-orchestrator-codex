#!/usr/bin/env python3
"""Non-interactive build entry point invoked by the built-in desktop updater."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_base import DISPLAY_NAME, PROJECT_ROOT, WSL_HELPER_FILES, assert_ui_exclusive, read_lab_version  # noqa: E402
from bundled_resources import bundled_server  # noqa: E402
from install import bundled_powertools, bundled_zh, publish, source_version  # noqa: E402
from installer_dependencies import cache_linux_server, cached_linux_server, prepare_dependencies  # noqa: E402
from installer_host import native_architecture  # noqa: E402


def emit(enabled, stage, message, **extra):
    if enabled:
        print(json.dumps({"stage": stage, "message": message, **extra}, ensure_ascii=False), flush=True)
    else:
        print(message, flush=True)


def resolve_linux_server(version, requested, cache_dir, arch="x64"):
    if requested is not None:
        return cache_linux_server(requested, version, cache_dir, arch=arch) or requested
    bundled = bundled_server(version, arch)
    if bundled is not None:
        return cache_linux_server(bundled, version, cache_dir, arch=arch) or bundled
    return cached_linux_server(version, cache_dir, arch=arch)


def resolve_remote_servers(version, requested, cache_dir, *, desktop_arch, wsl_arch, ssh):
    if not ssh and not wsl_arch:
        return {}
    resolved = {}
    for arch, server in requested.items():
        if sys.platform == "linux" and arch == desktop_arch and server is None:
            continue
        resolved[arch] = resolve_linux_server(version, server, cache_dir, arch=arch)
    if wsl_arch and not resolved.get(wsl_arch):
        raise RuntimeError(f"缺少与 Antigravity {version} 匹配的 Linux {wsl_arch} 语言服务，无法保留 WSL。")
    if ssh and sys.platform != "linux" and not any(resolved.values()):
        raise RuntimeError(f"缺少与 Antigravity {version} 匹配的 Linux 语言服务，无法构建 SSH 版本。")
    return resolved


def update_source_arch(source, expected_arch):
    if sys.platform == "win32":
        from platform_windows import detect_source_arch
        arch = detect_source_arch(source)
    elif sys.platform == "linux":
        from platform_linux import detect_source_arch
        arch = detect_source_arch(source)
    elif sys.platform == "darwin" and expected_arch is not None:
        from platform_macos import macho_arch
        arch = macho_arch(source / "Contents" / "Resources" / "bin" / "language_server")
    else:
        arch = None
    if expected_arch is not None and arch != expected_arch:
        raise RuntimeError(
            f"本机原版 Antigravity 为 {arch}，与当前 Antigravity Lab（{expected_arch}）架构不一致。"
            "请使用同架构原版更新，或前往发布页手动安装。"
        )
    return arch


def staged_desktop_arch(built):
    if sys.platform == "win32":
        from bundle_login import pe_arch
        return pe_arch(built / f"{DISPLAY_NAME}.exe")
    if sys.platform == "linux":
        from bundle_binary import elf_arch
        return elf_arch(built / DISPLAY_NAME)
    from platform_macos import macho_arch
    return macho_arch(built / "Contents" / "MacOS" / DISPLAY_NAME)


def update_build(
    source, cache_dir, output_staged, *, zh=False, powertools=False, ssh=True, wsl=None,
    linux_server=None, linux_server_arm64=None, json_progress=False, expected_arch=None, preferred_wsl_arch=None,
):
    assert_ui_exclusive(zh, powertools)
    source = Path(source).expanduser().resolve()
    cache_dir = Path(cache_dir).expanduser().resolve()
    output_staged = Path(output_staged).expanduser().resolve()

    if PROJECT_ROOT.is_relative_to(source):
        raise RuntimeError("更新工作目录不能位于原版 Antigravity 目录之内。")
    if output_staged == source or source in output_staged.parents or output_staged in source.parents:
        raise RuntimeError("更新暂存目录必须位于原版 Antigravity 目录之外。")
    if os.path.lexists(output_staged):
        raise RuntimeError(f"更新暂存路径已存在：{output_staged}")

    emit(json_progress, "verify_source", "正在核验原版 Antigravity…")
    version = source_version(source)
    desktop_arch = update_source_arch(source, expected_arch)

    zh_dir = None
    if zh:
        zh_dir = bundled_zh()
        if zh_dir is None:
            raise RuntimeError("当前更新包未内置中文界面资源。")

    powertools_dir = None
    if powertools:
        powertools_dir = bundled_powertools()
        if powertools_dir is None:
            raise RuntimeError("当前更新包未内置 Agy Powertools 资源。")

    windows = sys.platform == "win32"
    if wsl and not windows:
        raise RuntimeError("WSL 功能只能在 Windows 上构建。")
    # Old updaters did not pass a separate WSL flag. Keep their default for full packages.
    include_wsl = windows and (ssh if wsl is None else wsl)
    has_wsl_helpers = include_wsl and all((PROJECT_ROOT / "lab" / name).is_file() for name in WSL_HELPER_FILES)
    if wsl and not has_wsl_helpers:
        raise RuntimeError("当前更新包未内置 WSL 助手，不能保留已安装版本的 WSL 功能。")

    wsl_arch = (preferred_wsl_arch or native_architecture("Windows") or desktop_arch) if include_wsl else None
    resolved = resolve_remote_servers(
        version, {"x64": linux_server, "arm64": linux_server_arm64}, cache_dir,
        desktop_arch=desktop_arch, wsl_arch=wsl_arch, ssh=ssh,
    )

    emit(json_progress, "prepare_deps", "正在准备构建依赖（复用本机缓存）…")
    archive, checksums, build_env = prepare_dependencies(source, cache_dir=cache_dir, persistent_asar=True)
    build_env["PYTHONUTF8"] = "1"
    build_env["PYTHONIOENCODING"] = "utf-8"

    dist = PROJECT_ROOT / "dist"
    dist.mkdir(exist_ok=True)
    app_name = DISPLAY_NAME + (".app" if sys.platform == "darwin" else "")

    emit(json_progress, "build", f"正在构建 AGY Lab {read_lab_version()}（Antigravity {version}）…")
    with tempfile.TemporaryDirectory(prefix=".agy-update-build-", dir=dist) as directory:
        built = Path(directory) / app_name
        command = [
            sys.executable,
            str(PROJECT_ROOT / "scripts" / "build_app.py"),
            "--source", str(source),
            "--electron-archive", str(archive),
            "--electron-checksums", str(checksums),
            "--output", str(built),
        ]
        if zh_dir is not None:
            command.extend(["--zh", str(zh_dir)])
        if powertools_dir is not None:
            command.extend(["--powertools", str(powertools_dir)])
        if resolved.get("x64") is not None:
            command.extend(["--linux-server", str(resolved["x64"])])
        if resolved.get("arm64") is not None:
            command.extend(["--linux-server-arm64", str(resolved["arm64"])])
        if not ssh:
            command.append("--no-ssh")
        if windows and wsl is False and any(resolved.values()):
            command.append("--no-wsl-helpers")
        completed = subprocess.run(
            command, env=build_env, capture_output=True, text=True, encoding="utf-8", errors="replace",
        )
        if completed.stdout:
            sys.stderr.write(completed.stdout)
        if completed.stderr:
            sys.stderr.write(completed.stderr)
        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout or "").strip()
            lines = [line.strip() for line in detail.splitlines() if line.strip()]
            message = lines[-1] if lines else f"构建脚本退出（退出码 {completed.returncode}）。"
            raise RuntimeError(message)

        # The original can update while dependencies are prepared. Older launchers
        # do not check the staged executable, so verify it before returning it.
        if expected_arch is not None:
            desktop_arch = staged_desktop_arch(built)
            if desktop_arch != expected_arch:
                raise RuntimeError(f"新构建的 Antigravity Lab（{desktop_arch}）与当前安装（{expected_arch}）架构不一致。")
        emit(json_progress, "stage", "正在校验并暂存新版本…")
        publish(built, output_staged)

    result = {
        "staged": str(output_staged),
        "labVersion": read_lab_version(),
        "antigravityVersion": version,
        "zh": zh_dir is not None,
        "powertools": powertools_dir is not None,
        "ssh": ssh,
        "wsl": has_wsl_helpers,
    }
    if desktop_arch is not None:
        result["arch"] = desktop_arch
    emit(json_progress, "done", "新版本已就绪。", **result)
    return result


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass
    parser = argparse.ArgumentParser(description="Build an updated AGY Lab into a staging path.")
    parser.add_argument("--source", type=Path, required=True, help="Official Antigravity directory")
    parser.add_argument("--cache-dir", type=Path, required=True, help="Persistent updater cache directory")
    parser.add_argument("--output-staged", type=Path, required=True, help="Staging destination for the rebuilt app")
    parser.add_argument("--zh", dest="zh", action="store_true", help="Enable bundled Chinese UI")
    parser.add_argument("--no-zh", dest="zh", action="store_false", help="Disable Chinese UI")
    parser.set_defaults(zh=False)
    parser.add_argument("--powertools", dest="powertools", action="store_true", help="Enable bundled Agy Powertools UI")
    parser.add_argument("--no-powertools", dest="powertools", action="store_false", help="Disable Agy Powertools UI")
    parser.set_defaults(powertools=False)
    parser.add_argument("--ssh", dest="ssh", action="store_true", help="Enable SSH support")
    parser.add_argument("--no-ssh", dest="ssh", action="store_false", help="Disable SSH support")
    parser.add_argument("--wsl", dest="wsl", action="store_true", help="Preserve Windows WSL support")
    parser.add_argument("--no-wsl", dest="wsl", action="store_false", help="Build without Windows WSL helpers")
    parser.set_defaults(ssh=True, wsl=None)
    parser.add_argument("--linux-server", type=Path, help="Optional Linux x64 language server path")
    parser.add_argument("--linux-server-arm64", type=Path, help="Optional Linux ARM64 language server path")
    parser.add_argument("--json-progress", action="store_true", help="Emit structured JSON lines on stdout")
    args = parser.parse_args()
    expected_arch = os.environ.get("AGY_LAB_UPDATE_CURRENT_ARCH")
    # Released Windows/Linux updaters through v1.1.2 only ran in x64 Lab builds.
    if expected_arch is None and args.json_progress and sys.platform in {"win32", "linux"}:
        expected_arch = "x64"
    try:
        update_build(
            args.source,
            args.cache_dir,
            args.output_staged,
            zh=args.zh,
            powertools=args.powertools,
            ssh=args.ssh,
            wsl=args.wsl,
            linux_server=args.linux_server,
            linux_server_arm64=args.linux_server_arm64,
            json_progress=args.json_progress,
            expected_arch=expected_arch,
            preferred_wsl_arch=os.environ.get("AGY_LAB_UPDATE_WSL_ARCH") or None,
        )
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        if args.json_progress:
            emit(True, "error", str(error))
        else:
            print(f"构建失败：{error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
