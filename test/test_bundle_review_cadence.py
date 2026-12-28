import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from bundle_base import write_build_info
from bundle_gemini_env import LAB_BLOCK, STORAGE_LAYOUTS, MachOTextImage
from bundle_gemini_layouts import ARM64 as EXECUTOR_ARM64, X64 as EXECUTOR_X64
from bundle_gemini_layouts import LAYOUTS as EXECUTOR_LAYOUTS
from bundle_login import STORAGE_LITERALS, literal_block, PE64Image, PE_MACHINE_ARM64, PE_MACHINE_X64, _adrp_add_target
from bundle_review_cadence import (
    ARM64_MISS,
    ARM64_MOD30,
    ARM64_PRE,
    ARM64_PREFIX_OFFSET,
    ARM64_STUB_SIZE,
    ENV_PREFIX,
    MOD30_BLOCK_SIZE,
    X64_MISS,
    X64_MOD30,
    X64_PRE,
    build_arm64_stub,
    build_x64_stub,
    patch_review_cadence,
)
from bundle_review_cadence_layouts import LAYOUTS, ReviewCadenceLayout
from test_bundle_wsl import make_elf
from test_bundle_login_windows import make_pe


def make_macho(arch):
    data = bytearray(0x1000)
    cpu = 0x0100000C if arch == "arm64" else 0x01000007
    struct.pack_into("<IIIIIIII", data, 0, 0xFEEDFACF, cpu, 0, 2, 1, 72, 0, 0)
    struct.pack_into("<II16sQQQQ", data, 32, 0x19, 72, b"__TEXT", 0x100000000, 0x1000, 0, 0x1000)
    return data


def make_pe_fixture(arch):
    data = make_pe(certificate=False)
    machine = PE_MACHINE_ARM64 if arch == "arm64" else PE_MACHINE_X64
    struct.pack_into("<H", data, 0x84, machine)
    struct.pack_into("<I", data, 0x98 + 32, 0x1000)  # SectionAlignment
    struct.pack_into("<I", data, 0x98 + 36, 0x200)   # FileAlignment
    struct.pack_into("<I", data, 0x98 + 56, 0x4000)  # SizeOfImage
    return data


def put_anchors(data, arch, mod30_rva, *, file_off=None):
    off = mod30_rva if file_off is None else file_off
    if arch == "arm64":
        data[off - 4:off] = ARM64_PRE
        data[off:off + len(ARM64_MOD30)] = ARM64_MOD30
        data[off + 0x24:off + 0x28] = ARM64_MISS
        struct.pack_into("<I", data, off + 0x3C, 0x94000010)
    else:
        data[off - 5:off] = X64_PRE
        data[off:off + len(X64_MOD30)] = X64_MOD30
        data[off + 0x24:off + 0x2C] = X64_MISS
        data[off + 0x2C] = 0xE8


def far_branch_target(pc, code):
    adrp, add, br = struct.unpack("<III", code)
    assert (adrp & 0x9F00001F) == 0x90000010
    assert (add & 0xFFC003FF) == 0x91000210
    assert br == 0xD61F0200
    return _adrp_add_target(pc, adrp, add)


class ReviewCadenceLayoutTest(unittest.TestCase):
    def test_all_six_platforms_cover_five_versions(self):
        self.assertEqual(len(LAYOUTS), 30)
        for platform in ("darwin", "linux", "win32"):
            for arch in ("arm64", "x64"):
                for version in ("2.41.1", "2.41.2", "2.42.0", "2.43.0", "2.43.1"):
                    self.assertIn((platform, arch, version), LAYOUTS)
        for (platform, arch, version), layout in LAYOUTS.items():
            with self.subTest(platform=platform, arch=arch, version=version):
                self.assertIsInstance(layout, ReviewCadenceLayout)
                if arch == "arm64":
                    self.assertEqual(layout.mod30_rva % 4, 0)
                self.assertGreater(layout.envs_rva, 0)
                if platform == "win32":
                    self.assertIsNone(layout.pad_rva)
                else:
                    self.assertIsNotNone(layout.pad_rva)
                    self.assertEqual(layout.pad_rva % 4, 0)

    def test_arm64_stub_shape_and_targets(self):
        pad, mod30, envs = 0x9279500, 0x29EC3C0, 0xDC2C6F0
        code = build_arm64_stub(pad, mod30, envs)
        self.assertEqual(len(code), ARM64_STUB_SIZE)
        self.assertEqual(code[ARM64_PREFIX_OFFSET:], ENV_PREFIX)
        # ADR x5 at +0x14 targets prefix literal at pad+0xC0.
        adr, = struct.unpack_from("<I", code, 0x14)
        self.assertEqual((adr & 0x9F000000), 0x10000000)
        self.assertEqual((adr & 0x1F), 5)
        imm21 = (((adr >> 5) & 0x7FFFF) << 2) | ((adr >> 29) & 3)
        if imm21 & (1 << 20):
            imm21 -= (1 << 21)
        self.assertEqual(pad + 0x14 + imm21, pad + ARM64_PREFIX_OFFSET)
        # ADRP+ADD x2 at +0x04 targets runtime.envs.
        adrp, add = struct.unpack_from("<II", code, 0x04)
        self.assertEqual(_adrp_add_target(pad + 0x04, adrp, add), envs)
        # SDIV x3, x0, x1 + MSUB x3, x3, x1, x0 at +0x98.
        self.assertEqual(struct.unpack_from("<I", code, 0x98)[0], 0x9AC10C03)
        self.assertEqual(struct.unpack_from("<I", code, 0x9C)[0], 0x9B018063)
        # Miss far-branch at +0xA4 -> mod30+0x24; hit far-branch at +0xB0 -> mod30+0x3C.
        self.assertEqual(far_branch_target(pad + 0xA4, code[0xA4:0xB0]), mod30 + 0x24)
        self.assertEqual(far_branch_target(pad + 0xB0, code[0xB0:0xBC]), mod30 + 0x3C)

    def test_x64_stub_shape_and_targets(self):
        pad, mod30, envs = 0xE30F000, 0x330D8A5, 0xDBD5340
        code = build_x64_stub(pad, mod30, envs)
        self.assertLessEqual(len(code), 0x120)
        self.assertEqual(code[-len(ENV_PREFIX):], ENV_PREFIX)
        # Find the lea r8, [rip+disp] (4c 8d 05) and verify it points to the prefix literal.
        lea_pos = code.index(b"\x4c\x8d\x05")
        disp = struct.unpack_from("<i", code, lea_pos + 3)[0]
        self.assertEqual(pad + lea_pos + 7 + disp, pad + len(code) - len(ENV_PREFIX))
        # Find mov rsi, [rip+disp] (48 8b 35) and mov rdx, [rip+disp] (48 8b 15).
        rsi_pos = code.index(b"\x48\x8b\x35")
        self.assertEqual(pad + rsi_pos + 7 + struct.unpack_from("<i", code, rsi_pos + 3)[0], envs)
        rdx_pos = code.index(b"\x48\x8b\x15")
        self.assertEqual(pad + rdx_pos + 7 + struct.unpack_from("<i", code, rdx_pos + 3)[0], envs + 8)
        # Verify go_miss / go_hit jmp targets are mod30+0x24 and mod30+0x2c.
        targets = []
        for i in range(len(code) - 5):
            if code[i] == 0xE9:
                dest = pad + i + 5 + struct.unpack_from("<i", code, i + 1)[0]
                if dest in (mod30 + 0x24, mod30 + 0x2C):
                    targets.append(dest)
        self.assertEqual(targets, [mod30 + 0x24, mod30 + 0x2C])


class ReviewCadencePatchTest(unittest.TestCase):
    def test_patches_all_six_platform_arch_synthetic_binaries_and_rejects_corruption(self):
        mod30, envs = 0x200, 0x600
        for platform, arch in (("darwin", "arm64"), ("darwin", "x64"), ("linux", "arm64"), ("linux", "x64"), ("win32", "arm64"), ("win32", "x64")):
            with self.subTest(platform=platform, arch=arch):
                if platform == "darwin":
                    data = make_macho(arch)
                    mod30, envs = 0x200, 0x600
                    layout = ReviewCadenceLayout(mod30, envs, 0x800, 0x00)
                    anchor_off = mod30
                elif platform == "linux":
                    data = make_elf(vaddr=0, filesz=0x1000)
                    if arch == "arm64":
                        struct.pack_into("<H", data, 18, 183)
                    struct.pack_into("<H", data, 0x44, 5)  # PF_R | PF_X
                    data.extend(bytes(max(0, 0x1000 - len(data))))
                    mod30, envs = 0x200, 0x600
                    layout = ReviewCadenceLayout(mod30, envs, 0x800, 0x00)
                    anchor_off = mod30
                else:
                    data = make_pe_fixture(arch)
                    mod30, envs = 0x1100, 0x3100
                    layout = ReviewCadenceLayout(mod30, envs, None, 0x00)
                    anchor_off = 0x300
                put_anchors(data, arch, mod30, file_off=anchor_off)
                key = (platform, arch, "fixture")
                with tempfile.TemporaryDirectory() as tmp:
                    binary = Path(tmp) / ("language_server.exe" if platform == "win32" else "language_server")
                    binary.write_bytes(data)
                    with patch.dict(LAYOUTS, {key: layout}):
                        self.assertTrue(patch_review_cadence(binary, *key))
                    patched = binary.read_bytes()
                    self.assertNotEqual(patched, bytes(data))
                    if platform == "win32":
                        with binary.open("rb") as stream:
                            img = PE64Image(stream, expected_machine=PE_MACHINE_ARM64 if arch == "arm64" else PE_MACHINE_X64)
                            self.assertEqual(img.sections[-1][0], ".labrev")
                    # Corrupt anchor in a copy and confirm rejection without write.
                    bad = bytearray(data)
                    bad[anchor_off] ^= 0xFF
                    binary.write_bytes(bad)
                    with patch.dict(LAYOUTS, {key: layout}):
                        with self.assertRaises(ValueError):
                            patch_review_cadence(binary, *key)
                    self.assertEqual(binary.read_bytes(), bytes(bad))

    def test_rejects_occupied_cave_for_non_windows(self):
        mod30, envs = 0x200, 0x600
        data = make_macho("arm64")
        put_anchors(data, "arm64", mod30)
        data[0x800 + 0x40] = 1
        key = ("darwin", "arm64", "fixture")
        layout = ReviewCadenceLayout(mod30, envs, 0x800, 0x00)
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "language_server"
            binary.write_bytes(data)
            with patch.dict(LAYOUTS, {key: layout}):
                with self.assertRaisesRegex(ValueError, "occupied"):
                    patch_review_cadence(binary, *key)
            self.assertEqual(binary.read_bytes(), bytes(data))

    def test_rejects_non_executable_review_cave_for_linux(self):
        mod30, envs = 0x200, 0x600
        key = ("linux", "fixture")
        layout = ReviewCadenceLayout(mod30, envs, 0x800, 0x00)
        for arch in ("arm64", "x64"):
            with self.subTest(arch=arch), tempfile.TemporaryDirectory() as tmp:
                data = make_elf(vaddr=0, filesz=0x1000)
                if arch == "arm64":
                    struct.pack_into("<H", data, 18, 183)
                data.extend(bytes(0x1000 - len(data)))
                put_anchors(data, arch, mod30)
                binary = Path(tmp) / "language_server"
                binary.write_bytes(data)
                with patch.dict(LAYOUTS, {(*key[:1], arch, key[1]): layout}):
                    with self.assertRaisesRegex(ValueError, "executable"):
                        patch_review_cadence(binary, "linux", arch, "fixture")
                self.assertEqual(binary.read_bytes(), bytes(data))

    def test_linux_review_caves_do_not_overlap_other_patch_regions(self):
        for key, layout in LAYOUTS.items():
            platform, arch, version = key
            if platform != "linux" or layout.pad_rva is None:
                continue
            with self.subTest(key=key):
                stub_size = ARM64_STUB_SIZE if arch == "arm64" else len(build_x64_stub(0, 0, 0))
                review_region = (layout.pad_rva, layout.pad_rva + stub_size)
                storage = STORAGE_LAYOUTS[(platform, arch)][version]
                cave = storage.cave_offset if (platform, arch) == ("darwin", "arm64") else storage.cave_rva
                active = {entry.literal for entry in storage.loads} | {entry.literal for entry in storage.pointers}
                prefix, _ = literal_block(STORAGE_LITERALS, active)
                storage_region = (cave, cave + len(prefix) + len(LAB_BLOCK))
                executor_pad = EXECUTOR_LAYOUTS[key][0]
                executor_size = len(EXECUTOR_ARM64) if arch == "arm64" else len(EXECUTOR_X64)
                executor_region = (executor_pad, executor_pad + executor_size)
                for name, (start, end) in (("login", storage_region), ("executor", executor_region)):
                    overlap = review_region[0] < end and start < review_region[1]
                    self.assertFalse(
                        overlap,
                        f"{key} review cave {review_region[0]:#x}..{review_region[1]:#x} "
                        f"overlaps {name} {start:#x}..{end:#x}",
                    )

    def test_build_info_records_review_capability_from_registered_layouts(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_root = Path(tmp)
            (app_root / "dist" / "lab").mkdir(parents=True)
            for version, expected in (("2.40.0", False), ("2.43.1", True)):
                for platform in ("darwin", "win32", "linux"):
                    with self.subTest(platform=platform, version=version):
                        write_build_info(
                            app_root,
                            antigravity_version=version,
                            platform_name=platform,
                            arch="arm64",
                            electron_version="44.9.1",
                            ssh=False,
                            wsl=False,
                            google_import=False,
                        )
                        info = json.loads((app_root / "dist" / "lab" / "build-info.json").read_text(encoding="utf-8"))
                        self.assertIs(info["orchestratorReview"], expected)

    def test_unsupported_older_versions_are_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "language_server"
            binary.write_bytes(b"untouched")
            self.assertFalse(patch_review_cadence(binary, "darwin", "arm64", "2.40.0"))
            self.assertEqual(binary.read_bytes(), b"untouched")


if __name__ == "__main__":
    unittest.main()
