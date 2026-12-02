"""Version-locked ELF64 patches for the Linux x86_64 language server."""

import json
import struct
from pathlib import Path


VERSIONS = json.loads(Path(__file__).with_name("linux_versions.json").read_text(encoding="utf-8"))
STORAGE_LITERALS = b"agy-lab-001\0.agy-lab\0agy-lab-001.plugins\0"


class ELF64Image:
    """Translate virtual addresses using file-backed PT_LOAD segments, not section offsets."""

    def __init__(self, stream):
        self.stream = stream
        stream.seek(0, 2)
        self.size = stream.tell()
        stream.seek(0)
        header = stream.read(64)
        if len(header) != 64 or header[:7] != b"\x7fELF\x02\x01\x01":
            raise ValueError("expected a little-endian ELF64 x86_64 binary")
        kind, machine, version = struct.unpack_from("<HHI", header, 16)
        if kind not in (2, 3) or machine != 62 or version != 1:
            raise ValueError("expected an ELF64 x86_64 executable")
        phoff = struct.unpack_from("<Q", header, 32)[0]
        ehsize, phsize, phnum = struct.unpack_from("<HHH", header, 52)
        if ehsize != 64 or phsize != 56 or not 0 < phnum < 65535 or phoff + phsize * phnum > self.size:
            raise ValueError("invalid ELF program header table")
        self.segments = []
        for index in range(phnum):
            stream.seek(phoff + index * phsize)
            kind, flags, offset, address, _, filesz, memsz, _ = struct.unpack("<II6Q", stream.read(56))
            if kind == 1:
                if filesz > memsz or offset + filesz > self.size:
                    raise ValueError("invalid ELF load segment")
                self.segments.append((address, offset, filesz, flags))
        if not self.segments:
            raise ValueError("ELF has no load segments")

    def offset(self, address, size, executable=False):
        matches = [(offset + address - start, flags) for start, offset, length, flags in self.segments
                   if size > 0 and start <= address and address + size <= start + length]
        if len(matches) != 1 or not matches[0][1] & 4 or (executable and not matches[0][1] & 1):
            raise ValueError(f"ELF address {address:#x} is not uniquely file-backed with the required permissions")
        return matches[0][0]

    def read(self, address, size, executable=False):
        self.stream.seek(self.offset(address, size, executable))
        return self.stream.read(size)

    def apply(self, changes):
        """Validate the entire patch before changing any byte."""
        writes = []
        for address, expected, replacement, executable in changes:
            if len(expected) != len(replacement):
                raise ValueError("ELF patches must preserve length")
            offset = self.offset(address, len(expected), executable)
            if self.read(address, len(expected), executable) != expected:
                raise ValueError(f"unsupported ELF patch bytes at {address:#x}")
            if any(offset < old + len(data) and old < offset + len(replacement) for old, data in writes):
                raise ValueError("overlapping ELF patches")
            writes.append((offset, replacement))
        for offset, data in writes:
            self.stream.seek(offset)
            self.stream.write(data)


def layout_for(version):
    if version not in VERSIONS:
        raise ValueError(f"unsupported Linux x86_64 Antigravity version: {version!r}")
    return VERSIONS[version]["patches"]


def patch_login_linux(binary, version, layout=None):
    layout = layout_for(version) if layout is None else layout
    cave = int(layout["cave"], 16)
    targets = {"account": cave, "fallback": cave + 12, "plugin": cave + 21}
    originals = {"account": b"antigravity", "fallback": b".gemini", "plugin": b"antigravity.plugins"}
    with Path(binary).open("r+b") as stream:
        elf = ELF64Image(stream)
        for key, text in originals.items():
            if elf.read(int(layout["originals"][key], 16), len(text)) != text:
                raise ValueError(f"unexpected native {key} storage literal")
        # Recorded caves use zero or trap-byte alignment padding inside a readable
        # PT_LOAD. Validate the expected fill and include guard bytes around the patch.
        fill = bytes.fromhex(layout.get("cave_fill", "00"))
        if len(fill) != 1:
            raise ValueError("invalid cave fill byte")
        changes = [(cave - 1, fill * 49, fill + STORAGE_LITERALS + fill * (48 - len(STORAGE_LITERALS)), False)]
        for item in layout["loads"]:
            address = int(item["address"], 16)
            expected = bytes.fromhex(item["bytes"])
            if len(expected) != 7 or expected[:2] != b"\x48\x8d" or expected[2] & 0xC7 != 5:
                raise ValueError("invalid RIP-relative LEA template")
            old_target = address + 7 + struct.unpack_from("<i", expected, 3)[0]
            if old_target != int(layout["originals"][item["literal"]], 16):
                raise ValueError("LEA template does not reference the recorded literal")
            displacement = targets[item["literal"]] - (address + 7)
            if not -(1 << 31) <= displacement < (1 << 31):
                raise ValueError("storage literal is outside RIP-relative range")
            changes.append((address, expected, expected[:3] + struct.pack("<i", displacement), True))
        for item in layout["lengths"]:
            expected = bytes.fromhex(item["bytes"])
            if expected[-4:] != struct.pack("<I", 7):
                raise ValueError("invalid fallback length template")
            changes.append((int(item["address"], 16), expected, expected[:-4] + struct.pack("<I", 8), True))
        elf.apply(changes)


def patch_context_linux(binary, version, layout=None):
    layout = layout_for(version) if layout is None else layout
    cap = layout["context"]
    sequence = bytes.fromhex(cap["bytes"])
    offset = cap["selection_offset"]
    if sequence[offset:offset + 3] != bytes.fromhex("0f42f2"):
        raise ValueError("invalid context cap template")
    # cmovb esi, edx -> mov esi, edx; nop. Keep the later maxTokens<=0 default.
    updated = sequence[:offset] + bytes.fromhex("8bf290") + sequence[offset + 3:]
    with Path(binary).open("r+b") as stream:
        ELF64Image(stream).apply([(int(cap["address"], 16), sequence, updated, True)])
