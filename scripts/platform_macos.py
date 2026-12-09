#!/usr/bin/env python3
"""Build AGY Lab using the unmodified Electron development distribution."""

import argparse
import json
import plistlib
import shutil
import tempfile
from pathlib import Path

from bundle_base import (
    BUNDLE_ID, DEFAULT_CHECKSUMS, DISPLAY_NAME, OFFICIAL_REQUIREMENT, PROJECT_ROOT,
    assert_ui_exclusive, bundle_chinese, bundle_context_speed, bundle_powertools, find_asar, install_lab, run,
    patch_preload_powertools, write_build_info,
    replace_once, sign_item, update_file, verified_electron_archive,
)
from bundle_context import patch_context_cap
from bundle_linux_server import bundle_linux_server
from bundle_login import MACOS_LAYOUTS, patch_login
from bundle_macos_x64 import MACOS_X64_LAYOUTS, patch_macos_x64_server
from renderer_patch import patch_renderer


DEFAULT_SOURCE = Path("/Applications/Antigravity.app")
DEFAULT_OUTPUT = PROJECT_ROOT / "dist" / f"{DISPLAY_NAME}.app"
RESOURCES_EXPRESSION = 'require("path").dirname(require("electron").app.getAppPath())'
PACKAGED_FILES = [
    "cablev2.js", "computer/index.js", "computer/permissionsIpc.js", "debugConsole.js",
    "keybindings.js", "languageServer.js", "main.js", "paths.js", "updater.js", "utils.js",
]


def patch_development_runtime(app_root):
    dist = app_root / "dist"
    for name in PACKAGED_FILES:
        path = dist / name

        def transform(source):
            return (
                source.replace("electron_1.app?.isPackaged", "true")
                .replace("electron_1.app.isPackaged", "true")
                .replace("process.resourcesPath", RESOURCES_EXPRESSION)
            )

        update_file(path, transform)
    main = dist / "main.js"

    def own_protocol(source):
        return replace_once(
            source,
            """if (!electron_1.app.isDefaultProtocolClient(PROTOCOL, ...protocolClientArgs)) {
    electron_1.app.setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);
}""",
            "// The application launcher owns this copy's URL scheme.",
            "protocol registration",
        )

    update_file(main, own_protocol)


def brand_host(host, icon):
    """The Dock shows the Electron host process, so it carries the app's name and icon."""
    contents = host / "Contents"
    with (contents / "Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    info.update({
        "CFBundleIdentifier": f"{BUNDLE_ID}.host",
        "CFBundleName": DISPLAY_NAME,
        "CFBundleDisplayName": DISPLAY_NAME,
    })
    with (contents / "Info.plist").open("wb") as stream:
        plistlib.dump(info, stream)
    shutil.copy2(icon, contents / "Resources" / info["CFBundleIconFile"])


def sign_electron_host(original, target, scratch):
    """Seal nested native code inside-out, then the branded Electron app.

    The development archive's framework signature cannot be treated as a
    distributable resource seal. Re-sign its native leaves and bundles rather
    than relying on a new outer app signature to repair nested code.
    """
    targets = []
    macho = {b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe",
             b"\xfe\xed\xfa\xce", b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca",
             b"\xca\xfe\xba\xbf", b"\xbf\xba\xfe\xca"}
    for item in target.rglob("*"):
        if item.is_symlink():
            continue
        if item.is_dir() and item.suffix in {".app", ".framework"}:
            targets.append(item)
        elif item.is_file():
            with item.open("rb") as stream:
                if stream.read(4) in macho:
                    targets.append(item)
    targets.sort(key=lambda item: (len(item.relative_to(target).parts), str(item)), reverse=True)
    targets.append(target)
    for index, item in enumerate(targets):
        relative = item.relative_to(target)
        sign_item(original / relative, item, scratch / f"electron-entitlements-{index}.plist")
    run("codesign", "--verify", "--deep", "--strict", target)


def macho_arch(path):
    with path.open("rb") as stream:
        header = stream.read(8)
    if header == bytes.fromhex("cffaedfe0c000001"):
        return "arm64"
    if header == bytes.fromhex("cffaedfe07000001"):
        return "x64"
    raise RuntimeError(f"Unsupported Mach-O architecture: {path}")


def make_launcher(staged, version, arch):
    contents = staged / "Contents"
    executable = contents / "MacOS" / "AGYLabLauncher"
    executable.parent.mkdir(parents=True)
    info = {
        "CFBundleIdentifier": BUNDLE_ID,
        "CFBundleExecutable": executable.name,
        "CFBundleName": DISPLAY_NAME,
        "CFBundleDisplayName": DISPLAY_NAME,
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "CFBundlePackageType": "APPL",
        "CFBundleIconFile": "icon.icns",
        "CFBundleURLTypes": [{
            "CFBundleTypeRole": "Editor",
            "CFBundleURLName": DISPLAY_NAME,
            "CFBundleURLSchemes": ["agy-lab"],
        }],
        "LSUIElement": True,
        "NSHighResolutionCapable": True,
    }
    with (contents / "Info.plist").open("wb") as stream:
        plistlib.dump(info, stream, sort_keys=False)
    run(
        "clang", "-arch", "arm64" if arch == "arm64" else "x86_64", "-mmacosx-version-min=13.0",
        "-fobjc-arc", "-framework", "Foundation", "-framework", "AppKit",
        "-framework", "CoreServices", PROJECT_ROOT / "scripts" / "launcher.m",
        "-o", executable,
    )


def build(source, archive, checksums, output, zh_project=None, context_speed_project=None, edition='basic', *,
          linux_server=None, ssh=True, powertools_project=None):
    assert_ui_exclusive(zh_project is not None, powertools_project is not None)
    if edition not in ('basic', 'enhanced'):
        raise ValueError('edition must be basic or enhanced')
    if edition == 'enhanced' and ((zh_project is None and powertools_project is None) or context_speed_project is None):
        raise ValueError('enhanced macOS builds require a UI addon and context-speed sources')
    if linux_server is not None and not ssh:
        raise RuntimeError("--linux-server is only used for SSH hosts on macOS; drop it or --no-ssh")
    source = source.resolve(strict=True)
    if linux_server is not None:
        linux_server = linux_server.resolve(strict=True)
    checksums = checksums.resolve(strict=True)
    output = output.resolve()
    if zh_project is not None:
        zh_project = zh_project.resolve(strict=True)
    if powertools_project is not None:
        powertools_project = powertools_project.resolve(strict=True)
    if not output.is_relative_to((PROJECT_ROOT / "dist").resolve()):
        raise RuntimeError("The preview app must be built inside the project's dist directory")
    if output.exists():
        raise RuntimeError(f"Output already exists: {output}")
    with (source / "Contents" / "Info.plist").open("rb") as stream:
        source_info = plistlib.load(stream)
    version = source_info.get("CFBundleShortVersionString")
    original_resources = source / "Contents" / "Resources"
    original_server = original_resources / "bin" / "language_server"
    arch = macho_arch(original_server)
    layouts = MACOS_LAYOUTS if arch == "arm64" else MACOS_X64_LAYOUTS
    if version not in layouts:
        raise RuntimeError(f"Unsupported Antigravity {version} ({arch}); expected one of {', '.join(layouts)}")
    if archive is None:
        archive = PROJECT_ROOT / "build" / "source" / f"electron-v44.9.1-darwin-{arch}.zip"
    archive = archive.resolve(strict=True)
    run("codesign", "--verify", "--deep", "--strict", "-R", OFFICIAL_REQUIREMENT, source)
    run("codesign", "--verify", "--strict", original_server)
    verified_electron_archive(archive, checksums)
    asar = find_asar()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".agy-preview-build-", dir=output.parent) as temporary:
        scratch = Path(temporary)
        staged = scratch / output.name
        resources = staged / "Contents" / "Resources"
        resources.mkdir(parents=True)
        host_extract = scratch / "electron"
        host_extract.mkdir()
        run("ditto", "-x", "-k", archive, host_extract)
        host = host_extract / "Electron.app"
        host_arch = macho_arch(host / "Contents" / "MacOS" / "Electron")
        if host_arch != arch:
            raise RuntimeError(f"Electron architecture {host_arch} does not match Antigravity architecture {arch}")
        with (host / "Contents" / "Frameworks" / "Electron Framework.framework" / "Resources" / "Info.plist").open("rb") as stream:
            host_info = plistlib.load(stream)
        if host_info.get("CFBundleVersion") != "44.9.1":
            raise RuntimeError("Expected Electron 44.9.1")
        shutil.copytree(host, resources / "Electron.app", symlinks=True)
        brand_host(resources / "Electron.app", original_resources / "icon.icns")
        sign_electron_host(host, resources / "Electron.app", scratch)
        shutil.copytree(original_resources / "bin", resources / "bin", symlinks=True)
        shutil.copy2(original_resources / "icon.icns", resources / "icon.icns")
        shutil.copy2(original_resources / "Assets.car", resources / "Assets.car")
        app_root = scratch / "app"
        run(*asar, "extract", original_resources / "app.asar", app_root)
        install_lab(app_root, PROJECT_ROOT / "lab", chinese=zh_project is not None,
                    context_speed=context_speed_project is not None, ssh=ssh)
        if linux_server is not None:
            bundle_linux_server(linux_server, version, resources, app_root,
                                powertools_scope_bridge=powertools_project is not None)
        make_launcher(staged, version, arch)
        server = resources / "bin" / "language_server"
        if arch == "x64":
            patch_macos_x64_server(server, version)
        else:
            patch_login(server)
            patch_context_cap(server)
        renderer_source = patch_renderer(server, powertools_scope_bridge=powertools_project is not None)
        if zh_project is not None:
            bundle_chinese(zh_project, renderer_source, scratch, app_root)
        if context_speed_project is not None:
            bundle_context_speed(context_speed_project, app_root)
        if powertools_project is not None:
            bundle_powertools(powertools_project, renderer_source, scratch, app_root)
            patch_preload_powertools(app_root)
        patch_development_runtime(app_root)
        package_file = app_root / "package.json"
        package = json.loads(package_file.read_text(encoding="utf-8"))
        package["productName"] = "AGY Lab"
        package_file.write_text(json.dumps(package, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        write_build_info(
            app_root,
            antigravity_version=version,
            platform_name="darwin",
            arch=arch,
            electron_version="44.9.1",
            zh=zh_project is not None,
            powertools=powertools_project is not None,
            ssh=ssh,
            wsl=False,
            google_import=(app_root / "dist" / "lab" / "google-oauth-client.json").is_file(),
        )
        run(*asar, "pack", app_root, resources / "app.asar", "--unpack-dir", "node_modules/chrome-devtools-mcp")
        sign_item(original_server, server, scratch / "server-entitlements.plist")
        run("codesign", "--verify", "--strict", server)
        run("codesign", "--force", "--sign", "-", "--options", "runtime", "--timestamp=none", staged)
        run("codesign", "--verify", "--deep", "--strict", staged)
        staged.rename(output)
    print(f"Built {output}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE)
    parser.add_argument("--electron-archive", type=Path)
    parser.add_argument("--electron-checksums", type=Path, default=DEFAULT_CHECKSUMS)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--zh", type=Path, help="antigravity-zh checkout whose Chinese UI is built into the copy")
    parser.add_argument("--powertools", type=Path, help="optional agy-powertools checkout (mutually exclusive with --zh)")
    parser.add_argument("--context-speed", type=Path, help="patched agy-context-speed checkout for enhanced builds")
    parser.add_argument("--edition", choices=("basic", "enhanced"), default="basic")
    parser.add_argument(
        "--linux-server", type=Path,
        help="official Linux x64 language server of the same version; enables SSH hosts",
    )
    parser.add_argument("--no-ssh", dest="ssh", action="store_false", help="build without SSH remote hosts")
    arguments = parser.parse_args()
    build(
        arguments.source, arguments.electron_archive, arguments.electron_checksums, arguments.output,
        arguments.zh, arguments.context_speed, arguments.edition, linux_server=arguments.linux_server, ssh=arguments.ssh,
        powertools_project=arguments.powertools,
    )


if __name__ == "__main__":
    main()
