import io
import os
import shutil
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import bundle_cli
import install_cli
from bundle_binary import StaticElfX64Image, sha256_file
from bundle_login import _x64_originals
from test_bundle_macos_x64 import make_macho
from test_bundle_wsl import make_elf


class X64CliTest(unittest.TestCase):
    def test_cross_build_rejects_a_same_version_source_swap_while_waiting_for_the_lock(self):
        intel = make_macho()
        apple = bytes.fromhex("cffaedfe0c000001") + intel[8:]
        linux = make_elf()
        musl = make_elf(vaddr=0x200000)
        for target, original, replacement in (("darwin", intel, apple), ("linux", linux, musl)):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                source, new, output = root / "agy", root / "replacement", root / "product"
                source.write_bytes(original)
                new.write_bytes(replacement)
                digests = {(target, "1.5.32"): sha256_file(source)}
                if target == "linux":
                    digests["linux-musl", "1.5.32"] = sha256_file(new)
                lock = install_cli.lock_installation

                def swap_before_lock(directory):
                    os.replace(new, source)
                    return lock(directory)

                with patch.object(sys, "platform", "darwin"), \
                        patch.object(bundle_cli, "native_architecture", return_value="arm64"), \
                        patch.dict(bundle_cli.X64_INPUT_SHA256, digests), \
                        patch.object(install_cli, "lock_installation", swap_before_lock):
                    with self.assertRaisesRegex(RuntimeError, "原件已变化"):
                        install_cli.install(source, output, None, Path(shutil.which("node")), portable=True)
                self.assertFalse((output / "install.json").exists())
                self.assertFalse((output / "bin/agy").exists())
                self.assertFalse(list(output.glob(install_cli.STAGING_PREFIX + "*")))

    def test_layouts_and_verified_archives_cover_the_same_builds(self):
        versions = install_cli.SUPPORTED_CLI_VERSIONS
        for variant, (_, layouts, caps, _) in bundle_cli.X64_CLI_TARGETS.items():
            expected = versions[versions.index("1.5.32"):] if variant == "darwin" else (("1.5.32",) if variant == "linux-musl" else versions)
            self.assertEqual(set(layouts), set(expected))
            self.assertEqual(set(caps), set(expected))
            self.assertEqual({v for abi, v in bundle_cli.X64_INPUT_SHA256 if abi == variant}, set(expected))
            target = "linux" if variant == "linux-musl" else variant
            for version in expected:
                with self.subTest(variant=variant, version=version):
                    digest = bundle_cli.X64_INPUT_SHA256[variant, version]
                    self.assertRegex(digest, r"^[a-f0-9]{64}$")
                    self.assertEqual(bundle_cli.verified_cli_variant(target, version, digest), ("x64", variant))

    def test_intel_and_static_linux_match_the_existing_x64_credential_paths(self):
        for variant, versions in (("darwin", None), ("linux-musl", ("1.5.32",))):
            _, layouts, caps, _ = bundle_cli.X64_CLI_TARGETS[variant]
            for version, layout in layouts.items():
                if versions is not None and version not in versions:
                    continue
                with self.subTest(variant=variant, version=version):
                    reference = bundle_cli.LINUX_CLI_LAYOUTS[version]
                    for field in ("loads", "pointers"):
                        self.assertCountEqual(
                            [(p.function, p.literal) for p in getattr(layout, field)],
                            [(p.function, p.literal) for p in getattr(reference, field)],
                        )
                    self.assertCountEqual([p.function for p in layout.length_loads],
                                          [p.function for p in reference.length_loads])
                    originals = _x64_originals(layout)
                    for load in layout.loads:
                        delta = struct.unpack_from("<i", bytes.fromhex(load.expected_hex), 3)[0]
                        self.assertEqual(load.rva + 7 + delta, originals[load.literal])
                    cap = caps[version]
                    pos = cap.cap_rva - cap.sequence_rva
                    self.assertEqual(bytes.fromhex(cap.sequence_hex)[pos:pos + 3], bytes.fromhex(cap.original_hex))

    def test_macos_build_checks_architecture_and_rechecks_the_staged_copy(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(sys, "platform", "darwin"):
            source = Path(temp) / "antigravity"
            source.write_bytes(make_macho())
            version = "1.5.32"
            key = ("darwin", version)
            with patch.dict(bundle_cli.X64_INPUT_SHA256, {key: sha256_file(source)}):
                self.assertEqual(bundle_cli.google_login_target(source, version), "darwin")
                self.assertIsNone(bundle_cli.google_login_target(source, "1.5.31"))
                with patch.object(bundle_cli, "native_architecture", return_value="x64"):
                    self.assertIsNone(bundle_cli.identify_foreign_cli(source, [version], portable=True))
                with patch.object(bundle_cli, "native_architecture", return_value="arm64"):
                    self.assertEqual(bundle_cli.identify_foreign_cli(source, [version], portable=True), key)
                    self.assertIsNone(bundle_cli.identify_foreign_cli(source, [version]))
                    source.write_bytes(source.read_bytes() + b"changed")
                    with self.assertRaisesRegex(ValueError, "Intel Mac"):
                        bundle_cli.identify_foreign_cli(source, [version], portable=True)
                self.assertIsNone(bundle_cli.google_login_target(source, version))
                with self.assertRaisesRegex(ValueError, "暂存"):
                    bundle_cli.patch_cli(source, version, "darwin")

    def test_static_linux_uses_absolute_pointers_and_rejects_pie(self):
        base = 0x200000
        data = make_elf(vaddr=base, filesz=0x100)
        struct.pack_into("<HH", data, 16, 2, 62)
        struct.pack_into("<Q", data, 0x80, base + 0xF0)
        image = StaticElfX64Image(io.BytesIO(data))
        self.assertEqual(image.address_slots(base + 0xF0), [base + 0x80])
        image.write_address(base + 0x80, base + 0xD0)
        self.assertEqual(image.read_address(base + 0x80), base + 0xD0)
        struct.pack_into("<H", data, 16, 3)
        with self.assertRaisesRegex(ValueError, "ET_EXEC"):
            StaticElfX64Image(io.BytesIO(data))
