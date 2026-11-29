import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from bundle_ssh import patch_disabled  # noqa: E402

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


if __name__ == "__main__":
    unittest.main()
