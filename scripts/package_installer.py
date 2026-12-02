"""Package the standalone installer from committed project files."""

import argparse
import json
import subprocess
import tempfile
import zipfile
from pathlib import Path

from bundle_base import INSTALLER_OAUTH_CONFIG, PROJECT_ROOT, read_google_oauth_client
from bundled_resources import (
    MANIFEST, SSH_SERVER, ZH_SUBDIRS, find_ssh_server, find_zh_project, ssh_server_version, zh_files,
)


def package_installer(output, google_import=False, ssh_server=None, zh_project=None, ssh=True):
    client = None
    if google_import:
        client = read_google_oauth_client()
        if client is None:
            raise RuntimeError("缺少 RT 导入配置，未生成安装包。请配置 AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE。")

    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    prefix = "Antigravity-Lab-Installer/"
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        staged = Path(temporary) / "installer.zip"
        subprocess.run([
            "git", "archive", "--format=zip", f"--prefix={prefix}", "-o", str(staged), "HEAD", "--",
            "Install.cmd", "Install.command", "LICENSE", "README.md", "README.en.md", "package.json",
            "lab", "plugins", "scripts",
        ], cwd=PROJECT_ROOT, check=True)
        with zipfile.ZipFile(staged, "a") as archive:
            if client is not None:
                archive.writestr(prefix + INSTALLER_OAUTH_CONFIG.as_posix(), json.dumps({"installed": client}))
            manifest = {}
            if ssh_server is not None:
                archive.write(ssh_server, prefix + SSH_SERVER.as_posix())
                manifest["ssh_server_version"] = ssh_server_version(ssh_server)
            else:
                manifest["ssh_disabled"] = True
            if zh_project is not None:
                for source, relative in zh_files(zh_project):
                    archive.write(source, prefix + relative.as_posix())
            archive.writestr(prefix + MANIFEST.as_posix(), json.dumps(manifest))
        staged.replace(output)


def resolve_bundles(ssh_server=None, zh_project=None, ssh=True):
    """Resolve the SSH server and Chinese UI resources to embed in the package."""
    if ssh:
        if ssh_server is None:
            ssh_server = find_ssh_server()
            if ssh_server is None:
                raise RuntimeError("找不到 2.36.0 的 Linux x64 语言服务，无法内嵌 SSH。请放在 build/source/linux-server-2.36.0/ 或用 --linux-server 指定。")
        if ssh_server_version(ssh_server) is None:
            raise RuntimeError("内嵌的 Linux 语言服务哈希与登记值不符，请确认文件来源。")
    else:
        ssh_server = None
    if zh_project is None:
        zh_project = find_zh_project()
        if zh_project is None:
            raise RuntimeError("找不到 antigravity-zh 检出目录，无法内嵌中文界面。请用 --zh-project 指定。")
    return ssh_server, zh_project


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=PROJECT_ROOT / "dist/Antigravity-Lab-Installer.zip")
    parser.add_argument("--google-import", action="store_true", help="include the RT import client configuration")
    parser.add_argument("--linux-server", type=Path, help="Linux x64 language server to embed for SSH")
    parser.add_argument("--no-ssh", action="store_true", help="build a slim package without SSH support or its language server")
    parser.add_argument("--zh-project", type=Path, help="antigravity-zh checkout to embed for the Chinese UI")
    args = parser.parse_args()
    try:
        ssh_server, zh_project = resolve_bundles(args.linux_server, args.zh_project, ssh=not args.no_ssh)
        if zh_project is not None and not all((zh_project / name).is_dir() for name in ZH_SUBDIRS):
            raise RuntimeError(f"汉化项目缺少目录：{', '.join(name for name in ZH_SUBDIRS if not (zh_project / name).is_dir())}")
        package_installer(args.output, google_import=args.google_import,
                          ssh_server=ssh_server, zh_project=zh_project, ssh=not args.no_ssh)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(f"已生成安装包：{args.output}")
