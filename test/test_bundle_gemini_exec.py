import hashlib
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from bundle_gemini_env import ENV_LOADS
from bundle_gemini_exec import _arm_branch, _arm_edits, _arm_far_edits, _arm_veneer_edits, _x64_edits, patch_gemini_executor
from bundle_gemini_layouts import ARM64, LAYOUTS, X64, FarAdapter, LookupVeneer
from bundle_login import PE64Image, PE_MACHINE_ARM64, _adrp_add_target, strip_pe_signature
from test_bundle_wsl import make_elf
from test_bundle_login_windows import make_pe


def branch_target(pc, code, arch):
    if arch == "x64":
        assert code[0] == 0xE9
        return pc + 5 + struct.unpack_from("<i", code, 1)[0]
    word, = struct.unpack_from("<I", code)
    assert word >> 26 == 5
    return pc + 4 * ((word & 0x1FFFFFF) - (word & 0x2000000))


def far_branch_target(pc, code):
    adrp, add, br = struct.unpack("<III", code)
    assert (adrp & 0x9F00001F) == 0x90000010
    assert (add & 0xFFC003FF) == 0x91000210
    assert br == 0xD61F0200
    return _adrp_add_target(pc, adrp, add)


def make_pe_arm64_fixture(*, with_certificate=True):
    data = bytearray(0x1000)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3C, 0x80)
    data[0x80:0x84] = b"PE\0\0"
    struct.pack_into("<HHIIIHH", data, 0x84, PE_MACHINE_ARM64, 3, 0, 0, 0, 0xF0, 0)
    optional = 0x98
    struct.pack_into("<H", data, optional, 0x20B)
    struct.pack_into("<I", data, optional + 4, 0x1000)    # SizeOfCode
    struct.pack_into("<I", data, optional + 32, 0x1000)   # SectionAlignment
    struct.pack_into("<I", data, optional + 36, 0x200)    # FileAlignment
    struct.pack_into("<I", data, optional + 56, 0x5000)   # SizeOfImage
    struct.pack_into("<I", data, optional + 60, 0x400)    # SizeOfHeaders
    struct.pack_into("<I", data, optional + 64, 0x12345678)
    struct.pack_into("<I", data, optional + 108, 16)
    section_table = optional + 0xF0

    def add_section(index, name, va, vs, ro, rs, chars):
        offset = section_table + index * 40
        data[offset:offset + 8] = name.ljust(8, b"\0")
        struct.pack_into("<IIII", data, offset + 8, vs, va, rs, ro)
        struct.pack_into("<I", data, offset + 36, chars)

    add_section(0, b".text", 0x1000, 0x800, 0x400, 0x800, 0x60000020)
    add_section(1, b".rdata", 0x3000, 0x200, 0xC00, 0x200, 0x40000040)
    add_section(2, b".pdata", 0x4000, 0x10, 0xE00, 0x200, 0x40000040)
    # .pdata entries: function ending at veneer 0x1400, and next function at 0x1480.
    struct.pack_into("<IIII", data, 0xE00, 0x1380, ((0x80 // 4) << 2) | 1, 0x1480, ((0x80 // 4) << 2) | 1)
    # Lookup word at +0x2C and execution wrapper at +0x44 (BL -> +0x54, so gcWriteBarrier3 at +0x74).
    struct.pack_into("<I", data, 0x400 + 0x200, 0xB9809BE2)
    struct.pack_into("<I", data, 0x400 + 0x300 + 0x44, 0x94000004)
    if with_certificate:
        cert_offset = len(data)
        payload = b"CERTIFICATE-TEST!"
        struct.pack_into("<II", data, optional + 112 + 4 * 8, cert_offset, len(payload))
        data.extend(payload)
    return data


class GeminiExecutorTest(unittest.TestCase):
    def test_every_supported_server_returns_to_both_native_functions(self):
        self.assertEqual(set(LAYOUTS), set(ENV_LOADS))
        for key, (pad, (lookup, _, _), (execution, size, _)) in LAYOUTS.items():
            with self.subTest(key=key):
                arch = key[1]
                if isinstance(pad, FarAdapter):
                    if arch == "x64":
                        self.assertEqual(key[0], "win32")
                        self.assertIsNone(pad.veneer)
                        edits = _x64_edits(pad.section, lookup, execution, bytes(size))
                        load, resume, barrier, switch, cleanup = 0x36, 0x12, 0x17, 0x36, 0x44
                        code = edits[0][1]
                        self.assertEqual(edits[1][0], lookup + load)
                        self.assertEqual(branch_target(*edits[1], arch), pad.section)
                        self.assertEqual(branch_target(pad.section + resume, code[resume:], arch),
                                         lookup + load + len(edits[1][1]))
                        self.assertEqual(branch_target(*edits[-2], arch), pad.section + barrier)
                        self.assertEqual(branch_target(*edits[-1], arch), pad.section + switch)
                        self.assertEqual(branch_target(pad.section + 0x114, code[0x114:], arch), execution + cleanup)
                        self.assertEqual(edits[-1][0] + len(edits[-1][1]), execution + cleanup)
                        continue
                    self.assertEqual((key[0], arch), ("win32", "arm64"))
                    code, veneer, edits = _arm_far_edits(pad, lookup, execution, bytes(size))
                    load, resume, barrier, switch, cleanup = 0x2C, 0x18, 0x1C, 0x38, 0x50
                    self.assertEqual(len(veneer), 36)
                    self.assertEqual(len(code), len(ARM64) + 24)
                    self.assertEqual(edits[1][1], struct.pack("<I", 8))
                    self.assertEqual(far_branch_target(pad.veneer, veneer[0:12]), pad.section)
                    self.assertEqual(far_branch_target(pad.veneer + 12, veneer[12:24]), pad.section + 0x1C)
                    self.assertEqual(far_branch_target(pad.veneer + 24, veneer[24:36]), pad.section + 0x38)
                    self.assertEqual(branch_target(pad.section + 0x18, code[0x18:0x1C], "arm64"),
                                     pad.section + len(ARM64))
                    self.assertEqual(branch_target(pad.section + 0x114, code[0x114:0x118], "arm64"),
                                     pad.section + len(ARM64) + 12)
                    self.assertEqual(far_branch_target(pad.section + len(ARM64), code[len(ARM64):len(ARM64) + 12]),
                                     lookup + 0x30)
                    self.assertEqual(far_branch_target(pad.section + len(ARM64) + 12, code[len(ARM64) + 12:]),
                                     execution + 0x50)
                    self.assertEqual(branch_target(edits[0][0], edits[0][1], "arm64"), pad.veneer)
                    self.assertEqual(edits[2][0], execution + 0x48)
                    self.assertEqual(branch_target(*edits[2], "arm64"), pad.veneer + 12)
                    self.assertEqual(edits[3][0], execution + 0x4C)
                    self.assertEqual(branch_target(*edits[3], "arm64"), pad.veneer + 24)
                    continue
                if isinstance(pad, LookupVeneer):
                    self.assertEqual(arch, "arm64")
                    edits = _arm_veneer_edits(pad, lookup, execution, bytes(size))
                    code, veneer = edits[0][1], edits[1][1]
                    self.assertEqual(edits[2][0], lookup + 0x2C)
                    self.assertEqual(branch_target(*edits[2], "arm64"), pad.veneer)
                    self.assertEqual(far_branch_target(pad.veneer, veneer), pad.pad)
                    self.assertEqual(branch_target(pad.pad + 0x18, code[0x18:0x1C], "arm64"),
                                     pad.pad + len(ARM64))
                    self.assertEqual(far_branch_target(pad.pad + len(ARM64), code[len(ARM64):]),
                                     lookup + 0x30)
                    self.assertEqual(edits[-2][0], execution + 0x48)
                    self.assertEqual(branch_target(*edits[-2], "arm64"), pad.pad + 0x1C)
                    self.assertEqual(edits[-1][0], execution + 0x4C)
                    self.assertEqual(branch_target(*edits[-1], "arm64"), pad.pad + 0x38)
                    self.assertEqual(branch_target(pad.pad + 0x114, code[0x114:0x118], "arm64"),
                                     execution + 0x50)
                    continue
                if arch == "arm64":
                    edits = _arm_edits(pad, lookup, execution, bytes(size))
                    load, resume, barrier, switch, cleanup = 0x2c, 0x18, 0x1c, 0x38, 0x50
                    self.assertEqual(edits[2][1], struct.pack("<I", 8))
                else:
                    edits = _x64_edits(pad, lookup, execution, bytes(size))
                    load, resume, barrier, switch, cleanup = 0x36, 0x12, 0x17, 0x36, 0x44
                    self.assertEqual(edits[3][1], struct.pack("<i", 0x40))
                code = edits[0][1]
                self.assertEqual(edits[1][0], lookup + load)
                self.assertEqual(branch_target(*edits[1], arch), pad)
                self.assertEqual(branch_target(pad + resume, code[resume:], arch),
                                 lookup + load + len(edits[1][1]))
                self.assertEqual(branch_target(*edits[-2], arch), pad + barrier)
                self.assertEqual(branch_target(*edits[-1], arch), pad + switch)
                self.assertEqual(branch_target(pad + 0x114, code[0x114:], arch), execution + cleanup)
                self.assertEqual(edits[-1][0] + len(edits[-1][1]), execution + cleanup)

    def test_far_adapter_appends_labexec_and_strips_certificate(self):
        payload = make_pe_arm64_fixture()
        lookup_bytes = bytes(payload[0x400 + 0x200:0x400 + 0x240])
        execution_bytes = bytes(payload[0x400 + 0x300:0x400 + 0x360])
        pad = FarAdapter(0x1400, 0x5000)
        lookup_layout = (0x1200, len(lookup_bytes), hashlib.sha256(lookup_bytes).hexdigest())
        execution_layout = (0x1300, 0x60, hashlib.sha256(execution_bytes).hexdigest())
        key = ("win32", "arm64", "fixture")
        dist = Path(__file__).resolve().parents[1] / "dist"
        dist.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dist) as tmp:
            binary = Path(tmp) / "language_server.exe"
            binary.write_bytes(payload)
            with patch.dict(LAYOUTS, {key: (pad, lookup_layout, execution_layout)}):
                patch_gemini_executor(binary, *key)
            patched = binary.read_bytes()
            self.assertEqual(len(patched), 0x1200)
            with binary.open("rb") as stream:
                image = PE64Image(stream, expected_machine=PE_MACHINE_ARM64)
                self.assertEqual(image.section_count, 4)
                self.assertEqual(image.size_of_image, 0x6000)
                self.assertEqual(image.sections[-1][0], ".labexec")
                self.assertEqual(image.sections[-1][1], 0x5000)
                self.assertEqual(image.sections[-1][2], len(ARM64) + 24)
                self.assertEqual(image.sections[-1][4], 0x200)
                self.assertEqual(image.read_rva(image.sections[-1][1], len(ARM64) + 24)[:4], ARM64[:4])
                self.assertNotEqual(image.read_rva(0x1400, 36), bytes(36))
                stream.seek(image.optional_offset + 64)
                self.assertEqual(struct.unpack("<I", stream.read(4))[0], 0)
                stream.seek(image.certificate_directory_offset)
                self.assertEqual(struct.unpack("<II", stream.read(8)), (0, 0))
            strip_pe_signature(binary)
            self.assertEqual(binary.read_bytes(), patched)

    def test_x64_far_adapter_appends_labexec_and_rejects_veneer(self):
        payload = make_pe(certificate=True)
        struct.pack_into("<I", payload, 0x98 + 4, 0x200)     # SizeOfCode
        struct.pack_into("<I", payload, 0x98 + 32, 0x1000)   # SectionAlignment
        struct.pack_into("<I", payload, 0x98 + 36, 0x200)    # FileAlignment
        struct.pack_into("<I", payload, 0x98 + 56, 0x4000)   # SizeOfImage
        lookup_bytes = bytes(payload[0x200:0x240])
        execution_bytes = bytes(payload[0x280:0x300])
        lookup_layout = (0x1000, len(lookup_bytes), hashlib.sha256(lookup_bytes).hexdigest())
        execution_layout = (0x1080, len(execution_bytes), hashlib.sha256(execution_bytes).hexdigest())
        key = ("win32", "x64", "fixture")
        dist = Path(__file__).resolve().parents[1] / "dist"
        dist.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dist) as tmp:
            binary = Path(tmp) / "language_server.exe"
            binary.write_bytes(payload)
            with patch.dict(LAYOUTS, {key: (FarAdapter(0x1100, 0x4000), lookup_layout, execution_layout)}):
                with self.assertRaisesRegex(ValueError, "must not specify a veneer"):
                    patch_gemini_executor(binary, *key)
            self.assertEqual(binary.read_bytes(), bytes(payload))
            with patch.dict(LAYOUTS, {key: (FarAdapter(None, 0x4000), lookup_layout, execution_layout)}):
                patch_gemini_executor(binary, *key)
            with binary.open("rb") as stream:
                image = PE64Image(stream)
                self.assertEqual(image.sections[-1][0], ".labexec")
                self.assertEqual(image.sections[-1][1], 0x4000)
                self.assertEqual(image.sections[-1][2], len(X64))
                self.assertEqual(branch_target(0x1000 + 0x36, image.read_rva(0x1000 + 0x36, 5), "x64"), 0x4000)
                self.assertEqual(branch_target(0x1080 + 0x37, image.read_rva(0x1080 + 0x37, 5), "x64"), 0x4000 + 0x17)
                self.assertEqual(branch_target(0x1080 + 0x3C, image.read_rva(0x1080 + 0x3C, 5), "x64"), 0x4000 + 0x36)
                code = image.read_rva(0x4000, len(X64))
                self.assertEqual(branch_target(0x4000 + 0x12, code[0x12:0x17], "x64"), 0x1000 + 0x36 + 7)
                self.assertEqual(branch_target(0x4000 + 0x114, code[0x114:], "x64"), 0x1080 + 0x44)

    def test_far_adapter_rejects_invalid_layout_before_writing(self):
        def valid_payload(pad_va=0x5000, pdata_entries=None, cert_override=None, header_used=False, occupier=None):
            data = make_pe_arm64_fixture(with_certificate=True)
            if cert_override is not None:
                offset, size = cert_override
                struct.pack_into("<II", data, 0x98 + 112 + 4 * 8, offset, size)
            if pdata_entries is not None:
                for idx, (begin, unwind) in enumerate(pdata_entries):
                    struct.pack_into("<II", data, 0xE00 + idx * 8, begin, unwind)
            if header_used:
                data[0x200] = 1
            if occupier is not None:
                data[occupier] = 1
            return data

        cases = {
            "veneer overlaps function": (
                valid_payload(pdata_entries=[(0x1380, ((0x90 // 4) << 2) | 1), (0x1480, 0x81)]),
                FarAdapter(0x1400, 0x5000),
                "overlaps",
            ),
            "veneer occupied": (
                valid_payload(occupier=0x800),
                FarAdapter(0x1400, 0x5000),
                "occupied",
            ),
            "header slot occupied": (
                valid_payload(header_used=True),
                FarAdapter(0x1400, 0x5000),
                "section header slot",
            ),
            "size_of_image mismatch": (
                valid_payload(),
                FarAdapter(0x1400, 0x6000),
                "SizeOfImage",
            ),
            "malformed trailing cert": (
                valid_payload(cert_override=(0x1000, 64)),
                FarAdapter(0x1400, 0x5000),
                "certificate table",
            ),
        }
        key = ("win32", "arm64", "fixture")
        lookup_bytes = make_pe_arm64_fixture()[0x400 + 0x200:0x400 + 0x240]
        execution_bytes = make_pe_arm64_fixture()[0x400 + 0x300:0x400 + 0x360]
        lookup_layout = (0x1200, len(lookup_bytes), hashlib.sha256(lookup_bytes).hexdigest())
        execution_layout = (0x1300, 0x60, hashlib.sha256(execution_bytes).hexdigest())
        for name, (payload, pad, message) in cases.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                binary = Path(tmp) / "language_server.exe"
                binary.write_bytes(payload)
                with patch.dict(LAYOUTS, {key: (pad, lookup_layout, execution_layout)}):
                    with self.assertRaisesRegex(ValueError, message):
                        patch_gemini_executor(binary, *key)
                self.assertEqual(binary.read_bytes(), bytes(payload))

    def test_far_adapter_preserves_verified_pe_overlay_and_rejects_invalid_overlay(self):
        def make_overlay_payload(*, signed=True, bad_overlay=False):
            data = make_pe_arm64_fixture(with_certificate=False)
            struct.pack_into("<I", data, 0x98 + 4, 0x800)
            struct.pack_into("<I", data, 0x98 + 56, 0x5000)
            # Add a valid AGY_PE_OVLY_0002 overlay after the last section (0xE00 + 0x200 = 0x1000).
            payload = b"RG-PAYLOAD" + b"PY-PAYLOAD"
            toc = b'{"entries":[{"name":"rg","offset":0,"size":10},{"name":"python","offset":10,"size":10}]}'
            overlay = b"\0\0\0" + payload + toc + struct.pack("<QQ", len(payload) + len(toc), len(toc)) + b"AGY_PE_OVLY_0002"
            if bad_overlay:
                overlay = b"\0\0\0" + payload + toc + struct.pack("<QQ", len(payload) + len(toc), len(toc)) + b"BAD_MAGIC_000002"
            data.extend(overlay)
            if signed:
                cert_offset = len(data)
                cert = b"CERTIFICATE-TEST!"
                struct.pack_into("<II", data, 0x98 + 112 + 4 * 8, cert_offset, len(cert))
                data.extend(cert)
            return data, overlay

        lookup_bytes = make_pe_arm64_fixture()[0x400 + 0x200:0x400 + 0x240]
        execution_bytes = make_pe_arm64_fixture()[0x400 + 0x300:0x400 + 0x360]
        lookup_layout = (0x1200, len(lookup_bytes), hashlib.sha256(lookup_bytes).hexdigest())
        execution_layout = (0x1300, 0x60, hashlib.sha256(execution_bytes).hexdigest())
        key = ("win32", "arm64", "fixture")
        dist = Path(__file__).resolve().parents[1] / "dist"
        dist.mkdir(parents=True, exist_ok=True)
        for signed in (True, False):
            with self.subTest(signed=signed), tempfile.TemporaryDirectory(dir=dist) as tmp:
                payload, overlay = make_overlay_payload(signed=signed)
                binary = Path(tmp) / "language_server.exe"
                binary.write_bytes(payload)
                with patch.dict(LAYOUTS, {key: (FarAdapter(0x1400, 0x5000), lookup_layout, execution_layout)}):
                    patch_gemini_executor(binary, *key)
                patched = binary.read_bytes()
                self.assertEqual(patched[-len(overlay):], overlay)
                # .labexec raw_offset is aligned after max_raw_end (0x1000), so overlay starts at 0x1000 + 0x200.
                self.assertEqual(patched[0x1000 + 0x200:0x1000 + 0x200 + len(overlay)], overlay)
                strip_pe_signature(binary)
                self.assertEqual(binary.read_bytes(), patched)
        with tempfile.TemporaryDirectory() as tmp:
            payload, _ = make_overlay_payload(signed=True, bad_overlay=True)
            binary = Path(tmp) / "language_server.exe"
            binary.write_bytes(payload)
            with patch.dict(LAYOUTS, {key: (FarAdapter(0x1400, 0x5000), lookup_layout, execution_layout)}):
                with self.assertRaisesRegex(ValueError, "unexpected overlay"):
                    patch_gemini_executor(binary, *key)
            self.assertEqual(binary.read_bytes(), payload)

    def test_lookup_veneer_rejects_occupied_veneer_or_padding_before_writing(self):
        for arch, adapter in [('arm64', ARM64)]:
            with tempfile.TemporaryDirectory() as tmp:
                binary = Path(tmp) / 'server'
                key = ('linux', arch, '2.39.0')
                data = make_elf(filesz=0x800)
                data.extend(bytes(0x800 - len(data)))
                struct.pack_into('<H', data, 18, 183)
                function = (0x100, hashlib.sha256(bytes(0x100)).hexdigest())
                pad = LookupVeneer(0x300, 0x320)
                layout = (pad, (0x100, *function), (0x200, *function))
                with patch.dict(LAYOUTS, {key: layout}):
                    for offset in [0x300, 0x320 + len(adapter) - 1]:
                        modified = bytearray(data)
                        modified[offset] = 1
                        binary.write_bytes(modified)
                        with self.assertRaisesRegex(ValueError, "occupied"):
                            patch_gemini_executor(binary, *key)
                        self.assertEqual(binary.read_bytes(), modified)

    def test_rejects_mismatch_or_occupied_padding_before_writing(self):
        for arch, adapter in [('arm64', ARM64), ('x64', X64)]:
            with tempfile.TemporaryDirectory() as tmp:
                binary = Path(tmp) / 'server'
                key = ('linux', arch, '2.39.0')
                data = make_elf(filesz=0x600)
                data.extend(bytes(0x600 - len(data)))
                if arch == 'arm64':
                    struct.pack_into('<H', data, 18, 183)
                function = (0x100, hashlib.sha256(bytes(0x100)).hexdigest())
                layout = (0x300, (0x100, *function), (0x200, *function))
                with patch.dict(LAYOUTS, {key: layout}):
                    for offset in [0x110, 0x240, 0x300 + len(adapter) - 1]:
                        modified = bytearray(data)
                        modified[offset] = 1
                        binary.write_bytes(modified)
                        with self.assertRaises(ValueError):
                            patch_gemini_executor(binary, *key)
                        self.assertEqual(binary.read_bytes(), modified)
                    binary.write_bytes(data)
                    patch_gemini_executor(binary, *key)
                    self.assertNotEqual(binary.read_bytes(), data)
                    with self.assertRaises(ValueError):
                        patch_gemini_executor(binary, *key)

    def test_windows_padding_must_be_in_a_file_backed_executable_section(self):
        key = ('win32', 'x64', 'fixture')
        function = (0x40, hashlib.sha256(bytes(0x40)).hexdigest())
        execution = (0x80, hashlib.sha256(bytes(0x80)).hexdigest())
        for name, pad, raw_offset, accepted in (
            (b'.text', 0x1040, 0x200, True),
            (b'malloc_h', 0x1040, 0x200, True),
            (b'.text', 0x30C0, 0x200, False),
            (b'.text', 0x10F0, 0x200, False),
            (b'.text', 0x1040, 0x500, False),
        ):
            with self.subTest(name=name, pad=hex(pad), raw_offset=hex(raw_offset)), tempfile.TemporaryDirectory() as tmp:
                data = make_pe()
                data[0x188:0x190] = name.ljust(8, b'\0')
                data[0x200:0x400] = b'\xcc' * 0x200
                struct.pack_into('<I', data, 0x188 + 20, raw_offset)
                binary = Path(tmp) / 'server.exe'
                binary.write_bytes(data)
                layout = (pad, (0x3000, *function), (0x3080, *execution))
                with patch.dict(LAYOUTS, {key: layout}):
                    if accepted:
                        patch_gemini_executor(binary, *key)
                        self.assertNotEqual(binary.read_bytes(), data)
                    else:
                        with self.assertRaisesRegex(ValueError, 'file-backed executable sections'):
                            patch_gemini_executor(binary, *key)
                        self.assertEqual(binary.read_bytes(), data)

    def test_unsupported_inputs(self):
        with self.assertRaises(ValueError):
            patch_gemini_executor("unopened-file", "win32", "arm64", "2.38.0")
        for target in (1, 1 << 27, -(1 << 27) - 4):
            with self.assertRaises(ValueError):
                _arm_branch(0, target)
