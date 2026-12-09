"""Fixed layouts for the official Windows x64 agy CLI."""

from bundle_context import WINDOWS_CAP_ORIGINAL, WINDOWS_CAP_SEQUENCE, X64ContextCapPatch
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer


# The PE loader maps the padding between the section table (ends at 0x3B0)
# and SizeOfHeaders (0x600) at the same RVA as its file offset.
WINDOWS_CLI_LAYOUTS = {
    "1.5.16": X64Layout(
        cave_rva=0x400,
        account_rva=0x400,
        fallback_rva=0x40C,
        plugin_rva=0x415,
        original_account_rva=0x4581CB9,
        original_fallback_rva=0x451CDE0,
        original_plugin_rva=0x46375ED,
        loads=(
            X64LeaPatch(0xD992F3, "488d0df3e28903", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0xD99358, "488d358ee28903", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0xD993B3, "488d0d33e28903", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0xD99BD9, "488d1d0dda8903", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0xD99F86, "488d152c7d7e03", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xD9B1B1, "488d15016b7e03", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x10658B1, "488d1501c45103", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0xD9C85E, "488d0d88ad8903", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0xD9C8BE, "488d0d28ad8903", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0xD9C929, "488d35bdac8903", "plugin", "authstore.(*pluginKeychain).Set"),
            X64LeaPatch(0x246B199, "488d15401c0b02", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x249F366, "488d1573da0702", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x2505EF7, "488d15bbbd0702", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x2521138, "488d157a0b0602", "account", "cli/backend/auth.defaultTokenStorage"),
            X64LeaPatch(0x2C6BB67, "488d154b619101", "account", "cli/acp/auth.NewBackendTokenStore"),
            # Windows loads the keyring account and the product name separately.
            # The product name still names files inside the isolated CLI profile.
            X64LeaPatch(0x2BF1E12, "488d15a0fe9801", "account", "cli/backend.NewServerBackend"),
            X64LeaPatch(0x3BC8C1B, "4c8d0d97909b00", "account", "cli/store.cliTokenStorage"),
        ),
        length_loads=(
            X64LengthPatch(0x246B18D, "48c78424b000000007000000", 8, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x249F35D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
    ),
    "1.5.25": X64Layout(
        cave_rva=0x400,
        account_rva=0x400,
        fallback_rva=0x40C,
        plugin_rva=0x415,
        byok_rva=0x429,
        unified_rva=0x43A,
        original_account_rva=0x5151FE2,
        original_fallback_rva=0x50EC0B1,
        original_plugin_rva=0x520ABED,
        original_byok_rva=0x51CE16A,
        original_unified_rva=0x520A2CC,
        loads=(
            X64LeaPatch(0xE2D479, "488d1d6dd73d04", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0xE2D826, "488d15b5473204", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE2DD26, "488d15b5423204", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE2EF71, "488d156a303204", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x10FD631, "488d15aa490504", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x2669FD9, "488d15d120a802", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x26A82A4, "488d15063ea402", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x26AE046, "488d1564e0a302", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0x27293D9, "488d05028ca202", "account", "authclient.NewAuthClient (DefaultUnifiedSessionFlagPath)"),
            X64LeaPatch(0x2729665, "488d057689a202", "account", "authclient.NewAuthClient (DefaultKeyringMarkerPath)"),
            X64LeaPatch(0x27296A9, "488d0d3289a202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x2729840, "488d15850aae02", "unified", "authclient.NewAuthClient (unified)"),
            X64LeaPatch(0x2759858, "488d1583879f02", "account", "cli/backend/auth.defaultTokenStorage"),
            X64LeaPatch(0x393F747, "488d1594288101", "account", "cli/acp/auth.NewBackendTokenStore"),
            X64LeaPatch(0x38B8172, "488d15699e8901", "account", "cli/backend.NewServerBackend"),
            X64LeaPatch(0x472429B, "4c8d0d40dda200", "account", "cli/store.cliTokenStorage"),
            X64LeaPatch(0x4B236EF, "488d35ece86200", "account", "cli/remotecontrol.(*Daemon).SeedToken"),
        ),
        length_loads=(
            X64LengthPatch(0x2669FCD, "48c78424b000000007000000", 8, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x26A8298, "48c784248000000007000000", 8, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x26AE03D, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x5D707D0, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x5D707E0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "1.5.26": X64Layout(
        cave_rva=0x400,
        account_rva=0x400,
        fallback_rva=0x40C,
        plugin_rva=0x415,
        byok_rva=0x429,
        unified_rva=0x43A,
        original_account_rva=0x51B5E8D,
        original_fallback_rva=0x5150080,
        original_plugin_rva=0x526EC63,
        original_byok_rva=0x52320D7,
        original_unified_rva=0x526E342,
        loads=(
            X64LeaPatch(0xE326D9, "488d1d83c54304", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0xE32A86, "488d1500343804", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE32F86, "488d15002f3804", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE341D1, "488d15b51c3804", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x1102891, "488d15f5350b04", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x2592039, "488d1540e0bb02", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x25D0FC4, "488d15b5f0b702", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x25D6E06, "488d157392b702", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0x2652639, "488d054d38b602", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x26528C5, "488d05c135b602", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x2652909, "488d0d7d35b602", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x2652AA0, "488d159bb8c102", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0x2682FF8, "488d158e2eb302", "account", "cli/backend/auth.defaultTokenStorage"),
            X64LeaPatch(0x3949387, "488d15ffca8601", "account", "cli/acp/auth.NewBackendTokenStore"),
            X64LeaPatch(0x38BD4D2, "488d15b4898f01", "account", "cli/backend/server.NewServerBackend"),
            X64LeaPatch(0x476587B, "4c8d0d0b06a500", "account", "cli/store.cliTokenStorage"),
            X64LeaPatch(0x4B8762F, "488d3557e86200", "account", "cli/daemon.(*Daemon).SeedToken"),
        ),
        length_loads=(
            X64LengthPatch(0x259202D, "48c78424b000000007000000", 8, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x25D0FB8, "48c784248000000007000000", 8, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x25D6DFD, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x5DD4660, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x5DD4670, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}


# utils.GetCheckpointConfig has the desktop's catalogue-based context sequence.
WINDOWS_CLI_CAP_PATCHES = {
    "1.5.16": X64ContextCapPatch(
        sequence_rva=0x17C26DE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x17C26ED,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "1.5.25": X64ContextCapPatch(
        sequence_rva=0x18D5B7E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x18D5B8D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "1.5.26": X64ContextCapPatch(
        sequence_rva=0x17EF23E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x17EF24D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
}
