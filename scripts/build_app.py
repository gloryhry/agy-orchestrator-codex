#!/usr/bin/env python3
"""Cross-platform entry point for building AGY Lab."""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))


def is_windows_source():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--source", type=Path)
    args, _ = parser.parse_known_args()
    return args.source is not None and (args.source / "Antigravity.exe").is_file()


def is_linux_source():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--source", type=Path)
    args, _ = parser.parse_known_args()
    from bundle_base import has_linux_source_launcher

    return args.source is not None and has_linux_source_launcher(args.source)


def main():
    if sys.platform == "win32" or (sys.platform == "darwin" and is_windows_source()):
        from platform_windows import main as platform_main
    elif sys.platform == "darwin" and is_linux_source():
        from platform_linux import main as platform_main
    elif sys.platform == "darwin":
        from platform_macos import main as platform_main
    elif sys.platform == "linux":
        from platform_linux import main as platform_main
    else:
        raise SystemExit(f"Unsupported build platform: {sys.platform}")
    platform_main()


if __name__ == "__main__":
    main()
