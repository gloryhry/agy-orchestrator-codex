"""Verify and launch an unsigned release on a disposable macOS CI host."""

import argparse
import os
import platform
import plistlib
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from bundle_base import BUNDLE_ID, DISPLAY_NAME
from release_common import parse_version


def process_table():
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,stat="], text=True)
    return {int(pid): (int(parent), status)
            for pid, parent, status in (row.split(None, 2) for row in rows.splitlines())}


def descendants(root, table, known=()):
    owned = {root, *known}
    while True:
        children = {pid for pid, (parent, _) in table.items() if parent in owned}
        if children.issubset(owned):
            return owned
        owned.update(children)


def stop_tree(process, known):
    # NSTask children can have their own process groups. Track their identities
    # before terminating the launcher, while their parent links are still intact.
    owned = descendants(process.pid, process_table(), known)
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    for signum in (signal.SIGTERM, signal.SIGKILL):
        table = process_table()
        owned = descendants(process.pid, table, owned)
        running = {pid for pid in owned if pid in table and not table[pid][1].startswith("Z")}
        for pid in running:
            try:
                os.kill(pid, signum)
            except ProcessLookupError:
                pass
        for _ in range(30):
            process.poll()  # Reap the launcher so it cannot remain a zombie.
            table = process_table()
            if not any(pid in table and not table[pid][1].startswith("Z") for pid in owned):
                process.wait(timeout=5)
                return
            time.sleep(0.2)
    raise RuntimeError("Some native startup processes did not exit; installation was not cleaned")


def verify(package, version, logs):
    if sys.platform != "darwin" or platform.machine().lower() not in {"arm64", "aarch64"}:
        raise RuntimeError("Verification requires Apple Silicon macOS")
    if os.environ.get("GITHUB_ACTIONS") != "true":
        raise RuntimeError("Native install/startup verification is intended for disposable GitHub runners")
    values = parse_version(version)
    package = Path(package).resolve(strict=True)
    logs = Path(logs).resolve()
    logs.mkdir(parents=True, exist_ok=True)
    with (logs / "macos-validation.log").open("w") as log:
        def run(*args):
            subprocess.run([str(arg) for arg in args], check=True, stdout=log, stderr=subprocess.STDOUT)
        run("hdiutil", "verify", package)
        with tempfile.TemporaryDirectory(prefix="agy-dmg-check-") as temporary:
            root = Path(temporary)
            mount = root / "volume"
            mount.mkdir()
            mounted = False
            try:
                run("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, package)
                mounted = True
                app = mount / f"{DISPLAY_NAME}.app"
                with (app / "Contents/Info.plist").open("rb") as stream:
                    info = plistlib.load(stream)
                if (info.get("CFBundleIdentifier") != BUNDLE_ID
                        or info.get("AGYLabReleaseVersion") != values["version"]
                        or info.get("CFBundleShortVersionString") != values["core"]):
                    raise RuntimeError("DMG application identity/version does not match the release")
                if not (mount / "Applications").is_symlink() or os.readlink(mount / "Applications") != "/Applications":
                    raise RuntimeError("DMG has no Applications drop target")
                run("codesign", "--verify", "--deep", "--strict", app)
                for name in ["Contents/MacOS/AGYLabLauncher",
                             "Contents/Resources/Electron.app/Contents/MacOS/Electron",
                             "Contents/Resources/bin/language_server"]:
                    run("lipo", app / name, "-verify_arch", "arm64")
                installed = root / "Installed" / app.name
                installed.parent.mkdir()
                run("ditto", app, installed)
                run("codesign", "--verify", "--deep", "--strict", installed)
                with (logs / "macos-startup.log").open("w") as startup:
                    process = subprocess.Popen(
                        [str(installed / "Contents/MacOS/AGYLabLauncher")],
                        stdout=startup, stderr=subprocess.STDOUT, start_new_session=True)
                    known = set()
                    try:
                        for _ in range(20):
                            known.update(descendants(process.pid, process_table()))
                            if process.poll() is not None:
                                raise RuntimeError(f"Lab exited during startup (exit={process.returncode})")
                            time.sleep(1)
                        children = subprocess.check_output(
                            ["pgrep", "-P", str(process.pid)], text=True).split()
                        if not children:
                            raise RuntimeError("Launcher has no running Electron host")
                        run("ps", "-axo", "pid,ppid,command")
                    finally:
                        stop_tree(process, known)
            finally:
                if mounted:
                    run("hdiutil", "detach", mount)
    print("macOS DMG, signatures, architecture and unauthenticated startup verified")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--logs", type=Path, required=True)
    args = parser.parse_args()
    verify(args.package, args.version, args.logs)


if __name__ == "__main__":
    main()
