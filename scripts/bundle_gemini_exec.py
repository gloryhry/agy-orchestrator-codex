"""Adapt the Lab desktop copy's native plan/execute handoff for Gemini key mode.

The host records the phase using the model enum. Keep a private executor enum
in history and only alias its catalogue lookup to BYOM. Using 326 for both
roles would prevent enter_plan_mode from finding the planning turn.

The phase tool deep-clones the request before stripping the planner's override.
On that clone only, use the local executor descriptor from vertexModelId, an
unused string in the Gemini REST client. The planner and its review keep their
original config. Native Gemini still ignores unsupported planner overrides.
"""

import hashlib
import struct
from pathlib import Path

from bundle_gemini_env import _image
from bundle_gemini_layouts import ARM64, LAYOUTS, X64, FarAdapter, LookupVeneer
from bundle_login import _arm64_load_address


def _arm_branch(source, target):
    delta = target - source
    if delta % 4 or not -(1 << 27) <= delta < (1 << 27):
        raise ValueError("Gemini executor branch outside ARM64 range")
    return struct.pack("<I", 0x14000000 | ((delta >> 2) & 0x3FFFFFF))


def _arm_far_branch(source, target):
    # Clobbers x16 (IP0), the AAPCS64 inter-procedure scratch register.
    return _arm64_load_address(source, target, 16) + struct.pack("<I", 0xD61F0200)


def _x64_jump(source, target):
    return b"\xe9" + struct.pack("<i", target - source - 5)


# Both adapters are leaf code: no stack changes, calls or allocations. Preserve
# the existing Go safe points. The first gcWriteBarrier1 becomes gcWriteBarrier3
# to register the old override pointer and both sides of the string assignment.
# The native second barrier still clears the completion override.
def _arm_edits(pad, lookup, execution, wrapper):
    code = bytearray(ARM64)
    load = lookup + 0x2C
    code[0x18:0x1C] = _arm_branch(pad + 0x18, load + 4)
    code[0x114:0x118] = _arm_branch(pad + 0x114, execution + 0x50)
    barrier = struct.unpack_from("<I", wrapper, 0x44)[0]
    return [
        (pad, code),
        (load, _arm_branch(load, pad)),
        (execution + 0x44, struct.pack("<I", barrier + 0x20 // 4)),
        (execution + 0x48, _arm_branch(execution + 0x48, pad + 0x1C)),
        (execution + 0x4C, _arm_branch(execution + 0x4C, pad + 0x38)),
    ]


def _arm_veneer_edits(pad, lookup, execution, wrapper):
    code = bytearray(ARM64)
    load = lookup + 0x2C
    resume_lookup = pad.pad + len(ARM64)
    code[0x18:0x1C] = _arm_branch(pad.pad + 0x18, resume_lookup)
    code[0x114:0x118] = _arm_branch(pad.pad + 0x114, execution + 0x50)
    code.extend(_arm_far_branch(resume_lookup, load + 4))
    veneer = _arm_far_branch(pad.veneer, pad.pad)
    barrier = struct.unpack_from("<I", wrapper, 0x44)[0]
    return [
        (pad.pad, bytes(code)),
        (pad.veneer, veneer),
        (load, _arm_branch(load, pad.veneer)),
        (execution + 0x44, struct.pack("<I", barrier + 0x20 // 4)),
        (execution + 0x48, _arm_branch(execution + 0x48, pad.pad + 0x1C)),
        (execution + 0x4C, _arm_branch(execution + 0x4C, pad.pad + 0x38)),
    ]


def _arm_far_edits(pad, lookup, execution, wrapper):
    # Keep ARM64 + literal pool at section+0; place two far-return veneers after it.
    code = bytearray(ARM64)
    section = pad.section
    resume_lookup = section + len(ARM64)
    resume_execution = resume_lookup + 12
    code[0x18:0x1C] = _arm_branch(section + 0x18, resume_lookup)
    code[0x114:0x118] = _arm_branch(section + 0x114, resume_execution)
    code.extend(_arm_far_branch(resume_lookup, lookup + 0x30))
    code.extend(_arm_far_branch(resume_execution, execution + 0x50))
    veneer = (
        _arm_far_branch(pad.veneer, section)
        + _arm_far_branch(pad.veneer + 12, section + 0x1C)
        + _arm_far_branch(pad.veneer + 24, section + 0x38)
    )
    barrier = struct.unpack_from("<I", wrapper, 0x44)[0]
    native_edits = [
        (lookup + 0x2C, _arm_branch(lookup + 0x2C, pad.veneer)),
        (execution + 0x44, struct.pack("<I", barrier + 0x20 // 4)),
        (execution + 0x48, _arm_branch(execution + 0x48, pad.veneer + 12)),
        (execution + 0x4C, _arm_branch(execution + 0x4C, pad.veneer + 24)),
    ]
    return bytes(code), veneer, native_edits


def _check_pe_arm64_veneer(image, veneer, size):
    if veneer % 4 or not image.has_file_backed_range(image.executable_sections, veneer, veneer + size):
        raise ValueError("Gemini executor veneer is outside file-backed executable sections")
    if image.read_rva(veneer, size) != bytes(size):
        raise ValueError("Gemini executor veneer padding is occupied")
    pdata_section = next((sec for sec in image.sections if sec[0] == ".pdata"), None)
    if pdata_section is None:
        raise ValueError("PE image is missing a .pdata section for veneer verification")
    _, pdata_va, pdata_vs, _, pdata_rs = pdata_section
    pdata = image.read_rva(pdata_va, min(pdata_vs, pdata_rs))
    if len(pdata) < 8 or len(pdata) % 8:
        raise ValueError("PE .pdata section is malformed")
    entries = sorted((struct.unpack_from("<II", pdata, pos) for pos in range(0, len(pdata), 8)), key=lambda item: item[0])
    prev = None
    nxt = None
    for begin, unwind in entries:
        if begin <= veneer:
            prev = (begin, unwind)
        elif begin > veneer:
            nxt = begin
            break
    if prev is None or nxt is None:
        raise ValueError("Gemini executor veneer is outside the .pdata function range")
    prev_begin, unwind = prev
    if unwind & 3:
        prev_len = ((unwind >> 2) & 0x7FF) * 4
    else:
        prev_len = (struct.unpack("<I", image.read_rva(unwind, 4))[0] & 0x3FFFF) * 4
    if prev_begin + prev_len > veneer or veneer + size > nxt:
        raise ValueError("Gemini executor veneer overlaps a .pdata function")


def _x64_edits(pad, lookup, execution, wrapper):
    code = bytearray(X64)
    load = lookup + 0x36
    code[0x12:0x17] = _x64_jump(pad + 0x12, load + 7)
    code[0x114:] = _x64_jump(pad + 0x114, execution + 0x44)
    barrier = struct.unpack_from("<i", wrapper, 0x33)[0]
    # Shift the no-barrier branch destination by two bytes to fit both jumps.
    # The adapter restores RCX from RDX in place of the displaced planner load.
    return [
        (pad, code),
        (load, _x64_jump(load, pad) + b"\x90\x90"),
        (execution + 0x2D, b"\x0e"),
        (execution + 0x33, struct.pack("<i", barrier + 0x40)),
        (execution + 0x37, _x64_jump(execution + 0x37, pad + 0x17)),
        (execution + 0x3C, _x64_jump(execution + 0x3C, pad + 0x36) + b"\x90" * 3),
    ]


def _verified_function(image, layout):
    start, size, digest = layout
    data = image.read_rva(start, size)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"unexpected Gemini executor function at {start:#x}")
    return data


def patch_gemini_executor(binary_path, platform, arch, version):
    layout = LAYOUTS.get((platform, arch, version))
    if not layout:
        raise ValueError(f"unsupported Gemini executor layout: {platform} {arch} {version}")
    pad, lookup, execution = layout
    with Path(binary_path).open("r+b") as stream:
        image = _image(stream, platform, arch)
        _verified_function(image, lookup)
        wrapper = _verified_function(image, execution)
        if isinstance(pad, FarAdapter):
            if platform != "win32":
                raise ValueError(f"far adapter is only supported on win32: {platform} {arch}")
            if arch == "arm64":
                if pad.veneer is None:
                    raise ValueError("win32 ARM64 far adapter requires a veneer")
                code, veneer, native_edits = _arm_far_edits(pad, lookup[0], execution[0], wrapper)
                _check_pe_arm64_veneer(image, pad.veneer, len(veneer))
                image.check_append_executable_section(len(code), expected_va=pad.section)
                image.append_executable_section(b".labexec", code, expected_va=pad.section)
                image.write_rva(pad.veneer, veneer)
                for rva, data in native_edits:
                    image.write_rva(rva, data)
                return
            if arch != "x64":
                raise ValueError(f"far adapter is unsupported for arch: {platform} {arch}")
            if pad.veneer is not None:
                raise ValueError("win32 x64 far adapter must not specify a veneer")
            edits = _x64_edits(pad.section, lookup[0], execution[0], wrapper)
            code = bytes(edits[0][1])
            image.check_append_executable_section(len(code), expected_va=pad.section)
            image.append_executable_section(b".labexec", code, expected_va=pad.section)
            for rva, data in edits[1:]:
                image.write_rva(rva, data)
            return
        if isinstance(pad, LookupVeneer):
            if arch != "arm64":
                raise ValueError(f"lookup veneer is only supported on arm64: {platform} {arch}")
            if pad.veneer % 4 or pad.pad % 4:
                raise ValueError("Gemini executor lookup veneer and padding must be 4-byte aligned")
            edits = _arm_veneer_edits(pad, lookup[0], execution[0], wrapper)
            code_size, veneer_size = len(edits[0][1]), len(edits[1][1])
            if image.read_rva(pad.pad, code_size) != bytes(code_size):
                raise ValueError("Gemini executor alignment padding is occupied")
            if image.read_rva(pad.veneer, veneer_size) != bytes(veneer_size):
                raise ValueError("Gemini executor veneer padding is occupied")
            for rva, data in edits:
                image.write_rva(rva, data)
            return
        build = _arm_edits if arch == "arm64" else _x64_edits
        edits = build(pad, lookup[0], execution[0], wrapper)
        size = len(edits[0][1])
        fill = b"\xcc" if (platform, arch) == ("win32", "x64") else b"\0"
        if platform == "win32" and not image.has_file_backed_range(image.executable_sections, pad, pad + size):
            raise ValueError("Gemini executor padding is outside file-backed executable sections")
        if image.read_rva(pad, size) != fill * size:
            raise ValueError("Gemini executor alignment padding is occupied")
        if platform == "win32":
            image.ensure_section_mapped(pad, size)
        for rva, data in edits:
            image.write_rva(rva, data)
