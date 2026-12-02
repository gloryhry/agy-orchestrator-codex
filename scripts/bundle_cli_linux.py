"""Linux x64 layouts for isolating the official agy CLI's local storage."""

from bundle_context import WINDOWS_CAP_ORIGINAL, WINDOWS_CAP_SEQUENCE, X64ContextCapPatch
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch


# The first PT_LOAD maps the file offsets directly. The literal region is inside
# the linker trap padding from 0xB1912B3 to the 0xB192000 page boundary.
LINUX_CLI_LAYOUTS = {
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
}

LINUX_CLI_CAP_PATCHES = {
    "1.5.16": X64ContextCapPatch(
        sequence_rva=0x8A0873E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x8A0874D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
}
