"""Isolate the desktop language server's credential storage.

On both Apple Silicon and Windows x64, only 2.35.1 and 2.35.2 share a layout.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import plistlib
import re
import struct

IMAGE_BASE = 0x100000000
# The cave holds these in order; a layout writes them up to the last one it uses, so older
# layouts keep writing only the first three. Every replacement keeps the native length except
# the fallback directory, whose length operands go from seven to eight.
STORAGE_LITERALS = b"agy-lab-001\0.agy-lab\0agy-lab-001.plugins\0agy-lab-001.byok\0agy-lab-001-unified\0"
NATIVE_NAMES = {
    "account": b"antigravity",
    "fallback": b".gemini",
    "plugin": b"antigravity.plugins",
    "byok": b"antigravity.byok",
    "unified": b"antigravity-unified",
}
LITERAL_LENGTHS = {"account": 11, "fallback": 8, "plugin": 19, "byok": 16, "unified": 19}
NATIVE_DESCRIPTIONS = {
    "account": "native credential storage name",
    "fallback": "native credential fallback directory",
    "plugin": "native plugin storage name",
    "byok": "native Gemini API key storage name",
    "unified": "native unified session credential storage name",
}


@dataclass(frozen=True)
class MacLoad:
    offset: int
    expected_hex: str
    register: int
    literal: str
    length_register: int | None = None


@dataclass(frozen=True)
class MacPointer:
    """A static Go string header ({address, length}) in read-only data; dyld rebases the address."""
    offset: int
    literal: str


@dataclass(frozen=True)
class MacLayout:
    cave_offset: int
    native_account_offset: int
    native_fallback_offset: int
    native_plugin_offset: int
    loads: tuple[MacLoad, ...]
    native_byok_offset: int | None = None
    pointers: tuple[MacPointer, ...] = ()
    native_unified_offset: int | None = None


# These instruction sequences load storage names only. The adjacent length
# operands stay unchanged except for the seven-to-eight character fallback dir.
# Besides the keychain methods, every version loads the plugin name in the keychain probe and
# in three compiler-generated pointer-receiver wrappers; patching checks that none is left.
MACOS_2_35 = MacLayout(
    cave_offset=0x789D590,
    native_account_offset=0x3604BC2,
    native_fallback_offset=0x35A5945,
    native_plugin_offset=0x36AB852,
    loads=(
        MacLoad(0x27FA254, "437000d063082f91610180d2", 3, "account"),
        MacLoad(0x2416818, "638c00f063142591e40b40b2", 3, "fallback", 4),
        MacLoad(0x23EB530, "c58d00d0a5142591e60b40b2", 5, "fallback", 6),
        MacLoad(0x0DA81D4, "e342019063082f91640180d2", 3, "account"),
        MacLoad(0x0DA9288, "c34201f063082f91640180d2", 3, "account"),
        MacLoad(0x0DA76EC, "2248019042482191630280d2", 2, "plugin"),
        MacLoad(0x0DA7740, "2448019084482191650280d2", 4, "plugin"),
        MacLoad(0x0DA779C, "2248019042482191630280d2", 2, "plugin"),
        MacLoad(0x0DA7E24, "2148019021482191620280d2", 1, "plugin"),
        MacLoad(0x0DAA8A8, "024801b042482191630280d2", 2, "plugin"),
        MacLoad(0x0DAA918, "024801b042482191630280d2", 2, "plugin"),
        MacLoad(0x0DAA994, "044801b084482191650280d2", 4, "plugin"),
    ),
)

# The 2.36.0 cave is the zero padding after __eh_frame at the end of __TEXT;
# the 2.35 gap between __cstring and __const shrank to 32 bytes.
MACOS_2_36 = MacLayout(
    cave_offset=0x7AC3D40,
    native_account_offset=0x3562232,
    native_fallback_offset=0x3502B12,
    native_plugin_offset=0x360A380,
    loads=(
        MacLoad(0x296B184, "a35f00f063c80891610180d2", 3, "account"),
        MacLoad(0x25D5228, "637900b063482c91e40b40b2", 3, "fallback", 4),
        MacLoad(0x25A31C0, "e57a00f0a5482c91e60b40b2", 5, "fallback", 6),
        MacLoad(0x0EA51E4, "e33501b063c80891640180d2", 3, "account"),
        MacLoad(0x0EA6298, "e335019063c80891640180d2", 3, "account"),
        MacLoad(0x0EA46FC, "223b01d042000e91630280d2", 2, "plugin"),
        MacLoad(0x0EA4750, "243b01d084000e91650280d2", 4, "plugin"),
        MacLoad(0x0EA47AC, "223b01d042000e91630280d2", 2, "plugin"),
        MacLoad(0x0EA4E34, "213b01d021000e91620280d2", 1, "plugin"),
        MacLoad(0x0EA78B8, "023b01f042000e91630280d2", 2, "plugin"),
        MacLoad(0x0EA7928, "023b01f042000e91630280d2", 2, "plugin"),
        MacLoad(0x0EA79A4, "043b01f084000e91650280d2", 4, "plugin"),
    ),
)

# The storage names fit in page padding at the end of __TEXT, beyond __eh_frame.
MACOS_2_37 = MacLayout(
    cave_offset=0x7B3F000,
    native_account_offset=0x359805F,
    native_fallback_offset=0x353891E,
    native_plugin_offset=0x36402B9,
    loads=(
        MacLoad(0x298CD5C, "63600090637c0191610180d2", 3, "account"),
        MacLoad(0x25F29A8, "237a00d063782491e40b40b2", 3, "fallback", 4),
        MacLoad(0x25BFC40, "c57b00b0a5782491e60b40b2", 5, "fallback", 6),
        MacLoad(0xEA6694, "833701d0637c0191640180d2", 3, "account"),
        MacLoad(0xEA7748, "833701b0637c0191640180d2", 3, "account"),
        MacLoad(0xEA5BAC, "c23c01f042e40a91630280d2", 2, "plugin"),
        MacLoad(0xEA5C00, "c43c01f084e40a91650280d2", 4, "plugin"),
        MacLoad(0xEA5C5C, "c23c01f042e40a91630280d2", 2, "plugin"),
        MacLoad(0xEA62E4, "c13c01d021e40a91620280d2", 1, "plugin"),
        MacLoad(0xEA8D68, "c23c019042e40a91630280d2", 2, "plugin"),
        MacLoad(0xEA8DD8, "c23c019042e40a91630280d2", 2, "plugin"),
        MacLoad(0xEA8E54, "c43c019084e40a91650280d2", 4, "plugin"),
    ),
)

# 2.38.0 replaced the plugin keychain type with keychainStore values whose service names are
# static string headers, and added a Gemini API key (BYOK) store beside the plugin store.
MACOS_2_38 = MacLayout(
    cave_offset=0x7E8F000,
    native_account_offset=0x36E8F3A,
    native_fallback_offset=0x36893C6,
    native_plugin_offset=0x3791D1D,
    native_byok_offset=0x375B08C,
    loads=(
        MacLoad(0x2A879E4, "026300b042e83c91610180d2", 2, "account"),      # authclient.NewAuthClient
        MacLoad(0x26CF6E8, "c37d00d063180f91e40b40b2", 3, "fallback", 4),  # codeassistclient.NewFileTokenStorage
        MacLoad(0x269A6A0, "657f00f0a5180f91e60b40b2", 5, "fallback", 6),  # codeassistclient.DefaultKeyringMarkerPath
        MacLoad(0xEC2BC4, "234101d063e83c91640180d2", 3, "account"),       # authstore.pluginFallbackPath
        MacLoad(0xEC4168, "2341019063e83c91640180d2", 3, "account"),       # authstore.scopeFilePath
        MacLoad(0xEC30A4, "234101b063e83c91640180d2", 3, "account"),       # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xEC2814, "614601f021743491620280d2", 1, "plugin"),        # authstore.keychainAvailable
    ),
    pointers=(
        MacPointer(0x7E9FDF0, "plugin"),  # keychainStore of authstore.newUnscopedPluginAuthStore
        MacPointer(0x7E9FE00, "byok"),    # keychainStore of authstore.NewGeminiAPIKeyStore
    ),
)

MACOS_2_39 = MacLayout(
    cave_offset=0x80C9000,
    native_account_offset=0x37EE30F,
    native_fallback_offset=0x378E731,
    native_plugin_offset=0x3897C2A,
    native_byok_offset=0x3860A13,
    native_unified_offset=0x389834A,
    loads=(
        MacLoad(0x2B416A4, "606500b0003c0c91610180d2", 0, "account"),      # authclient.NewAuthClient (unified flag)
        MacLoad(0x2B41860, "606500b0003c0c91610180d2", 0, "account"),      # authclient.NewAuthClient (keyring marker)
        MacLoad(0x2B41890, "626500b0423c0c91630180d2", 2, "account"),      # authclient.NewAuthClient
        MacLoad(0x2B419A8, "a86a00f008290d91690280d2", 8, "unified"),      # authclient.NewAuthClient (unified)
        MacLoad(0x2673BD0, "c58800f0a5c41c91e60b40b2", 5, "fallback", 6),  # codeassistclient.DefaultKeyringMarkerPath
        MacLoad(0x26A83B8, "258700d0a5c41c91e60b40b2", 5, "fallback", 6),  # codeassistclient.DefaultUnifiedSessionFlagPath
        MacLoad(0x26AD624, "038700b063c41c91e40b40b2", 3, "fallback", 4),  # codeassistclient.DefaultTokenFilePath
        MacLoad(0xEEA014, "23480190633c0c91640180d2", 3, "account"),       # authstore.pluginFallbackPath
        MacLoad(0xEEA4F4, "23480190633c0c91640180d2", 3, "account"),       # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xEEB5B8, "034801f0633c0c91640180d2", 3, "account"),       # authstore.scopeFilePath
        MacLoad(0x1130ED8, "e33501d0633c0c91640180d2", 3, "account"),      # sandboxproxy.defaultNeedsAuthCachePath
        MacLoad(0xEE9C64, "614d01d021a83091620280d2", 1, "plugin"),        # authstore.keychainAvailable
    ),
    pointers=(
        MacPointer(0x80DC060, "plugin"),  # keychainStore of authstore.newUnscopedPluginAuthStore
        MacPointer(0x80DC070, "byok"),    # keychainStore of authstore.NewGeminiAPIKeyStore
    ),
)

MACOS_LAYOUTS = {
    "2.35.1": MACOS_2_35,
    "2.35.2": MACOS_2_35,
    "2.36.0": MACOS_2_36,
    "2.37.0": MACOS_2_37,
    "2.38.0": MACOS_2_38,
    "2.39.0": MACOS_2_39,
}


@dataclass(frozen=True)
class X64LeaPatch:
    rva: int
    expected_hex: str
    literal: str
    function: str


@dataclass(frozen=True)
class X64LengthPatch:
    rva: int
    expected_hex: str
    immediate_offset: int
    function: str


@dataclass(frozen=True)
class X64Pointer:
    """A static Go string header ({address, length}); each image type knows how it stores the address."""
    rva: int
    literal: str
    function: str


@dataclass(frozen=True)
class X64Layout:
    cave_rva: int
    account_rva: int
    fallback_rva: int
    plugin_rva: int
    original_account_rva: int
    original_fallback_rva: int
    original_plugin_rva: int
    loads: tuple[X64LeaPatch, ...]
    length_loads: tuple[X64LengthPatch, ...]
    byok_rva: int | None = None
    original_byok_rva: int | None = None
    pointers: tuple[X64Pointer, ...] = ()
    unified_rva: int | None = None
    original_unified_rva: int | None = None


# File offset 0x4dd3260 / RVA 0x4dd4a60 is inside a long zero-filled alignment
# region in .rdata in both supported Windows x64 language servers.
WINDOWS_X64_2_35 = X64Layout(
    cave_rva=0x4DD4A60,
    account_rva=0x4DD4A60,
    fallback_rva=0x4DD4A6C,
    plugin_rva=0x4DD4A75,
    original_account_rva=0x3DEA75E,
    original_fallback_rva=0x3D8B201,
    original_plugin_rva=0x3E92D39,
    loads=(
        X64LeaPatch(0x30508F7, "488d15609ed900", "account", "authclient.NewAuthClient"),
        X64LeaPatch(0x10533E6, "488d157173d902", "account", "authstore.pluginFallbackPath"),
        X64LeaPatch(0x1054611, "488d154661d902", "account", "authstore.scopeFilePath"),
        X64LeaPatch(0x2B1FF59, "488d15a1b22601", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
        X64LeaPatch(0x2B532A6, "488d15547f2301", "fallback", "codeassistclient.NewFileTokenStorage"),
        X64LeaPatch(0x1052753, "488d0ddf05e402", "plugin", "authstore.pluginKeychain.Get"),
        X64LeaPatch(0x10527B8, "488d357a05e402", "plugin", "authstore.pluginKeychain.Set"),
        X64LeaPatch(0x1052813, "488d0d1f05e402", "plugin", "authstore.pluginKeychain.Delete"),
        X64LeaPatch(0x1053039, "488d1df9fce302", "plugin", "authstore.keychainAvailable"),
        X64LeaPatch(0x1055CBE, "488d0d74d0e302", "plugin", "authstore.(*pluginKeychain).Delete"),
        X64LeaPatch(0x1055D1E, "488d0d14d0e302", "plugin", "authstore.(*pluginKeychain).Get"),
        X64LeaPatch(0x1055D89, "488d35a9cfe302", "plugin", "authstore.(*pluginKeychain).Set"),
    ),
    length_loads=(
        X64LengthPatch(
            0x2B1FF4D,
            "48c78424b000000007000000",
            8,
            "codeassistclient.DefaultKeyringMarkerPath",
        ),
        X64LengthPatch(
            0x2B5329D,
            "48c744245007000000",
            5,
            "codeassistclient.NewFileTokenStorage",
        ),
    ),
)

# The 2.36.0 storage names go in the zero slack between the section table
# (ends at file offset 0x3B0) and SizeOfHeaders (0x600), which the loader maps
# read-only at the image base; the long zero run in .rdata is a real zero-valued
# Go object (referenced by mldsa signing), not padding.
WINDOWS_X64_2_36 = X64Layout(
    cave_rva=0x400,
    account_rva=0x400,
    fallback_rva=0x40C,
    plugin_rva=0x415,
    original_account_rva=0x403DD64,
    original_fallback_rva=0x3FDE340,
    original_plugin_rva=0x40E7936,
    loads=(
        X64LeaPatch(0x3213057, "488d1506ade200", "account", "authclient.NewAuthClient"),
        X64LeaPatch(0x11C8646, "488d151757e702", "account", "authstore.pluginFallbackPath"),
        X64LeaPatch(0x11C9871, "488d15ec44e702", "account", "authstore.scopeFilePath"),
        X64LeaPatch(0x2D69E39, "488d1500452701", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
        X64LeaPatch(0x2DA5CC6, "488d1573862301", "fallback", "codeassistclient.NewFileTokenStorage"),
        X64LeaPatch(0x11C79B3, "488d0d7cfff102", "plugin", "authstore.pluginKeychain.Get"),
        X64LeaPatch(0x11C7A18, "488d3517fff102", "plugin", "authstore.pluginKeychain.Set"),
        X64LeaPatch(0x11C7A73, "488d0dbcfef102", "plugin", "authstore.pluginKeychain.Delete"),
        X64LeaPatch(0x11C8299, "488d1d96f6f102", "plugin", "authstore.keychainAvailable"),
        X64LeaPatch(0x11CAF1E, "488d0d11caf102", "plugin", "authstore.(*pluginKeychain).Delete"),
        X64LeaPatch(0x11CAF7E, "488d0db1c9f102", "plugin", "authstore.(*pluginKeychain).Get"),
        X64LeaPatch(0x11CAFE9, "488d3546c9f102", "plugin", "authstore.(*pluginKeychain).Set"),
    ),
    length_loads=(
        X64LengthPatch(
            0x2D69E2D,
            "48c78424b000000007000000",
            8,
            "codeassistclient.DefaultKeyringMarkerPath",
        ),
        X64LengthPatch(
            0x2DA5CBD,
            "48c744245007000000",
            5,
            "codeassistclient.NewFileTokenStorage",
        ),
    ),
)

WINDOWS_X64_LAYOUTS = {
    "2.35.1": WINDOWS_X64_2_35,
    "2.35.2": WINDOWS_X64_2_35,
    "2.36.0": WINDOWS_X64_2_36,
    "2.37.0": X64Layout(
        cave_rva=0x400,
        account_rva=0x400,
        fallback_rva=0x40C,
        plugin_rva=0x415,
        original_account_rva=0x407DD99,
        original_fallback_rva=0x401E34C,
        original_plugin_rva=0x4127AAA,
        loads=(
            X64LeaPatch(0x323BBF7, "488d159b21e400", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x11CC366, "488d152c1aeb02", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x11CD591, "488d150108eb02", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x2D8C2F9, "488d154c202901", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2DC9046, "488d15ff522501", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x11CB6D3, "488d0dd0c3f502", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x11CB738, "488d356bc3f502", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x11CB793, "488d0d10c3f502", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x11CBFB9, "488d1deabaf502", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x11CEC3E, "488d0d658ef502", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x11CEC9E, "488d0d058ef502", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x11CED09, "488d359a8df502", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(
                0x2D8C2ED,
                "48c78424b000000007000000",
                8,
                "codeassistclient.DefaultKeyringMarkerPath",
            ),
            X64LengthPatch(
                0x2DC903D,
                "48c744245007000000",
                5,
                "codeassistclient.NewFileTokenStorage",
            ),
        ),
    ),
    # 2.38.0: see MACOS_2_38; the PE header padding still holds the names.
    "2.38.0": X64Layout(
        cave_rva=0x400,
        account_rva=0x400,
        fallback_rva=0x40C,
        plugin_rva=0x415,
        byok_rva=0x429,
        original_account_rva=0x4218359,
        original_fallback_rva=0x41B849F,
        original_plugin_rva=0x42C2C9B,
        original_byok_rva=0x428B1B6,
        loads=(
            X64LeaPatch(0x336D4CB, "488d0d87aeea00", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x11F3EE6, "488d156c440203", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x11F5631, "488d15212d0203", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x11F43E6, "488d156c3f0203", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x2E95A79, "488d151f2a3201", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2ED5306, "488d1592312e01", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x11F3B39, "488d1d5bf10c03", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x2E95A6D, "48c78424b000000007000000", 8, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2ED52FD, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
        pointers=(
            X64Pointer(0x4C4D180, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x4C4D190, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.39.0": X64Layout(
        cave_rva=0x400,
        account_rva=0x400,
        fallback_rva=0x40C,
        plugin_rva=0x415,
        byok_rva=0x429,
        unified_rva=0x43A,
        original_account_rva=0x4356377,
        original_fallback_rva=0x42F64AA,
        original_plugin_rva=0x44017FD,
        original_byok_rva=0x43C97B0,
        original_unified_rva=0x4401FEE,
        loads=(
            X64LeaPatch(0x3450419, "488d05575ff000", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x34506A5, "488d05cb5cf000", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x34506E9, "488d0d875cf000", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x3450880, "488d156717fb00", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0x1225006, "488d156a131303", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x1225506, "488d156a0e1303", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x1226751, "488d151ffc1203", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x14B2951, "488d151f3aea02", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x2E641D9, "488d15ca224901", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2EA3164, "488d153f334501", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x2EA8FA6, "488d15fdd44401", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0x1224C59, "488d1d9dcb1d03", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x2E641CD, "48c78424b000000007000000", 8, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2EA3158, "48c784248000000007000000", 8, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x2EA8F9D, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x4DA6D90, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x4DA6DA0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}


class PE64Image:
    def __init__(self, stream):
        self.stream = stream
        stream.seek(0)
        if stream.read(2) != b"MZ":
            raise ValueError("expected a PE32+ x86-64 language server")
        stream.seek(0x3C)
        self.pe_offset = struct.unpack("<I", stream.read(4))[0]
        stream.seek(self.pe_offset)
        if stream.read(4) != b"PE\0\0":
            raise ValueError("expected a PE32+ x86-64 language server")
        header = stream.read(20)
        machine, section_count, _, _, _, optional_size, _ = struct.unpack("<HHIIIHH", header)
        self.optional_offset = self.pe_offset + 24
        stream.seek(self.optional_offset)
        optional = stream.read(optional_size)
        if len(optional) != optional_size or optional_size < 112:
            raise ValueError("truncated PE32+ optional header")
        magic = struct.unpack_from("<H", optional)[0]
        if machine != 0x8664 or magic != 0x20B:
            raise ValueError("expected a PE32+ x86-64 language server")
        self.section_count = section_count
        self.section_table_offset = self.optional_offset + optional_size
        self.checksum_offset = self.optional_offset + 64
        self.size_of_headers = struct.unpack_from("<I", optional, 60)[0]
        self.image_base = struct.unpack_from("<Q", optional, 24)[0]
        directory_count = struct.unpack_from("<I", optional, 108)[0]
        self.certificate_directory_offset = None
        if optional_size >= 152 and directory_count > 4:
            self.certificate_directory_offset = self.optional_offset + 112 + 4 * 8
        self.sections = []
        self.executable_sections = []
        stream.seek(self.section_table_offset)
        for _ in range(section_count):
            raw = stream.read(40)
            if len(raw) != 40:
                raise ValueError("truncated PE section table")
            name = raw[:8].rstrip(b"\0").decode("ascii", "replace")
            virtual_size, virtual_address, raw_size, raw_offset = struct.unpack_from("<IIII", raw, 8)
            self.sections.append((name, virtual_address, virtual_size, raw_offset, raw_size))
            if struct.unpack_from("<I", raw, 36)[0] & 0x20000000:  # IMAGE_SCN_MEM_EXECUTE
                self.executable_sections.append(self.sections[-1])

    def rva_to_offset(self, rva):
        if rva < self.size_of_headers:
            return rva
        for _, virtual_address, virtual_size, raw_offset, raw_size in self.sections:
            span = max(virtual_size, raw_size)
            if virtual_address <= rva < virtual_address + span:
                delta = rva - virtual_address
                if delta >= raw_size:
                    raise ValueError(f"RVA {rva:#x} is outside the file-backed part of its section")
                return raw_offset + delta
        raise ValueError(f"RVA {rva:#x} is not mapped by the PE section table")

    def read_rva(self, rva, size):
        self.stream.seek(self.rva_to_offset(rva))
        return self.stream.read(size)

    def write_rva(self, rva, data):
        self.stream.seek(self.rva_to_offset(rva))
        self.stream.write(data)

    # Pointers hold absolute addresses; the base relocation table moves them with the image.
    def read_address(self, rva):
        return struct.unpack("<Q", self.read_rva(rva, 8))[0] - self.image_base

    def write_address(self, rva, target_rva):
        self.write_rva(rva, struct.pack("<Q", self.image_base + target_rva))

    def code_regions(self):
        """(RVA, bytes) of each executable section's file-backed part."""
        for _, virtual_address, virtual_size, raw_offset, raw_size in self.executable_sections:
            self.stream.seek(raw_offset)
            yield virtual_address, self.stream.read(min(virtual_size, raw_size))

    def address_slots(self, target_rva):
        """RVAs of the aligned pointers in any section that hold `target_rva`."""
        key = re.compile(re.escape(struct.pack("<Q", self.image_base + target_rva)))
        slots = []
        for _, virtual_address, virtual_size, raw_offset, raw_size in self.sections:
            self.stream.seek(raw_offset)
            data = self.stream.read(min(virtual_size, raw_size))
            slots += [virtual_address + match.start() for match in key.finditer(data)
                      if (virtual_address + match.start()) % 8 == 0]
        return slots


def _load_address(instruction_offset, target_offset, register):
    instruction_page = (IMAGE_BASE + instruction_offset) >> 12
    target_address = IMAGE_BASE + target_offset
    page_delta = (target_address >> 12) - instruction_page
    if not -(1 << 20) <= page_delta < (1 << 20):
        raise ValueError("credential storage literal is outside ADRP range")
    immediate = page_delta & 0x1FFFFF
    adrp = 0x90000000 | ((immediate & 3) << 29) | ((immediate >> 2) << 5) | register
    add = 0x91000000 | ((target_address & 0xFFF) << 10) | (register << 5) | register
    return struct.pack("<II", adrp, add)


def literal_block(literals, used):
    """The cave bytes up to the last literal in `used`, and each literal's offset in them."""
    parts = literals.split(b"\0")
    names = list(LITERAL_LENGTHS)[:len(parts) - 1]
    if parts[-1] or [len(part) for part in parts[:-1]] != [LITERAL_LENGTHS[name] for name in names]:
        raise ValueError("credential storage literals must keep the native name lengths")
    if not used <= set(names):
        raise ValueError("credential storage literals lack " + ", ".join(sorted(used - set(names))))
    count = max([3, *(names.index(name) + 1 for name in used)])
    offsets, position = {}, 0
    for name, part in zip(names[:count], parts):
        offsets[name] = position
        position += len(part) + 1
    return literals[:position], offsets


def _macos_native_offsets(layout):
    offsets = {
        "account": layout.native_account_offset,
        "fallback": layout.native_fallback_offset,
        "plugin": layout.native_plugin_offset,
    }
    if layout.native_byok_offset is not None:
        offsets["byok"] = layout.native_byok_offset
    if layout.native_unified_offset is not None:
        offsets["unified"] = layout.native_unified_offset
    return offsets


def _patch_macos(binary):
    contents = binary.parent.parent.parent
    with (contents / "Info.plist").open("rb") as stream:
        version = plistlib.load(stream).get("CFBundleShortVersionString")
    if version not in MACOS_LAYOUTS:
        raise ValueError(f"unsupported language server version: {version!r}")
    layout = MACOS_LAYOUTS[version]
    with binary.open("r+b") as stream:
        patch_macos_layout(stream, layout)


def _adrp_add_target(offset, adrp, add):
    pages = (((adrp >> 5) & 0x7FFFF) << 2) | ((adrp >> 29) & 3)
    if pages & (1 << 20):
        pages -= 1 << 21
    return (offset & ~0xFFF) + (pages << 12) + ((add >> 10) & 0xFFF)


def _macos_loads_of(data, target):
    """File offsets of the ADRP+ADD pairs that load the address at file offset `target`."""
    adds = {0x91000000 | (target & 0xFFF) << 10 | register << 5 | register for register in range(31)}
    pattern = re.compile(b"|".join(re.escape(struct.pack("<I", add)) for add in adds))
    found = []
    position = 0
    while match := pattern.search(data, position):
        position = match.start() + 1
        offset = match.start() - 4
        if offset < 0 or offset % 4:
            continue
        adrp, add = struct.unpack_from("<II", data, offset)
        if adrp & 0x9F00001F == 0x90000000 | add & 0x1F and _adrp_add_target(offset, adrp, add) == target:
            found.append(offset)
    return found


def _pointers_to(data, address):
    pattern = re.compile(re.escape(struct.pack("<Q", address)))
    return [match.start() for match in pattern.finditer(data) if match.start() % 8 == 0]


def patch_macos_layout(stream, layout, literals=STORAGE_LITERALS):
    """Redirect an ARM64 Go binary's credential storage names to `literals` in the cave.

    `literals` keeps the names in the order and lengths of STORAGE_LITERALS so the length
    operands match; the names a layout uses must all be present.
    """
    natives = _macos_native_offsets(layout)
    used = {load.literal for load in layout.loads} | {pointer.literal for pointer in layout.pointers}
    if not used <= set(natives) or any(pointer.literal == "fallback" for pointer in layout.pointers):
        raise ValueError("internal credential storage layout names an unsupported literal")
    block, positions = literal_block(literals, used)
    stream.seek(0)
    header = stream.read(8)
    if header != bytes.fromhex("cffaedfe0c000001"):
        raise ValueError("expected an ARM64 Mach-O language server")
    stream.seek(layout.cave_offset - 1)
    if stream.read(len(block) + 8) != bytes(len(block) + 8):
        raise ValueError("credential storage literal region is not empty")
    for name, offset in natives.items():
        stream.seek(offset)
        if stream.read(len(NATIVE_NAMES[name])) != NATIVE_NAMES[name]:
            raise ValueError(f"unexpected {NATIVE_DESCRIPTIONS[name]}")
    for load in layout.loads:
        stream.seek(load.offset)
        if stream.read(12) != bytes.fromhex(load.expected_hex):
            raise ValueError(f"unsupported credential storage code at {load.offset:#x}")
    for pointer in layout.pointers:
        stream.seek(pointer.offset)
        expected = (IMAGE_BASE + natives[pointer.literal], len(NATIVE_NAMES[pointer.literal]))
        if struct.unpack("<QQ", stream.read(16)) != expected:
            raise ValueError(f"unsupported credential storage name header at {pointer.offset:#x}")
    stream.seek(0)
    data = stream.read()
    # These names are used only for storage, so every reference must be listed.
    for name in ("plugin", "byok", "unified"):
        if name not in natives:
            continue
        listed = {load.offset for load in layout.loads if load.literal == name}
        listed |= {pointer.offset for pointer in layout.pointers if pointer.literal == name}
        found = set(_macos_loads_of(data, natives[name])) | set(_pointers_to(data, IMAGE_BASE + natives[name]))
        if found - listed:
            raise ValueError(f"{name} storage name is also used at " + ", ".join(map(hex, sorted(found - listed))))

    stream.seek(layout.cave_offset)
    stream.write(block)
    targets = {name: layout.cave_offset + position for name, position in positions.items()}
    for load in layout.loads:
        stream.seek(load.offset)
        stream.write(_load_address(load.offset, targets[load.literal], load.register))
        if load.length_register is not None:
            stream.write(struct.pack("<I", 0xD2800100 | load.length_register))
    for pointer in layout.pointers:
        stream.seek(pointer.offset)
        stream.write(struct.pack("<Q", IMAGE_BASE + targets[pointer.literal]))


def _x64_targets(layout):
    targets = {
        "account": layout.account_rva,
        "fallback": layout.fallback_rva,
        "plugin": layout.plugin_rva,
    }
    if layout.byok_rva is not None:
        targets["byok"] = layout.byok_rva
    if layout.unified_rva is not None:
        targets["unified"] = layout.unified_rva
    return targets


def _x64_originals(layout):
    originals = {
        "account": layout.original_account_rva,
        "fallback": layout.original_fallback_rva,
        "plugin": layout.original_plugin_rva,
    }
    if layout.original_byok_rva is not None:
        originals["byok"] = layout.original_byok_rva
    if layout.original_unified_rva is not None:
        originals["unified"] = layout.original_unified_rva
    return originals


_X64_RIP_LEA = re.compile(rb"[\x48-\x4f]\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]")


def _x64_loads_of(image, targets):
    """RVA -> target of each 64-bit RIP-relative LEA in the image's code that loads one of `targets`."""
    found = {}
    for base, code in image.code_regions():
        for match in _X64_RIP_LEA.finditer(code, 0, max(len(code) - 4, 0)):
            rva = base + match.start()
            target = rva + 7 + struct.unpack_from("<i", code, match.start() + 3)[0]
            if target in targets:
                found[rva] = target
    return found


def _check_x64_references(image, layout, originals):
    """Every load or pointer of a storage-only name must be listed, as on macOS."""
    storage_only = {name: originals[name] for name in ("plugin", "byok", "unified") if name in originals}
    loads = _x64_loads_of(image, set(storage_only.values()))
    for name, rva in storage_only.items():
        listed = {patch.rva for patch in layout.loads if patch.literal == name}
        listed |= {pointer.rva for pointer in layout.pointers if pointer.literal == name}
        found = {load for load, target in loads.items() if target == rva} | set(image.address_slots(rva))
        if found - listed:
            raise ValueError(f"{name} storage name is also used at " + ", ".join(map(hex, sorted(found - listed))))


def patch_x64_layout(image, layout, empty_byte=0, literals=STORAGE_LITERALS):
    """Redirect an x86-64 Go binary's credential storage names to `literals` in the cave.

    `image` maps RVAs to the file, reads and writes the address a static string header holds
    (each executable format stores it differently), and finds code and pointers that refer to
    an address, so that no reference to a storage-only name is left unpatched.
    """
    targets, originals = _x64_targets(layout), _x64_originals(layout)
    used = {patch.literal for patch in layout.loads} | {pointer.literal for pointer in layout.pointers}
    if not used <= set(targets) or set(targets) != set(originals) or any(
        pointer.literal == "fallback" for pointer in layout.pointers
    ):
        raise ValueError("internal credential storage layout names an unsupported literal")
    block, positions = literal_block(literals, used)
    if any(targets[name] != layout.cave_rva + positions[name] for name in used):
        raise ValueError("internal credential storage layout does not match the literal order")
    if image.read_rva(layout.cave_rva - 1, len(block) + 8) != bytes([empty_byte]) * (len(block) + 8):
        raise ValueError("credential storage literal region is not empty")
    for name, rva in originals.items():
        if image.read_rva(rva, len(NATIVE_NAMES[name])) != NATIVE_NAMES[name]:
            raise ValueError(f"unexpected {NATIVE_DESCRIPTIONS[name]}")
    for patch in layout.loads:
        expected = bytes.fromhex(patch.expected_hex)
        if len(expected) != 7:
            raise ValueError("internal Windows LEA patch template must be seven bytes")
        if image.read_rva(patch.rva, 7) != expected:
            raise ValueError(f"unsupported credential storage code at {patch.rva:#x} in {patch.function}")
        old_target = patch.rva + 7 + struct.unpack_from("<i", expected, 3)[0]
        if old_target != originals[patch.literal]:
            raise ValueError(f"internal Windows LEA patch template has the wrong target at {patch.rva:#x}")
    for patch in layout.length_loads:
        expected = bytes.fromhex(patch.expected_hex)
        if image.read_rva(patch.rva, len(expected)) != expected:
            raise ValueError(f"unsupported credential storage length code at {patch.rva:#x} in {patch.function}")
        if expected[patch.immediate_offset:patch.immediate_offset + 4] != struct.pack("<I", 7):
            raise ValueError("internal Windows length patch template does not contain length seven")
    for pointer in layout.pointers:
        length = struct.unpack("<Q", image.read_rva(pointer.rva + 8, 8))[0]
        if image.read_address(pointer.rva) != originals[pointer.literal] or length != len(NATIVE_NAMES[pointer.literal]):
            raise ValueError(f"unsupported credential storage name header at {pointer.rva:#x} in {pointer.function}")
    _check_x64_references(image, layout, originals)

    image.write_rva(layout.cave_rva, block)
    for patch in layout.loads:
        target = targets[patch.literal]
        displacement = target - (patch.rva + 7)
        if not -(1 << 31) <= displacement < (1 << 31):
            raise ValueError(f"credential storage literal is outside RIP-relative range at {patch.rva:#x}")
        image.write_rva(patch.rva + 3, struct.pack("<i", displacement))
    for patch in layout.length_loads:
        image.write_rva(patch.rva + patch.immediate_offset, struct.pack("<I", 8))
    for pointer in layout.pointers:
        image.write_address(pointer.rva, targets[pointer.literal])


def _patch_windows_x64(binary, version, layout=None):
    if version not in WINDOWS_X64_LAYOUTS:
        raise ValueError(f"unsupported language server version: {version!r}")
    if layout is None:
        layout = WINDOWS_X64_LAYOUTS[version]
    with binary.open("r+b") as stream:
        patch_x64_layout(PE64Image(stream), layout)


def patch_login(binary_path, platform=None, arch=None, version=None):
    """Patch a copied desktop binary, refusing unknown versions and layouts."""
    binary = Path(binary_path).resolve()
    dist = (Path(__file__).resolve().parent.parent / "dist").resolve()
    if not binary.is_relative_to(dist) or binary.name not in {"language_server", "language_server.exe"}:
        raise ValueError("credential isolation only applies to a dist/ copy")
    if platform is None:
        platform = "macos" if binary.name == "language_server" else "windows"
    if arch is None:
        arch = "arm64" if platform == "macos" else "x64"
    if (platform, arch) == ("linux", "x64"):
        from bundle_linux import patch_login_linux
        patch_login_linux(binary, version)
        return
    if (platform, arch) == ("macos", "arm64"):
        _patch_macos(binary)
        return
    if (platform, arch) != ("windows", "x64"):
        raise ValueError(f"unsupported credential isolation target: {(platform, arch)!r}")
    _patch_windows_x64(binary, version)


def strip_pe_signature(binary_path):
    """Remove a trailing Authenticode certificate and the stale PE checksum."""
    binary = Path(binary_path).resolve()
    dist = (Path(__file__).resolve().parent.parent / "dist").resolve()
    desktop_copy = binary.is_relative_to(dist) and binary.name == "language_server.exe"
    staged_cli = binary.name == "agy.exe" and binary.parent.name.startswith(".agy-cli-install-")
    if not desktop_copy and not staged_cli:
        raise ValueError("PE signature cleanup only applies to a staged CLI or dist/ language_server.exe copy")
    with binary.open("r+b") as stream:
        pe = PE64Image(stream)
        if pe.certificate_directory_offset is None:
            return
        stream.seek(0, 2)
        file_size = stream.tell()
        stream.seek(pe.certificate_directory_offset)
        certificate_offset, certificate_size = struct.unpack("<II", stream.read(8))
        if certificate_size == 0:
            return
        if certificate_offset + certificate_size != file_size or certificate_offset >= file_size:
            raise ValueError("PE certificate table does not describe a trailing signature block")
        stream.seek(pe.certificate_directory_offset)
        stream.write(bytes(8))
        stream.truncate(certificate_offset)
        stream.seek(pe.checksum_offset)
        stream.write(bytes(4))
