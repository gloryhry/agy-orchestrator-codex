import io
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from bundle_binary import ElfArm64Image, ElfX64Image, StaticElfArm64Image, elf_arch  # noqa: E402
from bundle_context import ARM64_NOP, MACOS_CAP_CODE, patch_arm64_cap  # noqa: E402
from bundle_login import (  # noqa: E402
    Arm64Layout, Arm64Load, Arm64Pointer, PE64Image, PE_MACHINE_ARM64,
    STORAGE_LITERALS, _arm64_storage_loads, patch_arm64_layout, pe_arch,
)
from test_bundle_login_windows import make_pe, write_rva  # noqa: E402
from test_bundle_wsl import make_elf, make_relocated_elf  # noqa: E402


def arm_load(pc, target, register, following):
    pages = ((target // 4096) - (pc // 4096)) & 0x1FFFFF
    adrp = 0x90000000 | ((pages & 3) << 29) | ((pages >> 2) << 5) | register
    add = 0x91000000 | ((target & 0xFFF) << 10) | (register << 5) | register
    return struct.pack("<III", adrp, add, following)


def loaded_target(pc, instructions):
    adrp, add = struct.unpack("<II", instructions[:8])
    pages = (((adrp >> 5) & 0x7FFFF) << 2) | ((adrp >> 29) & 3)
    if pages & (1 << 20):
        pages -= 1 << 21
    return (pc & ~0xFFF) + pages * 4096 + ((add >> 10) & 0xFFF)


def make_arm_pe():
    data = make_pe()
    struct.pack_into("<H", data, 0x84, PE_MACHINE_ARM64)
    struct.pack_into("<Q", data, 0x98 + 24, 0x140000000)
    table = 0x98 + 0xF0
    struct.pack_into("<I", data, table + 36, 0x60000020)
    struct.pack_into("<I", data, table + 40 + 8, 0x100)
    names = {
        "account": (0x3000, b"antigravity"),
        "fallback": (0x3010, b".gemini"),
        "plugin": (0x3020, b"antigravity.plugins"),
        "byok": (0x3040, b"antigravity.byok"),
        "unified": (0x3060, b"antigravity-unified"),
    }
    for address, value in names.values():
        write_rva(data, address, value)
    loads = []
    for pc, reg, name, following, length_reg in (
        (0x1010, 0, "account", 0xD2800161, None),
        (0x1020, 3, "fallback", 0xB2400BE4, 4),
        (0x1030, 1, "plugin", 0xD2800262, None),
        (0x1040, 8, "unified", 0xD2800269, None),
    ):
        original = arm_load(pc, names[name][0], reg, following)
        write_rva(data, pc, original)
        loads.append(Arm64Load(pc, original.hex(), reg, name, length_reg, name))
    for slot, name in ((0x3090, "plugin"), (0x30A0, "byok")):
        address, value = names[name]
        write_rva(data, slot, struct.pack("<QQ", 0x140000000 + address, len(value)))
    layout = Arm64Layout(
        cave_rva=0x3100,
        native_account_rva=names["account"][0],
        native_fallback_rva=names["fallback"][0],
        native_plugin_rva=names["plugin"][0],
        native_byok_rva=names["byok"][0],
        native_unified_rva=names["unified"][0],
        loads=tuple(loads),
        pointers=(Arm64Pointer(0x3090, "plugin"), Arm64Pointer(0x30A0, "byok")),
    )
    return data, layout


class Arm64BinaryTest(unittest.TestCase):
    def test_storage_scan_checks_matching_registers_alignment_and_full_address(self):
        for base, target in ((0, 0x31FF), (0x123FF0, 0x9100)):
            data = b"".join(arm_load(base + reg * 8, target, reg, 0)[:8] for reg in range(31))
            self.assertEqual(list(_arm64_storage_loads(data, target, base)), list(range(base, base + len(data), 8)))
            self.assertEqual(list(_arm64_storage_loads(data, target + 4096, base)), [])
            self.assertEqual(list(_arm64_storage_loads(b"x" + data, target, base)), [])
            self.assertEqual(list(_arm64_storage_loads(data[:4] + data[12:16], target, base)), [])
            self.assertEqual(list(_arm64_storage_loads(arm_load(base, target, 31, 0), target, base)), [])

    def test_static_arm_cli_addresses_are_absolute_and_exclude_unaligned_bytes(self):
        base = 0x200000
        data = make_elf(vaddr=base, filesz=0x100)
        struct.pack_into("<HH", data, 16, 2, 183)
        for slot in (0x80, 0x91):
            struct.pack_into("<Q", data, slot, base + 0xF0)
        image = StaticElfArm64Image(io.BytesIO(data))
        self.assertEqual(image.address_slots(base + 0xF0), [base + 0x80])
        image.write_address(base + 0x80, base + 0xD0)
        self.assertEqual(image.read_address(base + 0x80), base + 0xD0)
        with self.assertRaises(ValueError):
            ElfArm64Image(io.BytesIO(data))
        struct.pack_into("<H", data, 16, 3)
        with self.assertRaises(ValueError):
            StaticElfArm64Image(io.BytesIO(data))

    def test_elf_relative_relocations_and_architecture(self):
        data, _ = make_relocated_elf()
        struct.pack_into("<H", data, 18, 183)
        for offset in (0x240, 0x258):
            struct.pack_into("<Q", data, offset + 8, 1027)
        stream = io.BytesIO(bytes(data))
        image = ElfArm64Image(stream)
        self.assertEqual(image.address_slots(0x120), [0x1000])
        self.assertEqual(image.read_address(0x1000), 0x120)
        image.write_address(0x1000, 0x180)
        self.assertEqual(image.read_address(0x1000), 0x180)
        self.assertEqual(image.read_rva(0x1000, 8), bytes(8))
        with self.assertRaises(ValueError):
            ElfX64Image(io.BytesIO(bytes(data)))
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "server"
            path.write_bytes(data)
            self.assertEqual(elf_arch(path), "arm64")
            path.write_bytes(b"not an ELF")
            with self.assertRaises(ValueError):
                elf_arch(path)

    def test_pe_layout_rewrites_loads_and_static_headers(self):
        data, layout = make_arm_pe()
        stream = io.BytesIO(bytes(data))
        image = PE64Image(stream, expected_machine=PE_MACHINE_ARM64)
        patch_arm64_layout(image, layout)
        self.assertEqual(image.read_rva(0x3100, len(STORAGE_LITERALS)), STORAGE_LITERALS)
        for load, target in zip(layout.loads, (0x3100, 0x310C, 0x3115, 0x313A)):
            self.assertEqual(loaded_target(load.rva, image.read_rva(load.rva, 8)), target)
        self.assertEqual(image.read_rva(0x1028, 4), struct.pack("<I", 0xD2800104))
        self.assertEqual(image.read_address(0x3090), 0x3115)
        self.assertEqual(image.read_address(0x30A0), 0x3129)
        self.assertEqual(struct.unpack("<Q", image.read_rva(0x3098, 8))[0], 19)
        self.assertEqual(struct.unpack_from("<I", stream.getvalue(), 0x188 + 40 + 8)[0], 0x14E)
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "language_server.exe"
            path.write_bytes(data)
            self.assertEqual(pe_arch(path), "arm64")
            with path.open("rb") as pe:
                with self.assertRaises(ValueError):
                    PE64Image(pe)

    def test_arm_layout_rejects_unlisted_load_and_pointer(self):
        for kind in ("load", "pointer"):
            data, layout = make_arm_pe()
            if kind == "load":
                write_rva(data, 0x1050, arm_load(0x1050, 0x3020, 2, 0xD2800263))
            else:
                write_rva(data, 0x30C0, struct.pack("<QQ", 0x140003020, 19))
            stream = io.BytesIO(bytes(data))
            with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, "plugin storage name is also used"):
                patch_arm64_layout(PE64Image(stream, expected_machine=PE_MACHINE_ARM64), layout)
            self.assertEqual(stream.getvalue(), bytes(data))

    def test_pe_mapping_rejects_raw_and_section_boundaries(self):
        data, _ = make_arm_pe()
        stream = io.BytesIO(bytes(data))
        image = PE64Image(stream, expected_machine=PE_MACHINE_ARM64)
        with self.assertRaisesRegex(ValueError, "file-backed section"):
            image.ensure_section_mapped(0x31F0, 0x20)
        struct.pack_into("<I", data, 0x188 + 12, 0x3160)
        image = PE64Image(io.BytesIO(bytes(data)), expected_machine=PE_MACHINE_ARM64)
        with self.assertRaisesRegex(ValueError, "mapping boundary"):
            image.ensure_section_mapped(0x3150, 0x20)

        data, _ = make_arm_pe()
        struct.pack_into("<I", data, 0x98 + 32, 0x80)
        image = PE64Image(io.BytesIO(bytes(data)), expected_machine=PE_MACHINE_ARM64)
        with self.assertRaisesRegex(ValueError, "mapping boundary"):
            image.ensure_section_mapped(0x3100, 1)

        struct.pack_into("<I", data, 0x98 + 32, 0x200)
        image = PE64Image(io.BytesIO(bytes(data)), expected_machine=PE_MACHINE_ARM64)
        image.ensure_section_mapped(0x3100, 0x4E)
        self.assertEqual(image.sections[1][2], 0x14E)

        struct.pack_into("<I", data, 0x98 + 56, 0x3120)
        image = PE64Image(io.BytesIO(bytes(data)), expected_machine=PE_MACHINE_ARM64)
        with self.assertRaisesRegex(ValueError, "mapping boundary"):
            image.ensure_section_mapped(0x3100, 0x4E)

    def test_arm_cap_is_verified_and_rewritten(self):
        data, _ = make_arm_pe()
        write_rva(data, 0x1080, MACOS_CAP_CODE)
        image = PE64Image(io.BytesIO(bytes(data)), expected_machine=PE_MACHINE_ARM64)
        patch_arm64_cap(image, 0x1080)
        self.assertEqual(image.read_rva(0x1080, 20), MACOS_CAP_CODE[:20])
        self.assertEqual(image.read_rva(0x1094, 4), ARM64_NOP)
        with self.assertRaisesRegex(ValueError, "unsupported checkpoint cap code"):
            patch_arm64_cap(image, 0x1080)


if __name__ == "__main__":
    unittest.main()
