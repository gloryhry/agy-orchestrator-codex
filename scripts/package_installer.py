"""Package the standalone installer from committed project files."""

import argparse
import json
import subprocess
import tempfile
import zipfile
from pathlib import Path

from bundle_base import INSTALLER_OAUTH_CONFIG, PROJECT_ROOT, WSL_HELPER_FILES, read_google_oauth_client
from bundled_resources import (
    MANIFEST, POWERTOOLS_REQUIREMENTS_PATH, POWERTOOLS_ROOT, SSH_SERVER, SSH_SERVER_ARM64,
    find_powertools_project, powertools_source_paths, resolve_ssh_server,
    resolve_ssh_server_arm64, ssh_server_version, verified_powertools_payload,
)


INSTALLER_PREFIX = "Antigravity-Lab-Installer/"


def archive_installer(output, *, revision="HEAD", ssh=True):
    exclusions = [] if ssh else [f":(exclude)lab/{name}" for name in WSL_HELPER_FILES]
    subprocess.run([
        "git", "archive", "--format=zip", f"--prefix={INSTALLER_PREFIX}", "-o", str(output), revision, "--",
        "Install.cmd", "Install.command", "LICENSE", "README.md", "README.en.md", "SECURITY.md",
        "package.json", "package-lock.json", "docs", "lab", "plugins", "scripts", *exclusions,
    ], cwd=PROJECT_ROOT, check=True)


def package_installer(output, google_import=False, ssh_server=None, ssh=True, powertools_project=None,
                      *, ssh_server_arm64=None):
    powertools = None
    if powertools_project is not None:
        powertools = verified_powertools_payload(
            set(powertools_source_paths(powertools_project)),
            lambda name: (powertools_project / name).read_bytes(),
        )
    client = None
    if google_import:
        client = read_google_oauth_client()
        if client is None:
            raise RuntimeError("缺少 RT 导入配置，未生成安装包。请配置 AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE。")

    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    prefix = INSTALLER_PREFIX
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        staged = Path(temporary) / "installer.zip"
        archive_installer(staged, ssh=ssh)
        with zipfile.ZipFile(staged, "a", compression=zipfile.ZIP_DEFLATED) as archive:
            if client is not None:
                archive.writestr(prefix + INSTALLER_OAUTH_CONFIG.as_posix(), json.dumps({"installed": client}))
            manifest = {}
            if ssh_server is not None:
                archive.write(ssh_server, prefix + SSH_SERVER.as_posix())
                manifest["ssh_server_version"] = ssh_server_version(ssh_server)
            if ssh_server_arm64 is not None:
                archive.write(ssh_server_arm64, prefix + SSH_SERVER_ARM64.as_posix())
                manifest["ssh_server_arm64_version"] = ssh_server_version(ssh_server_arm64, arch="arm64")
            if not ssh or (ssh_server is None and ssh_server_arm64 is None):
                manifest["ssh_disabled"] = True
            if powertools is not None:
                requirements = prefix + "scripts/" + POWERTOOLS_REQUIREMENTS_PATH.name
                if requirements not in archive.namelist() or archive.read(requirements) != POWERTOOLS_REQUIREMENTS_PATH.read_bytes():
                    raise RuntimeError("安装包使用 Git HEAD，请先提交 Powertools 构建文件清单后再打包。")
                version, payload = powertools
                for name, contents in sorted(payload.items()):
                    archive.writestr(prefix + (POWERTOOLS_ROOT / name).as_posix(), contents, compress_type=zipfile.ZIP_DEFLATED)
                manifest["powertools_version"] = version
            archive.writestr(prefix + MANIFEST.as_posix(), json.dumps(manifest))
        staged.replace(output)


def resolve_bundles(ssh_server=None, ssh=True):
    """Resolve the SSH server resource to embed in the installer package."""
    return resolve_ssh_server(ssh_server) if ssh else None


def resolve_powertools_project(powertools_project=None):
    """Resolve the Agy Powertools checkout to embed in the installer package."""
    if powertools_project is None:
        powertools_project = find_powertools_project()
        if powertools_project is None:
            raise RuntimeError("找不到 agy-powertools 检出目录，无法内嵌 Agy Powertools。请用 --powertools-project 指定或加 --no-powertools。")
    return powertools_project


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=PROJECT_ROOT / "dist/Antigravity-Lab-Installer.zip")
    parser.add_argument("--google-import", action="store_true", help="include the RT import client configuration")
    parser.add_argument("--linux-server", type=Path, help="Linux x64 language server to embed for SSH")
    parser.add_argument("--linux-server-arm64", type=Path, help="Linux ARM64 language server to embed for SSH")
    parser.add_argument("--no-ssh", action="store_true", help="build a slim package without SSH support or its language server")
    parser.add_argument("--powertools-project", type=Path, help="agy-powertools checkout to embed for Agy Powertools")
    parser.add_argument("--no-powertools", action="store_true", help="omit Agy Powertools from the installer package")
    args = parser.parse_args()
    try:
        ssh_server = resolve_bundles(args.linux_server, ssh=not args.no_ssh)
        ssh_server_arm64 = None
        if ssh_server is not None:
            ssh_server_arm64 = resolve_ssh_server_arm64(
                args.linux_server_arm64, default_version=ssh_server_version(ssh_server),
            )
        powertools_project = None if args.no_powertools else resolve_powertools_project(args.powertools_project)
        package_installer(
            args.output, google_import=args.google_import, ssh_server=ssh_server,
            ssh=not args.no_ssh, powertools_project=powertools_project,
            ssh_server_arm64=ssh_server_arm64,
        )
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(f"已生成安装包：{args.output}")


if __name__ == "__main__":
    main()
