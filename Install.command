#!/bin/sh
# Finder opens .command in Terminal. The same launcher runs from a Linux shell.
set -eu
installer_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)

if [ "$(uname -s)" = Darwin ] && ! /usr/bin/xcode-select -p >/dev/null 2>&1; then
    echo "首次构建需要 Apple 命令行工具，请在系统安装窗口中完成安装。"
    /usr/bin/xcode-select --install || :
    if [ -t 0 ]; then
        printf '安装完成后，按回车继续：'
        read -r reply
    fi
    if ! /usr/bin/xcrun --find clang >/dev/null 2>&1; then
        echo "Apple 命令行工具尚未就绪。安装完成后重新打开此文件即可。" >&2
        exit 1
    fi
fi

if command -v python3 >/dev/null 2>&1 && python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))'; then
    python=python3
elif [ "$(uname -s)" = Linux ]; then
    python=$(sh "$installer_dir/scripts/linux_python.sh")
elif /usr/bin/python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))'; then
    python=/usr/bin/python3
else
    echo "请安装 Python 3.10 或更高版本后重新打开安装器：https://www.python.org/downloads/macos/" >&2
    exit 1
fi

exec "$python" "$installer_dir/scripts/install.py" "$@"
