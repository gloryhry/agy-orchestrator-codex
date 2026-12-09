"""Patch the Linux x64 language server for Linux desktop, WSL and SSH hosts."""

import json
import shutil
from pathlib import Path

from bundle_base import PROJECT_ROOT
from bundle_binary import ElfX64Image, sha256_file
from bundle_context import (
    WINDOWS_CAP_ORIGINAL,
    WINDOWS_CAP_SEQUENCE,
    WINDOWS_TARGET_FUNCTION,
    X64ContextCapPatch,
    patch_x64_cap,
)
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer, patch_x64_layout
from renderer_patch import patch_renderer


LINUX_SERVER_NAME = "language_server"
BUNDLED_SERVER_NAME = "language_server-linux-x64"
LINUX_X64_SERVER_SHA256 = {
    "2.36.0": "d76a6d8b8d798799f4e4cf0a99bc6a39352f4e929b649271acb3e3efd76a902d",
    "2.37.0": "1c572c0fdcf24d5d85d9a9daf97f631ed7265b4b8af3d9702fdf62041cb2369b",
    "2.38.0": "d1bd1a7b41e6e55a0680a2a4fd967307510a014046456b8ed0d6fe30ffed1607",
    "2.39.0": "eefcc4027dabe3b080568c72503b76db6fd07fd90dcbbb47955b76dc54227432",
}


# Each cave sits in linker trap padding before a .text page boundary.
# Since 2.38.0, service-name headers use R_X86_64_RELATIVE relocations (see ElfX64Image).
LINUX_X64_LAYOUTS = {
    "2.36.0": X64Layout(
        cave_rva=0x910CD00,
        account_rva=0x910CD00,
        fallback_rva=0x910CD0C,
        plugin_rva=0x910CD15,
        original_account_rva=0x4EFAAD4,
        original_fallback_rva=0x4E9AEF8,
        original_plugin_rva=0x4FA303F,
        loads=(
            X64LeaPatch(0x87FA5D7, "488d15f60470fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x687C726, "488d15a7e367fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x687D971, "488d155cd167fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x83B7A40, "488d15b134aefc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x83F39A6, "488d154b75aafc", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x687BA93, "488d0da57572fe", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x687BAF8, "488d35407572fe", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x687BB53, "488d0de57472fe", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x687C379, "488d1dbf6c72fe", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x687F05E, "488d0dda3f72fe", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x687F0BE, "488d0d7a3f72fe", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x687F129, "488d350f3f72fe", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(
                0x83B7A37,
                "48c744247007000000",
                5,
                "codeassistclient.DefaultKeyringMarkerPath",
            ),
            X64LengthPatch(
                0x83F399D,
                "48c744245007000000",
                5,
                "codeassistclient.NewFileTokenStorage",
            ),
        ),
    ),
    "2.37.0": X64Layout(
        cave_rva=0x917FD00,
        account_rva=0x917FD00,
        fallback_rva=0x917FD0C,
        plugin_rva=0x917FD15,
        original_account_rva=0x4F2BB83,
        original_fallback_rva=0x4ECBF86,
        original_plugin_rva=0x4FD4218,
        loads=(
            X64LeaPatch(0x8855617, "488d1565656dfc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x68B4F66, "488d15166c67fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x68B61B1, "488d15cb5967fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x840E900, "488d157fd6abfc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x844B726, "488d155908a8fc", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x68B42D3, "488d0d3eff71fe", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x68B4338, "488d35d9fe71fe", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x68B4393, "488d0d7efe71fe", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x68B4BB9, "488d1d58f671fe", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x68B789E, "488d0d73c971fe", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x68B78FE, "488d0d13c971fe", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x68B7969, "488d35a8c871fe", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(
                0x840E8F7,
                "48c744247007000000",
                5,
                "codeassistclient.DefaultKeyringMarkerPath",
            ),
            X64LengthPatch(
                0x844B71D,
                "48c744245007000000",
                5,
                "codeassistclient.NewFileTokenStorage",
            ),
        ),
    ),
    "2.38.0": X64Layout(
        cave_rva=0x9566D00,
        account_rva=0x9566D00,
        fallback_rva=0x9566D0C,
        plugin_rva=0x9566D15,
        byok_rva=0x9566D29,
        original_account_rva=0x50F1459,
        original_fallback_rva=0x509140E,
        original_plugin_rva=0x519A728,
        original_byok_rva=0x5163698,
        loads=(
            X64LeaPatch(0x8BD542B, "488d0d27c051fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x6B2E1E6, "488d156c325cfe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x6B2F951, "488d15011b5cfe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x6B2E6E6, "488d156c2d5cfe", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x8769B00, "488d15077992fc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x87A9466, "488d15a17f8efc", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x6B2DE39, "488d1de8c866fe", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x8769AF7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x87A945D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
        pointers=(
            X64Pointer(0x9E3A6E0, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x9E3A6F0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.39.0": X64Layout(
        cave_rva=0x97FFD00,
        account_rva=0x97FFD00,
        fallback_rva=0x97FFD0C,
        plugin_rva=0x97FFD15,
        byok_rva=0x97FFD29,
        unified_rva=0x97FFD3A,
        original_account_rva=0x524478F,
        original_fallback_rva=0x51E474D,
        original_plugin_rva=0x52EE60C,
        original_byok_rva=0x52B7004,
        original_unified_rva=0x52EECCD,
        loads=(
            X64LeaPatch(0x8E15039, "488d054ff742fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8E152C5, "488d05c3f442fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8E15309, "488d0d7ff442fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8E154A0, "488d1526984dfc", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0x6CBE906, "488d15825e58fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x6CBEE06, "488d15825958fe", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x6CC0071, "488d15174758fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x6F4B971, "488d15178e2ffe", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x8894EE0, "488d1566f894fc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x88D3F0A, "488d153c0891fc", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x88D9D66, "488d15e0a990fc", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0x6CBE559, "488d1dac0063fe", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x8894ED7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x88D3F01, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x88D9D5D, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0xA0D3F10, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0xA0D3F20, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}

LINUX_X64_CAP_PATCHES = {
    "2.36.0": X64ContextCapPatch(
        sequence_rva=0x70766BE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x70766CD,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "2.37.0": X64ContextCapPatch(
        sequence_rva=0x70AEF3E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x70AEF4D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "2.38.0": X64ContextCapPatch(
        sequence_rva=0x734B1DE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x734B1ED,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "2.39.0": X64ContextCapPatch(
        sequence_rva=0x73E79FE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x73E7A0D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
}


def patch_linux_server(binary_path, version):
    binary = Path(binary_path).resolve()
    dist = (PROJECT_ROOT / "dist").resolve()
    if not binary.is_relative_to(dist) or binary.name not in {LINUX_SERVER_NAME, BUNDLED_SERVER_NAME}:
        raise ValueError("the Linux server patch only applies to a dist/ language server copy")
    if version not in LINUX_X64_LAYOUTS:
        raise ValueError(f"unsupported language server version: {version!r}")
    with binary.open("r+b") as stream:
        image = ElfX64Image(stream)
        patch_x64_layout(image, LINUX_X64_LAYOUTS[version], empty_byte=0xCC)
        patch_x64_cap(image, LINUX_X64_CAP_PATCHES[version], WINDOWS_TARGET_FUNCTION)


def write_linux_server_metadata(server, app_root):
    """Tells lab/linux-server.cjs which patched server WSL and SSH hosts get."""
    metadata = {"file": server.name, "sha256": sha256_file(server)}
    metadata_file = app_root / "dist" / "lab" / "linux-server.json"
    metadata_file.write_text(json.dumps(metadata) + "\n", encoding="utf-8")


def bundle_linux_server(source_server, version, resources, app_root, *, powertools_scope_bridge=False):
    """Ships a patched copy of the official Linux x64 server beside a desktop build's own."""
    if version not in LINUX_X64_SERVER_SHA256:
        raise RuntimeError(f"No Linux x64 language server is registered for Antigravity {version}")
    expected = LINUX_X64_SERVER_SHA256[version]
    actual = sha256_file(source_server)
    if actual != expected:
        raise RuntimeError(f"Linux language server SHA-256 mismatch: expected {expected}, found {actual}")
    target = resources / "bin" / BUNDLED_SERVER_NAME
    shutil.copy2(source_server, target)
    patch_linux_server(target, version)
    patch_renderer(target, powertools_scope_bridge=powertools_scope_bridge)
    write_linux_server_metadata(target, app_root)
