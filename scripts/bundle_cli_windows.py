"""Fixed layouts for the official Windows x64 agy CLI."""

from bundle_context import WINDOWS_CAP_ORIGINAL, WINDOWS_CAP_SEQUENCE, X64ContextCapPatch
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch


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
}


# utils.GetCheckpointConfig has the desktop's catalogue-based context sequence.
WINDOWS_CLI_CAP_PATCHES = {
    "1.5.16": X64ContextCapPatch(
        sequence_rva=0x17C26DE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x17C26ED,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
}
