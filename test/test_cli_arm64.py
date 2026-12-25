import dataclasses
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import bundle_cli
import install_cli
from bundle_binary import sha256_file
from bundle_cli_arm64 import ARM64_CLI_BUILDS
from test_bundle_arm64 import loaded_target, make_arm_pe
from test_bundle_login_windows import make_pe
from test_bundle_wsl import make_elf


class Arm64CliTest(unittest.TestCase):
    def test_registered_archives_cover_each_supported_release(self):
        expected = {
            (variant, version)
            for version in install_cli.SUPPORTED_CLI_VERSIONS
            for variant in (("win32", "linux") if version in ("1.6.3", "1.6.4") else ("win32", "linux", "linux-musl"))
        }
        self.assertEqual(set(ARM64_CLI_BUILDS), expected)
        for (variant, version), build in ARM64_CLI_BUILDS.items():
            target = "win32" if variant == "win32" else "linux"
            with self.subTest(variant=variant, version=version):
                self.assertEqual(bundle_cli.verified_cli_variant(target, version, build.sha256), ("arm64", variant))
                self.assertRegex(build.sha256, r"^[a-f0-9]{64}$")
                layout = build.layout
                names = {load.literal for load in layout.loads} | {p.literal for p in layout.pointers}
                required = {"plugin", "account", "fallback"}
                if version != "1.5.16":
                    required.update(("byok", "unified"))
                self.assertEqual(names, required)
                for load in layout.loads:
                    self.assertEqual(loaded_target(load.rva, bytes.fromhex(load.expected_hex)),
                                     getattr(layout, f"native_{load.literal}_rva"))

    def test_same_os_cross_build_requires_exact_digest_without_running_source(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(sys, "platform", "linux"), \
                patch.object(bundle_cli, "native_architecture", return_value="x64"):
            source = Path(directory) / "agy"
            data = make_elf()
            data[18] = 183
            source.write_bytes(data)
            key = ("linux", "1.5.27")
            fixture = dataclasses.replace(ARM64_CLI_BUILDS[key], sha256=sha256_file(source))
            with patch.dict(ARM64_CLI_BUILDS, {key: fixture}):
                self.assertEqual(bundle_cli.identify_foreign_cli(source, ["1.5.27"]), key)
                source.write_bytes(data + b"changed")
                with self.assertRaisesRegex(ValueError, "校验匹配"):
                    bundle_cli.identify_foreign_cli(source, ["1.5.27"])
                with self.assertRaisesRegex(ValueError, "暂存"):
                    bundle_cli.patch_cli(source, "1.5.27", "linux")

    def test_windows_emulation_cannot_silently_replace_installed_arm64(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(sys, "platform", "win32"), \
                patch.object(bundle_cli, "native_architecture", return_value="arm64"):
            root = Path(directory)
            cli = root / "cli"
            (cli / "bin").mkdir(parents=True)
            source = root / "original.exe"
            source.write_bytes(make_pe())
            installed = cli / "bin" / "agy.exe"
            original = make_arm_pe()[0]
            installed.write_bytes(original)
            (cli / "install.json").write_text('{"product":"Antigravity Lab CLI"}')
            with patch.object(install_cli, "check_node"), patch.object(install_cli, "check_cli", return_value="1.5.27"):
                with self.assertRaisesRegex(RuntimeError, "不能更换 CLI 架构"):
                    install_cli.install(source, cli, None, None, portable=True, installed_version="1.5.26")
            self.assertEqual(installed.read_bytes(), original)

    def test_macos_update_preserves_an_installed_intel_cli(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(sys, "platform", "darwin"):
            root = Path(directory)
            cli = root / "cli"
            (cli / "bin").mkdir(parents=True)
            source = root / "antigravity"
            source.write_bytes(bytes.fromhex("cffaedfe0c000001"))
            installed = cli / "bin" / "agy"
            intel = bytes.fromhex("cffaedfe07000001")
            installed.write_bytes(intel)
            (cli / "install.json").write_text('{"product":"Antigravity Lab CLI"}')
            self.assertIsNone(bundle_cli.google_login_target(installed, "1.5.27"))
            with patch.object(install_cli, "check_node"), patch.object(install_cli, "check_cli", return_value="1.5.27"):
                with self.assertRaisesRegex(RuntimeError, r"不能更换 CLI 架构.*x64"):
                    install_cli.install(source, cli, None, None, portable=True, installed_version="1.5.27")
            self.assertEqual(installed.read_bytes(), intel)
