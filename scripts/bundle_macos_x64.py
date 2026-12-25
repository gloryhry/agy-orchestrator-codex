"""Patch the macOS x64 language server."""

import struct
from pathlib import Path

from bundle_base import PROJECT_ROOT
from bundle_binary import MachOX64Image
from bundle_context import (
    WINDOWS_CAP_ORIGINAL,
    WINDOWS_CAP_SEQUENCE,
    WINDOWS_TARGET_FUNCTION,
    X64ContextCapPatch,
    patch_x64_cap,
)
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer, patch_x64_layout


# The cave is zero padding between __eh_frame and the end of __TEXT.
MACOS_X64_LAYOUTS = {
    "2.36.0": X64Layout(
        cave_rva=0x9DDEE00, account_rva=0x9DDEE00, fallback_rva=0x9DDEE0C, plugin_rva=0x9DDEE15,
        original_account_rva=0x3CC4A59, original_fallback_rva=0x3C650CC, original_plugin_rva=0x3D6D704,
        loads=(
            X64LeaPatch(0x2F33877, "488d15db11d900", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x0F9D126, "488d152c79d202", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x0F9E351, "488d150167d202", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x2ADA000, "488d15c5b01801", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2B15EA6, "488d151ff21401", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x0F9C493, "488d0d6a12dd02", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x0F9C4F8, "488d350512dd02", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x0F9C553, "488d0daa11dd02", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x0F9CD79, "488d1d8409dd02", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x0F9FA3E, "488d0dbfdcdc02", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x0F9FA9E, "488d0d5fdcdc02", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x0F9FB09, "488d35f4dbdc02", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(0x2AD9FF7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2B15E9D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
    ),
    "2.37.0": X64Layout(
        cave_rva=0x9E73EF0, account_rva=0x9E73EF0, fallback_rva=0x9E73EFC, plugin_rva=0x9E73F05,
        original_account_rva=0x3D00E46, original_fallback_rva=0x3CA1498, original_plugin_rva=0x3DA9C0D,
        loads=(
            X64LeaPatch(0x2F58677, "488d15c887da00", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x0F9E766, "488d15d926d602", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x0F9F991, "488d15ae14d602", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x2AF9E20, "488d1571761a01", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2B36B86, "488d150ba91601", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x0F9DAD3, "488d0d33c1e002", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x0F9DB38, "488d35cec0e002", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x0F9DB93, "488d0d73c0e002", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x0F9E3B9, "488d1d4db8e002", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x0FA107E, "488d0d888be002", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x0FA10DE, "488d0d288be002", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x0FA1149, "488d35bd8ae002", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(0x2AF9E17, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2B36B7D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
    ),
    "2.38.0": X64Layout(
        cave_rva=0xA27EE00, account_rva=0xA27EE00, fallback_rva=0xA27EE0C, plugin_rva=0xA27EE15, byok_rva=0xA27EE29,
        original_account_rva=0x3E89EFC, original_fallback_rva=0x3E2A100, original_plugin_rva=0x3F338CA,
        original_byok_rva=0x3EFC598,
        loads=(
            X64LeaPatch(0x307CB8B, "488d0d6ad3e000", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x0FBB9C6, "488d152fe5ec02", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x0FBD111, "488d15e4cdec02", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x0FBBEC6, "488d152fe0ec02", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x2BF8FC0, "488d1539112301", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2C38866, "488d1593181f01", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x0FBB619, "488d1daa82f702", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x2BF8FB7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2C3885D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
        # Static service name headers in __TEXT,__rodata.
        pointers=(
            X64Pointer(0x48B7620, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x48B7630, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.39.0": X64Layout(
        cave_rva=0xA54E900,
        account_rva=0xA54E900,
        fallback_rva=0xA54E90C,
        plugin_rva=0xA54E915,
        byok_rva=0xA54E929,
        unified_rva=0xA54E93A,
        original_account_rva=0x3FBED8B,
        original_fallback_rva=0x3F5EF4B,
        original_plugin_rva=0x40692A3,
        original_byok_rva=0x40319E9,
        original_unified_rva=0x40699E9,
        loads=(
            X64LeaPatch(0x31584F9, "488d058b68e600", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x3158785, "488d05ff65e600", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x31587C9, "488d0dbb65e600", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x3158960, "488d158210f100", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xFE67C6, "488d15be85fd02", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xFE6CC6, "488d15be80fd02", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xFE7F11, "488d15736efd02", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x1273B91, "488d15f3b1d402", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x2BBFE60, "488d15e4f03901", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2BFEDCA, "488d157a013601", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x2C04C06, "488d153ea33501", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xFE6419, "488d1d832e0803", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x2BBFE57, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2BFEDC1, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x2C04BFD, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x4A08090, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x4A080A0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.40.0": X64Layout(
        cave_rva=0x8DC1300, account_rva=0x8DC1300, fallback_rva=0x8DC130C,
        plugin_rva=0x8DC1315, byok_rva=0x8DC1329, unified_rva=0x8DC133A,
        original_account_rva=0x42BC73A, original_fallback_rva=0x425C191,
        original_plugin_rva=0x4368B71, original_byok_rva=0x43307B6, original_unified_rva=0x4367EC0,
        loads=(
            X64LeaPatch(0x213C5CC, "488d0567011802", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x213C5F6, "488d053d011802", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x213C63A, "488d0df9001802", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x213C7D8, "488d15e1b62202", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xE0A306, "488d152d244b03", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE0A806, "488d152d1f4b03", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE0BED1, "488d1562084b03", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x10D1731, "488d1502b01e03", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x20B0EE1, "488d15a9b21a02", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x20F976B, "488d151f2a1602", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x21010A7, "488d15e3b01502", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xE09F59, "488d1d11ec5503", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x20B0ED8, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x20F9762, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x210109E, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x8DD1D30, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x8DD1D40, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.41.1": X64Layout(
        cave_rva=0x920EF00, account_rva=0x920EF00, fallback_rva=0x920EF0C,
        plugin_rva=0x920EF15, byok_rva=0x920EF29, unified_rva=0x920EF3A,
        original_account_rva=0x44FB219, original_fallback_rva=0x449A819,
        original_plugin_rva=0x45A879E, original_byok_rva=0x456FB20, original_unified_rva=0x45A7A55,
        loads=(
            X64LeaPatch(0x21CEE2C, "488d05e6c33202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CEE56, "488d05bcc33202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CEE9A, "488d0d78c33202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CF038, "488d15168a3d02", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xE4A7E6, "488d152c0a6b03", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE4ACE6, "488d152c056b03", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE4C3B1, "488d1561ee6a03", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x111EE51, "488d15c1c33d03", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x2137DC1, "488d15512a3602", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x21847AB, "488d1567603102", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x218E6C7, "488d154bc13002", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xE4A439, "488d1d5ee37503", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x2137DB8, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x21847A2, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x218E6BE, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x921F030, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x921F040, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.41.2": X64Layout(
        cave_rva=0x920DF00, account_rva=0x920DF00, fallback_rva=0x920DF0C,
        plugin_rva=0x920DF15, byok_rva=0x920DF29, unified_rva=0x920DF3A,
        original_account_rva=0x44FABD9, original_fallback_rva=0x449A1D9,
        original_plugin_rva=0x45A815E, original_byok_rva=0x456F4E0, original_unified_rva=0x45A7415,
        loads=(
            X64LeaPatch(0x21CE8AC, "488d0526c33202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CE8D6, "488d05fcc23202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CE91A, "488d0db8c23202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CEAB8, "488d1556893d02", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xE4A7E6, "488d15ec036b03", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE4ACE6, "488d15ecfe6a03", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE4C3B1, "488d1521e86a03", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x111EE51, "488d1581bd3d03", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x21378C1, "488d1511293602", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x21842AB, "488d15275f3102", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x218E1C7, "488d150bc03002", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xE4A439, "488d1d1edd7503", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x21378B8, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x21842A2, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x218E1BE, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x921E030, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x921E040, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.42.0": X64Layout(
        cave_rva=0x997AC00, account_rva=0x997AC00, fallback_rva=0x997AC0C,
        plugin_rva=0x997AC15, byok_rva=0x997AC29, unified_rva=0x997AC3A,
        original_account_rva=0x48F221B, original_fallback_rva=0x48911FB,
        original_plugin_rva=0x49A111F, original_byok_rva=0x4967AAA, original_unified_rva=0x49A0305,
        loads=(
            X64LeaPatch(0x2296571, "488d05a3bc6502", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x229659B, "488d0579bc6502", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x22965DF, "488d0d35bc6502", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x229677B, "488d15839b7002", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xE66F86, "488d158eb2a803", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE67486, "488d158eada803", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE68B51, "488d15c396a803", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x113D5D1, "488d15434c7b03", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x21F43A1, "488d1553ce6902", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x224758B, "488d15699c6402", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x22515A7, "488d154dfc6302", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xE66BD9, "488d1d3fa5b303", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x21F4398, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2247582, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x225159E, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x998BB00, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x998BB10, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.43.0": X64Layout(
        cave_rva=0x9CA9A40, account_rva=0x9CA9A40, fallback_rva=0x9CA9A4C,
        plugin_rva=0x9CA9A55, byok_rva=0x9CA9A69, unified_rva=0x9CA9A7A,
        original_account_rva=0x4A9E076, original_fallback_rva=0x4A3CCC2,
        original_plugin_rva=0x4B4DE2B, original_byok_rva=0x4B14269, original_unified_rva=0x4B4CECE,
        loads=(
            X64LeaPatch(0x22E4ED1, "488d059e917b02", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x22E4EFB, "488d0574917b02", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x22E4F3F, "488d0d30917b02", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x22E50DB, "488d15ec7d8602", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xE84B66, "488d150995c103", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE85066, "488d150990c103", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE86731, "488d153e79c103", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x115E0B1, "488d15beff9303", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x223B8E1, "488d15da138002", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x229110B, "488d15b0bb7a02", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x229C747, "488d1574057a02", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xE847B9, "488d1d6b96cc03", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x223B8D8, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2291102, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x229C73E, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x9CBAE10, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x9CBAE20, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}
MACOS_X64_LAYOUTS["2.43.1"] = MACOS_X64_LAYOUTS["2.43.0"]

MACOS_X64_CAP_PATCHES = {
    "2.36.0": X64ContextCapPatch(sequence_rva=0x179C87E, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x179C88D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.37.0": X64ContextCapPatch(sequence_rva=0x179DEFE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x179DF0D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.38.0": X64ContextCapPatch(sequence_rva=0x17DDFFE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x17DE00D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.39.0": X64ContextCapPatch(sequence_rva=0x1714F1E, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x1714F2D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.40.0": X64ContextCapPatch(sequence_rva=0x17AB6FE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x17AB70D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.41.1": X64ContextCapPatch(sequence_rva=0x1819C3E, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x1819C4D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.41.2": X64ContextCapPatch(sequence_rva=0x1819C3E, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x1819C4D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.42.0": X64ContextCapPatch(sequence_rva=0x18653FE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x186540D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.43.0": X64ContextCapPatch(sequence_rva=0x188EEFE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x188EF0D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.43.1": X64ContextCapPatch(sequence_rva=0x188EEFE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x188EF0D, original_hex=WINDOWS_CAP_ORIGINAL),
}


def _check_macos_x64_2430_padding(stream):
    # The last compressed __unwind_info page ends at 0x9CA9A30, leaving 880 zero
    # bytes before __TEXT end 0x9CAA000 for both storage and executor literals.
    start = 0x9C9EFC4
    stream.seek(start)
    if stream.read(28) != struct.pack("<7I", 1, 28, 18, 100, 1, 104, 8):
        raise ValueError("unexpected macOS x64 2.43.0 unwind header")
    stream.seek(start + 104 + 6 * 12)
    if stream.read(24) != struct.pack("<6I", 0x49ABAB0, 0x9DD8, 0x3470, 0x4A0954C, 0, 0x3DD8):
        raise ValueError("unexpected macOS x64 2.43.0 final unwind index or sentinel")
    stream.seek(start + 0x9DD8)
    if stream.read(12) != struct.pack("<I4H", 3, 12, 802, 3220, 0):
        raise ValueError("unexpected macOS x64 2.43.0 compressed unwind page")


def patch_macos_x64_server(binary_path, version):
    binary = Path(binary_path).resolve()
    dist = (PROJECT_ROOT / "dist").resolve()
    if not binary.is_relative_to(dist) or binary.name != "language_server":
        raise ValueError("the macOS x64 server patch only applies to a dist/ language server copy")
    if version not in MACOS_X64_LAYOUTS or version not in MACOS_X64_CAP_PATCHES:
        raise ValueError(f"unsupported language server version: {version!r}")
    with binary.open("r+b") as stream:
        if version in ("2.43.0", "2.43.1"):
            _check_macos_x64_2430_padding(stream)
        image = MachOX64Image(stream)
        patch_x64_layout(image, MACOS_X64_LAYOUTS[version])
        patch_x64_cap(image, MACOS_X64_CAP_PATCHES[version], WINDOWS_TARGET_FUNCTION)
