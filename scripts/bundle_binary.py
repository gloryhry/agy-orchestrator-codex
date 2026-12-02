"""Binary helpers shared by the desktop and standalone CLI builders."""

import hashlib
import struct


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


class ElfX64Image:
    def __init__(self, stream):
        self.stream = stream
        stream.seek(0)
        header = stream.read(64)
        if len(header) != 64 or header[:4] != b"\x7fELF" or header[4] != 2 or header[5] != 1:
            raise ValueError("expected a 64-bit little-endian ELF language server")
        if struct.unpack_from("<H", header, 18)[0] != 62:
            raise ValueError("expected an x86-64 ELF language server")
        program_offset = struct.unpack_from("<Q", header, 32)[0]
        entry_size, program_count = struct.unpack_from("<HH", header, 54)
        if entry_size < 56 or program_count == 0:
            raise ValueError("truncated ELF program header table")
        self.filesz = None
        for index in range(program_count):
            stream.seek(program_offset + index * entry_size)
            program = stream.read(56)
            if len(program) != 56:
                raise ValueError("truncated ELF program header table")
            program_type = struct.unpack_from("<I", program)[0]
            if program_type != 1:
                continue
            offset = struct.unpack_from("<Q", program, 8)[0]
            vaddr = struct.unpack_from("<Q", program, 16)[0]
            filesz = struct.unpack_from("<Q", program, 32)[0]
            if offset != 0 or vaddr != 0:
                raise ValueError("expected the first ELF PT_LOAD to map file offset zero at virtual address zero")
            self.filesz = filesz
            break
        if self.filesz is None:
            raise ValueError("expected an ELF PT_LOAD segment")

    def check_range(self, rva, size):
        if rva < 0 or rva + size > self.filesz:
            raise ValueError(f"ELF file range {rva:#x}+{size:#x} is outside the first PT_LOAD")

    def read_rva(self, rva, size):
        self.check_range(rva, size)
        self.stream.seek(rva)
        return self.stream.read(size)

    def write_rva(self, rva, data):
        self.check_range(rva, len(data))
        self.stream.seek(rva)
        self.stream.write(data)
