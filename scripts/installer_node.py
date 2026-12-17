"""Use a local Node runtime when the system cannot build AGY Lab."""

import os
import platform
import shutil
import ssl
import subprocess
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from bundle_base import extract_zip_safely, sha256_file
from installer_host import native_architecture


NODE_VERSION = "22.23.2"
NODE_MINIMUM = (22, 12, 0)
MACOS_CA_BUNDLE = Path("/etc/ssl/cert.pem")
MACOS_NODE_BIN_DIRS = (
    "/opt/homebrew/opt/node@22/bin", "/opt/homebrew/bin",
    "/usr/local/opt/node@22/bin", "/usr/local/bin",
)
NODE_RELEASE = f"https://nodejs.org/dist/v{NODE_VERSION}"
# Published in https://nodejs.org/en/blog/release/v22.23.2/
NODE_ARCHIVES = {
    "darwin-arm64": ("tar.gz", "61130f394c1630d211dd50aecc4353d379480f36d3ac913cd85dbba1aed585c6"),
    "darwin-x64": ("tar.gz", "58e99022c2ff89395576cc7fd4d98cea24bb68081475d5f88b801ee8729fb026"),
    "linux-x64": ("tar.gz", "b294a556e639d64338823920e5866c21c02741742d2e1529ee1a225c1ec9252a"),
    "linux-arm64": ("tar.gz", "013b59cfd2819703a6f4a14ab891fc46fc2a4e3f5bcd92de3fb4929b43e35b30"),
    "win-x64": ("zip", "1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97"),
    "win-arm64": ("zip", "fec025a6da31757e3b6af84c5a1628e9d38442ca99a2161091d78f2fcfa35ef3"),
}


def _download_context():
    # A standalone macOS Python can have no CA store until its certificate setup runs.
    if platform.system() != "Darwin" or "SSL_CERT_FILE" in os.environ or "SSL_CERT_DIR" in os.environ:
        return None
    paths = ssl.get_default_verify_paths()
    if paths.cafile or paths.capath or not MACOS_CA_BUNDLE.is_file():
        return None
    return ssl.create_default_context(cafile=str(MACOS_CA_BUNDLE))


def download(url, destination, name="Electron"):
    host = urllib.parse.urlsplit(url).hostname
    try:
        context = _download_context()
        with urllib.request.urlopen(url, timeout=60, context=context) as response, destination.open("wb") as output:
            shutil.copyfileobj(response, output)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"下载 {name} 失败，{host} 返回 HTTP {error.code}。") from error
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, "reason", error)
        if isinstance(reason, ssl.SSLCertVerificationError):
            raise RuntimeError(f"下载 {name} 时无法验证 {host} 的 HTTPS 证书，请检查 Python 的根证书和网络代理。") from error
        raise RuntimeError(f"从 {host} 下载 {name} 失败，请检查网络和写入权限后重试。") from error


def node_platform():
    system = platform.system()
    arch = native_architecture(system)
    if arch is None:
        raise RuntimeError("当前电脑架构不支持自动准备 Node.js。")
    targets = {"Darwin": "darwin", "Linux": "linux", "Windows": "win"}
    target = f"{targets.get(system, '')}-{arch}"
    if target not in NODE_ARCHIVES:
        raise RuntimeError("当前系统或架构不支持自动准备 Node.js。")
    return target


def node_usable(node):
    if not node:
        return False
    try:
        value = subprocess.check_output([str(node), "--version"], text=True, stderr=subprocess.DEVNULL).strip()
        numbers = tuple(int(part) for part in value.removeprefix("v").split(".")[:3])
        return len(numbers) == 3 and numbers >= NODE_MINIMUM
    except (ValueError, OSError, subprocess.CalledProcessError):
        return False


def npm_path(search_path):
    name = "npm.cmd" if os.name == "nt" else "npm"
    return shutil.which(name, path=search_path)


def npm_command(npm, node):
    npm = str(npm)
    if npm.lower().endswith(".cmd"):
        cli = Path(npm).parent / "node_modules" / "npm" / "bin" / "npm-cli.js"
        if cli.is_file():
            return [str(node), str(cli)]
    return [npm]


def npm_usable(npm, node, environment):
    if not npm:
        return False
    try:
        subprocess.run(
            [*npm_command(npm, node), "--version"], env=environment, check=True,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        return True
    except (OSError, subprocess.CalledProcessError):
        return False


def _runtime_paths(root, target):
    if target.startswith("win-"):
        return root / "node.exe", root / "npm.cmd", root
    return root / "bin" / "node", root / "bin" / "npm", root / "bin"


def _environment_with_bin(bin_dir):
    environment = os.environ.copy()
    search_path = environment.get("PATH", "")
    environment["PATH"] = str(bin_dir) + (os.pathsep + search_path if search_path else "")
    return environment


def _runtime_usable(root, target):
    node, npm, bin_dir = _runtime_paths(root, target)
    if not npm.is_file() or not node_usable(node):
        return False
    return npm_usable(npm, node, _environment_with_bin(bin_dir))


def _extract_tar(archive, destination):
    with tarfile.open(archive, "r:gz") as source:
        for member in source.getmembers():
            target = (destination / member.name).resolve()
            if not target.is_relative_to(destination):
                raise RuntimeError("Node.js 压缩包包含无效路径。")
            if member.issym() or member.islnk():
                parent = target.parent if member.issym() else destination
                if not (parent / member.linkname).resolve().is_relative_to(destination):
                    raise RuntimeError("Node.js 压缩包包含无效链接。")
        source.extractall(destination)


def prepare_project_node(cache_dir):
    target = node_platform()
    extension, expected_hash = NODE_ARCHIVES[target]
    folder = f"node-v{NODE_VERSION}-{target}"
    archive_name = f"{folder}.{extension}"
    cache_dir = Path(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    installed = cache_dir / folder
    _, _, bin_dir = _runtime_paths(installed, target)
    if _runtime_usable(installed, target):
        return bin_dir
    print("正在为 AGY Lab 准备 Node.js…", flush=True)
    with tempfile.TemporaryDirectory(prefix=".node-download-", dir=cache_dir) as temporary:
        temporary = Path(temporary).resolve()
        archive = temporary / archive_name
        download(f"{NODE_RELEASE}/{archive_name}", archive, "Node.js")
        if sha256_file(archive) != expected_hash:
            raise RuntimeError("Node.js 校验失败，请检查网络并重新运行安装器。")
        if extension == "zip":
            extract_zip_safely(archive, temporary)
        else:
            _extract_tar(archive, temporary)
        extracted = temporary / folder
        if not _runtime_usable(extracted, target):
            raise RuntimeError("下载的 Node.js 在此电脑上无法运行。")
        previous = temporary / "previous"
        if installed.exists():
            installed.rename(previous)
        try:
            extracted.rename(installed)
        except OSError:
            if previous.exists():
                previous.rename(installed)
            raise
    return bin_dir


def prepare_node_environment(need_npm, cache_dir):
    environment = os.environ.copy()
    search_path = environment.get("PATH", "")
    node = shutil.which("node", path=search_path)
    if node_usable(node) and (not need_npm or npm_usable(npm_path(search_path), node, environment)):
        return environment
    # Finder doesn't inherit shell startup files. Only probe fixed installation paths,
    # pairing npm with its own Node even if another runtime came first on PATH.
    if platform.system() == "Darwin":
        for directory in MACOS_NODE_BIN_DIRS:
            node = shutil.which("node", path=directory)
            if not node_usable(node):
                continue
            candidate = _environment_with_bin(directory)
            if not need_npm or npm_usable(npm_path(directory), node, candidate):
                return candidate
    return _environment_with_bin(prepare_project_node(cache_dir))
