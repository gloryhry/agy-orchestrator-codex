"""Verified desktop language server layouts for configurable Orchestrator review cadence."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ReviewCadenceLayout:
    """RVAs for planexecute.NewReviewHook.func1 mod-30 check, runtime.envs, and code cave.

    On win32 (pad_rva is None), a dedicated .labrev executable section is appended.
    """
    mod30_rva: int
    envs_rva: int
    pad_rva: int | None
    empty_byte: int = 0x00


LAYOUTS = {
    ('darwin', 'arm64', '2.41.1'): ReviewCadenceLayout(0x2832780, 0xCD62F40, 0x8883200),
    ('darwin', 'arm64', '2.41.2'): ReviewCadenceLayout(0x28321D0, 0xCD62F40, 0x8883400),
    ('darwin', 'arm64', '2.42.0'): ReviewCadenceLayout(0x29417F0, 0xD873A70, 0x8F98F00),
    ('darwin', 'arm64', '2.43.0'): ReviewCadenceLayout(0x29EC3C0, 0xDC2C4F0, 0x9279500),
    ('darwin', 'arm64', '2.43.1'): ReviewCadenceLayout(0x29EC3C0, 0xDC2C6F0, 0x9279500),
    ('darwin', 'x64', '2.41.1'): ReviewCadenceLayout(0x2E36485, 0xD69BC10, 0x920E940),
    ('darwin', 'x64', '2.41.2'): ReviewCadenceLayout(0x2E35F05, 0xD69AB90, 0x920DB80),
    ('darwin', 'x64', '2.42.0'): ReviewCadenceLayout(0x2F75E45, 0xE1FE4E0, 0x997AF00),
    ('darwin', 'x64', '2.43.0'): ReviewCadenceLayout(0x3043FA5, 0xE609160, 0x9CA9C40),
    ('darwin', 'x64', '2.43.1'): ReviewCadenceLayout(0x3043FA5, 0xE6092E0, 0x9CA9C40),
    ('linux', 'arm64', '2.41.1'): ReviewCadenceLayout(0x8CCEB10, 0xC6576F0, 0x647BD00),
    ('linux', 'arm64', '2.41.2'): ReviewCadenceLayout(0x8CCD560, 0xC656570, 0x647AD00),
    ('linux', 'arm64', '2.42.0'): ReviewCadenceLayout(0x91EEFA0, 0xCED5E60, 0x688DE00),
    ('linux', 'arm64', '2.43.0'): ReviewCadenceLayout(0x9464500, 0xD268AE0, 0x6A58A00),
    ('linux', 'arm64', '2.43.1'): ReviewCadenceLayout(0x9464500, 0xD268AE0, 0x6A58A00),
    ('linux', 'x64', '2.41.1'): ReviewCadenceLayout(0x93C5AE5, 0xD0879C0, 0x6528C00),
    ('linux', 'x64', '2.41.2'): ReviewCadenceLayout(0x93C5565, 0xD086840, 0x6528C00),
    ('linux', 'x64', '2.42.0'): ReviewCadenceLayout(0x99151C5, 0xD95ECC0, 0xADDA900, 0xCC),
    ('linux', 'x64', '2.43.0'): ReviewCadenceLayout(0x9BB2BE5, 0xDD40E40, 0x6B09B00),
    ('linux', 'x64', '2.43.1'): ReviewCadenceLayout(0x9BB2BE5, 0xDD40E40, 0x6B09B00),
    ('win32', 'arm64', '2.41.1'): ReviewCadenceLayout(0x2B222A0, 0xD379670, None),
    ('win32', 'arm64', '2.41.2'): ReviewCadenceLayout(0x2B21CF0, 0xD377630, None),
    ('win32', 'arm64', '2.42.0'): ReviewCadenceLayout(0x2C3CA30, 0xDEB44F0, None),
    ('win32', 'arm64', '2.43.0'): ReviewCadenceLayout(0x2CEDAD0, 0xD1B88B0, None),
    ('win32', 'arm64', '2.43.1'): ReviewCadenceLayout(0x2CEDAD0, 0xD1B8A70, None),
    ('win32', 'x64', '2.41.1'): ReviewCadenceLayout(0x30EE685, 0xDE019E0, None),
    ('win32', 'x64', '2.41.2'): ReviewCadenceLayout(0x30EE105, 0xDE009A0, None),
    ('win32', 'x64', '2.42.0'): ReviewCadenceLayout(0x3238D25, 0xE9926B0, None),
    ('win32', 'x64', '2.43.0'): ReviewCadenceLayout(0x330D8A5, 0xDBD5140, None),
    ('win32', 'x64', '2.43.1'): ReviewCadenceLayout(0x330D8A5, 0xDBD5340, None),
}
