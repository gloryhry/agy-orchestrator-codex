"""Static Linux x64 musl CLI storage and checkpoint layouts."""

from bundle_context import WINDOWS_CAP_ORIGINAL, WINDOWS_CAP_SEQUENCE, X64ContextCapPatch
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer


LINUX_MUSL_X64_CLI_LAYOUTS = {
    # Linker padding from 0x9F5ECD8 to 0x9F5F000.
    "1.5.32": X64Layout(
        cave_rva=0x9F5EFA0,
        account_rva=0x9F5EFA0,
        fallback_rva=0x9F5EFAC,
        plugin_rva=0x9F5EFB5,
        byok_rva=0x9F5EFC9,
        unified_rva=0x9F5EFDA,
        original_account_rva=0x6BBC61E,
        original_fallback_rva=0x6B55230,
        original_plugin_rva=0x6C7AB71,
        original_byok_rva=0x6C3B6B3,
        original_unified_rva=0x6C79A13,
        loads=(
            X64LeaPatch(0xACF6119, "488d1d514af8fb", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0xACF64C6, "488d155161ecfb", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xACF69C6, "488d15515cecfb", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xACF80B1, "488d156645ecfb", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0xAFD33D1, "488d154692befb", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0xC58CD81, "488d15a8845cfa", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0xC5DD1CB, "488d155e8057fa", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0xC5E7147, "488d15e2e056fa", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xD0DA96C, "488d05ab1caef9", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0xD0DA996, "488d05811caef9", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0xD0DA9DA, "488d0d3d1caef9", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0xD0DAB78, "488d1594eeb9f9", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xD118C68, "488d05af39aaf9", "account", "cli/backend/auth.defaultTokenStorage"),
            X64LeaPatch(0xD11F9DD, "488d153acca9f9", "account", "cli/backend/auth.newLegacyCDETokenStorage"),
            X64LeaPatch(0xD12261A, "488d35f273b5f9", "unified", "cli/backend/auth.newSlottedTokenStorage"),
            X64LeaPatch(0xD12345B, "488d05bc91a9f9", "account", "cli/backend/auth.newUnifiedCDETokenStorage"),
            X64LeaPatch(0xDB3DD4D, "488d15cae807f9", "account", "cli/backend.NewServerBackend"),
            X64LeaPatch(0xDBF470E, "4c8d0d097ffcf8", "account", "cli/acp/auth.NewBackendTokenStore"),
            X64LeaPatch(0xECBA75B, "4c8d0dbc1ef0f7", "account", "cli/store.cliTokenStorage"),
            X64LeaPatch(0xEDADB4C, "488d15cbeae0f7", "account", "cli/remotecontrol.(*Daemon).LoadOAuthToken"),
            X64LeaPatch(0xEDADF88, "4c8d058fe6e0f7", "account", "cli/remotecontrol.(*Daemon).seedToken"),
            X64LeaPatch(0xF21F83F, "4c8d05d8cd99f7", "account", "main.resolveCLIAuthEnv"),
        ),
        length_loads=(
            X64LengthPatch(0xC58CD78, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0xC5DD1C2, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0xC5E713E, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x786A020, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x786A030, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}

LINUX_MUSL_X64_CLI_CAP_PATCHES = {
    "1.5.32": X64ContextCapPatch(
        sequence_rva=0xB72217E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0xB72218D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
}
