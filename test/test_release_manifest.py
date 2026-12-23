import gzip
import hashlib
import json
import sys
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import bundled_resources  # noqa: E402
import release_manifest  # noqa: E402
from release_manifest import build_manifest  # noqa: E402


class ReleaseSshManifestTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.full = "Antigravity-Lab-Installer.zip"
        self.google = "Antigravity-Lab-Installer-Google-Import.zip"
        self.lite = "Antigravity-Lab-Installer-Lite.zip"

    def installer(self, name, *, core=False, **bundle):
        path = self.root / name
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("installer/package.json", json.dumps({"version": "1.2.0"}))
            archive.writestr("installer/bundled/manifest.json", json.dumps(bundle))
            if core:
                archive.writestr("installer/scripts/update_build.py", "# build")
                for helper in release_manifest.WSL_HELPER_FILES:
                    archive.writestr("installer/lab/" + helper, "# helper")
            if "powertools_version" in bundle:
                archive.writestr("installer/bundled/powertools/package.json", json.dumps({"version": bundle["powertools_version"]}))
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
        self.assertNotIn("components", lite_only)

    def test_core_requires_a_version_checked_desktop_zip(self):
        cli = self.installer(release_manifest.CLI_PACKAGE + ".zip", core=True)
        other = self.installer("arbitrary.bin", core=True)
        lite = self.installer(self.lite)
        for asset in (cli, other, lite):
            with self.subTest(asset=asset.name), self.assertRaisesRegex(RuntimeError, "核心安装包"):
                build_manifest([asset], lab_version="1.2.0", core_asset=asset.name)
        core = self.installer("core.zip", core=True)
        with self.assertRaisesRegex(RuntimeError, "ZIP 内 Lab 版本"):
            build_manifest([core], lab_version="1.3.0", core_asset=core.name)

    def test_core_requires_unique_nonempty_build_and_wsl_files(self):
        required = ["scripts/update_build.py", *("lab/" + name for name in release_manifest.WSL_HELPER_FILES)]
        for target in required:
            for contents in ([], [b""], [b"a", b"b"]):
                with self.subTest(target=target, contents=contents), warnings.catch_warnings():
                    warnings.filterwarnings("ignore", message="Duplicate name:", category=UserWarning)
                    core = self.installer(self.full)
                    with zipfile.ZipFile(core, "a") as archive:
                        for name in required:
                            for data in contents if name == target else [b"ok"]:
                                archive.writestr("installer/" + name, data)
                    with self.assertRaisesRegex(RuntimeError, target):
                        build_manifest([core], lab_version="1.2.0", core_asset=core.name)

    def test_separate_core_can_omit_only_component_supplied_ui(self):
        core = self.installer("core.zip", core=True)
        ui = {"powertools_version": "2.20.9"}
        full = self.installer(self.full, **ui)
        pt = self.root / "agy-component-powertools-2.20.9.zip"
        with zipfile.ZipFile(pt, "w") as archive:
            archive.writestr("package.json", json.dumps({"version": "2.20.9"}))

        def manifest(*assets):
            return build_manifest([core, full, *assets], lab_version="1.2.0", core_asset=core.name)

        with patch.object(release_manifest, "verified_powertools_payload", return_value=("2.20.9", {})):
            mixed = manifest(pt)
            self.assertEqual(mixed["zhCompatible"], [])
            self.assertEqual(mixed["powertoolsVersion"], "2.20.9")
            self.assertEqual(mixed["components"]["powertools"]["asset"], pt.name)
            pt_other = self.root / "agy-component-powertools-2.19.0.zip"
            with zipfile.ZipFile(pt_other, "w") as archive:
                archive.writestr("package.json", json.dumps({"version": "2.19.0"}))
            with patch.object(release_manifest, "verified_powertools_payload", side_effect=[("2.19.0", {}), ("2.20.9", {})]):
                with self.assertRaisesRegex(RuntimeError, "Powertools"):
                    manifest(pt_other)

    def test_multiple_powertools_components_cannot_overwrite_each_other(self):
        assets = [self.installer(self.full, core=True)]
        for version in ("2.20.5", "2.20.9"):
            path = self.root / f"agy-component-powertools-{version}.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("package.json", json.dumps({"version": version}))
            assets.append(path)

        def verify_fixture(names, reader):
            return json.loads(reader("package.json"))["version"], {}

        with patch.object(release_manifest, "verified_powertools_payload", side_effect=verify_fixture):
            with self.assertRaisesRegex(RuntimeError, "多个 powertools 组件"):
                build_manifest(assets, lab_version="1.2.0")

    def test_component_assets_are_verified_and_emitted_without_breaking_legacy_manifests(self):
        server_raw = b"linux-server-x64-fixture"
        server_sha = hashlib.sha256(server_raw).hexdigest()
        core = self.installer(self.full, core=True)
        gz_path = self.root / "agy-component-linux-server-2.42.0-x64.gz"
        gz_path.write_bytes(gzip.compress(server_raw))
        pt_path = self.root / "agy-component-powertools-2.20.9.zip"
        with zipfile.ZipFile(pt_path, "w") as zf:
            zf.writestr("powertools/package.json", json.dumps({"version": "2.20.9"}))
            zf.writestr("powertools/lib/native-host.mjs", "// pt")
        oauth_path = self.root / "agy-component-google-oauth.json"
        oauth_path.write_text(json.dumps({"installed": {"client_id": "cid", "client_secret": "sec"}}), encoding="utf-8")

        seen_pt_names = []

        def fake_verify_pt(names, reader):
            seen_pt_names.append(set(names))
            return "2.20.9", {name: reader(name) for name in names}

        with patch.dict(release_manifest.LINUX_X64_SERVER_SHA256, {"2.42.0": server_sha}, clear=True), \
             patch.object(release_manifest, "verified_powertools_payload", side_effect=fake_verify_pt):
            manifest = build_manifest(
                [core, gz_path, pt_path, oauth_path],
                lab_version="1.2.0",
                core_asset=self.full,
                powertools_compatible=["2.42.0"],
            )
        self.assertEqual(seen_pt_names, [{"package.json", "lib/native-host.mjs"}])
        self.assertEqual(manifest["zhCompatible"], [])
        self.assertEqual(manifest["components"]["core"], self.full)
        self.assertEqual(manifest["components"]["powertools"], {"asset": pt_path.name, "format": "zip", "version": "2.20.9"})
        self.assertEqual(manifest["components"]["googleOAuth"], {"asset": oauth_path.name, "format": "json"})
        self.assertEqual(
            manifest["components"]["linuxServer"]["2.42.0"]["x64"],
            {"asset": gz_path.name, "format": "gzip", "rawSha256": server_sha},
        )
        self.assertEqual(manifest["powertoolsVersion"], "2.20.9")
        self.assertEqual(manifest["powertoolsCompatible"], ["2.42.0"])

        # Conflicting Powertools version between core bundle and component is rejected.
        with patch.object(release_manifest, "verified_powertools_payload", side_effect=fake_verify_pt), \
             patch.object(release_manifest, "inspect_release_zip", return_value={"powertools_version": "2.19.0"}):
            with self.assertRaisesRegex(RuntimeError, "Powertools 组件版本不一致"):
                build_manifest([core, pt_path], lab_version="1.2.0", core_asset=self.full)

        # Tampered raw hash is rejected.
        bad_gz = self.root / "agy-component-linux-server-2.42.0-arm64.gz"
        bad_gz.write_bytes(gzip.compress(b"tampered"))
        with patch.dict(release_manifest.LINUX_ARM64_SERVER_SHA256, {"2.42.0": server_sha}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "SHA-256"):
                build_manifest([core, bad_gz], lab_version="1.2.0", core_asset=self.full)

        # Component assets without a valid core asset fail fast.
        other = self.installer("Other-Installer.zip")
        with patch.dict(release_manifest.LINUX_X64_SERVER_SHA256, {"2.42.0": server_sha}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "核心安装包"):
                build_manifest([other, gz_path], lab_version="1.2.0")

    def test_component_release_without_zh_component_emits_empty_zh_compatible(self):
        core_path = self.installer(self.full, core=True)
        gz_path = self.root / "agy-component-linux-server-2.42.0-x64.gz"
        gz_path.write_bytes(gzip.compress(b"server"))
        sha = hashlib.sha256(b"server").hexdigest()
        with patch.dict(release_manifest.LINUX_X64_SERVER_SHA256, {"2.42.0": sha}, clear=True):
            manifest = build_manifest([core_path, gz_path], lab_version="1.2.0", core_asset=core_path.name)
        self.assertEqual(manifest["zhCompatible"], [])


class BootstrapReleaseTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.core = "Antigravity-Lab-Core.zip"
        self.full = "Antigravity-Lab-Installer.zip"
        self.lite = "Antigravity-Lab-Installer-Lite.zip"
        self.google = "Antigravity-Lab-Installer-Google-Import.zip"
        self.cli = "Antigravity-Lab-CLI-Installer.zip"
        self.assets = {}
        self.components = {"linuxServer": {}}
        for arch, version, registry in (
            ("x64", "2.42.0", release_manifest.LINUX_X64_SERVER_SHA256),
            ("arm64", "2.41.1", release_manifest.LINUX_ARM64_SERVER_SHA256),
        ):
            raw = arch.encode()
            digest = hashlib.sha256(raw).hexdigest()
            override = patch.dict(registry, {version: digest})
            override.start()
            self.addCleanup(override.stop)
            path = self.root / f"agy-component-linux-server-{version}-{arch}.gz"
            path.write_bytes(gzip.compress(raw))
            self.components["linuxServer"][version] = {
                arch: {"asset": path.name, "format": "gzip", "rawSha256": digest},
            }
        oauth = self.root / "agy-component-google-oauth.json"
        oauth.write_text(json.dumps({"installed": {"client_id": "fixture"}}), encoding="utf-8")
        self.components["googleOAuth"] = {"asset": oauth.name, "format": "json"}
        for path in self.root.iterdir():
            data = path.read_bytes()
            self.assets[path.name] = {"size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        self.catalog = {"labVersion": "1.4.0", "assets": self.assets, "components": self.components}
        self.packages = [self.core, self.full, self.lite, self.google, self.cli]
        for name in self.packages:
            self.package(name)

    def package(self, name, *, omit=None, catalog=None, **overrides):
        with zipfile.ZipFile(self.root / name, "w") as archive:
            archive.writestr("root/package.json", json.dumps({"version": "1.4.0"}))
            if name == self.cli:
                return
            bundle = {"component_bootstrap": True}
            if name == self.google:
                bundle["google_import"] = True
            if name == self.lite:
                bundle["ssh_disabled"] = True
            if name in (self.google, self.full):
                bundle.update(ssh_server_version="2.42.0", ssh_server_arm64_version="2.41.1")
            bundle.update(overrides)
            archive.writestr("root/bundled/manifest.json", json.dumps(bundle))
            files = {"scripts/" + file for file in ("update_build.py", "installer_components.py",
                                                   "installer_bootstrap.py", "install.py")}
            files.update("lab/" + file for file in release_manifest.WSL_HELPER_FILES)
            for file in files - {omit}:
                archive.writestr("root/" + file, "# fixture")
            if omit != "bundled/components.json":
                archive.writestr("root/bundled/components.json", json.dumps(self.catalog if catalog is None else catalog))

    def manifest(self, skip=None, **kwargs):
        paths = [path for path in self.root.iterdir() if path.name != skip]
        return build_manifest(paths, lab_version="1.4.0", **kwargs)

    def test_bootstrap_preserves_legacy_fields_and_indexes_separate_core(self):
        manifest = self.manifest()
        self.assertEqual(manifest["components"], {**self.components, "core": self.core})
        self.assertEqual(manifest["zhCompatible"], [])
        self.assertEqual(manifest["sshServerVersion"], "2.42.0")
        self.assertEqual(manifest["sshServerArm64Version"], "2.41.1")
        self.assertEqual(manifest["cliSupportedVersion"], "1.5.16")
        self.assertNotIn("minUpdaterVersion", manifest)
        self.assertTrue(set(self.packages) <= manifest["assets"].keys())

    def test_requires_all_variants_and_canonical_tag(self):
        for name in self.packages + ["agy-component-google-oauth.json"]:
            with self.subTest(name=name), self.assertRaisesRegex(RuntimeError, "缺少"):
                self.manifest(skip=name)
        with self.assertRaisesRegex(RuntimeError, "发布标签"):
            self.manifest(tag_name="1.4.0")
        with self.assertRaisesRegex(RuntimeError, "核心安装包"):
            self.manifest(core_asset=self.full)

    def test_bootstrap_rejects_inconsistent_delivery_and_compatibility(self):
        with self.assertRaisesRegex(RuntimeError, "最低更新器"):
            self.manifest(min_updater_version="1.3.15")
        with self.assertRaisesRegex(RuntimeError, "仓库"):
            self.manifest(repo_slug="other/project")
        self.package(self.lite, powertools_compatible=[])
        with self.assertRaisesRegex(RuntimeError, "Powertools 兼容版本"):
            self.manifest()

    def test_variant_flags_and_default_arch_versions_are_bound_to_assets(self):
        for name, key, value in ((self.core, "component_bootstrap", False), (self.full, "google_import", True),
                                 (self.google, "google_import", False), (self.lite, "ssh_disabled", False),
                                 (self.google, "ssh_disabled", True)):
            with self.subTest(name=name, key=key):
                self.package(name, **{key: value})
                with self.assertRaisesRegex(RuntimeError, key):
                    self.manifest()
                self.package(name)
        for key, arch, wrong in (("ssh_server_version", "x64", "2.41.1"), ("ssh_server_arm64_version", "arm64", None)):
            for name in (self.full, self.google):
                self.package(name, **{key: wrong})
            with self.assertRaisesRegex(RuntimeError, arch):
                self.manifest()

    def test_each_package_requires_helpers_and_exact_component_catalog(self):
        for name, file in ((self.lite, "lab/" + next(iter(release_manifest.WSL_HELPER_FILES))),
                           (self.google, "scripts/installer_components.py"), (self.full, "scripts/installer_bootstrap.py"),
                           (self.core, "scripts/install.py"), (self.full, "bundled/components.json")):
            with self.subTest(name=name, file=file):
                self.package(name, omit=file)
                with self.assertRaisesRegex(RuntimeError, file):
                    self.manifest()
                self.package(name)
        oauth_asset = "agy-component-google-oauth.json"
        for changes in ({"labVersion": "1.3.0"}, {"components": {**self.components, "core": self.core}},
                        {"assets": {**self.assets, self.full: {}}},
                        {"assets": {**self.assets, oauth_asset: {**self.assets[oauth_asset], "sha256": "0" * 64}}},
                        {"assets": {**self.assets, oauth_asset: {**self.assets[oauth_asset], "size": float(self.assets[oauth_asset]["size"])}}}):
            self.package(self.google, catalog={**self.catalog, **changes})
            with self.assertRaisesRegex(RuntimeError, "components.json"):
                self.manifest()


if __name__ == "__main__":
    unittest.main()
