"""Package a standalone installer with its distributable desktop OAuth client."""

import argparse
import json
import subprocess
import tempfile
import zipfile
from pathlib import Path

from bundle_base import INSTALLER_OAUTH_CONFIG, PROJECT_ROOT, read_google_oauth_client


def package_installer(output):
    client = read_google_oauth_client()
    if client is None:
        raise RuntimeError("缺少 RT 导入配置，未生成安装包。打包前请配置 AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE。")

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
            archive.writestr(prefix + INSTALLER_OAUTH_CONFIG.as_posix(), json.dumps({"installed": client}))
        staged.replace(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=PROJECT_ROOT / "dist/Antigravity-Lab-Installer.zip")
    args = parser.parse_args()
    try:
        package_installer(args.output)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(f"已生成含 RT 配置的安装包：{args.output}")
