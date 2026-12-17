"""Intel Mac CLI storage and checkpoint layouts. Use __TEXT padding after __eh_frame."""

from bundle_context import WINDOWS_CAP_ORIGINAL, WINDOWS_CAP_SEQUENCE, X64ContextCapPatch
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer


MACOS_X64_CLI_LAYOUTS = {
    # Linker padding from 0xCC419F0 to 0xCC42000.
    "1.5.32": X64Layout(
        cave_rva=0xCC41FA0,
        account_rva=0xCC41FA0,
        fallback_rva=0xCC41FAC,
        plugin_rva=0xCC41FB5,
        byok_rva=0xCC41FC9,
        unified_rva=0xCC41FDA,
        original_account_rva=0x5657E3F,
        original_fallback_rva=0x55F11EC,
        original_plugin_rva=0x5713818,
        original_byok_rva=0x56D5A67,
        original_unified_rva=0x571265B,
        loads=(
            X64LeaPatch(0xD38B79, "488d1d98ac9d04", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0xD38F26, "488d1512ef9104", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xD39426, "488d1512ea9104", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xD3AAF1, "488d1547d39104", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x1015FF1, "488d15471e6404", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x25D0D41, "488d15a4040203", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x26210CB, "488d151a01fd02", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x262B027, "488d15be61fc02", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0x311C66C, "488d05ccb75302", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x311C696, "488d05a2b75302", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x311C6DA, "488d0d5eb75302", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x311C878, "488d15dc5d5f02", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0x315A928, "488d0510d54f02", "account", "cli/backend/auth.defaultTokenStorage"),
            X64LeaPatch(0x316165D, "488d15db674f02", "account", "cli/backend/auth.newLegacyCDETokenStorage"),
            X64LeaPatch(0x316429A, "488d35bae35a02", "unified", "cli/backend/auth.newSlottedTokenStorage"),
            X64LeaPatch(0x31650DB, "488d055d2d4f02", "account", "cli/backend/auth.newUnifiedCDETokenStorage"),
            X64LeaPatch(0x3B7F9AD, "488d158b84ad01", "account", "cli/backend.NewServerBackend"),
            X64LeaPatch(0x3C3640E, "4c8d0d2a1aa201", "account", "cli/acp/auth.NewBackendTokenStore"),
            X64LeaPatch(0x4BAAC3B, "4c8d0dfdd1aa00", "account", "cli/store.cliTokenStorage"),
            X64LeaPatch(0x4C9CE4C, "488d15ecaf9b00", "account", "cli/remotecontrol.(*Daemon).LoadOAuthToken"),
            X64LeaPatch(0x4C9D288, "4c8d05b0ab9b00", "account", "cli/remotecontrol.(*Daemon).seedToken"),
            X64LeaPatch(0x510C79F, "4c8d0599b65400", "account", "main.resolveCLIAuthEnv"),
        ),
        length_loads=(
            X64LengthPatch(0x25D0D38, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x26210C2, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x262B01E, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0xCC52E00, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0xCC52E10, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}

MACOS_X64_CLI_CAP_PATCHES = {
    "1.5.32": X64ContextCapPatch(
        sequence_rva=0x176B1FE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x176B20D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
}
