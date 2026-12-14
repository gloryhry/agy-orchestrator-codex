import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import bundle_base  # noqa: E402
import bundled_resources  # noqa: E402
import install  # noqa: E402
import package_installer  # noqa: E402
import platform_linux  # noqa: E402
import platform_macos  # noqa: E402
import platform_windows  # noqa: E402
import release_manifest  # noqa: E402
import update_build  # noqa: E402


POWERTOOLS_FIXTURE_VERSION = "2.20.0"


def make_powertools_fixture(root: Path, *, version=POWERTOOLS_FIXTURE_VERSION):
    (root / "lib").mkdir(parents=True, exist_ok=True)
    (root / "docs").mkdir(parents=True, exist_ok=True)
    package = {"name": "agy-powertools", "version": version}
    (root / "package.json").write_text(json.dumps(package), encoding="utf-8")
    (root / "LICENSE").write_text("MIT License\n", encoding="utf-8")
    for rel in bundled_resources.POWERTOOLS_REQUIRED - {"package.json", "LICENSE"}:
        (root / rel).write_text(f"// {rel}\n", encoding="utf-8")
    (root / "docs" / "CUSTOM_CSS.md").write_text("# CSS\n", encoding="utf-8")
    return root


INSTALLER_PREFIX = "Antigravity-Lab-Installer/"


def fixture_powertools_payload(project):
    return {item.relative_to(project).as_posix(): item.read_bytes()
            for item in project.rglob("*") if item.is_file()}


def fixture_release_pin(*projects):
    pins = {}
    for project in projects:
        payload = fixture_powertools_payload(project)
        version = json.loads(payload["package.json"])["version"]
        names = b"".join(f"{name}\0".encode() for name in sorted(payload))
        files = b"".join(f"{name}\0".encode() + hashlib.sha256(payload[name]).digest() for name in sorted(payload))
        pins[version] = (hashlib.sha256(names).hexdigest(), hashlib.sha256(files).hexdigest())
    return patch.dict(bundled_resources.POWERTOOLS_RELEASE_SHA256, pins, clear=True)


def write_release_zip(path, version="0.10.0-test.1", *, powertools=None, installed_version=POWERTOOLS_FIXTURE_VERSION):
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(INSTALLER_PREFIX + "package.json", json.dumps({"version": version}))
        manifest = {"ssh_disabled": True}
        if powertools:
            manifest["powertools_version"] = installed_version
            for name, contents in fixture_powertools_payload(powertools).items():
                archive.writestr(INSTALLER_PREFIX + "bundled/powertools/" + name, contents)
        archive.writestr(INSTALLER_PREFIX + "bundled/manifest.json", json.dumps(manifest))


class PowertoolsIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def test_zh_and_powertools_are_strictly_mutually_exclusive(self):
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            bundle_base.assert_ui_exclusive(True, True)
        app_root = self.root / "app"
        (app_root / "dist" / "lab").mkdir(parents=True)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            bundle_base.write_build_info(
                app_root,
                antigravity_version="2.38.0",
                platform_name="darwin",
                arch="arm64",
                electron_version="44.9.1",
                zh=True,
                powertools=True,
                ssh=False,
                wsl=False,
                google_import=False,
            )
        bundle_base.write_build_info(
            app_root,
            antigravity_version="2.38.0",
            platform_name="darwin",
            arch="arm64",
            electron_version="44.9.1",
            zh=False,
            powertools=True,
            ssh=False,
            wsl=False,
            google_import=False,
        )
        info = json.loads((app_root / "dist" / "lab" / "build-info.json").read_text(encoding="utf-8"))
        self.assertEqual(info["zh"], False)
        self.assertEqual(info["powertools"], True)

        dummy = self.root / "dummy"
        dummy.mkdir()
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            platform_macos.build(dummy, dummy, dummy, dummy, zh_project=dummy, powertools_project=dummy)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            platform_windows.build(dummy, dummy, dummy, dummy, zh_project=dummy, powertools_project=dummy)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            platform_linux.build(dummy, dummy, dummy, dummy, zh_project=dummy, powertools_project=dummy)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            install.install_standalone(dummy, dummy, zh=dummy, powertools=dummy)
        with self.assertRaisesRegex(RuntimeError, "二选一"):
            update_build.update_build(dummy, dummy / "cache", dummy / "staged", zh=True, powertools=True)

    def test_patch_preload_powertools_is_idempotent(self):
        app_root = self.root / "app"
        preload = app_root / "dist" / "preload.js"
        preload.parent.mkdir(parents=True)
        preload.write_text('"use strict";\nconst electron_1 = require("electron");\n', encoding="utf-8")
        bundle_base.patch_preload_powertools(app_root)
        once = preload.read_text(encoding="utf-8")
        self.assertIn("__agyPowertoolsHost", once)
        self.assertIn("__agyPowertoolsPasteHost", once)
        self.assertIn("agy-lab:powertools-host", once)
        bundle_base.patch_preload_powertools(app_root)
        self.assertEqual(preload.read_text(encoding="utf-8"), once)

    def test_patch_preload_lab_is_idempotent(self):
        app_root = self.root / "app-lab"
        preload = app_root / "dist" / "preload.js"
        preload.parent.mkdir(parents=True)
        preload.write_text('"use strict";\nconst electron_1 = require("electron");\n', encoding="utf-8")
        bundle_base.patch_preload_lab(app_root)
        once = preload.read_text(encoding="utf-8")
        self.assertIn("__agyLabBridge", once)
        self.assertIn("isLoopbackHttps", once)
        self.assertIn("show-cloud-inventory", once)
        bundle_base.patch_preload_lab(app_root)
        self.assertEqual(preload.read_text(encoding="utf-8"), once)

    def test_bundled_resources_and_package_installer_embed_powertools(self):
        pt = make_powertools_fixture(self.root / "agy-powertools")
        self.assertTrue(bundled_resources.has_powertools_files(pt))
        with patch.dict(os.environ, {bundled_resources.POWERTOOLS_PROJECT_ENV: str(pt)}):
            self.assertEqual(bundled_resources.find_powertools_project(), pt)

        def source_archive(args, **_kwargs):
            with zipfile.ZipFile(args[args.index("-o") + 1], "w") as archive:
                archive.writestr(INSTALLER_PREFIX + "package.json", '{"version":"0.10.0"}')
                requirements = bundled_resources.POWERTOOLS_REQUIREMENTS_PATH
                archive.write(requirements, INSTALLER_PREFIX + "scripts/" + requirements.name)

        output = self.root / "installer.zip"
        with fixture_release_pin(pt), patch.object(package_installer.subprocess, "run", side_effect=source_archive):
            package_installer.package_installer(output, ssh=False, powertools_project=pt)
            manifest = release_manifest.build_manifest([output], lab_version="0.10.0")
        self.assertEqual(manifest["powertoolsVersion"], POWERTOOLS_FIXTURE_VERSION)
        with zipfile.ZipFile(output) as archive:
            prefix = INSTALLER_PREFIX + "bundled/powertools/"
            self.assertEqual({name.removeprefix(prefix): archive.read(name)
                              for name in archive.namelist() if name.startswith(prefix)},
                             fixture_powertools_payload(pt))

    def test_packager_rejects_missing_added_or_modified_powertools_files(self):
        pt = make_powertools_fixture(self.root / "agy-powertools")
        output = self.root / "installer.zip"
        required_file = pt / "lib" / "native-cache.mjs"
        original = required_file.read_bytes()
        unexpected_file = pt / "lib" / "unknown.mjs"
        with fixture_release_pin(pt):
            required_file.unlink()
            with self.assertRaisesRegex(RuntimeError, "native-cache\\.mjs"):
                package_installer.package_installer(output, ssh=False, powertools_project=pt)
            required_file.write_bytes(original)
            unexpected_file.write_bytes(b"// Unreviewed source")
            with self.assertRaisesRegex(RuntimeError, "文件清单"):
                package_installer.package_installer(output, ssh=False, powertools_project=pt)
            unexpected_file.unlink()
            required_file.write_bytes(b"// Modified content")
            with self.assertRaisesRegex(RuntimeError, "SHA-256"):
                package_installer.package_installer(output, ssh=False, powertools_project=pt)
        self.assertFalse(output.exists())

    def test_install_interactive_choice_and_cli_resolution(self):
        zh = self.root / bundled_resources.ZH_ROOT
        for name in bundled_resources.ZH_SUBDIRS:
            (zh / name).mkdir(parents=True)
        pt = make_powertools_fixture(self.root / bundled_resources.POWERTOOLS_ROOT)

        with patch.object(install, "PROJECT_ROOT", self.root):
            self.assertEqual(install.bundled_powertools(), pt)

            # Non-TTY defaults to English.
            with patch.object(install.sys.stdin, "isatty", return_value=False):
                self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "default")

            # TTY 3-way mutually exclusive selection.
            with patch.object(install.sys.stdin, "isatty", return_value=True):
                with patch("builtins.input", return_value=""):
                    self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "default")
                with patch("builtins.input", return_value="2"):
                    self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "zh")
                with patch("builtins.input", return_value="3"):
                    self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "powertools")
                with patch("builtins.input", side_effect=["9", "3"]):
                    self.assertEqual(install.ask_ui_choice(has_zh=True, has_powertools=True), "powertools")

            # Explicit CLI flags resolve cleanly and reject conflicting pair.
            args_pt = argparse.Namespace(zh=None, no_zh=False, powertools=install.USE_BUNDLED_POWERTOOLS, no_powertools=False)
            self.assertEqual(install.resolve_ui_selection(args_pt), (None, pt))

            auto = argparse.Namespace(zh=None, no_zh=False, powertools=None, no_powertools=False)
            (self.root / bundled_resources.MANIFEST).write_text('{"zh_compatible":["2.38.0"]}')
            with patch.object(bundled_resources, "PROJECT_ROOT", self.root), patch.object(install.sys.stdin, "isatty", return_value=True):
                with patch("builtins.input", return_value="2"):
                    self.assertEqual(install.resolve_ui_selection(auto, "2.38.0"), (zh, None))
                with patch("builtins.input", side_effect=["y"]):
                    self.assertEqual(install.resolve_ui_selection(auto, "2.39.0"), (None, pt))

            args_both = argparse.Namespace(zh=zh, no_zh=False, powertools=install.USE_BUNDLED_POWERTOOLS, no_powertools=False)
            with self.assertRaisesRegex(ValueError, "二选一"):
                install.resolve_ui_selection(args_both)

    def test_update_build_preserves_powertools(self):
        pt = make_powertools_fixture(self.root / bundled_resources.POWERTOOLS_ROOT)
        source = self.root / "official"
        source.mkdir()
        commands = []

        def fake_run(cmd, *, env=None, capture_output=False, text=False, check=False, **_kwargs):
            commands.append(cmd)
            built = Path(cmd[cmd.index("--output") + 1])
            built.mkdir(parents=True)
            (built / "ok").write_text("1", encoding="utf-8")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with patch.object(install, "PROJECT_ROOT", self.root), \
             patch.object(update_build, "PROJECT_ROOT", self.root), \
             patch.object(update_build, "source_version", return_value="2.38.0"), \
             patch.object(update_build, "prepare_dependencies", return_value=(self.root / "e.zip", self.root / "sha.txt", {})), \
             patch.object(update_build, "publish"), \
             patch.object(update_build.subprocess, "run", side_effect=fake_run):
            result = update_build.update_build(
                source, self.root / "cache", self.root / "staged",
                zh=False, powertools=True, ssh=False, json_progress=True,
            )
        self.assertTrue(result["powertools"])
        self.assertFalse(result["zh"])
        self.assertIn("--powertools", commands[0])
        self.assertIn(str(pt), commands[0])
        self.assertNotIn("--zh", commands[0])

    def test_release_requires_same_powertools_availability_across_desktop_variants(self):
        pt = make_powertools_fixture(self.root / "agy-powertools")
        full = self.root / "Antigravity-Lab-Installer.zip"
        lite = self.root / "Antigravity-Lab-Installer-Lite.zip"
        google = self.root / "Antigravity-Lab-Installer-Google-Import.zip"
        cli = self.root / "Antigravity-Lab-CLI-Installer.zip"
        write_release_zip(full, powertools=pt)
        write_release_zip(lite, powertools=pt)
        write_release_zip(google)
        write_release_zip(cli)
        with fixture_release_pin(pt):
            with self.assertRaisesRegex(RuntimeError, "全部关闭 Powertools"):
                release_manifest.build_manifest([full, lite, google, cli], lab_version="0.10.0-test.1")
            write_release_zip(google, powertools=pt)
            manifest = release_manifest.build_manifest(
                [full, lite, google, cli], lab_version="0.10.0-test.1", powertools_compatible=["2.38.0", "2.39.0"],
            )
        self.assertEqual(manifest["powertoolsCompatible"], ["2.38.0", "2.39.0"])
        self.assertEqual(manifest["powertoolsVersion"], POWERTOOLS_FIXTURE_VERSION)
        write_release_zip(lite)
        manifest = release_manifest.build_manifest([lite], lab_version="0.10.0-test.1")
        self.assertEqual(manifest["powertoolsCompatible"], [])
        with self.assertRaisesRegex(RuntimeError, "不能声明兼容版本"):
            release_manifest.build_manifest([lite], lab_version="0.10.0-test.1", powertools_compatible=["2.38.0"])

    def test_release_rejects_incorrect_powertools_metadata_or_payload(self):
        pt = make_powertools_fixture(self.root / "agy-powertools")
        zip_path = self.root / "Antigravity-Lab-Installer-Lite.zip"
        with fixture_release_pin(pt):
            write_release_zip(zip_path, powertools=pt, installed_version="2.19.14")
            with self.assertRaisesRegex(RuntimeError, "清单版本与实际资源不一致"):
                release_manifest.build_manifest([zip_path], lab_version="0.10.0-test.1")
            (pt / "lib" / "native-cache.mjs").write_bytes(b"// Unexpected content")
            write_release_zip(zip_path, powertools=pt)
            with self.assertRaisesRegex(RuntimeError, "SHA-256"):
                release_manifest.build_manifest([zip_path], lab_version="0.10.0-test.1")

    def test_release_rejects_mixed_powertools_versions(self):
        old = make_powertools_fixture(self.root / "old")
        new_version = "2.20.3"
        new = make_powertools_fixture(self.root / "new", version=new_version)
        full = self.root / "Antigravity-Lab-Installer.zip"
        lite = self.root / "Antigravity-Lab-Installer-Lite.zip"
        write_release_zip(full, powertools=old)
        write_release_zip(lite, powertools=new, installed_version=new_version)
        with fixture_release_pin(old, new):
            for package, version in ((full, POWERTOOLS_FIXTURE_VERSION), (lite, new_version)):
                manifest = release_manifest.build_manifest([package], lab_version="0.10.0-test.1")
                self.assertEqual(manifest["powertoolsVersion"], version)
            with self.assertRaisesRegex(RuntimeError, "使用相同的 Powertools 资源版本"):
                release_manifest.build_manifest([full, lite], lab_version="0.10.0-test.1")

    def test_release_rejects_wrong_tag_or_zip_versions(self):
        lite = self.root / "Antigravity-Lab-Installer-Lite.zip"
        cli = self.root / "Antigravity-Lab-CLI-Installer.zip"
        write_release_zip(lite)
        write_release_zip(cli, version="0.10.0-test.0")
        manifest = release_manifest.build_manifest([lite], lab_version="0.10.0-test.1", tag_name="v0.10.0-test.1")
        self.assertEqual(manifest["labVersion"], "0.10.0-test.1")
        with self.assertRaisesRegex(RuntimeError, "发布标签.*不一致"):
            release_manifest.build_manifest([lite], lab_version="0.10.0-test.1", tag_name="v0.10.0")
        with self.assertRaisesRegex(RuntimeError, "CLI-Installer.zip.*ZIP 内 Lab 版本.*不一致"):
            release_manifest.build_manifest([lite, cli], lab_version="0.10.0-test.1")
        write_release_zip(lite, version="0.10.0-test.01")
        with self.assertRaisesRegex(RuntimeError, "ZIP 内 Lab 版本.*不一致"):
            release_manifest.build_manifest([lite], lab_version="0.10.0-test.1")

    def test_release_does_not_ignore_unreadable_or_unversioned_installers(self):
        zip_path = self.root / "Antigravity-Lab-Installer-Lite.zip"
        zip_path.write_bytes(b"not a ZIP")
        with self.assertRaisesRegex(RuntimeError, "无法验证发布资产"):
            release_manifest.build_manifest([zip_path], lab_version="0.10.0-test.1")
        with zipfile.ZipFile(zip_path, "w") as archive:
            archive.writestr(INSTALLER_PREFIX + "bundled/manifest.json", "{}")
        with self.assertRaisesRegex(RuntimeError, "根目录的 package.json"):
            release_manifest.build_manifest([zip_path], lab_version="0.10.0-test.1")

    def test_ask_ui_choice_propagates_keyboard_interrupt(self):
        with patch("sys.stdin.isatty", return_value=True), \
             patch("builtins.input", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                install.ask_ui_choice(has_zh=True, has_powertools=True)


if __name__ == "__main__":
    unittest.main()
