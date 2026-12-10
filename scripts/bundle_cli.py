"""Patch a copy of the official agy CLI for Google sign-in inside Lab.

The CLI embeds the same Go auth code as the desktop language server. Without these
patches its Google credentials share the original CLI's keychain entries and fallback
files. The launcher additionally sets AGY_CLI_FORCE_FILE_TOKEN_STORAGE so the main
token lives in the Lab profile. Linux and Windows layouts are tied to the exact
executables from the registered official release archives.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_binary import ElfX64Image, sha256_file  # noqa: E402
from bundle_cli_linux import LINUX_CLI_CAP_PATCHES, LINUX_CLI_LAYOUTS  # noqa: E402
from bundle_cli_windows import WINDOWS_CLI_CAP_PATCHES, WINDOWS_CLI_LAYOUTS  # noqa: E402
from bundle_context import patch_macos_cap, patch_x64_cap  # noqa: E402
from bundle_login import (MacLayout, MacLoad, MacPointer, PE64Image, patch_macos_layout,
                          patch_x64_layout, strip_pe_signature)  # noqa: E402

# Same lengths as the desktop names, but in a separate credential namespace.
CLI_STORAGE_LITERALS = b"agy-lab-cli\0.agy-cli\0agy-lab-cli.plugins\0agy-lab-cli.byok\0agy-lab-cli-unified\0"

# Located by function name through the Go pclntab; the cave is the zero padding after
# __eh_frame at the end of __TEXT. Besides the desktop's eight sites the CLI loads the names in
# keychainAvailable, three pointer-receiver wrappers and its own two token stores.
# NewServerBackend and store.cliTokenStorage load the account name together with the product
# name and are left alone; AGY_CLI_FORCE_FILE_TOKEN_STORAGE keeps them off the keychain.
MACOS_CLI_1_5_16 = MacLayout(
    cave_offset=0x9639700,
    native_account_offset=0x3CE08E3,
    native_fallback_offset=0x3C7BD4F,
    native_plugin_offset=0x3D945F7,
    loads=(
        MacLoad(0xB557BC, "e29101f042dc1791630280d2", 2, "plugin"),    # authstore.pluginKeychain.Get
        MacLoad(0xB55810, "e49101f084dc1791650280d2", 4, "plugin"),    # authstore.pluginKeychain.Set
        MacLoad(0xB5586C, "e29101f042dc1791630280d2", 2, "plugin"),    # authstore.pluginKeychain.Delete
        MacLoad(0xB55EF4, "e19101f021dc1791620280d2", 1, "plugin"),    # authstore.keychainAvailable
        MacLoad(0xB58978, "e291019042dc1791630280d2", 2, "plugin"),    # (*pluginKeychain).Delete
        MacLoad(0xB589E8, "e291019042dc1791630280d2", 2, "plugin"),    # (*pluginKeychain).Get
        MacLoad(0xB58A64, "e491019084dc1791650280d2", 4, "plugin"),    # (*pluginKeychain).Set
        MacLoad(0xB562A4, "438c01d0638c2391640180d2", 3, "account"),   # authstore.pluginFallbackPath
        MacLoad(0xB57358, "438c01b0638c2391640180d2", 3, "account"),   # authstore.scopeFilePath
        MacLoad(0xDD1AD8, "637801f0638c2391640180d2", 3, "account"),    # sandboxproxy.defaultNeedsAuthCachePath
        MacLoad(0x1EE1C44, "e3ef00f0638c2391610180d2", 3, "account"),  # authclient.NewAuthClient
        MacLoad(0x1EF9724, "23ef00f0638c2391610180d2", 3, "account"),  # cli/backend/auth.defaultTokenStorage
        MacLoad(0x250BB74, "a4be00b0848c23916310849a", 4, "account"),  # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1E88A48, "83ef00f0633c3591e40b40b2", 3, "fallback", 4),  # codeassistclient.NewFileTokenStorage
        MacLoad(0x1E5CB60, "e5f000f0a53c3591e60b40b2", 5, "fallback", 6),  # codeassistclient.DefaultKeyringMarkerPath
    ),
)

# 1.5.25 adds static plugin/BYOK headers and a unified-session account and flag path.
# NewServerBackend, cliTokenStorage and Daemon.SeedToken share account/product loads on ARM64;
# the launcher keeps those paths on the file store without renaming the product.
MACOS_CLI_1_5_25 = MacLayout(
    cave_offset=0xB07F000,
    native_account_offset=0x4410F84,
    native_fallback_offset=0x43AB3D5,
    native_plugin_offset=0x44C7D42,
    native_byok_offset=0x448C135,
    native_unified_offset=0x44C74CC,
    loads=(
        MacLoad(0xBCA094, "e1c701b021083591620280d2", 1, "plugin"),        # authstore.keychainAvailable
        MacLoad(0xBCA444, "23c201d063103e91640180d2", 3, "account"),       # authstore.pluginFallbackPath
        MacLoad(0xBCA924, "23c201d063103e91640180d2", 3, "account"),       # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xBCB9E8, "23c201b063103e91640180d2", 3, "account"),       # authstore.scopeFilePath
        MacLoad(0xE49438, "23ae01f063103e91640180d2", 3, "account"),        # sandboxproxy.defaultNeedsAuthCachePath
        # authclient.NewAuthClient: unified flag, keyring marker, regular and unified accounts.
        MacLoad(0x20A1B04, "601b01f000103e91610180d2", 0, "account"),
        MacLoad(0x20A1CC0, "601b01f000103e91610180d2", 0, "account"),
        MacLoad(0x20A1CF0, "621b01f042103e91630180d2", 2, "account"),
        MacLoad(0x20A1E08, "282101d008311391690280d2", 8, "unified"),
        MacLoad(0x20CC5F4, "231a019063103e91610180d2", 3, "account"),      # cli/backend/auth.defaultTokenStorage
        MacLoad(0x2F9DF74, "84a300f084103e916310849a", 4, "account"),      # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1FFCFE0, "651d01f0a5540f91e60b40b2", 5, "fallback", 6),  # DefaultKeyringMarkerPath
        MacLoad(0x2030D28, "c51b01f0a5540f91e60b40b2", 5, "fallback", 6),  # DefaultUnifiedSessionFlagPath
        MacLoad(0x2035EE4, "a31b01d063540f91e40b40b2", 3, "fallback", 4),  # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xB0915B0, "plugin"),  # authstore.newUnscopedPluginAuthStore
        MacPointer(0xB0915C0, "byok"),    # authstore.NewGeminiAPIKeyStore
    ),
)

MACOS_CLI_1_5_26 = MacLayout(
    cave_offset=0xB19B300,
    native_account_offset=0x4464C3E,
    native_fallback_offset=0x43FF184,
    native_plugin_offset=0x451BBF0,
    native_byok_offset=0x44DFEC9,
    native_unified_offset=0x451B37A,
    loads=(
        MacLoad(0xBCE0C4, "61ca01b021c02f91620280d2", 1, "plugin"),        # authstore.keychainAvailable
        MacLoad(0xBCE474, "a3c401d063f83091640180d2", 3, "account"),       # authstore.pluginFallbackPath
        MacLoad(0xBCE954, "a3c401d063f83091640180d2", 3, "account"),       # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xBCFA18, "a3c401b063f83091640180d2", 3, "account"),       # authstore.scopeFilePath
        MacLoad(0xE4D468, "a3b001f063f83091640180d2", 3, "account"),       # sandboxproxy.defaultNeedsAuthCachePath
        # authclient.NewAuthClient: unified flag, keyring marker, regular and unified accounts.
        MacLoad(0x1FF9004, "402301f000f83091610180d2", 0, "account"),
        MacLoad(0x1FF91C0, "402301f000f83091610180d2", 0, "account"),
        MacLoad(0x1FF91F0, "422301f042f83091630180d2", 2, "account"),
        MacLoad(0x1FF9308, "082901d008e90d91690280d2", 8, "unified"),
        MacLoad(0x2024174, "0322019063f83091610180d2", 3, "account"),      # cli/backend/auth.defaultTokenStorage
        MacLoad(0x2FA5184, "e4a500f084f830916310849a", 4, "account"),      # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1F53390, "65250190a5100691e60b40b2", 5, "fallback", 6),  # DefaultKeyringMarkerPath
        MacLoad(0x1F87B88, "c5230190a5100691e60b40b2", 5, "fallback", 6),  # DefaultUnifiedSessionFlagPath
        MacLoad(0x1F8CDF4, "832301f063100691e40b40b2", 3, "fallback", 4),  # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xB1AD5A0, "plugin"),
        MacPointer(0xB1AD5B0, "byok"),
    ),
)

MACOS_CLI_1_5_27 = MacLayout(
    cave_offset=0xB3CD100,
    native_account_offset=0x455835A,
    native_fallback_offset=0x44F2626,
    native_plugin_offset=0x460FBE7,
    native_byok_offset=0x45D3B27,
    native_unified_offset=0x460F0B2,
    loads=(
        MacLoad(0xBD0654, "e1d101f0219c2f91620280d2", 1, "plugin"),        # authstore.keychainAvailable
        MacLoad(0xBD0A04, "43cc019063680d91640180d2", 3, "account"),       # authstore.pluginFallbackPath
        MacLoad(0xBD0EE4, "43cc019063680d91640180d2", 3, "account"),       # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xBD1FA8, "23cc01f063680d91640180d2", 3, "account"),       # authstore.scopeFilePath
        MacLoad(0xE4FB18, "43b801b063680d91640180d2", 3, "account"),       # sandboxproxy.defaultNeedsAuthCachePath
        # authclient.NewAuthClient: unified flag, keyring marker, regular and unified accounts.
        MacLoad(0x2046924, "802801d000680d91610180d2", 0, "account"),
        MacLoad(0x2046AE0, "802801d000680d91610180d2", 0, "account"),
        MacLoad(0x2046B10, "822801d042680d91630180d2", 2, "account"),
        MacLoad(0x2046C28, "482e01b008c90291690280d2", 8, "unified"),
        MacLoad(0x2076628, "002701d000680d91610180d2", 0, "account"),      # cli/backend/auth.defaultTokenStorage
        MacLoad(0x2077F4C, "032701b063680d91640180d2", 3, "account"),      # cli/backend/auth.newLegacyCDETokenStorage
        MacLoad(0x2079DA4, "a42c01d084c802910a000014", 4, "unified"),      # cli/backend/auth.newSlottedCompositeTokenStorage
        MacLoad(0x207A59C, "e02601d000680d91610180d2", 0, "account"),      # cli/backend/auth.newCDEDefaultTokenStorage
        MacLoad(0x3055268, "08a800f008690d91e710889a", 8, "account"),      # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1F9B860, "a52a01f0a5981891e60b40b2", 5, "fallback", 6),  # DefaultKeyringMarkerPath
        MacLoad(0x1FD13F8, "052901b0a5981891e60b40b2", 5, "fallback", 6),  # DefaultUnifiedSessionFlagPath
        MacLoad(0x1FD7074, "c32801f063981891e40b40b2", 3, "fallback", 4),  # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xB3E15B0, "plugin"),
        MacPointer(0xB3E15C0, "byok"),
    ),
)

# utils.GetCheckpointConfig, the same code as the desktop server (bundle_context.MACOS_CAP_CODE).
MACOS_CLI_CAP_OFFSETS = {"1.5.16": 0x13F9BE4, "1.5.25": 0x14C30D4, "1.5.26": 0x140BB84, "1.5.27": 0x1424A84}
MACOS_CLI_LAYOUTS = {
    "1.5.16": MACOS_CLI_1_5_16,
    "1.5.25": MACOS_CLI_1_5_25,
    "1.5.26": MACOS_CLI_1_5_26,
    "1.5.27": MACOS_CLI_1_5_27,
}


# Executables extracted from Google's digest-verified agy_cli_{windows,linux}_x64 archives.
X64_INPUT_SHA256 = {
    ("win32", "1.5.16"): "eaec8e3fc809df032dd8c496a86f6d53351942ec6c5cb7215d04f2c72a85bff8",
    ("linux", "1.5.16"): "05245f4346d16b679fd059a73081af0161607a76b4a164642bd007430934e785",
    ("win32", "1.5.25"): "c6b97f2ed1745ebca73357ef7299e16f65f03dc36e60a7e1a6c26121e0d6e954",
    ("linux", "1.5.25"): "f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449",
    ("win32", "1.5.26"): "e138fae489e8a44b1ea1f77f6c2f33de0b30c5223580ab099f9f657445497ae1",
    ("linux", "1.5.26"): "e3750a6a1ff2fe9270e1ba85fecb3299e425aea6c372b8cc3ae4781803c83d82",
    ("win32", "1.5.27"): "d9ed57ca40f41b2df6b063c47691c0bad0957f95b1cd8c633be6e463e90f6cd4",
    ("linux", "1.5.27"): "fc82b2d1a2bd7e70eca6aca6e77094cc05026be44ded2de33019f5cb5749ae10",
}


def identify_foreign_cli(binary, versions):
    """Identify a supported foreign executable without running it."""
    with binary.open("rb") as stream:
        header = stream.read(8)
    if header.startswith(b"MZ"):
        target = "win32"
    elif header.startswith(b"\x7fELF"):
        target = "linux"
    else:
        return None
    if target == sys.platform:
        return None
    digest = sha256_file(binary)
    for version in versions:
        if digest == X64_INPUT_SHA256.get((target, version)):
            return target, version
    raise ValueError(f"跨平台构建需要校验匹配的官方 {' / '.join(versions)} x64 CLI（Windows 或 Linux glibc）。")


def google_login_target(binary, version):
    with binary.open("rb") as stream:
        header = stream.read(8)
    if header == bytes.fromhex("cffaedfe0c000001"):
        return "darwin" if sys.platform == "darwin" and version in MACOS_CLI_LAYOUTS else None
    if header.startswith(b"MZ"):
        target = "win32"
    elif header.startswith(b"\x7fELF"):
        target = "linux"
    else:
        return None
    expected = X64_INPUT_SHA256.get((target, version))
    if expected and sha256_file(binary) == expected:
        return target
    if target != sys.platform:
        raise ValueError(f"跨平台构建需要校验匹配的官方 {version} x64 CLI（Windows 或 Linux glibc）。")
    return None


def patch_cli(binary, version, target):
    """Apply the versioned layout to the installer's staged copy."""
    if target == "darwin":
        with binary.open("r+b") as stream:
            patch_macos_layout(stream, MACOS_CLI_LAYOUTS[version], CLI_STORAGE_LITERALS)
            patch_macos_cap(stream, MACOS_CLI_CAP_OFFSETS[version])
        subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(binary)],
                       check=True, capture_output=True)
        return
    if target == "win32":
        image_type, layouts, caps, padding = PE64Image, WINDOWS_CLI_LAYOUTS, WINDOWS_CLI_CAP_PATCHES, 0
    elif target == "linux":
        image_type, layouts, caps, padding = ElfX64Image, LINUX_CLI_LAYOUTS, LINUX_CLI_CAP_PATCHES, 0xCC
    else:
        raise ValueError(f"unsupported CLI platform: {target!r}")
    with Path(binary).open("r+b") as stream:
        image = image_type(stream)
        patch_x64_layout(image, layouts[version], empty_byte=padding, literals=CLI_STORAGE_LITERALS)
        patch_x64_cap(image, caps[version], "utils.GetCheckpointConfig")
    if target == "win32":
        strip_pe_signature(binary)
