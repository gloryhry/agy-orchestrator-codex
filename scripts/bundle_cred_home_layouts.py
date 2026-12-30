"""Verified desktop language server layouts for clone credential-home isolation.

Patches the three os.UserHomeDir call instructions inside:
  - codeassistclient.DefaultKeyringMarkerPath
  - codeassistclient.DefaultUnifiedSessionFlagPath
  - codeassistclient.DefaultTokenFilePath
so clones read AGY_LAB_CRED_HOME from Go runtime.envs without mutating HOME.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class CredHomeLayout:
    """RVAs for the three os.UserHomeDir call sites, target function, runtime.envs, and code cave."""

    call_rvas: tuple[int, int, int]
    user_home_dir_rva: int
    envs_rva: int
    pad_rva: int | None
    empty_byte: int = 0x00


LAYOUTS = {
    ('darwin', 'arm64', '2.43.0'): CredHomeLayout(
        (0x1E81A50, 0x1EC783C, 0x1ED1808), 0x108960, 0xDC2C4F0, 0x9279600,
    ),
    ('darwin', 'arm64', '2.43.1'): CredHomeLayout(
        (0x1E81A50, 0x1EC783C, 0x1ED1808), 0x108960, 0xDC2C6F0, 0x9279600,
    ),
    ('linux', 'arm64', '2.43.0'): CredHomeLayout(
        (0x879E040, 0x87E3F0C, 0x87EDEE8), 0x6B68300, 0xD268AE0, 0x6A58B00,
    ),
    ('linux', 'arm64', '2.43.1'): CredHomeLayout(
        (0x879E040, 0x87E3F0C, 0x87EDEE8), 0x6B68300, 0xD268AE0, 0x6A58B00,
    ),
    ('linux', 'x64', '2.43.0'): CredHomeLayout(
        (0x8C30C6A, 0x8C86580, 0x8C91BF2), 0x6C29A80, 0xDD40E40, 0x6B09C00,
    ),
    ('linux', 'x64', '2.43.1'): CredHomeLayout(
        (0x8C30C6A, 0x8C86580, 0x8C91BF2), 0x6C29A80, 0xDD40E40, 0x6B09C00,
    ),
}
