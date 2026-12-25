#!/usr/bin/env python3
"""Build a verified standalone AGY Lab directory for Linux."""

import argparse
import hashlib
import json
import shutil
import tempfile
from pathlib import Path

from bundle_base import (
    ANTIGRAVITY_2360_ASAR_SHA256, ANTIGRAVITY_2370_ASAR_SHA256, ANTIGRAVITY_2380_ASAR_SHA256,
    ANTIGRAVITY_2390_ASAR_SHA256, ANTIGRAVITY_2400_ASAR_SHA256, ANTIGRAVITY_2411_ASAR_SHA256,
    ANTIGRAVITY_2412_ASAR_SHA256, ANTIGRAVITY_2420_ASAR_SHA256, ANTIGRAVITY_2430_ASAR_SHA256,
    ANTIGRAVITY_2431_ASAR_SHA256,
    ANTIGRAVITY_2390_UNPACKED_TREE_SHA256, ANTIGRAVITY_UNPACKED_TREE_SHA256,
    DEFAULT_CHECKSUMS, DISPLAY_NAME, LINUX_SOURCE_LAUNCHERS, PROJECT_ROOT, assert_ui_exclusive, bundle_chinese,
    bundle_context_speed, bundle_powertools, extract_zip_safely, find_asar, has_linux_source_launcher, install_lab, patch_preload_powertools,
    run, sha256_file, tree_sha256, verified_electron_archive, write_build_info,
)
from bundle_binary import elf_arch
from bundle_linux import ELF64Image, VERSIONS
from bundle_linux_server import (
    LINUX_ARM64_SERVER_SHA256, LINUX_SERVER_NAME, LINUX_X64_SERVER_SHA256,
    bundle_linux_servers, patch_linux_server, write_linux_server_metadata,
)
from bundle_source_check import source_asar_hash_hint, source_component_hash_hint
from renderer_patch import patch_desktop_renderer


DEFAULT_SOURCE = PROJECT_ROOT / "build" / "source" / "Antigravity-x64"
EXPECTED_ELECTRON_VERSION = "44.9.1"
DEFAULT_ARCHIVE = PROJECT_ROOT / "build" / "source" / f"electron-v{EXPECTED_ELECTRON_VERSION}-linux-x64.zip"
DEFAULT_OUTPUT = PROJECT_ROOT / "dist" / DISPLAY_NAME
LINUX_EXECUTABLE_NAMES = ("antigravity-app", "antigravity")
LINUX_APP_SHA256 = {
    **{version: entry["files"]["app.asar"] for version, entry in VERSIONS.items()},
    "2.38.0": ANTIGRAVITY_2380_ASAR_SHA256,
    "2.39.0": ANTIGRAVITY_2390_ASAR_SHA256,
    "2.40.0": ANTIGRAVITY_2400_ASAR_SHA256,
    "2.41.1": ANTIGRAVITY_2411_ASAR_SHA256,
    "2.41.2": ANTIGRAVITY_2412_ASAR_SHA256,
    "2.42.0": ANTIGRAVITY_2420_ASAR_SHA256,
    "2.43.0": ANTIGRAVITY_2430_ASAR_SHA256,
    "2.43.1": ANTIGRAVITY_2431_ASAR_SHA256,
}
LINUX_ARM64_APP_SHA256 = {
    "2.39.0": ANTIGRAVITY_2390_ASAR_SHA256,
    "2.40.0": ANTIGRAVITY_2400_ASAR_SHA256,
    "2.41.1": ANTIGRAVITY_2411_ASAR_SHA256,
    "2.41.2": ANTIGRAVITY_2412_ASAR_SHA256,
    "2.42.0": ANTIGRAVITY_2420_ASAR_SHA256,
    "2.43.0": ANTIGRAVITY_2430_ASAR_SHA256,
    "2.43.1": ANTIGRAVITY_2431_ASAR_SHA256,
}
LINUX_UNPACKED_TREE_SHA256 = {
    **{version: entry["unpacked_sha256"] for version, entry in VERSIONS.items()},
    "2.38.0": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.39.0": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
    "2.40.0": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
    "2.41.1": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
    "2.41.2": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
    "2.42.0": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
    "2.43.0": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
    "2.43.1": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
}


def has_linux_executable(source):
    return any((source / name).is_file() and not (source / name).is_symlink() for name in LINUX_EXECUTABLE_NAMES)


def detect_source_arch(source):
    server = source / "resources" / "bin" / LINUX_SERVER_NAME
    return elf_arch(server) if server.is_file() else "x64"


def discover_source():
    for name in LINUX_SOURCE_LAUNCHERS:
        executable = shutil.which(name)
        if not executable:
            continue
        source = Path(executable).resolve().parent
        if (source / "resources/app.asar").is_file() and (source / "resources/bin" / LINUX_SERVER_NAME).is_file():
            return source
    raise RuntimeError("Cannot find Antigravity App on PATH; specify --source with an extracted official App directory")


def tree_sha256(root, *, normalized=False):
    """Use the shared case-insensitive path order for newer input registries."""
    if not root.is_dir() or root.is_symlink():
        raise RuntimeError(f"Missing or linked input directory: {root}")
    digest = hashlib.sha256()
    order = (lambda p: [part.lower() for part in p.relative_to(root).parts]) if normalized else None
    for path in sorted(root.rglob("*"), key=order):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise RuntimeError(f"Unsupported input file type: {path}")
        if path.is_file():
            digest.update(path.relative_to(root).as_posix().encode() + b"\0")
            digest.update(bytes.fromhex(sha256_file(path)))
    return digest.hexdigest()


def identify_source_version(source):
    source = Path(source)
    if not has_linux_executable(source):
        raise RuntimeError("The source must be an extracted Linux Antigravity directory")
    resources = source / "resources"
    if resources.is_symlink() or (resources / "app.asar").is_symlink():
        raise RuntimeError("Linked source resources are unsupported")
    arch = detect_source_arch(source)
    hashes = dict(LINUX_APP_SHA256 if arch == "x64" else LINUX_ARM64_APP_SHA256)
    if arch == "x64":
        hashes.update({version: entry["files"]["app.asar"] for version, entry in VERSIONS.items()})
    archive = resources / "app.asar"
    digest = sha256_file(archive)
    versions = [version for version, expected in hashes.items() if expected == digest]
    if len(versions) != 1:
        raise RuntimeError(
            f"resources/app.asar does not match a supported official Linux {arch} SHA-256\n"
            + source_asar_hash_hint(archive, hashes, digest)
        )
    return versions[0]


def identify_verified_source(source):
    source = Path(source)
    version = identify_source_version(source)
    resources = source / "resources"
    arch = detect_source_arch(source)
    server_path = resources / "bin" / LINUX_SERVER_NAME
    if server_path.is_symlink() or not server_path.is_file():
        raise RuntimeError(f"Missing or linked official input file: resources/bin/{LINUX_SERVER_NAME}")
    server_hashes = LINUX_X64_SERVER_SHA256 if arch == "x64" else LINUX_ARM64_SERVER_SHA256
    expected_server = None
    if arch == "x64" and version in VERSIONS:
        expected_server = VERSIONS[version]["files"]["bin/language_server"]
    if expected_server is None:
        expected_server = server_hashes.get(version)
    actual_server = sha256_file(server_path)
    if expected_server is None or actual_server != expected_server:
        raise RuntimeError(
            f"resources/bin/{LINUX_SERVER_NAME} SHA-256 mismatch: "
            f"expected {expected_server}, found {actual_server}\n" + source_component_hash_hint()
        )
    bin_dir = resources / "bin"
    if bin_dir.is_symlink() or sorted(path.name for path in bin_dir.iterdir()) != [LINUX_SERVER_NAME]:
        raise RuntimeError("Unexpected files in resources/bin")
    unpacked = resources / "app.asar.unpacked"
    legacy = arch == "x64" and version in VERSIONS
    actual_tree = tree_sha256(unpacked, normalized=not legacy)
    expected_tree = (
        VERSIONS[version]["unpacked_sha256"] if legacy
        else LINUX_UNPACKED_TREE_SHA256[version]
    )
    if actual_tree != expected_tree:
        raise RuntimeError(
            "resources/app.asar.unpacked SHA-256 tree mismatch: "
            f"expected {expected_tree}, found {actual_tree}\n" + source_component_hash_hint()
        )
    if arch == "x64":
        with server_path.open("rb") as stream:
            ELF64Image(stream)
    return version


def patch_linux_runtime(app_root):
    from bundle_base import replace_once, update_file

    def tray(source):
        return replace_once(
            source, "    tray = new electron_1.Tray(icon);",
            '    try { tray = new electron_1.Tray(icon); }\n'
            '    catch (error) { console.warn("[agy-lab] Tray unavailable:", error.message); return; }',
            "tray creation",
        )

    update_file(app_root / "dist/tray.js", tray)

    def window(source):
        old_controls = "    const customWindowControls = "
        modern_controls = "    const drawWindowControls = "
        modern = modern_controls + "!isMacOS();"
        patterns = (
            old_controls + "(0, customWindowControls_1.isCustomWindowControlsEnabled)() && !isSshWindow;",
            old_controls + "!isSshWindow && isCustomWindowControlsEnabled(storageManager);",
            modern,
        )
        matches = [pattern for pattern in patterns for _ in range(source.count(pattern))]
        if len(matches) != 1:
            raise RuntimeError(f"Unsupported runtime: expected one Linux window controls, found {len(matches)}")
        replacement = modern_controls if matches[0] == modern else old_controls
        source = replace_once(
            source, matches[0],
            replacement + "false; // Linux uses the native title bar and application menu.",
            "Linux window controls",
        )
        if matches[0] == modern:
            # 2.41.1 already disables the Electron overlay in its window options.
            return replace_once(
                source, "        titleBarStyle: 'hidden',\n        titleBarOverlay: false,",
                "        titleBarStyle: 'default',\n        titleBarOverlay: false,", "Linux native title bar",
            )
        source = replace_once(source, "        titleBarStyle: 'hidden',", "        titleBarStyle: 'default',", "Linux native title bar")
        return replace_once(
            source, "    let win;\n", "    windowOptions.titleBarOverlay = false;\n    let win;\n",
            "Linux title bar overlay",
        )

    update_file(app_root / "dist/utils.js", window)


def build(source, archive, checksums, output, zh_project=None, context_speed_project=None, edition="basic", *,
          ssh=True, powertools_project=None, linux_server=None, linux_server_arm64=None):
    assert_ui_exclusive(zh_project is not None, powertools_project is not None)
    if edition not in ("basic", "enhanced"):
        raise ValueError("edition must be basic or enhanced")
    if edition == "enhanced" and (context_speed_project is None or (zh_project is None and powertools_project is None)):
        raise ValueError("enhanced Linux builds require context-speed and either Chinese UI or Powertools sources")
    if not ssh and (linux_server is not None or linux_server_arm64 is not None):
        raise RuntimeError("Extra Linux servers are only used for SSH hosts; drop them or --no-ssh")

    source = Path(source or discover_source()).resolve(strict=True)
    checksums = Path(checksums).resolve(strict=True)
    output = Path(output).absolute()
    if zh_project is not None:
        zh_project = Path(zh_project).resolve(strict=True)
    if context_speed_project is not None:
        context_speed_project = Path(context_speed_project).resolve(strict=True)
    if powertools_project is not None:
        powertools_project = Path(powertools_project).resolve(strict=True)
    dist = (PROJECT_ROOT / "dist").resolve()
    if not output.resolve().is_relative_to(dist) or output.resolve() == dist or output.exists() or output.is_symlink():
        raise RuntimeError("Output must be a new directory below dist/")
    if output.resolve().is_relative_to(source):
        raise RuntimeError("The preview directory must be outside the original Antigravity directory")

    version = identify_verified_source(source)
    arch = detect_source_arch(source)
    ssh_enabled = ssh and version in LINUX_X64_SERVER_SHA256
    if not ssh_enabled and (linux_server is not None or linux_server_arm64 is not None):
        raise RuntimeError(f"Linux SSH servers are not registered for Antigravity {version}; drop them or --no-ssh")
    if archive is None:
        archive = PROJECT_ROOT / "build" / "source" / f"electron-v{EXPECTED_ELECTRON_VERSION}-linux-{arch}.zip"
    archive = Path(archive).resolve(strict=True)
    companions = [Path(server).resolve(strict=True) for server in (linux_server, linux_server_arm64) if server]
    if any(elf_arch(server) == arch for server in companions):
        raise RuntimeError("An extra Linux server must use the other architecture")
    verified_electron_archive(archive, checksums)
    asar = find_asar()
    output.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix=".agy-linux-build-", dir=output.parent) as temporary:
        scratch = Path(temporary)
        staged = scratch / "staged"
        app_root = scratch / "app"
        extract_zip_safely(archive, staged, preserve_unix_modes=True)
        electron_version = (staged / "version").read_text(encoding="ascii").strip().removeprefix("v")
        if electron_version != EXPECTED_ELECTRON_VERSION:
            raise RuntimeError(f"Expected Electron {EXPECTED_ELECTRON_VERSION}, found {electron_version!r}")
        host_arch = elf_arch(staged / "electron")
        if host_arch != arch:
            raise RuntimeError(f"Electron architecture {host_arch} does not match Antigravity architecture {arch}")
        if arch == "x64":
            with (staged / "electron").open("rb") as stream:
                ELF64Image(stream)
        (staged / "electron").rename(staged / "agy-lab-bin")
        (staged / "agy-lab-bin").chmod(0o755)

        resources = staged / "resources"
        (resources / "default_app.asar").unlink(missing_ok=True)
        original_resources = source / "resources"
        run(*asar, "extract", original_resources / "app.asar", app_root)
        package_file = app_root / "package.json"
        package = json.loads(package_file.read_text(encoding="utf-8"))
        if package.get("version") != version or package.get("main") != "dist/main.js":
            raise RuntimeError("Verified source package metadata mismatch")
        package["name"] = "agy-lab"
        package["productName"] = "AGY Lab"
        package_file.write_text(json.dumps(package, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        local_server = resources / "bin" / LINUX_SERVER_NAME
        local_server.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(original_resources / "bin" / LINUX_SERVER_NAME, local_server)
        local_server.chmod(0o755)
        install_lab(app_root, PROJECT_ROOT / "lab", chinese=zh_project is not None,
                    context_speed=context_speed_project is not None, linux_desktop=True, ssh=ssh_enabled)
        patch_linux_runtime(app_root)

        if version in LINUX_X64_SERVER_SHA256 and arch == "x64":
            patch_linux_server(local_server, version, arch=arch)
        elif version in LINUX_ARM64_SERVER_SHA256 and arch == "arm64":
            patch_linux_server(local_server, version, arch=arch)
        elif arch == "x64" and version in VERSIONS:
            from bundle_login import patch_login
            from bundle_context import patch_context_cap
            patch_login(local_server, platform="linux", arch="x64", version=version)
            patch_context_cap(local_server, platform="linux", arch="x64", version=version)
        else:
            raise RuntimeError(f"No safe Linux {arch} language-server patch is registered for Antigravity {version}")

        renderer_source = patch_desktop_renderer(
            local_server, "linux", arch, version, powertools_scope_bridge=powertools_project is not None,
        )
        servers = {arch: local_server}
        if companions:
            servers.update(bundle_linux_servers(companions, version, resources, app_root,
                                                powertools_scope_bridge=powertools_project is not None))
        if ssh_enabled:
            write_linux_server_metadata(servers, app_root)
        if zh_project is not None:
            bundle_chinese(zh_project, renderer_source, scratch, app_root, server=local_server)
        if context_speed_project is not None:
            bundle_context_speed(context_speed_project, app_root)
        if powertools_project is not None:
            bundle_powertools(powertools_project, renderer_source, scratch, app_root)
            patch_preload_powertools(app_root)
        write_build_info(
            app_root,
            antigravity_version=version,
            platform_name="linux",
            arch=arch,
            electron_version=EXPECTED_ELECTRON_VERSION,
            powertools=powertools_project is not None,
            ssh=ssh_enabled,
            wsl=False,
            google_import=(app_root / "dist" / "lab" / "google-oauth-client.json").is_file(),
            ssh_arches=[arch_name for arch_name in ("x64", "arm64") if arch_name in servers] if ssh else [],
        )
        shutil.copy2(app_root / "icon.png", staged / "icon.png")
        run(*asar, "pack", app_root, resources / "app.asar", "--unpack-dir", "node_modules/chrome-devtools-mcp")
        if arch == "x64":
            shutil.copy2(PROJECT_ROOT / "scripts/install_linux.py", staged / "install.py")
        launcher = staged / "agy-lab"
        launcher.write_text(
            '#!/bin/sh\nset -eu\nAGY_LAB_DIR=$(dirname -- "$(readlink -f -- "$0")")\n'
            'exec "$AGY_LAB_DIR/agy-lab-bin" "$@"\n', encoding="utf-8",
        )
        launcher.chmod(0o755)
        (staged / ".agy-lab-build.json").write_text(json.dumps({
            "id": "com.local.agy-lab", "version": version, "platform": "linux", "arch": arch, "edition": edition,
        }) + "\n", encoding="utf-8")
        staged.rename(output)
    print(f"Built {output}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--electron-archive", type=Path)
    parser.add_argument("--electron-checksums", type=Path, default=DEFAULT_CHECKSUMS)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--zh", type=Path)
    parser.add_argument("--powertools", type=Path, help="optional agy-powertools checkout (mutually exclusive with --zh)")
    parser.add_argument("--context-speed", type=Path)
    parser.add_argument("--edition", choices=("basic", "enhanced"), default="basic")
    parser.add_argument("--linux-server", type=Path, help="extra official Linux x64 server for SSH hosts")
    parser.add_argument("--linux-server-arm64", type=Path, help="extra official Linux ARM64 server for SSH hosts")
    parser.add_argument("--no-ssh", dest="ssh", action="store_false", help="build without SSH remote hosts")
    arguments = parser.parse_args()
    try:
        build(
            arguments.source, arguments.electron_archive, arguments.electron_checksums, arguments.output,
            arguments.zh, arguments.context_speed, arguments.edition,
            ssh=arguments.ssh, powertools_project=arguments.powertools,
            linux_server=arguments.linux_server, linux_server_arm64=arguments.linux_server_arm64,
        )
    except (ValueError, OSError, RuntimeError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
