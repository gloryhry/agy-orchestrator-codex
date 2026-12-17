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


def elf_arch(path):
    """Identify a supported 64-bit little-endian ELF architecture."""
    with path.open("rb") as stream:
        header = stream.read(20)
    if len(header) != 20 or header[:4] != b"\x7fELF" or header[4:6] != b"\x02\x01":
        raise ValueError("expected a 64-bit little-endian ELF")
    machine = struct.unpack_from("<H", header, 18)[0]
    if machine == 62:
        return "x64"
    if machine == 183:
        return "arm64"
    raise ValueError(f"unsupported ELF machine: {machine:#x}")


class Elf64Image:
    """Map an ELF with a known load base. PIE images store pointers in relocations."""

    LOAD_BASE = 0
    MACHINE = None
    RELATIVE_RELOC = None
    ARCH_DESCRIPTION = "unknown"

    def __init__(self, stream):
        self.stream = stream
        stream.seek(0)
        header = stream.read(64)
        if len(header) != 64 or header[:4] != b"\x7fELF" or header[4] != 2 or header[5] != 1:
            raise ValueError("expected a 64-bit little-endian ELF language server")
        if struct.unpack_from("<H", header, 18)[0] != self.MACHINE:
            raise ValueError(f"expected an {self.ARCH_DESCRIPTION} ELF language server")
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
        if self.segments[0][:2] != (self.LOAD_BASE, 0):
            raise ValueError(f"expected the first ELF PT_LOAD to map file offset zero at {self.LOAD_BASE:#x}")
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
        key = re.escape(struct.pack("<Qq", self.RELATIVE_RELOC, target_rva))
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
        """File offset of the one relative relocation that fills the pointer at `rva`."""
        table_offset, table = self._rela_table()
        key = re.escape(struct.pack("<Q", rva))
        found = [match.start() for match in re.finditer(key, table) if match.start() % 24 == 0]
        if len(found) != 1 or struct.unpack_from("<Q", table, found[0] + 8)[0] != self.RELATIVE_RELOC:
            raise ValueError(f"expected one relative relocation for ELF address {rva:#x}")
        return table_offset + found[0]

    # The loader writes base + addend into the pointer, so the addend is the stored address.
    def read_address(self, rva):
        self.stream.seek(self._relative_relocation(rva) + 16)
        return struct.unpack("<q", self.stream.read(8))[0]

    def write_address(self, rva, target_rva):
        self.stream.seek(self._relative_relocation(rva) + 16)
        self.stream.write(struct.pack("<q", target_rva))


class ElfX64Image(Elf64Image):
    MACHINE = 62
    R_X86_64_RELATIVE = 8
    RELATIVE_RELOC = R_X86_64_RELATIVE
    ARCH_DESCRIPTION = "x86-64"


class ElfArm64Image(Elf64Image):
    MACHINE = 183
    R_AARCH64_RELATIVE = 1027
    RELATIVE_RELOC = R_AARCH64_RELATIVE
    ARCH_DESCRIPTION = "AArch64"


class StaticElf64Image(Elf64Image):
    """The standalone musl builds use fixed virtual addresses and no dynamic loader."""

    LOAD_BASE = 0x200000

    def __init__(self, stream):
        super().__init__(stream)
        if self.dynamic is not None or self.read_rva(self.LOAD_BASE + 16, 2) != b"\x02\x00":
            raise ValueError(f"expected a static {self.ARCH_DESCRIPTION} ET_EXEC image")

    def address_slots(self, target_rva):
        pattern = re.compile(re.escape(struct.pack("<Q", target_rva)))
        slots = []
        for vaddr, offset, size in self.segments:
            self.stream.seek(offset)
            slots.extend(vaddr + m.start() for m in pattern.finditer(self.stream.read(size))
                         if (vaddr + m.start()) % 8 == 0)
        return slots

    def read_address(self, rva):
        return struct.unpack("<Q", self.read_rva(rva, 8))[0]

    def write_address(self, rva, target_rva):
        self.write_rva(rva, struct.pack("<Q", target_rva))


class StaticElfArm64Image(StaticElf64Image):
    MACHINE = ElfArm64Image.MACHINE
    ARCH_DESCRIPTION = ElfArm64Image.ARCH_DESCRIPTION


class StaticElfX64Image(StaticElf64Image):
    MACHINE = ElfX64Image.MACHINE
    ARCH_DESCRIPTION = ElfX64Image.ARCH_DESCRIPTION


class MachOX64Image:
    BASE = 0x100000000

    def __init__(self, stream):
        self.stream = stream
        stream.seek(0)
        header = stream.read(32)
        if len(header) != 32 or header[:8] != bytes.fromhex("cffaedfe07000001"):
            raise ValueError("expected an x86-64 Mach-O binary")
        command_count, commands_size = struct.unpack_from("<II", header, 16)
        command_offset = 32
        commands_end = command_offset + commands_size
        self.filesz = None
        self.segments = []
        self.patch_segments = []
        self.text_section = None
        stream.seek(0, 2)
        file_size = stream.tell()
        for _ in range(command_count):
            stream.seek(command_offset)
            command_header = stream.read(8)
            if len(command_header) != 8:
                raise ValueError("truncated Mach-O load commands")
            command, size = struct.unpack("<II", command_header)
            if size < 8 or command_offset + size > commands_end:
                raise ValueError("invalid Mach-O load command size")
            if command == 0x19:
                stream.seek(command_offset)
                segment = stream.read(min(size, 72))
                if len(segment) < 72:
                    raise ValueError("truncated Mach-O segment command")
                name = segment[8:24].rstrip(b"\0")
                vmaddr, vmsize, fileoff, filesize = struct.unpack_from("<QQQQ", segment, 24)
                self.segments.append((vmaddr - self.BASE, fileoff, filesize))
                if name in (b"__TEXT", b"__DATA_CONST"):
                    if (vmaddr < self.BASE or filesize > vmsize or fileoff + filesize > file_size
                            or any(existing[0] == name for existing in self.patch_segments)):
                        raise ValueError("invalid Mach-O patch segment mapping")
                    self.patch_segments.append((name, vmaddr - self.BASE, fileoff, filesize))
                if name == b"__TEXT":
                    if vmaddr != self.BASE or fileoff != 0:
                        raise ValueError("expected Mach-O __TEXT to map file offset zero at 0x100000000")
                    self.filesz = filesize
                    self.text_section = self._find_text_section(stream, command_offset, size, segment)
            command_offset += size
        if self.filesz is None:
            raise ValueError("expected a Mach-O __TEXT segment")
        ranges = sorted((address, address + length) for _, address, _, length in self.patch_segments)
        if any(end > next_start for (_, end), (next_start, _) in zip(ranges, ranges[1:])):
            raise ValueError("overlapping Mach-O patch segment mappings")

    @staticmethod
    def _find_text_section(stream, command_offset, size, segment):
        section_count = struct.unpack_from("<I", segment, 64)[0]
        if 72 + 80 * section_count > size:
            raise ValueError("truncated Mach-O section table")
        stream.seek(command_offset + 72)
        for _ in range(section_count):
            section = stream.read(80)
            if section[:16].rstrip(b"\0") == b"__text":
                address, length = struct.unpack_from("<QQ", section, 32)
                return address - MachOX64Image.BASE, struct.unpack_from("<I", section, 48)[0], length
        return None

    def check_range(self, rva, size):
        if rva >= 0 and size >= 0:
            for _, address, offset, length in self.patch_segments:
                if address <= rva and rva + size <= address + length:
                    return offset + rva - address
        raise ValueError(f"Mach-O file range {rva:#x}+{size:#x} is outside supported file-backed segments")

    def read_rva(self, rva, size):
        self.stream.seek(self.check_range(rva, size))
        return self.stream.read(size)

    def write_rva(self, rva, data):
        self.stream.seek(self.check_range(rva, len(data)))
        self.stream.write(data)

    # Pointers hold absolute addresses at the fixed __TEXT base.
    def read_address(self, rva):
        return struct.unpack("<Q", self.read_rva(rva, 8))[0] - self.BASE

    def write_address(self, rva, target_rva):
        self.write_rva(rva, struct.pack("<Q", self.BASE + target_rva))

    def code_regions(self):
        if self.text_section is None:
            raise ValueError("expected a Mach-O __TEXT,__text section")
        address, offset, length = self.text_section
        self.stream.seek(offset)
        yield address, self.stream.read(length)

    def address_slots(self, target_rva):
        """Addresses of the aligned pointers in any segment that hold `target_rva`."""
        key = re.compile(re.escape(struct.pack("<Q", self.BASE + target_rva)))
        slots = []
        for address, offset, length in self.segments:
            self.stream.seek(offset)
            data = self.stream.read(length)
            slots += [address + match.start() for match in key.finditer(data) if (address + match.start()) % 8 == 0]
        return slots
