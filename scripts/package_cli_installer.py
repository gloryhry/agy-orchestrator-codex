"""Package the independent CLI installer from a single Git revision."""

import argparse
import subprocess
import tempfile
import zipfile
from pathlib import Path

from install_cli import PROJECT_ROOT, cli_modules


PACKAGE = "Antigravity-Lab-CLI-Installer"
INSTALL_FILES = (
    "LICENSE", "INSTALL-CLI.txt", "package.json",
    "scripts/installer_host.py", "scripts/bundle_cli_arm64.py",
    "scripts/install_cli.py", "scripts/bundle_cli.py", "scripts/bundle_cli_linux.py",
    "scripts/bundle_cli_macos_x64.py", "scripts/bundle_cli_linux_musl_x64.py",
    "scripts/bundle_cli_windows.py", "scripts/bundle_binary.py",
    "scripts/bundle_context.py", "scripts/bundle_login.py",
)


def package_cli_installer(output):
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=PROJECT_ROOT, text=True).strip()
    archive = ["git", "archive", "--format=zip"]
    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        scratch = Path(directory)
        # Resolve require() from the same snapshot as the delivered modules, even in a dirty checkout.
        source = scratch / "modules.zip"
        subprocess.run([*archive, "-o", str(source), revision, "--", "lab/*.cjs"], cwd=PROJECT_ROOT, check=True)
        with zipfile.ZipFile(source) as modules:
            modules.extractall(scratch)
        files = cli_modules(scratch / "lab" / "cli-launcher.cjs")
        staged = scratch / "installer.zip"
        subprocess.run([*archive, f"--prefix={PACKAGE}/", "-o", str(staged), revision, "--",
                        *INSTALL_FILES, *("lab/" + name.as_posix() for name in sorted(files))],
                       cwd=PROJECT_ROOT, check=True)
        staged.replace(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=PROJECT_ROOT / "dist" / (PACKAGE + ".zip"))
    args = parser.parse_args()
    package_cli_installer(args.output)
    print(f"已生成 CLI 安装包：{args.output}")
