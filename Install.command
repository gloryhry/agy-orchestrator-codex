#!/bin/sh
# Finder opens .command in Terminal. The same launcher runs from a Linux shell.
set -eu
installer_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)

python_usable() {
    "$1" -c 'import sys; sys.exit(sys.version_info < (3, 9))' >/dev/null 2>&1
}

find_macos_python() {
    path_python=$(command -v python3 || :)
    framework=Library/Frameworks/Python.framework/Versions/Current/bin/python3
    # Keep the standalone locations in sync with lab/updater-source.cjs.
    for candidate in "$path_python" "$HOME/$framework" "/$framework" \
        /opt/homebrew/bin/python3 /usr/local/bin/python3 /opt/local/bin/python3; do
        if [ "$candidate" != /usr/bin/python3 ] && [ -x "$candidate" ] && python_usable "$candidate"; then
            printf '%s\n' "$candidate"
            return
        fi
    done
    # Apple's shim can open an installation prompt when developer tools are absent.
    if /usr/bin/xcode-select -p >/dev/null 2>&1 && python_usable /usr/bin/python3; then
        printf '%s\n' /usr/bin/python3
        return
    fi
    return 1
}

platform=$(uname -s)
if [ "$platform" = Darwin ]; then
    if ! python=$(find_macos_python); then
        echo "请安装 Python 3.9 或更高版本后重新打开安装器：https://www.python.org/downloads/macos/" >&2
        exit 1
    fi
elif command -v python3 >/dev/null 2>&1 && python_usable python3; then
    python=python3
elif [ "$platform" = Linux ]; then
    python=$(sh "$installer_dir/scripts/linux_python.sh")
elif python_usable /usr/bin/python3; then
    python=/usr/bin/python3
else
    echo "请安装 Python 3.9 或更高版本后重新打开安装器。" >&2
    exit 1
fi

exec "$python" "$installer_dir/scripts/install.py" "$@"
