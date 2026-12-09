"""Linux x64 layouts for isolating the official agy CLI's local storage."""

from bundle_context import WINDOWS_CAP_ORIGINAL, WINDOWS_CAP_SEQUENCE, X64ContextCapPatch
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer


# The first PT_LOAD maps the file offsets directly. The literal regions are
# inside the linker trap padding before the next page boundary.
LINUX_CLI_LAYOUTS = {
    # Linker padding from 0xB1912B3 to 0xB192000.
    "1.5.16": X64Layout(
        cave_rva=0xB191400,
        account_rva=0xB191400,
        fallback_rva=0xB19140C,
        plugin_rva=0xB191415,
        original_account_rva=0x65507ED,
        original_fallback_rva=0x64EB45F,
        original_plugin_rva=0x6605A44,
        loads=(
            X64LeaPatch(0x7FF12B3, "488d0d8a4761fe", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x7FF1318, "488d35254761fe", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x7FF1373, "488d0dca4661fe", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x7FF1B99, "488d1da43e61fe", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x7FF487E, "488d0dbf1161fe", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x7FF48DE, "488d0d5f1161fe", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x7FF4949, "488d35f41061fe", "plugin", "authstore.(*pluginKeychain).Set"),
            X64LeaPatch(0x7FF1F46, "488d15a0e855fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x7FF3191, "488d1555d655fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x82BCA71, "488d15753d29fe", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x970F917, "488d15cf0ee4fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x972AB98, "488d154e5ce2fc", "account", "cli/backend/auth.defaultTokenStorage"),
            X64LeaPatch(0x9E693F6, "488d15f0736efc", "account", "cli/acp/auth.NewBackendTokenStore"),
            # These callers load the credential namespace separately from the product name.
            X64LeaPatch(0x9DEF712, "488d15d41076fc", "account", "cli/backend.NewServerBackend"),
            X64LeaPatch(0xACF33FB, "4c8d0debd385fb", "account", "cli/store.cliTokenStorage"),
            X64LeaPatch(0x9674B60, "488d15f868e7fc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x96A8E06, "488d155226e4fc", "fallback", "codeassistclient.NewFileTokenStorage"),
        ),
        length_loads=(
            X64LengthPatch(0x9674B57, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x96A8DFD, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
    ),
    # Linker padding from 0xD4AA303 to 0xD4AB000.
    "1.5.25": X64Layout(
        cave_rva=0xD4AAD00,
        account_rva=0xD4AAD00,
        fallback_rva=0xD4AAD0C,
        plugin_rva=0xD4AAD15,
        byok_rva=0xD4AAD29,
        unified_rva=0xD4AAD3A,
        original_account_rva=0x7BE198F,
        original_fallback_rva=0x7B7B68D,
        original_plugin_rva=0x7C99DA5,
        original_byok_rva=0x7C5D6EB,
        original_unified_rva=0x7C994D0,
        loads=(
            X64LeaPatch(0x97D4439, "488d1d65594cfe", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x97D47E6, "488d15a2d140fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x97D4CE6, "488d15a2cc40fe", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x97D5F51, "488d1537ba40fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x9AA37D1, "488d15b7e113fe", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0xAFAFF40, "488d1546b7bcfc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0xAFEE28A, "488d15fcd3b8fc", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0xAFF4046, "488d154076b8fc", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xB06F339, "488d054f26b7fc", "account", "authclient.NewAuthClient (DefaultUnifiedSessionFlagPath)"),
            X64LeaPatch(0xB06F5C5, "488d05c323b7fc", "account", "authclient.NewAuthClient (DefaultKeyringMarkerPath)"),
            X64LeaPatch(0xB06F609, "488d0d7f23b7fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0xB06F7A0, "488d15299dc2fc", "unified", "authclient.NewAuthClient (unified)"),
            X64LeaPatch(0xB09F7F8, "488d159021b4fc", "account", "cli/backend/auth.defaultTokenStorage"),
            X64LeaPatch(0xC2756D6, "488d15b2c296fb", "account", "cli/acp/auth.NewBackendTokenStore"),
            X64LeaPatch(0xC1EE172, "488d1516389ffb", "account", "cli/backend.NewServerBackend"),
            X64LeaPatch(0xCF9A49B, "4c8d0ded74c4fa", "account", "cli/store.cliTokenStorage"),
            X64LeaPatch(0xD39988F, "488d35f98084fa", "account", "cli/remotecontrol.(*Daemon).SeedToken"),
        ),
        length_loads=(
            X64LengthPatch(0xAFAFF37, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0xAFEE281, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0xAFF403D, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0xDD7F710, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0xDD7F720, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "1.5.26": X64Layout(
        cave_rva=0xD5ECF00,
        account_rva=0xD5ECF00,
        fallback_rva=0xD5ECF0C,
        plugin_rva=0xD5ECF15,
        byok_rva=0xD5ECF29,
        unified_rva=0xD5ECF3A,
        original_account_rva=0x7CC2A01,
        original_fallback_rva=0x7C5C81C,
        original_plugin_rva=0x7D7AFE2,
        original_byok_rva=0x7D3E81F,
        original_unified_rva=0x7D7A70D,
        loads=(
            X64LeaPatch(0x98B8DD9, "488d1d02224cfe", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x98B9186, "488d15749840fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x98B9686, "488d15749340fe", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x98BA8F1, "488d15098140fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x9B88171, "488d1589a813fe", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0xAFB76C0, "488d155551cafc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0xAFF66EA, "488d152b61c6fc", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0xAFFC546, "488d15cf02c6fc", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xB077CD9, "488d0521adc4fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0xB077F65, "488d0595aac4fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0xB077FA9, "488d0d51aac4fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0xB078140, "488d15c625d0fc", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xB0A86D8, "488d1522a3c1fc", "account", "cli/backend/auth.defaultTokenStorage"),
            X64LeaPatch(0xC35E4D6, "488d15244596fb", "account", "cli/acp/auth.NewBackendTokenStore"),
            X64LeaPatch(0xC2D2692, "488d1568039ffb", "account", "cli/backend/server.NewServerBackend"),
            X64LeaPatch(0xD0BA6DB, "4c8d0d1f83c0fa", "account", "cli/store.cliTokenStorage"),
            X64LeaPatch(0xD4DC44F, "488d35ab657efa", "account", "cli/daemon.(*Daemon).SeedToken"),
        ),
        length_loads=(
            X64LengthPatch(0xAFB76B7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0xAFF66E1, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0xAFFC53D, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0xDEC1B50, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0xDEC1B60, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}

LINUX_CLI_CAP_PATCHES = {
    "1.5.16": X64ContextCapPatch(
        sequence_rva=0x8A0873E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x8A0874D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "1.5.25": X64ContextCapPatch(
        sequence_rva=0xA24BD3E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0xA24BD4D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "1.5.26": X64ContextCapPatch(
        sequence_rva=0xA244EDE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0xA244EED,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
}
