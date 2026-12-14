import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from release_manifest import build_manifest  # noqa: E402


class ReleaseSshManifestTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.full = "Antigravity-Lab-Installer.zip"
        self.google = "Antigravity-Lab-Installer-Google-Import.zip"
        self.lite = "Antigravity-Lab-Installer-Lite.zip"

    def installer(self, name, **bundle):
        path = self.root / name
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("installer/package.json", json.dumps({"version": "1.2.0"}))
            archive.writestr("installer/bundled/manifest.json", json.dumps(bundle))
        return path

    def test_shared_ssh_versions_must_agree_between_full_installers(self):
        full = self.installer(self.full, ssh_server_version="2.39.0", ssh_server_arm64_version="2.39.0")
        for google_bundle, mismatch in (
            ({"ssh_server_version": "2.39.0"}, "ARM64"),
            ({"ssh_server_version": "2.38.0", "ssh_server_arm64_version": "2.39.0"}, "x64"),
        ):
            with self.subTest(mismatch=mismatch):
                google = self.installer(self.google, **google_bundle)
                with self.assertRaisesRegex(RuntimeError, f"{mismatch} 语言服务版本不一致"):
                    build_manifest([full, google], lab_version="1.2.0")

    def test_ssh_versions_come_from_full_installers_only(self):
        full = self.installer(self.full, ssh_server_version="2.38.0", ssh_server_arm64_version="2.39.0")
        google = self.installer(self.google, ssh_server_version="2.38.0", ssh_server_arm64_version="2.39.0")
        lite = self.installer(self.lite, ssh_disabled=True, ssh_server_version="2.39.0")
        manifest = build_manifest([lite, full, google], lab_version="1.2.0")
        self.assertEqual(manifest["sshServerVersion"], "2.38.0")
        self.assertEqual(manifest["sshServerArm64Version"], "2.39.0")
        lite_only = build_manifest([lite], lab_version="1.2.0")
        self.assertNotIn("sshServerVersion", lite_only)
        self.assertNotIn("sshServerArm64Version", lite_only)


if __name__ == "__main__":
    unittest.main()
