"""Fetch optional desktop components pinned by the installer's embedded index."""

import gzip
import hashlib
import http.client
import json
import ntpath
import re
import stat
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import zlib
from pathlib import Path, PureWindowsPath

from bundle_base import sha256_file
from bundle_linux_server import LINUX_ARM64_SERVER_SHA256, LINUX_X64_SERVER_SHA256
from installer_dependencies import cache_linux_server, cached_linux_server
from installer_node import _download_context


RELEASES = "https://github.com/Fanch-hui/agy-lab/releases/download"
REDIRECT_HOSTS = {"github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"}
MAX_SERVER = 512 * 1024 * 1024
MAX_UI = 128 * 1024 * 1024
MAX_OAUTH = 64 * 1024


class _GitHubRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urlsplit(newurl)
        if target.scheme != "https" or target.netloc.lower() not in REDIRECT_HOSTS:
            raise RuntimeError("组件下载拒绝了不受信任的重定向。")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _copy_limited(source, output, limit):
    digest = hashlib.sha256()
    total = 0
    while chunk := source.read(min(1024 * 1024, limit - total + 1)):
        total += len(chunk)
        if total > limit:
            raise RuntimeError("组件体积超过上限。")
        output.write(chunk)
        digest.update(chunk)
    return total, digest.hexdigest()


def _download(url, output, size, digest):
    opener = urllib.request.build_opener(
        _GitHubRedirect(), urllib.request.HTTPSHandler(context=_download_context()),
    )
    try:
        with opener.open(url, timeout=60) as response:
            actual = _copy_limited(response, output, size)
    except urllib.error.HTTPError as error:
        error.close()
        raise RuntimeError(f"组件下载失败，GitHub 返回 HTTP {error.code}。") from None
    except (OSError, http.client.HTTPException) as error:
        # Signed redirect URLs must not appear in diagnostics.
        raise RuntimeError(f"下载或写入组件失败（{type(error).__name__}）。") from None
    if actual != (size, digest):
        raise RuntimeError("组件大小或 SHA-256 校验失败。")


def _reserved(part):
    if hasattr(ntpath, "isreserved"):
        return ntpath.isreserved(part)
    return PureWindowsPath(part).is_reserved()


def _zip_parts(member):
    name = member.orig_filename
    parts = name.removesuffix("/").split("/")
    mode = stat.S_IFMT(member.external_attr >> 16)
    expected = stat.S_IFDIR if member.is_dir() else stat.S_IFREG
    if (mode not in (0, expected) or member.flag_bits & 1 or len(parts) > 64
            or member.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
            or re.search(r'[\x00-\x1f\\:<>"|?*]', name)
            or any(not p or p.endswith((" ", ".")) or _reserved(p) for p in parts)):
        raise RuntimeError("界面组件包含不安全的 ZIP 条目。")
    return parts


def _extract_ui(path, root):
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        if not 0 < len(entries) <= 10000 or sum(i.file_size for i in entries) > MAX_UI:
            raise RuntimeError("界面组件文件数量或解压体积超限。")
        seen = set()
        for member in entries:
            parts = _zip_parts(member)
            key = "/".join(parts).casefold()
            if key in seen:
                raise RuntimeError("界面组件包含重复路径。")
            seen.add(key)
            target = root.joinpath(*parts)
            if member.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(member) as source, target.open("xb") as output:
                count, _ = _copy_limited(source, output, member.file_size)
                if count != member.file_size:
                    raise RuntimeError("界面组件解压大小不匹配。")


def _oauth_client(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, RecursionError):
        raise RuntimeError("Google 导入组件不是有效的 JSON。") from None
    if not isinstance(data, dict) or "web" in data:
        raise RuntimeError("Google 导入组件必须为 installed 配置。")
    client = data.get("installed", data)
    if not isinstance(client, dict) or "client_id" not in client:
        raise RuntimeError("Google 导入组件缺少客户端信息。")
    fields = {key: client[key] for key in ("client_id", "client_secret") if key in client}
    if not all(isinstance(value, str) and value.strip() for value in fields.values()):
        raise RuntimeError("Google 导入组件的客户端信息无效。")
    return {"installed": fields}


class ComponentStore:
    """Keep this instance alive while using the private UI and OAuth build inputs."""

    def __init__(self, index, cache_dir):
        version = index.get("labVersion")
        if not isinstance(version, str) or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?", version):
            raise RuntimeError("组件索引中的 Lab 版本无效。")
        self.base = f"{RELEASES}/v{version}"
        self.assets = index["assets"]
        self.components = index["components"]
        self.cache = Path(cache_dir)
        self.downloads = self.cache / "components"
        self.downloads.mkdir(mode=0o700, parents=True, exist_ok=True)
        self._work = tempfile.TemporaryDirectory(prefix=".build-", dir=self.downloads)
        self._prepared = {}

    def close(self):
        self._work.cleanup()

    def _asset(self, entry, fmt, limit, directory):
        if not isinstance(entry, dict) or entry.get("format") != fmt:
            raise RuntimeError("安装包缺少所选组件或格式不受支持。")
        name = entry.get("asset")
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name):
            raise RuntimeError("组件文件名无效。")
        meta = self.assets.get(name)
        if not isinstance(meta, dict):
            raise RuntimeError("组件索引缺少校验信息。")
        digest, size = meta.get("sha256"), meta.get("size")
        if (not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)
                or type(size) is not int or not 0 < size <= limit):
            raise RuntimeError("组件索引中的 SHA-256 或大小无效。")
        path = directory / digest
        if (not path.is_symlink() and path.is_file() and path.stat().st_size == size
                and sha256_file(path) == digest):
            return path
        with tempfile.TemporaryDirectory(dir=directory) as tmp:
            staged = Path(tmp) / "download"
            with staged.open("xb") as output:
                _download(f"{self.base}/{name}", output, size, digest)
            staged.chmod(0o600)
            staged.replace(path)
        return path

    def ui(self, kind):
        if kind != "powertools":
            raise ValueError("不支持的界面组件。")
        if kind not in self._prepared:
            path = self._asset(self.components.get(kind), "zip", MAX_UI, self.downloads)
            root = Path(tempfile.mkdtemp(prefix=kind, dir=self._work.name))
            try:
                _extract_ui(path, root)
            except (zipfile.BadZipFile, OSError, EOFError, zlib.error) as error:
                raise RuntimeError("界面组件解压失败。") from error
            self._prepared[kind] = root
        return self._prepared[kind]

    def oauth(self):
        if "googleOAuth" not in self._prepared:
            path = self._asset(self.components.get("googleOAuth"), "json", MAX_OAUTH, Path(self._work.name))
            client = _oauth_client(path)
            with tempfile.NamedTemporaryFile(dir=self._work.name, suffix=".json", mode="w",
                                             encoding="utf-8", delete=False) as output:
                json.dump(client, output)
            self._prepared["googleOAuth"] = Path(output.name)
        return self._prepared["googleOAuth"]

    def server(self, version, arch):
        cached = cached_linux_server(version, self.cache, arch)
        if cached:
            return cached
        entry = self.components.get("linuxServer", {}).get(version, {}).get(arch)
        if entry is None:
            return None
        registry = LINUX_X64_SERVER_SHA256 if arch == "x64" else LINUX_ARM64_SERVER_SHA256
        expected = registry.get(version)
        if not expected or not isinstance(entry, dict) or entry.get("rawSha256", expected) != expected:
            raise RuntimeError("Linux 语言服务组件与登记的 SHA-256 不一致。")
        fmt = entry.get("format")
        if fmt not in ("gzip", "raw"):
            raise RuntimeError("不支持的 Linux 语言服务组件格式。")
        with tempfile.TemporaryDirectory(dir=self.downloads) as tmp:
            path = self._asset(entry, fmt, MAX_SERVER, Path(tmp))
            if fmt == "gzip":
                raw = Path(tmp) / "server"
                try:
                    with gzip.open(path, "rb") as source, raw.open("xb") as output:
                        _copy_limited(source, output, MAX_SERVER)
                except (gzip.BadGzipFile, EOFError, zlib.error) as error:
                    raise RuntimeError("Linux 语言服务组件解压失败。") from error
                path = raw
            result = cache_linux_server(path, version, self.cache, arch)
            if result is None:
                raise RuntimeError("Linux 语言服务组件原件 SHA-256 校验失败。")
            return result
