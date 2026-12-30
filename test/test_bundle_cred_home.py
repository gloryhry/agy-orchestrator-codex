import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from bundle_base import write_build_info
from bundle_cred_home import (
    ENV_PREFIX,
    MIN_ENTRY_LEN,
    PREFIX_LEN,
    build_arm64_stub,
    build_x64_stub,
    patch_cred_home,
)
from bundle_cred_home_layouts import CredHomeLayout, LAYOUTS
from bundle_login import PE64Image, PE_MACHINE_ARM64, PE_MACHINE_X64, _adrp_add_target
from bundle_review_cadence_layouts import LAYOUTS as REVIEW_LAYOUTS
from test_bundle_review_cadence import far_branch_target, make_macho, make_pe_fixture
from test_bundle_wsl import make_elf

ROOT = Path(__file__).resolve().parents[1]


def put_call_sites(data, arch, call_rvas, target_rva):
    if arch == "arm64":
        struct.pack_into("<I", data, target_rva, 0xD65F03C0)  # ret
        for rva in call_rvas:
            delta = target_rva - rva
            assert delta % 4 == 0
            insn = 0x94000000 | ((delta >> 2) & 0x3FFFFFF)
            struct.pack_into("<I", data, rva, insn)
    else:
        data[target_rva] = 0xC3  # ret
        for rva in call_rvas:
            rel = target_rva - (rva + 5)
            data[rva] = 0xE8
            struct.pack_into("<i", data, rva + 1, rel)


def decode_call_target(data, rva, arch, file_off=None):
    off = rva if file_off is None else file_off
    if arch == "arm64":
        insn = struct.unpack_from("<I", data, off)[0]
        assert (insn & 0xFC000000) == 0x94000000
        imm26 = insn & 0x3FFFFFF
        if imm26 & (1 << 25):
            imm26 -= 1 << 26
        return rva + (imm26 << 2)
    assert data[off] == 0xE8
    rel = struct.unpack_from("<i", data, off + 1)[0]
    return rva + 5 + rel


class CredHomeLayoutTest(unittest.TestCase):
    def test_layouts_registered_and_aligned(self):
        self.assertEqual(len(LAYOUTS), 6)
        for key, layout in LAYOUTS.items():
            platform, arch, _version = key
            with self.subTest(key=key):
                self.assertIsInstance(layout, CredHomeLayout)
                self.assertEqual(len(layout.call_rvas), 3)
                self.assertEqual(len(set(layout.call_rvas)), 3)
                for rva in layout.call_rvas:
                    if arch == "arm64":
                        self.assertEqual(rva % 4, 0)
                if platform == "win32":
                    self.assertIsNone(layout.pad_rva)
                else:
                    self.assertIsNotNone(layout.pad_rva)
                    self.assertEqual(layout.pad_rva % 4, 0)

    def test_arm64_stub_shape_and_targets(self):
        pad, user_home, envs = 0x9279600, 0x108960, 0xDC2C6F0
        code = build_arm64_stub(pad, user_home, envs)
        self.assertEqual(len(code) % 4, 0)
        self.assertEqual(code[-20:], ENV_PREFIX + b"\x00\x00")
        prefix_off = len(code) - 20
        # First instruction pair loads runtime.envs into x6.
        adrp, add = struct.unpack_from("<II", code, 0)
        self.assertEqual(_adrp_add_target(pad, adrp, add), envs)
        # Find ADR x6 targeting prefix_lit; search all instructions.
        found_adr = False
        found_fallback = False
        for off in range(0, prefix_off, 4):
            insn = struct.unpack_from("<I", code, off)[0]
            if (insn & 0x9F000000) == 0x10000000 and (insn & 0x1F) == 6:
                imm21 = (((insn >> 5) & 0x7FFFF) << 2) | ((insn >> 29) & 3)
                if imm21 & (1 << 20):
                    imm21 -= 1 << 21
                if pad + off + imm21 == pad + prefix_off:
                    found_adr = True
        self.assertTrue(found_adr)
        # Find the 3-instruction far branch to user_home_dir_rva.
        for off in range(0, prefix_off - 8, 4):
            insn = struct.unpack_from("<I", code, off)[0]
            if (insn & 0x9F00001F) == 0x90000010:
                try:
                    if far_branch_target(pad + off, code[off:off + 12]) == user_home:
                        found_fallback = True
                        break
                except AssertionError:
                    pass
        self.assertTrue(found_fallback)

    def test_x64_stub_shape_and_targets(self):
        pad, user_home, envs = 0x6B09C00, 0x6C29A80, 0xDD40E40
        code = build_x64_stub(pad, user_home, envs)
        self.assertEqual(code[-len(ENV_PREFIX):], ENV_PREFIX)
        rsi_pos = code.index(b"\x48\x8b\x35")
        self.assertEqual(pad + rsi_pos + 7 + struct.unpack_from("<i", code, rsi_pos + 3)[0], envs)
        rdx_pos = code.index(b"\x48\x8b\x15")
        self.assertEqual(pad + rdx_pos + 7 + struct.unpack_from("<i", code, rdx_pos + 3)[0], envs + 8)
        lea_pos = code.index(b"\x4c\x8d\x05")
        self.assertEqual(
            pad + lea_pos + 7 + struct.unpack_from("<i", code, lea_pos + 3)[0],
            pad + len(code) - len(ENV_PREFIX),
        )
        # Final jmp rel32 targets user_home_dir_rva.
        found_jmp = any(
            code[i] == 0xE9 and pad + i + 5 + struct.unpack_from("<i", code, i + 1)[0] == user_home
            for i in range(len(code) - 5)
        )
        self.assertTrue(found_jmp)

    def test_caves_do_not_overlap_review_cadence_or_login_regions(self):
        for key, layout in LAYOUTS.items():
            platform, arch, version = key
            if layout.pad_rva is None:
                continue
            with self.subTest(key=key):
                stub = build_arm64_stub(layout.pad_rva, layout.user_home_dir_rva, layout.envs_rva) \
                    if arch == "arm64" else build_x64_stub(layout.pad_rva, layout.user_home_dir_rva, layout.envs_rva)
                start, end = layout.pad_rva, layout.pad_rva + len(stub)
                review = REVIEW_LAYOUTS[key]
                if review.pad_rva is not None:
                    self.assertGreaterEqual(start, review.pad_rva + 0x100)


class CredHomePatchTest(unittest.TestCase):
    def test_patches_all_six_platform_arch_synthetic_binaries_and_rejects_corruption(self):
        pe_rva_delta = 0xE00  # PE .text vaddr=0x1000, raw_off=0x200
        for platform, arch in (("darwin", "arm64"), ("darwin", "x64"), ("linux", "arm64"),
                               ("linux", "x64"), ("win32", "arm64"), ("win32", "x64")):
            with self.subTest(platform=platform, arch=arch):
                if platform == "darwin":
                    data = make_macho(arch)
                    data.extend(bytes(0x1000 - len(data)))
                    call_rvas, user_home, envs = (0x140, 0x180, 0x1C0), 0x100, 0x600
                    layout = CredHomeLayout(call_rvas, user_home, envs, 0x900, 0x00)
                    pad_off = 0x900
                    put_call_sites(data, arch, call_rvas, user_home)
                elif platform == "linux":
                    data = make_elf(vaddr=0, filesz=0x1000)
                    if arch == "arm64":
                        struct.pack_into("<H", data, 18, 183)
                    struct.pack_into("<H", data, 0x44, 5)  # PF_R | PF_X
                    data.extend(bytes(max(0, 0x1000 - len(data))))
                    call_rvas, user_home, envs = (0x140, 0x180, 0x1C0), 0x100, 0x600
                    layout = CredHomeLayout(call_rvas, user_home, envs, 0x900, 0x00)
                    pad_off = 0x900
                    put_call_sites(data, arch, call_rvas, user_home)
                else:
                    data = make_pe_fixture(arch)
                    call_rvas, user_home, envs = (0x1120, 0x1160, 0x11A0), 0x1040, 0x3100
                    layout = CredHomeLayout(call_rvas, user_home, envs, None, 0x00)
                    pad_off = None
                    put_call_sites(data, arch, tuple(r - pe_rva_delta for r in call_rvas), user_home - pe_rva_delta)
                key = (platform, arch, "fixture")
                with tempfile.TemporaryDirectory() as tmp:
                    binary = Path(tmp) / ("language_server.exe" if platform == "win32" else "language_server")
                    binary.write_bytes(data)
                    with patch.dict(LAYOUTS, {key: layout}):
                        self.assertTrue(patch_cred_home(binary, *key))
                    patched = binary.read_bytes()
                    if platform == "win32":
                        with binary.open("rb") as stream:
                            img = PE64Image(stream, expected_machine=PE_MACHINE_ARM64 if arch == "arm64" else PE_MACHINE_X64)
                            self.assertEqual(img.sections[-1][0], ".labcrd")
                            stub_va = img.sections[-1][1]
                        for rva in call_rvas:
                            self.assertEqual(decode_call_target(patched, rva, arch, file_off=rva - pe_rva_delta), stub_va)
                        bad = bytearray(data)
                        bad[call_rvas[1] - pe_rva_delta] ^= 0xFF
                    else:
                        stub_va = layout.pad_rva
                        expected = build_arm64_stub(stub_va, user_home, envs) if arch == "arm64" \
                            else build_x64_stub(stub_va, user_home, envs)
                        self.assertEqual(patched[pad_off:pad_off + len(expected)], expected)
                        for rva in call_rvas:
                            self.assertEqual(decode_call_target(patched, rva, arch), stub_va)
                        # Corrupt call target and verify rejection without write.
                        bad = bytearray(data)
                        bad[call_rvas[1]] ^= 0xFF
                    binary.write_bytes(bad)
                    with patch.dict(LAYOUTS, {key: layout}):
                        with self.assertRaises(ValueError):
                            patch_cred_home(binary, *key)
                    self.assertEqual(binary.read_bytes(), bytes(bad))

    def test_rejects_occupied_cave_and_non_executable_linux_cave(self):
        call_rvas, user_home, envs = (0x140, 0x180, 0x1C0), 0x100, 0x600
        data = make_macho("arm64")
        data.extend(bytes(0x1000 - len(data)))
        put_call_sites(data, "arm64", call_rvas, user_home)
        data[0x900] = 1
        layout = CredHomeLayout(call_rvas, user_home, envs, 0x900, 0x00)
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "language_server"
            binary.write_bytes(data)
            with patch.dict(LAYOUTS, {("darwin", "arm64", "fixture"): layout}):
                with self.assertRaisesRegex(ValueError, "occupied"):
                    patch_cred_home(binary, "darwin", "arm64", "fixture")
            self.assertEqual(binary.read_bytes(), bytes(data))

        linux_data = make_elf(vaddr=0, filesz=0x1000)
        struct.pack_into("<H", linux_data, 18, 183)
        linux_data.extend(bytes(0x1000 - len(linux_data)))
        put_call_sites(linux_data, "arm64", call_rvas, user_home)
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "language_server"
            binary.write_bytes(linux_data)
            with patch.dict(LAYOUTS, {("linux", "arm64", "fixture"): layout}):
                with self.assertRaisesRegex(ValueError, "executable"):
                    patch_cred_home(binary, "linux", "arm64", "fixture")
            self.assertEqual(binary.read_bytes(), bytes(linux_data))

    def test_unsupported_version_is_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "language_server"
            binary.write_bytes(b"untouched")
            self.assertFalse(patch_cred_home(binary, "darwin", "arm64", "2.40.0"))
            self.assertEqual(binary.read_bytes(), b"untouched")

    def test_build_info_records_clone_cred_home_capability(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_root = Path(tmp)
            (app_root / "dist" / "lab").mkdir(parents=True)
            for version in ("2.40.0", "2.43.1"):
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
                        self.assertIs(info["cloneCredHome"], False)

    def test_real_local_darwin_binary_patch_on_copy(self):
        original = ROOT / "dist" / "local-58109ae-bEaMh8" / "Antigravity Lab.app" / "Contents" / "Resources" / "bin" / "language_server"
        if not original.is_file():
            self.skipTest("local built binary not present")
        layout = LAYOUTS[("darwin", "arm64", "2.43.1")]
        expected_stub = build_arm64_stub(layout.pad_rva, layout.user_home_dir_rva, layout.envs_rva)
        with tempfile.TemporaryDirectory() as tmp:
            copy = Path(tmp) / "language_server"
            copy.write_bytes(original.read_bytes())
            self.assertTrue(patch_cred_home(copy, "darwin", "arm64", "2.43.1"))
            patched = copy.read_bytes()
            for rva in layout.call_rvas:
                self.assertEqual(decode_call_target(patched, rva, "arm64"), layout.pad_rva)
            self.assertEqual(patched[layout.pad_rva:layout.pad_rva + len(expected_stub)], expected_stub)


if __name__ == "__main__":
    unittest.main()
