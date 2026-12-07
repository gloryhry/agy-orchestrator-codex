"""Binary helpers shared by the desktop and standalone CLI builders."""

import hashlib
import re
import struct


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


class ElfX64Image:
    """Maps addresses of a position-independent x86-64 ELF whose first PT_LOAD starts at zero."""

    R_X86_64_RELATIVE = 8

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
        self.segments = []
        self.executable_segments = []
        self.dynamic = None
        for index in range(program_count):
            stream.seek(program_offset + index * entry_size)
            program = stream.read(56)
            if len(program) != 56:
                raise ValueError("truncated ELF program header table")
            program_type, flags = struct.unpack_from("<II", program)
            offset, vaddr = struct.unpack_from("<QQ", program, 8)
            filesz = struct.unpack_from("<Q", program, 32)[0]
            if program_type == 1:
                self.segments.append((vaddr, offset, filesz))
                if flags & 1:  # PF_X
                    self.executable_segments.append((vaddr, offset, filesz))
            elif program_type == 2:
                self.dynamic = (offset, filesz)
        if not self.segments:
            raise ValueError("expected an ELF PT_LOAD segment")
        if self.segments[0][:2] != (0, 0):
            raise ValueError("expected the first ELF PT_LOAD to map file offset zero at virtual address zero")
        self.filesz = self.segments[0][2]

    def file_offset(self, rva, size):
        for vaddr, offset, filesz in self.segments:
            if size >= 0 and vaddr <= rva and rva + size <= vaddr + filesz:
                return offset + rva - vaddr
        raise ValueError(f"ELF address range {rva:#x}+{size:#x} is outside the file-backed PT_LOAD segments")

    def read_rva(self, rva, size):
        self.stream.seek(self.file_offset(rva, size))
        return self.stream.read(size)

    def write_rva(self, rva, data):
        self.stream.seek(self.file_offset(rva, len(data)))
        self.stream.write(data)

    def code_regions(self):
        """(address, bytes) of each executable PT_LOAD segment."""
        for vaddr, offset, filesz in self.executable_segments:
            self.stream.seek(offset)
            yield vaddr, self.stream.read(filesz)

    def address_slots(self, target_rva):
        """Addresses of the pointers the loader fills with `target_rva`."""
        _, table = self._rela_table()
        key = re.escape(struct.pack("<Qq", self.R_X86_64_RELATIVE, target_rva))
        return [struct.unpack_from("<Q", table, match.start() - 8)[0]
                for match in re.finditer(key, table) if match.start() % 24 == 8]

    def _rela_table(self):
        if self.dynamic is None:
            raise ValueError("expected an ELF PT_DYNAMIC segment")
        self.stream.seek(self.dynamic[0])
        dynamic = self.stream.read(self.dynamic[1])
        tags = {}
        for tag, value in struct.iter_unpack("<qQ", dynamic[:len(dynamic) - len(dynamic) % 16]):
            if tag == 0:
                break
            tags.setdefault(tag, value)
        if tags.get(9) != 24 or 7 not in tags or 8 not in tags:
            raise ValueError("expected an ELF RELA relocation table")
        table_offset = self.file_offset(tags[7], tags[8])
        self.stream.seek(table_offset)
        return table_offset, self.stream.read(tags[8])

    def _relative_relocation(self, rva):
        """File offset of the one R_X86_64_RELATIVE entry that fills the pointer at `rva`."""
        table_offset, table = self._rela_table()
        key = re.escape(struct.pack("<Q", rva))
        found = [match.start() for match in re.finditer(key, table) if match.start() % 24 == 0]
        if len(found) != 1 or struct.unpack_from("<Q", table, found[0] + 8)[0] != self.R_X86_64_RELATIVE:
            raise ValueError(f"expected one relative relocation for ELF address {rva:#x}")
        return table_offset + found[0]

    # The loader writes base + addend into the pointer, so the addend is the stored address.
    def read_address(self, rva):
        self.stream.seek(self._relative_relocation(rva) + 16)
        return struct.unpack("<q", self.stream.read(8))[0]

    def write_address(self, rva, target_rva):
        self.stream.seek(self._relative_relocation(rva) + 16)
        self.stream.write(struct.pack("<q", target_rva))
