import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from bundle_ssh import BOOTSTRAP_EDITS, patch_bootstrap, patch_disabled, patch_remote_manager  # noqa: E402

# The two RemoteManager methods every SSH connection goes through, as 2.36.0 has them.
REMOTE_MANAGER = """const types_1 = { RemoteError: class extends Error {
    constructor(code, message, options) { super(message); this.code = code; this.options = options; } } };
class RemoteManager {
    async connectAndOpenWindow(input, { onStatus, configFile, promptParent } = {}) {
        return 'window';
    }
    async connectOnce(entry, attachOnly, promptParents, displace) {
        return 'session';
    }
}
module.exports = { RemoteManager };
"""

CALL = """const { RemoteManager } = require(process.argv[1]);
const manager = new RemoteManager();
Promise.allSettled([manager.connectAndOpenWindow('host'), manager.connectOnce({}, false)]).then(results =>
  console.log(JSON.stringify(results.map(r => r.status === 'rejected'
    ? { code: r.reason.code, message: r.reason.message, explains: r.reason.options.explainsItself }
    : r.value))));
"""


@unittest.skipUnless(shutil.which("node"), "needs node")
class DisabledSshTest(unittest.TestCase):
    def test_every_connection_is_refused_with_an_explanation(self):
        with tempfile.TemporaryDirectory() as temporary:
            remote = Path(temporary)
            (remote / "remoteManager.js").write_text(REMOTE_MANAGER, encoding="utf-8")
            patch_disabled(remote)
            output = subprocess.run(
                ["node", "-e", CALL, str(remote / "remoteManager.js")],
                check=True, capture_output=True, text=True,
            ).stdout
        results = json.loads(output)
        self.assertEqual(len(results), 2)
        for result in results:
            self.assertEqual(result["code"], "UNKNOWN")
            self.assertTrue(result["explains"])
            self.assertIn("--no-ssh", result["message"])


class SshSignInPatchTest(unittest.TestCase):
    def test_manager_uses_builtin_callback_success_page(self):
        native = """            createTransport: (socksPort) => (0, transport_1.openTransport)(entry.hostId, socksPort),
            signInSuccessUrl: (0, signInReturn_1.authSuccessUrl)((0, signInReturn_1.protocolSchemeFor)(electron_1.app.getName())),
            this.onConnected(entry, sshSession);
"""
        with tempfile.TemporaryDirectory() as temporary:
            remote = Path(temporary)
            manager = remote / "remoteManager.js"
            manager.write_text(native, encoding="utf-8")
            patch_remote_manager(remote)
            patched = manager.read_text(encoding="utf-8")
        self.assertIn("signInSuccessUrl: undefined,", patched)
        self.assertNotIn("signInReturn_1.authSuccessUrl", patched)
        self.assertIn("labHostId: entry.hostId,", patched)
        self.assertIn("setSshErrorBackend(entry.hostId, conn, sshSession.discovery)", patched)

    def test_remote_server_exports_no_deep_link_success_app(self):
        native = "\n".join(
            "    ANTIGRAVITY_VSCODE_HOST=1\n    export ANTIGRAVITY_VSCODE_HOST"
            if description == "SSH auth success app" else expected
            for expected, _, description in BOOTSTRAP_EDITS
        )
        with tempfile.TemporaryDirectory() as temporary:
            remote = Path(temporary)
            bootstrap = remote / "bootstrapScript.js"
            bootstrap.write_text(native, encoding="utf-8")
            patch_bootstrap(remote)
            patched = bootstrap.read_text(encoding="utf-8")
        self.assertIn(
            "    ANTIGRAVITY_AUTH_SUCCESS_APP=antigravity-cli\n"
            "    ANTIGRAVITY_VSCODE_HOST=1\n"
            "    export ANTIGRAVITY_AUTH_SUCCESS_APP ANTIGRAVITY_VSCODE_HOST",
            patched,
        )


if __name__ == "__main__":
    unittest.main()
