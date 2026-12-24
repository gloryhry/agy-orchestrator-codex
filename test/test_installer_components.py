import gzip
import hashlib
import io
import json
import stat
import sys
import tempfile
import unittest
import urllib.request
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import installer_components as components  # noqa: E402


def zipped(*names):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        for name in names:
            archive.writestr(name, b"fixture")
    return data.getvalue()


def sha(data):
    return hashlib.sha256(data).hexdigest()


class ComponentStoreTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name)
        self.index = {"labVersion": "1.4.0", "assets": {}, "components": {}}
        self.store = self.new_store()
        network = patch("urllib.request.OpenerDirector.open")
        self.request = network.start()
        self.addCleanup(network.stop)

    def new_store(self):
        store = components.ComponentStore(self.index, self.cache)
        self.addCleanup(store.close)
        return store

    def register(self, kind, data, fmt="zip"):
        name = f"component-{kind}.{fmt}"
        entry = {"asset": name, "format": fmt}
        self.index["assets"][name] = {"sha256": sha(data), "size": len(data)}
        self.index["components"][kind] = entry
        self.request.side_effect = lambda *args, **kwargs: io.BytesIO(data)
        return entry

    def test_lazy_download_and_verified_reuse(self):
        data = zipped("package.json")
        self.register("powertools", data)
        self.request.assert_not_called()
        root = self.store.ui("powertools")
        self.assertEqual((root / "package.json").read_bytes(), b"fixture")
        self.assertEqual(self.store.ui("powertools"), root)
        self.register("zh", data)
        with self.assertRaisesRegex(ValueError, "不支持的界面组件"):
            self.store.ui("zh")
        self.store.close()
        self.assertFalse(root.exists())
        self.new_store().ui("powertools")
        self.request.assert_called_once_with(
            "https://github.com/Fanch-hui/agy-lab/releases/download/v1.4.0/component-powertools.zip", timeout=60)
        (self.cache / "components" / sha(data)).write_bytes(b"a" * len(data))
        self.new_store().ui("powertools")
        self.assertEqual(self.request.call_count, 2)

    def test_download_integrity_before_cache_publish(self):
        data = zipped("package.json")
        self.register("powertools", data)
        for payload in (data[:-1], data + b"extra", b"a" * len(data)):
            self.request.side_effect = None
            self.request.return_value = io.BytesIO(payload)
            with self.assertRaises(RuntimeError):
                self.store.ui("powertools")
            self.assertFalse((self.cache / "components" / sha(data)).exists())

    def test_reject_unsafe_asset_metadata(self):
        entry = self.register("powertools", b"fixture")
        name = entry["asset"]
        entry["asset"] = "../escape.zip"
        with self.assertRaises(RuntimeError):
            self.store.ui("powertools")
        entry["asset"] = name
        self.index["assets"][name]["size"] = components.MAX_UI + 1
        with self.assertRaises(RuntimeError):
            self.store.ui("powertools")
        self.request.assert_not_called()

    def test_redirect_allowlist(self):
        handler = components._GitHubRedirect()
        request = urllib.request.Request("https://github.com/source")
        for target in ("http://github.com/x", "https://github.com.evil.test/x", "https://user@github.com/x",
                       "https://github.com:8443/x", "https://example.test/x"):
            with self.assertRaises(RuntimeError):
                handler.redirect_request(request, None, 302, "", {}, target)
        target = "https://release-assets.githubusercontent.com/path"
        self.assertEqual(handler.redirect_request(request, None, 302, "", {}, target).full_url, target)

    def test_unsafe_archives(self):
        link = zipfile.ZipInfo("src/link")
        link.external_attr = stat.S_IFLNK << 16
        for names in [(link,), ("../escape",), ("/root",), ("C:/drive",), ("a\\b",), ("src/nul.txt",),
                      ("src/stream:other",), ("a/./b",), ("src/A", "src/a"), ("x", "x/file")]:
            with self.subTest(names=names), self.assertRaises(RuntimeError):
                self.register("powertools", zipped(*names))
                self.store.ui("powertools")
        compressed = io.BytesIO()
        with zipfile.ZipFile(compressed, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("src/file", b"a" * 2048)
        self.register("powertools", compressed.getvalue())
        with patch.object(components, "MAX_UI", 1024), self.assertRaisesRegex(RuntimeError, "解压体积"):
            self.store.ui("powertools")

    def test_oauth_is_normalized_and_temporary(self):
        for data in (b"not json", b'{"web":{}}', b'{"installed":{"client_id":" "}}'):
            self.register("googleOAuth", data, "json")
            with self.assertRaises(RuntimeError):
                self.store.oauth()
        self.register("googleOAuth", b'{"client_id":"fixture","unused":true}', "json")
        result = self.store.oauth()
        self.assertEqual(json.loads(result.read_text()), {"installed": {"client_id": "fixture"}})
        self.store.close()
        self.assertFalse(any(path.is_file() for path in self.cache.rglob("*")))

    def register_server(self, data):
        entry = self.register("linuxServer", gzip.compress(data), "gzip")
        entry["rawSha256"] = sha(b"fixture")
        self.index["components"]["linuxServer"] = {"1.2.3": {"arm64": entry}}
        return entry

    @patch.dict(components.LINUX_ARM64_SERVER_SHA256, {"1.2.3": sha(b"fixture")})
    def test_server_official_registry_and_cache(self):
        self.assertIsNone(self.store.server("1.2.3", "arm64"))
        entry = self.register_server(b"fixture")
        entry["rawSha256"] = sha(b"incorrect")
        with self.assertRaises(RuntimeError):
            self.store.server("1.2.3", "arm64")
        self.request.assert_not_called()
        self.register_server(b"wrong contents")
        with self.assertRaises(RuntimeError):
            self.store.server("1.2.3", "arm64")
        self.register_server(b"fixture")
        result = self.store.server("1.2.3", "arm64")
        self.assertEqual(result.read_bytes(), b"fixture")
        self.index["components"].clear()
        self.assertEqual(self.new_store().server("1.2.3", "arm64"), result)
        self.assertEqual(self.request.call_count, 2)

    @patch.dict(components.LINUX_ARM64_SERVER_SHA256, {"1.2.3": sha(b"fixture")})
    def test_server_gzip_limit(self):
        self.register_server(b"a" * 2048)
        with patch.object(components, "MAX_SERVER", 1024), self.assertRaisesRegex(RuntimeError, "体积超过"):
            self.store.server("1.2.3", "arm64")
