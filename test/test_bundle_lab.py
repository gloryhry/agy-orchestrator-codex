import re
import sys
import tempfile
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT / "scripts"))
from bundle_base import LAB_PRELOAD_SNIPPET, copy_lab, patch_lab_pick_retention, patch_webview_sandbox  # noqa: E402


class CopyLabTest(unittest.TestCase):
    def test_desktop_lab_resolves_every_sibling_module(self):
        for wsl_nat in (False, True):
            with self.subTest(wsl_nat=wsl_nat), tempfile.TemporaryDirectory() as directory:
                target = Path(directory) / "lab"
                copy_lab(PROJECT_ROOT / "lab", target, wsl_nat=wsl_nat)
                self.assertEqual([file.name for file in target.glob("cli-*.cjs")], ["cli-signatures.cjs"])
                self.assertEqual((target / "wsl-nat.cjs").is_file(), wsl_nat)

    def test_native_lab_bridge_covers_the_existing_settings_commands(self):
        settings = (PROJECT_ROOT / 'lab/settings-preload.cjs').read_text()
        commands = set(re.findall(r"ipcRenderer\.invoke\('agy-lab:([^']+)'", settings))
        allowed = set(re.findall(r"'([^']+)'", LAB_PRELOAD_SNIPPET.split('const COMMANDS = new Set([')[1].split(']);')[0]))
        self.assertLessEqual(commands, allowed)

    def test_lab_pick_retention_uses_the_snapshot_before_applying_the_patch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'dist').mkdir()
            storage = root / 'dist' / 'storage.js'
            loop = "            for (const [key, value] of Object.entries(changes)) {"
            storage.write_text("const currentItems = await read();\n" + loop + "}", encoding="utf-8")
            patch_lab_pick_retention(root)
            source = storage.read_text(encoding="utf-8")
            self.assertLess(source.index(".retainPicks(currentItems, changes)"), source.index(loop))
            with self.assertRaises(RuntimeError):
                patch_lab_pick_retention(root)

    def test_module_requiring_an_excluded_cli_module_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            source.mkdir()
            (source / "main.cjs").write_text("require('./cli-store.cjs');\n")
            (source / "cli-store.cjs").write_text("module.exports = {};\n")
            with self.assertRaisesRegex(RuntimeError, "main.cjs -> cli-store.cjs"):
                copy_lab(source, Path(directory) / "lab", wsl_nat=False)

    def test_webview_sandbox_patch_allows_only_shared_brain_link_and_skips_old_runtimes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            dist = root / "dist"
            dist.mkdir()
            # Older runtimes without the webview sandbox modules remain buildable.
            patch_webview_sandbox(root)

            download_anchor = (
                "        if (st) {\n"
                "            if (st.isSymbolicLink()) {\n"
                "                throw new Error(`brainDownloadsDir rejects symbolic link segment: \"${levelDir}\"`);\n"
                "            }\n"
                "            if (!st.isDirectory()) {\n"
                "                throw new Error(`brainDownloadsDir segment is not a directory: \"${levelDir}\"`);\n"
                "            }\n"
                "        }\n"
            )
            upload_anchor = (
                "        if (st.isSymbolicLink() || !st.isDirectory()) {\n"
                "            throw new Error(`sandboxUploadsDir rejects symlink or non-directory segment: \"${levelDir}\"`);\n"
                "        }\n"
            )
            download_file = dist / "webviewDownloadRouting.js"
            upload_file = dist / "webviewUploadValidation.js"
            download_file.write_text(download_anchor, encoding="utf-8")
            upload_file.write_text(upload_anchor, encoding="utf-8")

            patch_webview_sandbox(root)
            self.assertIn(
                "levelDir === hierarchyDirs[0] && require('./lab/history-sync.cjs').isSharedBrainLink(levelDir)",
                download_file.read_text(encoding="utf-8"),
            )
            upload_source = upload_file.read_text(encoding="utf-8")
            self.assertIn(
                "levelDir === brainDir && require('./lab/history-sync.cjs').isSharedBrainLink(levelDir)",
                upload_source,
            )
            self.assertIn("else if (st.isSymbolicLink() || !st.isDirectory())", upload_source)

            # Applying twice must fail fast rather than silently accepting stale anchors.
            with self.assertRaises(RuntimeError):
                patch_webview_sandbox(root)

            # A present module with an unrecognized anchor must also fail fast.
            download_file.unlink()
            upload_file.write_text("// changed upstream\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "shared brain upload validation"):
                patch_webview_sandbox(root)


if __name__ == "__main__":
    unittest.main()
