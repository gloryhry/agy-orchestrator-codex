import gzip
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import bundle_base
import bundled_resources as resources
import package_cli_installer as cli
import package_components as pack
import package_installer as desktop
from test_powertools import fixture_release_pin, make_powertools_fixture


class ComponentReleaseTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.output = self.root / "release"
        repo = self.root / "repo"
        repo.mkdir()
        for module in (pack, cli, desktop):
            self.apply(patch.object(module, "PROJECT_ROOT", repo))
        files = [*cli.INSTALL_FILES, "Install.cmd", "Install.command", "SECURITY.md", "README.md", "README.en.md",
                 "package-lock.json", "docs/test.md", "plugins/test.js", "scripts/update_build.py", "scripts/install.py",
                 "scripts/installer_components.py", "scripts/installer_bootstrap.py", "lab/cli-launcher.cjs",
                 *("lab/" + file for file in bundle_base.WSL_HELPER_FILES)]
        for file in files:
            path = repo / file
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture", encoding="utf-8")
        (repo / "package.json").write_text('{"version":"1.4.0"}', encoding="utf-8")
        for args in (["init", "-q"], ["add", "."], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                                                  "commit", "-qm", "offline fixture"]):
            subprocess.run(["git", *args], cwd=repo, check=True)
        client = self.root / "synthetic.json"
        client.write_text('{"installed":{"client_id":"synthetic.invalid"}}', encoding="utf-8")
        self.apply(patch.dict(os.environ, {"AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE": str(client)}))

    def apply(self, mock):
        mock.start()
        self.addCleanup(mock.stop)

    def servers(self, arch, versions):
        paths, hashes = [], {}
        for version in versions:
            path = self.root / f"server-{arch}-{version}"
            path.write_bytes(path.name.encode())
            hashes[version] = hashlib.sha256(path.read_bytes()).hexdigest()
            paths.append(path)
        registry = resources.LINUX_X64_SERVER_SHA256 if arch == "x64" else resources.LINUX_ARM64_SERVER_SHA256
        self.apply(patch.dict(registry, hashes, clear=True))
        return paths

    def test_complete_release_with_independent_components(self):
        pt = make_powertools_fixture(self.root / "pt")
        self.apply(fixture_release_pin(pt))
        x64 = self.servers("x64", ["2.42.0", "2.41.1"])
        arm64 = self.servers("arm64", ["2.42.0"])
        (pack.PROJECT_ROOT / "README.md").write_text("not committed", encoding="utf-8")
        pack.package_components(self.output, linux_server=x64, linux_server_arm64=arm64,
                                powertools_project=pt, powertools_compatible=["2.41.1"])
        manifest = json.loads((self.output / "update-manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["tagName"], "v1.4.0")
        self.assertEqual(manifest["zhCompatible"], [])
        self.assertIn("Antigravity-Lab-CLI-Installer.zip", manifest["assets"])
        components = manifest["components"]
        self.assertEqual(components.pop("core"), "Antigravity-Lab-Core.zip")
        self.assertEqual(set(components), {"powertools", "linuxServer", "googleOAuth"})
        with zipfile.ZipFile(self.output / components["powertools"]["asset"]) as archive:
            self.assertIn("package.json", archive.namelist())
        old = self.output / components["linuxServer"]["2.41.1"]["x64"]["asset"]
        self.assertEqual(gzip.decompress(old.read_bytes()), x64[1].read_bytes())
        for name in (pack.CORE, pack.STANDARD, pack.LITE, pack.GOOGLE):
            with self.subTest(name=name), zipfile.ZipFile(self.output / name) as archive:
                prefix = "Antigravity-Lab-Installer/"
                self.assertEqual(archive.read(prefix + "README.md"), b"fixture")
                for helper in bundle_base.WSL_HELPER_FILES:
                    self.assertIn(prefix + "lab/" + helper, archive.namelist())
                self.assertNotIn(prefix + bundle_base.INSTALLER_OAUTH_CONFIG.as_posix(), archive.namelist())
                meta = json.loads(archive.read(prefix + "bundled/manifest.json"))
                self.assertIs(meta["component_bootstrap"], True)
                self.assertEqual(meta.get("google_import", False), name == pack.GOOGLE)
                self.assertEqual(meta.get("ssh_disabled", False), name == pack.LITE)
                self.assertEqual(meta["powertools_compatible"], ["2.41.1"])
                self.assertNotIn("zh_compatible", meta)
                self.assertNotIn("powertools_version", meta)
                if name in (pack.STANDARD, pack.GOOGLE):
                    self.assertEqual(meta["ssh_server_version"], "2.42.0")
                    self.assertEqual(meta["ssh_server_arm64_version"], "2.42.0")
                index = json.loads(archive.read(prefix + "bundled/components.json"))
                self.assertEqual(index["labVersion"], "1.4.0")
                self.assertEqual(index["components"], components)
                self.assertEqual(len(index["assets"]), 5)
                for filename, entry in index["assets"].items():
                    self.assertTrue(filename.startswith("agy-component-"))
                    data = (self.output / filename).read_bytes()
                    self.assertEqual(entry, {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})

    def test_released_updaters_select_the_generated_assets(self):
        snapshots = {
            '1.3.14': {'update-core.cjs': '6b6c10e5490cec19d3fdd961f591cae3d1a6bd56'},
            '1.3.15': {'update-core.cjs': 'e879105c1a7ad2bd214c9026a582fb753f7a6283',
                       'updater-components.cjs': '9c76655f1cad17922de0d0f32ecaffcb38957a07'},
        }
        for version, files in snapshots.items():
            directory = self.root / version
            directory.mkdir()
            for name, blob in files.items():
                result = subprocess.run(['git', 'cat-file', 'blob', blob], cwd=Path(__file__).parent, capture_output=True)
                if result.returncode:
                    self.skipTest('Released updater Git objects unavailable in shallow checkout')
                (directory / name).write_bytes(result.stdout)
        pack.package_components(self.output, linux_server=self.servers('x64', ['2.42.0']),
                                linux_server_arm64=self.servers('arm64', ['2.42.0']))
        subprocess.run(['node', '-e', """
            const assert = require('node:assert/strict');
            const raw = require('./release/update-manifest.json');
            for (const labVersion of ['1.3.14', '1.3.15']) {
              const core = require('./' + labVersion + '/update-core.cjs');
              const release = core.normalizeManifest(raw);
              for (const [ssh, googleImport, suffix] of [[true,false,''], [false,false,'-Lite'], [true,true,'-Google-Import']]) {
                const result = core.evaluateDesktopUpdate({
                  release, localSource: {path:'/official', version:'2.42.0'},
                  buildInfo: {labVersion, platform:'darwin', arch:'arm64', antigravityVersion:'2.42.0', ssh, googleImport},
                  neededLinuxServerArches: ssh ? ['arm64'] : [],
                });
                assert.equal(result.canUpdateLabOnly, true);
                const legacyZh = core.evaluateDesktopUpdate({
                  release, localSource: {path:'/official', version:'2.42.0'},
                  buildInfo: {labVersion, platform:'darwin', arch:'arm64', antigravityVersion:'2.42.0', zh: true, ssh, googleImport},
                  neededLinuxServerArches: ssh ? ['arm64'] : [],
                });
                assert.equal(legacyZh.canUpdateLabOnly, true);
                assert.equal(legacyZh.zhIncompatible, true);
                if (labVersion === '1.3.14') {
                  assert.equal(result.asset.name, 'Antigravity-Lab-Installer' + suffix + '.zip');
                } else {
                  assert.equal(result.asset.name, 'Antigravity-Lab-Core.zip');
                  const items = result.componentPlan.items;
                  assert.deepEqual(items.filter(i => i.kind === 'linuxServer').map(i => i.arch), ssh ? ['arm64'] : []);
                  assert.equal(items.some(i => i.kind === 'googleOAuth'), googleImport);
                  assert.equal(items.some(i => i.kind === 'zh'), false);
                  assert.equal(legacyZh.componentPlan.items.some(i => i.kind === 'zh'), false);
                }
              }
            }
        """], cwd=self.root, check=True)

    def test_dirty_packaging_code_and_existing_output_rejected(self):
        (pack.PROJECT_ROOT / "scripts/install.py").write_text("dirty", encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "HEAD"):
            pack.package_components(self.output)
        self.assertFalse(self.output.exists())
        self.output.mkdir()
        with self.assertRaisesRegex(RuntimeError, "新目录"):
            pack.package_components(self.output)

    def test_invalid_server_does_not_publish_partial_release(self):
        bad = self.root / "bad"
        bad.write_bytes(b"unregistered")
        with self.assertRaisesRegex(RuntimeError, "哈希未登记"):
            pack.package_components(self.output, linux_server=[bad])
        self.assertFalse(self.output.exists())
