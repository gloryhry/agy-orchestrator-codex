"""Patch planexecute.NewReviewHook.func1 to honor AGY_LAB_REVIEW_INTERVAL (30..60).

The native review hook triggers every 30 executor invocations:
    if since%30 == 0 { return reviewRequest(since) }
We replace the mod-30 block with a branch to a pure-leaf stub (zero stack changes,
zero calls, zero heap allocations) that reads uppercase `AGY_LAB_REVIEW_INTERVAL`
directly from Go's `runtime.envs` slice, validates 30..60, and tests `since % N == 0`.
At default 30 or missing/invalid values, execution falls straight back to the
original miss block; on match, it jumps to the original reviewRequest call site.
"""

from __future__ import annotations

import struct
from pathlib import Path

from bundle_gemini_env import _image
from bundle_gemini_exec import _arm_far_branch
from bundle_login import _arm64_load_address
from bundle_review_cadence_layouts import ReviewCadenceLayout
from bundle_review_cadence_layouts import LAYOUTS  # noqa: F401 (re-exported for tests)


ENV_PREFIX = b"AGY_LAB_REVIEW_INTERVAL="
ENV_ENTRY_LEN = len(ENV_PREFIX) + 2  # 26 bytes: 24-byte prefix + 2 digits
ARM64_PRE = bytes.fromhex("400100b4")  # cbz x0, +0x28
ARM64_MOD30 = bytes.fromhex("e3eb03b2e3dd9df2037c039be4e301b20411e1f26300048b6304c3937f0004ebe9000054")
ARM64_MISS = bytes.fromhex("e0031faa")  # mov x0, xzr at +0x24
X64_PRE = bytes.fromhex("4885c07424")  # test rax, rax; je +0x24
X64_MOD30 = bytes.fromhex("48baefeeeeeeeeeeeeee480fafd048be88888888888888084801f248c1c23f4839d67308")
X64_MISS = bytes.fromhex("31c031db31c9c9c3")  # xor eax,eax; xor ebx,ebx; xor ecx,ecx; leave; ret
MOD30_BLOCK_SIZE = 36
ARM64_STUB_SIZE = 0xD8  # 216 bytes (0xC0 code + 24-byte prefix)
ARM64_PREFIX_OFFSET = 0xC0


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


def _arm64_ldr_x(rt: int, rn: int, offset_bytes: int = 0) -> bytes:
    if offset_bytes % 8:
        raise ValueError("unaligned LDR immediate")
    return struct.pack("<I", 0xF9400000 | ((offset_bytes // 8) << 10) | (rn << 5) | rt)


def _arm64_ldrb_w(rt: int, rn: int, offset_bytes: int) -> bytes:
    return struct.pack("<I", 0x39400000 | (offset_bytes << 10) | (rn << 5) | rt)


def _arm64_sub_w_imm(rd: int, rn: int, imm12: int) -> bytes:
    return struct.pack("<I", 0x51000000 | ((imm12 & 0xFFF) << 10) | (rn << 5) | rd)


def _arm64_subs_x_imm(rd: int, rn: int, imm12: int) -> bytes:
    return struct.pack("<I", 0xF1000000 | ((imm12 & 0xFFF) << 10) | (rn << 5) | rd)


def _arm64_cmp_w_imm(rn: int, imm12: int) -> bytes:
    return struct.pack("<I", 0x71000000 | ((imm12 & 0xFFF) << 10) | (rn << 5) | 31)


def _arm64_cmp_x(rn: int, rm: int) -> bytes:
    return struct.pack("<I", 0xEB000000 | (rm << 16) | (rn << 5) | 31)


def _arm64_add_w_lsl(rd: int, rn: int, rm: int, shift: int) -> bytes:
    return struct.pack("<I", 0x0B000000 | ((shift & 0x3F) << 10) | (rm << 16) | (rn << 5) | rd)


def _arm64_mov_w(rd: int, rn: int) -> bytes:
    return struct.pack("<I", 0x2A0003E0 | (rn << 16) | rd)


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


def _arm64_b(insn_rva: int, target_rva: int) -> bytes:
    delta = target_rva - insn_rva
    if delta % 4 or not -(1 << 27) <= delta < (1 << 27):
        raise ValueError("B target out of range")
    return struct.pack("<I", 0x14000000 | ((delta >> 2) & 0x3FFFFFF))


def build_arm64_stub(pad_rva: int, mod30_rva: int, envs_rva: int) -> bytes:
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

    def emit_b(target: str) -> None:
        off = len(buf)
        buf.extend(b"\x00\x00\x00\x00")
        fixups.append((off, "b", target))

    # x0 holds nonzero `since` and stays untouched.
    emit(struct.pack("<I", 0xD28003C1))  # mov x1, #30
    emit(_arm64_load_address(pad_rva + len(buf), envs_rva, 2))  # adrp/add x2, runtime.envs
    emit(_arm64_ldp_x(3, 4, 2))  # ldp x3, x4, [x2]  (ptr, len)
    emit_cbz(3, "div_check")  # cbz x3, div_check
    emit(_arm64_adr(pad_rva + len(buf), pad_rva + ARM64_PREFIX_OFFSET, 5))  # adr x5, prefix
    emit(_arm64_ldp_x(6, 7, 5))  # ldp x6, x7, [x5]
    emit(_arm64_ldr_x(5, 5, 16))  # ldr x5, [x5, #16]

    label("loop_head")
    emit_cbz(4, "div_check")  # cbz x4, div_check
    emit(_arm64_ldp_x_post(2, 16, 3, 2))  # ldp x2, x16, [x3], #16
    emit(_arm64_subs_x_imm(4, 4, 1))  # subs x4, x4, #1
    emit(_arm64_subs_x_imm(31, 16, ENV_ENTRY_LEN))  # cmp x16, #26
    emit_bcond(1, "loop_head")  # b.ne loop_head
    emit_cbz(2, "loop_head")  # cbz x2, loop_head
    emit(_arm64_ldr_x(16, 2, 0))
    emit(_arm64_cmp_x(16, 6))
    emit_bcond(1, "loop_head")
    emit(_arm64_ldr_x(16, 2, 8))
    emit(_arm64_cmp_x(16, 7))
    emit_bcond(1, "loop_head")
    emit(_arm64_ldr_x(16, 2, 16))
    emit(_arm64_cmp_x(16, 5))
    emit_bcond(1, "loop_head")

    # Key matched: parse two decimal digits at [x2+24..25] and validate 30..60.
    emit(_arm64_ldrb_w(3, 2, 24))
    emit(_arm64_sub_w_imm(3, 3, 0x30))
    emit(_arm64_cmp_w_imm(3, 9))
    emit_bcond(8, "div_check")  # b.hi div_check
    emit(_arm64_ldrb_w(4, 2, 25))
    emit(_arm64_sub_w_imm(4, 4, 0x30))
    emit(_arm64_cmp_w_imm(4, 9))
    emit_bcond(8, "div_check")
    emit(_arm64_add_w_lsl(3, 3, 3, 2))  # w3 = 5 * tens
    emit(_arm64_add_w_lsl(3, 4, 3, 1))  # w3 = ones + 10 * tens
    emit(_arm64_sub_w_imm(4, 3, 30))  # w4 = val - 30
    emit(_arm64_cmp_w_imm(4, 30))
    emit_bcond(8, "div_check")
    emit(_arm64_mov_w(1, 3))  # mov w1, w3 (zero-extends to x1)
    emit_b("div_check")

    label("div_check")
    buf.extend(struct.pack("<I", 0x9AC10C03))  # sdiv x3, x0, x1
    buf.extend(struct.pack("<I", 0x9B018063))  # msub x3, x3, x1, x0 (x3 = since % x1)
    emit_cbz(3, "go_hit")

    label("go_miss")
    buf.extend(_arm_far_branch(pad_rva + len(buf), mod30_rva + 0x24))
    label("go_hit")
    buf.extend(_arm_far_branch(pad_rva + len(buf), mod30_rva + 0x3C))
    while len(buf) < ARM64_PREFIX_OFFSET:
        buf.extend(struct.pack("<I", 0xD503201F))  # nop padding
    buf.extend(ENV_PREFIX)
    if len(buf) != ARM64_STUB_SIZE:
        raise ValueError(f"unexpected ARM64 stub size {len(buf)}")

    for off, kind, arg in fixups:
        insn_rva = pad_rva + off
        if kind == "cbz":
            rt, target = arg
            buf[off:off + 4] = _arm64_cbz(insn_rva, pad_rva + labels[target], rt)
        elif kind == "bcond":
            cond, target = arg
            buf[off:off + 4] = _arm64_b_cond(insn_rva, pad_rva + labels[target], cond)
        elif kind == "b":
            buf[off:off + 4] = _arm64_b(insn_rva, pad_rva + labels[arg])
    return bytes(buf)


def build_x64_stub(pad_rva: int, mod30_rva: int, envs_rva: int) -> bytes:
    buf = bytearray()
    labels: dict[str, int] = {}
    fixups: list[tuple[int, str, object]] = []

    def emit(raw: bytes) -> int:
        off = len(buf)
        buf.extend(raw)
        return off

    def label(name: str) -> None:
        labels[name] = len(buf)

    def emit_rip_rel(opcode: bytes, target_rva: int) -> None:
        off = len(buf)
        buf.extend(opcode)
        buf.extend(struct.pack("<i", target_rva - (pad_rva + off + len(opcode) + 4)))

    def emit_br(kind: str, target: object, *, absolute_mod_off: int | None = None) -> None:
        off = len(buf)
        buf.extend(b"\x00" * 6 if kind == "jcc" else b"\xe9\x00\x00\x00\x00")
        fixups.append((off, kind, (target, absolute_mod_off)))

    def emit_jmp(label_name: str) -> None:
        emit_br("jmp", label_name)

    def emit_jcc(op: bytes, target: object, *, absolute_mod_off: int | None = None) -> None:
        off = len(buf)
        buf.extend(op + b"\x00\x00\x00\x00")
        fixups.append((off, "jcc", (target, absolute_mod_off)))

    emit(bytes.fromhex("4989c2"))  # mov r10, rax
    emit(bytes.fromhex("b91e000000"))  # mov ecx, 30
    emit_rip_rel(bytes.fromhex("488b35"), envs_rva)  # mov rsi, [rip + envs.ptr]
    emit(bytes.fromhex("4885f6"))  # test rsi, rsi
    emit_jcc(bytes.fromhex("0f84"), "div_check")  # jz div_check
    emit_rip_rel(bytes.fromhex("488b15"), envs_rva + 8)  # mov rdx, [rip + envs.len]
    emit_rip_rel(bytes.fromhex("4c8d05"), pad_rva + 0)  # placeholder replaced below
    prefix_lea_off = len(buf) - 4
    emit(bytes.fromhex("4d8b08"))  # mov r9, [r8]
    emit(bytes.fromhex("4d8b5808"))  # mov r11, [r8+8]
    emit(bytes.fromhex("498b7810"))  # mov rdi, [r8+16]

    label("loop_head")
    emit(bytes.fromhex("4885d2"))  # test rdx, rdx
    emit_jcc(bytes.fromhex("0f84"), "div_check")  # jz div_check
    emit(bytes.fromhex("4c8b06"))  # mov r8, [rsi]
    emit(bytes.fromhex("488b4608"))  # mov rax, [rsi+8]
    emit(bytes.fromhex("4883c610"))  # add rsi, 16
    emit(bytes.fromhex("48ffca"))  # dec rdx
    emit(bytes.fromhex("4883f81a"))  # cmp rax, 26
    emit_jcc(bytes.fromhex("0f85"), "loop_head")  # jne loop_head
    emit(bytes.fromhex("4d85c0"))  # test r8, r8
    emit_jcc(bytes.fromhex("0f84"), "loop_head")  # jz loop_head
    emit(bytes.fromhex("4d3b08"))  # cmp r9, [r8]
    emit_jcc(bytes.fromhex("0f85"), "loop_head")  # jne loop_head
    emit(bytes.fromhex("4d3b5808"))  # cmp r11, [r8+8]
    emit_jcc(bytes.fromhex("0f85"), "loop_head")  # jne loop_head
    emit(bytes.fromhex("493b7810"))  # cmp rdi, [r8+16]
    emit_jcc(bytes.fromhex("0f85"), "loop_head")  # jne loop_head

    emit(bytes.fromhex("410fb64018"))  # movzx eax, byte [r8+24]
    emit(bytes.fromhex("83e830"))  # sub eax, 0x30
    emit(bytes.fromhex("83f809"))  # cmp eax, 9
    emit_jcc(bytes.fromhex("0f87"), "div_check")  # ja div_check
    emit(bytes.fromhex("410fb65019"))  # movzx edx, byte [r8+25]
    emit(bytes.fromhex("83ea30"))  # sub edx, 0x30
    emit(bytes.fromhex("83fa09"))  # cmp edx, 9
    emit_jcc(bytes.fromhex("0f87"), "div_check")  # ja div_check
    emit(bytes.fromhex("8d0480"))  # lea eax, [rax + rax*4]
    emit(bytes.fromhex("8d0442"))  # lea eax, [rdx + rax*2]
    emit(bytes.fromhex("8d50e2"))  # lea edx, [rax - 30]
    emit(bytes.fromhex("83fa1e"))  # cmp edx, 30
    emit_jcc(bytes.fromhex("0f87"), "div_check")  # ja div_check
    emit(bytes.fromhex("89c1"))  # mov ecx, eax
    emit_jmp("div_check")

    label("div_check")
    emit(bytes.fromhex("4c89d0"))  # mov rax, r10
    emit(bytes.fromhex("4899"))  # cqo
    emit(bytes.fromhex("48f7f9"))  # idiv rcx
    emit(bytes.fromhex("4c89d0"))  # mov rax, r10
    emit(bytes.fromhex("4885d2"))  # test rdx, rdx
    emit_jcc(bytes.fromhex("0f84"), "go_hit")  # jz go_hit
    emit_br("jmp", None, absolute_mod_off=0x24)  # go_miss

    label("go_hit")
    emit_br("jmp", None, absolute_mod_off=0x2C)  # jmp mod30_rva + 0x2C

    label("prefix_lit")
    prefix_rva = pad_rva + len(buf)
    buf.extend(ENV_PREFIX)

    # Patch rip-relative lea to prefix_lit (4-byte disp at prefix_lea_off).
    buf[prefix_lea_off:prefix_lea_off + 4] = struct.pack(
        "<i", prefix_rva - (pad_rva + prefix_lea_off + 4)
    )

    for off, kind, arg in fixups:
        target, mod_off = arg
        insn_rva = pad_rva + off
        size = 6 if kind == "jcc" else 5
        if target is None:
            dest = mod30_rva + mod_off
        else:
            dest = pad_rva + labels[target]
        delta = dest - (insn_rva + size)
        buf[off + (2 if kind == "jcc" else 1):off + size] = struct.pack("<i", delta)
    return bytes(buf)


def _verify_anchors(image, mod30_rva: int, arch: str) -> None:
    pre_off = mod30_rva - (4 if arch == "arm64" else 5)
    if arch == "arm64":
        if image.read_rva(pre_off, 4) != ARM64_PRE:
            raise ValueError(f"unexpected ARM64 review hook pre-anchor at {pre_off:#x}")
        if image.read_rva(mod30_rva, len(ARM64_MOD30)) != ARM64_MOD30:
            raise ValueError(f"unexpected ARM64 mod-30 sequence at {mod30_rva:#x}")
        if image.read_rva(mod30_rva + 0x24, len(ARM64_MISS)) != ARM64_MISS:
            raise ValueError(f"unexpected ARM64 review hook miss block at {mod30_rva + 0x24:#x}")
        hit = image.read_rva(mod30_rva + 0x3C, 4)
        if (hit[3] & 0xFC) != 0x94:
            raise ValueError(f"unexpected ARM64 reviewRequest call at {mod30_rva + 0x3C:#x}")
    else:
        if image.read_rva(pre_off, len(X64_PRE)) != X64_PRE:
            raise ValueError(f"unexpected x64 review hook pre-anchor at {pre_off:#x}")
        if image.read_rva(mod30_rva, len(X64_MOD30)) != X64_MOD30:
            raise ValueError(f"unexpected x64 mod-30 sequence at {mod30_rva:#x}")
        if image.read_rva(mod30_rva + 0x24, len(X64_MISS)) != X64_MISS:
            raise ValueError(f"unexpected x64 review hook miss block at {mod30_rva + 0x24:#x}")
        if image.read_rva(mod30_rva + 0x2C, 1) != b"\xe8":
            raise ValueError(f"unexpected x64 reviewRequest call at {mod30_rva + 0x2C:#x}")


def _mod30_entry_patch(pad_rva: int, mod30_rva: int, arch: str) -> bytes:
    if arch == "arm64":
        delta = pad_rva - mod30_rva
        if -(1 << 27) <= delta < (1 << 27):
            branch = struct.pack("<I", 0x14000000 | ((delta >> 2) & 0x3FFFFFF))
            return branch + struct.pack("<I", 0xD503201F) * ((MOD30_BLOCK_SIZE - 4) // 4)
        far = _arm_far_branch(mod30_rva, pad_rva)
        return far + struct.pack("<I", 0xD503201F) * ((MOD30_BLOCK_SIZE - len(far)) // 4)
    delta = pad_rva - (mod30_rva + 5)
    if not -(1 << 31) <= delta < (1 << 31):
        raise ValueError("x64 mod-30 jump target out of rel32 range")
    return b"\xe9" + struct.pack("<i", delta) + b"\x90" * (MOD30_BLOCK_SIZE - 5)


def patch_review_cadence(binary_path, platform: str, arch: str, version: str) -> bool:
    layout = LAYOUTS.get((platform, arch, version))
    if layout is None:
        return False
    if arch == "arm64" and layout.mod30_rva % 4:
        raise ValueError("mod30_rva must be 4-byte aligned")
    build_stub = build_arm64_stub if arch == "arm64" else build_x64_stub
    with Path(binary_path).open("r+b") as stream:
        image = _image(stream, platform, arch)
        _verify_anchors(image, layout.mod30_rva, arch)
        if platform == "win32":
            size_hint = ARM64_STUB_SIZE if arch == "arm64" else len(build_x64_stub(0x10000000, 0, 0))
            new_va = image.check_append_executable_section(size_hint)[2]
            code = build_stub(new_va, layout.mod30_rva, layout.envs_rva)
            if len(code) != size_hint:
                raise ValueError(f"stub size changed unexpectedly: {len(code)} != {size_hint}")
            image.append_executable_section(b".labrev", code, expected_va=new_va)
            image.write_rva(layout.mod30_rva, _mod30_entry_patch(new_va, layout.mod30_rva, arch))
        else:
            if layout.pad_rva is None:
                raise ValueError(f"missing pad_rva for {platform} {arch} {version}")
            if layout.pad_rva % 4:
                raise ValueError("pad_rva must be 4-byte aligned")
            code = build_stub(layout.pad_rva, layout.mod30_rva, layout.envs_rva)
            if platform == "linux":
                pad_end = layout.pad_rva + len(code)
                if not any(vaddr <= layout.pad_rva and pad_end <= vaddr + filesz
                           for vaddr, _, filesz in image.executable_segments):
                    raise ValueError(f"review cadence pad at {layout.pad_rva:#x} is outside an executable segment")
            if image.read_rva(layout.pad_rva, len(code)) != bytes([layout.empty_byte]) * len(code):
                raise ValueError(f"review cadence pad at {layout.pad_rva:#x} is occupied")
            image.write_rva(layout.pad_rva, code)
            image.write_rva(layout.mod30_rva, _mod30_entry_patch(layout.pad_rva, layout.mod30_rva, arch))
    return True
