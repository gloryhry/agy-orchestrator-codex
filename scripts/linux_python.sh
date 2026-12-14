#!/bin/sh
# Prepare a project-local Python when no supported system Python is available.

set -eu

if [ "$(uname -s)" != "Linux" ]; then
  printf '%s\n' '自动准备 Python 仅支持 Linux。' >&2
  exit 1
fi
case $(uname -m) in
  x86_64)
    arch=x64
    asset='cpython-3.11.18%2B20261026-x86_64-unknown-linux-gnu-install_only.tar.gz'
    digest='a87ee63646c8f8438b7af3954b2135ed2af91d033c631f12a8f20af903046d06'
    ;;
  aarch64)
    arch=arm64
    asset='cpython-3.11.18%2B20261026-aarch64-unknown-linux-gnu-install_only.tar.gz'
    digest='a344c887b04a309f292cac1ef7c7a85e39e11932ec301d635258c569d830861b'
    ;;
  *)
    printf '%s\n' '自动准备 Python 仅支持 Linux x64 和 ARM64。' >&2
    exit 1
    ;;
esac

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
project_dir=$(CDPATH= cd -- "$script_dir/.." && pwd -P)
build_dir="$project_dir/build"
runtime_dir="$build_dir/python-3.11.18-20261026-linux-$arch"
python_bin="$runtime_dir/bin/python3"

valid_python() {
  [ -x "$1" ] && "$1" -I -c 'import sys; sys.exit(sys.version_info < (3, 10))'
}

if valid_python "$python_bin"; then
  printf '%s\n' "$python_bin"
  exit 0
fi
if [ -e "$runtime_dir" ]; then
  printf '%s\n' "项目内的 Python 运行环境不可用：$runtime_dir" >&2
  printf '%s\n' '请检查该目录，或安装 Python 3.10+ 后重新运行安装器。' >&2
  exit 1
fi

if ! command -v sha256sum >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
  printf '%s\n' '准备 Python 需要系统提供 sha256sum 和 tar。' >&2
  exit 1
fi
if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
  printf '%s\n' '准备 Python 需要 curl 或 wget。' >&2
  exit 1
fi

mkdir -p "$build_dir"
work_dir=$(mktemp -d "$build_dir/.linux-python.XXXXXXXX")
cleanup() {
  rm -rf -- "$work_dir"
}
trap cleanup 0
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

url="https://github.com/astral-sh/python-build-standalone/releases/download/20261026/$asset"
archive="$work_dir/python.tar.gz"
printf '%s\n' '正在下载项目专用 Python，首次安装可能需要几分钟…' >&2
if command -v curl >/dev/null 2>&1; then
  curl --fail --location --show-error --progress-bar --output "$archive" "$url" >&2
else
  wget --output-document="$archive" "$url" >&2
fi

if ! (cd "$work_dir" && printf '%s  python.tar.gz\n' "$digest" | sha256sum --check --status); then
  printf '%s\n' 'Python 下载文件的校验未通过，请重新运行安装器。' >&2
  exit 1
fi
printf '%s\n' '正在准备项目专用 Python…' >&2
tar -xzf "$archive" -C "$work_dir"
if ! valid_python "$work_dir/python/bin/python3"; then
  printf '%s\n' '下载的 Python 无法在本机运行，请安装 Python 3.10+ 后重试。' >&2
  exit 1
fi
if [ -e "$runtime_dir" ]; then
  printf '%s\n' "目标目录已存在：$runtime_dir" >&2
  exit 1
fi
mv -T -- "$work_dir/python" "$runtime_dir"
printf '%s\n' "$python_bin"
