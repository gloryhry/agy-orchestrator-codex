"""Patch os.UserHomeDir calls in auth path helpers to honor AGY_LAB_CRED_HOME.

When AGY_LAB_CRED_HOME is set and non-empty in Go's runtime.envs slice, the three
auth storage path helpers (DefaultKeyringMarkerPath, DefaultUnifiedSessionFlagPath,
DefaultTokenFilePath) resolve relative to that directory instead of the OS home
directory. When unset or empty, execution falls back to the original os.UserHomeDir
untouched. HOME / USERPROFILE are never altered, keeping shell tools, git, and ssh intact.
"""

from __future__ import annotations

import struct
from pathlib import Path

from bundle_gemini_env import _image
from bundle_gemini_exec import _arm_far_branch
from bundle_login import _arm64_load_address
from bundle_cred_home_layouts import CredHomeLayout
from bundle_cred_home_layouts import LAYOUTS  # noqa: F401 (re-exported for tests)


ENV_PREFIX = b"AGY_LAB_CRED_HOME="
PREFIX_LEN = len(ENV_PREFIX)  # 18 bytes
MIN_ENTRY_LEN = PREFIX_LEN + 1  # 19 bytes (key + '=' + at least 1 char)


def _arm64_adr(insn_rva: int, target_rva: int, rd: int) -> bytes:
    delta = target_rva - insn_rva
    if delta % 4 or not -(1 << 20) <= delta < (1 << 20):
        raise ValueError("ADR target out of range")
    imm21 = delta & 0x1FFFFF
    immlo = imm21 & 3
    immhi = (imm21 >> 2) & 0x7FFFF
    return struct.pack("<I", 0x10000000 | (immlo << 29) | (immhi << 5) | rd)


def _arm64_ldp_x(rt: int, rt2: int, rn: int, imm7_words: int = 0) -> bytes:
    return struct.pack("<I", 0xA9400000 | ((imm7_words & 0x7F) << 15) | (rt2 << 10) | (rn << 5) | rt)


def _arm64_ldp_x_post(rt: int, rt2: int, rn: int, imm7_words: int) -> bytes:
    return struct.pack("<I", 0xA8C00000 | ((imm7_words & 0x7F) << 15) | (rt2 << 10) | (rn << 5) | rt)


def _arm64_ldrh_w_uoff(rt: int, rn: int, byte_offset: int) -> bytes:
    if byte_offset % 2:
        raise ValueError("unaligned LDRH immediate")
    return struct.pack("<I", 0x79400000 | ((byte_offset // 2) << 10) | (rn << 5) | rt)


def _arm64_subs_x_imm(rd: int, rn: int, imm12: int) -> bytes:
    return struct.pack("<I", 0xF1000000 | ((imm12 & 0xFFF) << 10) | (rn << 5) | rd)


def _arm64_cmp_x(rn: int, rm: int) -> bytes:
    return struct.pack("<I", 0xEB000000 | (rm << 16) | (rn << 5) | 31)


def _arm64_cmp_w(rn: int, rm: int) -> bytes:
    return struct.pack("<I", 0x6B000000 | (rm << 16) | (rn << 5) | 31)


def _arm64_cbz(insn_rva: int, target_rva: int, rt: int) -> bytes:
    delta = target_rva - insn_rva
    if delta % 4 or not -(1 << 20) <= delta < (1 << 20):
        raise ValueError("CBZ target out of range")
    return struct.pack("<I", 0xB4000000 | (((delta >> 2) & 0x7FFFF) << 5) | rt)


def _arm64_b_cond(insn_rva: int, target_rva: int, cond: int) -> bytes:
    delta = target_rva - insn_rva
    if delta % 4 or not -(1 << 20) <= delta < (1 << 20):
        raise ValueError("B.cond target out of range")
    return struct.pack("<I", 0x54000000 | (((delta >> 2) & 0x7FFFF) << 5) | cond)


def build_arm64_stub(pad_rva: int, user_home_dir_rva: int, envs_rva: int) -> bytes:
    buf = bytearray()
    labels: dict[str, int] = {}
    fixups: list[tuple[int, str, object]] = []

    def emit(raw: bytes) -> int:
        off = len(buf)
        buf.extend(raw)
        return off

    def label(name: str) -> None:
        labels[name] = len(buf)

    def emit_cbz(rt: int, target: str) -> None:
        off = len(buf)
        buf.extend(b"\x00\x00\x00\x00")
        fixups.append((off, "cbz", (rt, target)))

    def emit_bcond(cond: int, target: str) -> None:
        off = len(buf)
        buf.extend(b"\x00\x00\x00\x00")
        fixups.append((off, "bcond", (cond, target)))

    def emit_adr(rd: int, target: str) -> None:
        off = len(buf)
        buf.extend(b"\x00\x00\x00\x00")
        fixups.append((off, "adr", (rd, target)))

    # Load runtime.envs slice header (x4=ptr, x5=len).
    emit(_arm64_load_address(pad_rva + len(buf), envs_rva, 6))
    emit(_arm64_ldp_x(4, 5, 6))
    # Load prefix literal (first 16 bytes in x7/x8, next 2 bytes in w9).
    emit_adr(6, "prefix_lit")
    emit(_arm64_ldp_x(7, 8, 6))
    emit(_arm64_ldrh_w_uoff(9, 6, 16))

    label("loop_head")
    emit_cbz(5, "fallback")
    emit(_arm64_ldp_x_post(0, 1, 4, 2))  # ldp x0, x1, [x4], #16
    emit(_arm64_subs_x_imm(5, 5, 1))  # subs x5, x5, #1
    emit(_arm64_subs_x_imm(31, 1, MIN_ENTRY_LEN))  # cmp x1, #19
    emit_bcond(0xB, "loop_head")  # b.lt loop_head
    emit_cbz(0, "loop_head")
    emit(_arm64_ldp_x(10, 11, 0))
    emit(_arm64_cmp_x(10, 7))
    emit_bcond(1, "loop_head")  # b.ne loop_head
    emit(_arm64_cmp_x(11, 8))
    emit_bcond(1, "loop_head")
    emit(_arm64_ldrh_w_uoff(12, 0, 16))
    emit(_arm64_cmp_w(12, 9))
    emit_bcond(1, "loop_head")

    # Match: return value slice (x0 += 18, x1 -= 18) with nil error (x2=x3=0).
    emit(struct.pack("<I", 0x91004800))  # add x0, x0, #18
    emit(struct.pack("<I", 0xD1004821))  # sub x1, x1, #18
    emit(struct.pack("<I", 0xAA1F03E2))  # mov x2, xzr
    emit(struct.pack("<I", 0xAA1F03E3))  # mov x3, xzr
    emit(struct.pack("<I", 0xD65F03C0))  # ret

    label("fallback")
    buf.extend(_arm_far_branch(pad_rva + len(buf), user_home_dir_rva))

    assert len(buf) % 4 == 0
    label("prefix_lit")
    buf.extend(ENV_PREFIX + b"\x00\x00")

    for off, kind, arg in fixups:
        insn_rva = pad_rva + off
        if kind == "cbz":
            rt, target = arg
            buf[off:off + 4] = _arm64_cbz(insn_rva, pad_rva + labels[target], rt)
        elif kind == "bcond":
            cond, target = arg
            buf[off:off + 4] = _arm64_b_cond(insn_rva, pad_rva + labels[target], cond)
        elif kind == "adr":
            rd, target = arg
            buf[off:off + 4] = _arm64_adr(insn_rva, pad_rva + labels[target], rd)
    return bytes(buf)


def build_x64_stub(pad_rva: int, user_home_dir_rva: int, envs_rva: int) -> bytes:
    buf = bytearray()
    labels: dict[str, int] = {}
    fixups: list[tuple[int, str, tuple[str, object]]] = []

    def emit(raw: bytes) -> int:
        off = len(buf)
        buf.extend(raw)
        return off

    def label(name: str) -> None:
        labels[name] = len(buf)

    def emit_rip(prefix: bytes, target_rva: int) -> None:
        off = len(buf)
        buf.extend(prefix)
        buf.extend(struct.pack("<i", target_rva - (pad_rva + off + len(prefix) + 4)))

    def emit_rel(kind: str, target: str | int) -> None:
        off = len(buf)
        if kind == "jcc":
            buf.extend(b"\x0f\x85\x00\x00\x00\x00")
        elif kind == "jz":
            buf.extend(b"\x0f\x84\x00\x00\x00\x00")
        elif kind == "jl":
            buf.extend(b"\x0f\x8c\x00\x00\x00\x00")
        elif kind == "jmp":
            buf.extend(b"\xe9\x00\x00\x00\x00")
        else:
            raise ValueError(kind)
        fixups.append((off, kind, (target, None)))

    emit_rip(bytes.fromhex("488b35"), envs_rva)  # mov rsi, [rip + envs.ptr]
    emit_rip(bytes.fromhex("488b15"), envs_rva + 8)  # mov rdx, [rip + envs.len]
    emit_rip(bytes.fromhex("4c8d05"), pad_rva)  # lea r8, [rip + prefix_lit] (fixed below)
    lea_disp_off = len(buf) - 4
    emit(bytes.fromhex("4d8b08"))  # mov r9, [r8]
    emit(bytes.fromhex("4d8b5008"))  # mov r10, [r8+8]
    emit(bytes.fromhex("450fb75810"))  # movzx r11d, word [r8+16]

    label("loop_head")
    emit(bytes.fromhex("4885d2"))  # test rdx, rdx
    emit_rel("jz", "fallback")
    emit(bytes.fromhex("488b06"))  # mov rax, [rsi]
    emit(bytes.fromhex("488b7e08"))  # mov rdi, [rsi+8]
    emit(bytes.fromhex("4883c610"))  # add rsi, 16
    emit(bytes.fromhex("48ffca"))  # dec rdx
    emit(bytes.fromhex("4883ff13"))  # cmp rdi, 19
    emit_rel("jl", "loop_head")
    emit(bytes.fromhex("4885c0"))  # test rax, rax
    emit_rel("jz", "loop_head")
    emit(bytes.fromhex("4c3b08"))  # cmp r9, [rax]
    emit_rel("jcc", "loop_head")
    emit(bytes.fromhex("4c3b5008"))  # cmp r10, [rax+8]
    emit_rel("jcc", "loop_head")
    emit(bytes.fromhex("0fb74810"))  # movzx ecx, word [rax+16]
    emit(bytes.fromhex("4439d9"))  # cmp ecx, r11d
    emit_rel("jcc", "loop_head")

    # Match: rax = ptr+18, rbx = len-18, rcx = 0, rdi = 0.
    emit(bytes.fromhex("4883c012"))  # add rax, 18
    emit(bytes.fromhex("488d5fee"))  # lea rbx, [rdi - 18]
    emit(bytes.fromhex("31c9"))  # xor ecx, ecx
    emit(bytes.fromhex("31ff"))  # xor edi, edi
    emit(bytes.fromhex("c3"))  # ret

    label("fallback")
    emit_rel("jmp", user_home_dir_rva)

    label("prefix_lit")
    prefix_rva = pad_rva + len(buf)
    buf.extend(ENV_PREFIX)

    # Fix lea r8, [rip + prefix_lit]
    buf[lea_disp_off:lea_disp_off + 4] = struct.pack(
        "<i", prefix_rva - (pad_rva + lea_disp_off + 4)
    )

    for off, kind, (target, _unused) in fixups:
        insn_rva = pad_rva + off
        size = 6 if kind in ("jcc", "jz", "jl") else 5
        if isinstance(target, str):
            dest = pad_rva + labels[target]
        else:
            dest = target
        delta = dest - (insn_rva + size)
        if not -(1 << 31) <= delta < (1 << 31):
            raise ValueError("x64 branch target out of rel32 range")
        buf[off + size - 4:off + size] = struct.pack("<i", delta)
    return bytes(buf)


def _verify_call_site(image, rva: int, target_rva: int, arch: str) -> None:
    if arch == "arm64":
        raw = image.read_rva(rva, 4)
        insn = struct.unpack("<I", raw)[0]
        if (insn & 0xFC000000) != 0x94000000:
            raise ValueError(f"expected ARM64 BL at {rva:#x}, got {insn:#010x}")
        imm26 = insn & 0x3FFFFFF
        if imm26 & (1 << 25):
            imm26 -= 1 << 26
        actual = rva + (imm26 << 2)
        if actual != target_rva:
            raise ValueError(f"BL at {rva:#x} targets {actual:#x}, expected {target_rva:#x}")
    else:
        raw = image.read_rva(rva, 5)
        if raw[0] != 0xE8:
            raise ValueError(f"expected x64 CALL at {rva:#x}, got {raw[0]:#x}")
        rel = struct.unpack("<i", raw[1:5])[0]
        actual = rva + 5 + rel
        if actual != target_rva:
            raise ValueError(f"CALL at {rva:#x} targets {actual:#x}, expected {target_rva:#x}")


def _patch_call_site(rva: int, stub_rva: int, arch: str) -> bytes:
    if arch == "arm64":
        delta = stub_rva - rva
        if delta % 4 or not -(1 << 27) <= delta < (1 << 27):
            raise ValueError(f"ARM64 BL from {rva:#x} to {stub_rva:#x} out of range")
        return struct.pack("<I", 0x94000000 | ((delta >> 2) & 0x3FFFFFF))
    delta = stub_rva - (rva + 5)
    if not -(1 << 31) <= delta < (1 << 31):
        raise ValueError(f"x64 CALL from {rva:#x} to {stub_rva:#x} out of range")
    return b"\xe8" + struct.pack("<i", delta)


def patch_cred_home(binary_path, platform: str, arch: str, version: str) -> bool:
    layout = LAYOUTS.get((platform, arch, version))
    if layout is None:
        return False
    if arch == "arm64" and layout.pad_rva is not None and layout.pad_rva % 4:
        raise ValueError("pad_rva must be 4-byte aligned")
    build_stub = build_arm64_stub if arch == "arm64" else build_x64_stub
    with Path(binary_path).open("r+b") as stream:
        image = _image(stream, platform, arch)
        for rva in layout.call_rvas:
            _verify_call_site(image, rva, layout.user_home_dir_rva, arch)
        if platform == "win32" or layout.pad_rva is None:
            sample = build_stub(0x10000000, layout.user_home_dir_rva, layout.envs_rva)
            size_hint = len(sample)
            new_va = image.check_append_executable_section(size_hint)[2]
            code = build_stub(new_va, layout.user_home_dir_rva, layout.envs_rva)
            if len(code) != size_hint:
                raise ValueError(f"stub size changed unexpectedly: {len(code)} != {size_hint}")
            image.append_executable_section(b".labcrd", code, expected_va=new_va)
            stub_rva = new_va
        else:
            stub_rva = layout.pad_rva
            code = build_stub(stub_rva, layout.user_home_dir_rva, layout.envs_rva)
            if platform == "linux":
                pad_end = stub_rva + len(code)
                if not any(vaddr <= stub_rva and pad_end <= vaddr + filesz
                           for vaddr, _, filesz in image.executable_segments):
                    raise ValueError(f"cred home pad at {stub_rva:#x} is outside an executable segment")
            if image.read_rva(stub_rva, len(code)) != bytes([layout.empty_byte]) * len(code):
                raise ValueError(f"cred home pad at {stub_rva:#x} is occupied")
            image.write_rva(stub_rva, code)
        for rva in layout.call_rvas:
            image.write_rva(rva, _patch_call_site(rva, stub_rva, arch))
    return True
