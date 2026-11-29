import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import nullcontext
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from package_windows import (MAINTENANCE, UPGRADE_FIXTURE_OBSOLETE, UPGRADE_FIXTURE_VERSION,
                             create_upgrade_fixture, find_makensis, nsis_source, nsis_string,
                             package_windows, payload_inventory)
import package_windows as windows_packager
from release_common import sha256_file


def fixture(root):
    for relative, contents in {
        "Antigravity Lab.exe": b"MZapplication",
        "resources/app.asar": b"fixture application archive",
        "resources/bin/language_server.exe": b"MZlanguage server",
        "locales/en-US.pak": b"fixture locale",
    }.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)


class WindowsPackageTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.app = self.root / "built application"
        self.app.mkdir()
        fixture(self.app)
        self.output = self.root / "output"
        self.compiler = self.root / "makensis"
        self.compiler.write_bytes(b"fixture compiler")
        source_root = patch('package_windows._compiler_source_root', side_effect=lambda app: nullcontext(app))
        source_root.start()
        self.addCleanup(source_root.stop)

    def compiler_run(self, captured, max_source_length=None):
        def run(arguments, **kwargs):
            if arguments[-1].lstrip("-/").upper() == "VERSION":
                return subprocess.CompletedProcess(arguments, 0, stdout="v3.13\n", stderr="")
            script = Path(arguments[-1])
            definitions = dict(re.findall(r'^!define ([A-Z_]+) "([^"\n]*)"$', script.read_text(encoding="utf-8-sig"), re.MULTILINE))
            manifest = json.loads(Path(definitions["PAYLOAD_MANIFEST"]).read_text(encoding="utf-8"))
            include = Path(definitions["PAYLOAD_INCLUDE"]).read_text(encoding="utf-8-sig")
            sources = [Path(match.group(1)) for line in include.splitlines()
                       if (match := re.fullmatch(r'File "/oname=.*" "(.*)"', line))]
            captured.update({"definitions": definitions, "manifest": manifest,
                             "include": include})
            # The fixture compiler consumes the generated manifest, so this
            # checks paths, bytes and version transport rather than source text.
            if len(sources) != len(manifest["files"]):
                raise AssertionError("Packager did not include exactly the manifest's files")
            if max_source_length is not None and any(len(str(source)) > max_source_length for source in sources):
                raise OSError("Windows compiler cannot open a source path beyond MAX_PATH")
            contents = {}
            for entry, source in zip(manifest["files"], sources):
                if sha256_file(source) != entry["sha256"]:
                    raise AssertionError("Packager emitted an incorrect payload digest")
                contents[entry["path"]] = source.read_bytes()
            captured["contents"] = contents
            Path(definitions["SETUP_OUTPUT"]).write_bytes(b"MZfixture compiled installer")
            return subprocess.CompletedProcess(arguments, 0)
        return run

    def test_generates_normalized_metadata_and_exact_payload_without_modifying_source(self):
        before = payload_inventory(self.app)
        captured = {}
        with patch("package_windows.subprocess.run", side_effect=self.compiler_run(captured)):
            result = package_windows(self.app, "v1.2.3-rc.1+build.7", self.output, self.compiler)
        self.assertEqual(result.name, "agy-lab-1.2.3-rc.1+build.7-windows-x64-setup.exe")
        self.assertTrue(result.read_bytes().startswith(b"MZ"))
        self.assertEqual(captured["definitions"]["APP_VERSION"], "1.2.3-rc.1+build.7")
        self.assertEqual(captured["definitions"]["WINDOWS_VERSION"], "1.2.3.0")
        self.assertEqual(captured["manifest"]["id"], "com.local.agy-lab")
        self.assertEqual(captured["manifest"]["version"], "1.2.3-rc.1+build.7")
        self.assertEqual(captured["manifest"]["files"], before)
        self.assertEqual(payload_inventory(self.app), before)
        self.assertEqual(list(self.output.iterdir()), [result])

    def test_refuses_existing_output_without_overwriting_it(self):
        self.output.mkdir()
        existing = self.output / "agy-lab-1.2.3-windows-x64-setup.exe"
        existing.write_bytes(b"preserve existing installer")
        with self.assertRaises(FileExistsError):
            package_windows(self.app, "1.2.3", self.output, self.compiler)
        self.assertEqual(existing.read_bytes(), b"preserve existing installer")

    def test_enhanced_installer_keeps_the_same_app_identity_and_install_inventory(self):
        captured = {}
        with patch('package_windows.subprocess.run', side_effect=self.compiler_run(captured)):
            result = package_windows(self.app, '1.2.3', self.output, self.compiler, 'enhanced')
        self.assertEqual(result.name, 'agy-lab-1.2.3-enhanced-windows-x64-setup.exe')
        self.assertEqual(captured['manifest']['id'], 'com.local.agy-lab')
        self.assertEqual(captured['manifest']['edition'], 'enhanced')
        self.assertEqual(captured['manifest']['files'], payload_inventory(self.app))

    def test_accepts_release_metadata_as_owned_payload(self):
        metadata = self.app / ".agy-lab-release.json"
        metadata.write_text(json.dumps({"version": "1.2.3", "platform": "windows", "arch": "x64"}) + "\n", encoding="utf-8")
        captured = {}
        with patch("package_windows.subprocess.run", side_effect=self.compiler_run(captured)):
            result = package_windows(self.app, "1.2.3", self.output, self.compiler)
        self.assertTrue(result.is_file())
        self.assertEqual(captured["contents"][metadata.name], metadata.read_bytes())
        entries = {entry["path"]: entry["sha256"] for entry in captured["manifest"]["files"]}
        self.assertEqual(entries[metadata.name], sha256_file(metadata))

    def test_compiles_deep_payload_through_short_source_without_changing_inventory(self):
        deep = self.root / ('workspace-' + 'x' * 75) / ('project-' + 'y' * 75) / ('build-' + 'z' * 35)
        deep.mkdir(parents=True)
        previous = self.app
        self.app = deep / 'Antigravity Lab'
        previous.rename(self.app)
        short = self.root / 'short-source'
        shutil.copytree(self.app, short)
        before = payload_inventory(self.app)
        self.assertTrue(all(len(str(self.app / entry['path'])) > 259 for entry in before))
        captured = {}
        with patch('package_windows._compiler_source_root', return_value=nullcontext(short)) as source_root:
            with patch('package_windows.subprocess.run', side_effect=self.compiler_run(captured, max_source_length=259)):
                result = package_windows(self.app, '1.2.3', self.output, self.compiler)
        source_root.assert_called_once_with(self.app.resolve())
        self.assertTrue(result.is_file())
        self.assertEqual(captured['manifest']['files'], before)
        self.assertEqual(payload_inventory(self.app), before)

    def test_creates_old_upgrade_fixture_with_owned_obsolete_file(self):
        captured = {}
        with patch("package_windows.subprocess.run", side_effect=self.compiler_run(captured)):
            result = create_upgrade_fixture(self.output, self.compiler)
        self.assertEqual(result.name, "agy-lab-0.0.0-0-windows-x64-setup.exe")
        self.assertEqual(captured["manifest"]["version"], UPGRADE_FIXTURE_VERSION)
        self.assertEqual(captured["definitions"]["WINDOWS_VERSION"], "0.0.0.0")
        self.assertEqual(set(captured["contents"]), {
            "Antigravity Lab.exe", "resources/app.asar", "resources/bin/language_server.exe",
            UPGRADE_FIXTURE_OBSOLETE,
        })
        self.assertIn(b"obsolete", captured["contents"][UPGRADE_FIXTURE_OBSOLETE])
        self.assertTrue(captured["contents"]["Antigravity Lab.exe"].startswith(b"MZ: synthetic"))
        self.assertTrue(captured["contents"]["resources/bin/language_server.exe"].startswith(b"MZ: synthetic"))
        self.assertEqual(list(self.output.iterdir()), [result])

    def test_upgrade_fixture_does_not_overwrite_existing_installer(self):
        self.output.mkdir()
        existing = self.output / "agy-lab-0.0.0-0-windows-x64-setup.exe"
        existing.write_bytes(b"preserve existing fixture")
        with self.assertRaises(FileExistsError):
            create_upgrade_fixture(self.output, self.compiler)
        self.assertEqual(existing.read_bytes(), b"preserve existing fixture")
        self.assertEqual(list(self.output.iterdir()), [existing])

    def test_refuses_output_inside_payload(self):
        with self.assertRaisesRegex(ValueError, "outside"):
            package_windows(self.app, "1.2.3", self.app / "release", self.compiler)
        self.assertFalse((self.app / "release").exists())

    def test_refuses_missing_application_components(self):
        (self.app / "resources/bin/language_server.exe").unlink()
        with self.assertRaisesRegex(ValueError, "language server"):
            payload_inventory(self.app)

    def test_refuses_reserved_installer_state_files(self):
        for name in ("Uninstall.exe", ".agy-lab-owner.json", ".agy-lab-owner.json.new", ".agy-lab-payload.json", ".agy-lab-maintenance.ps1"):
            with self.subTest(name=name):
                path = self.app / name
                path.write_bytes(b"unowned metadata")
                try:
                    with self.assertRaisesRegex(ValueError, "ownership"):
                        payload_inventory(self.app)
                finally:
                    path.unlink()

    @unittest.skipIf(os.name == "nt", "Windows itself refuses these filename fixtures")
    def test_refuses_windows_unsafe_names_and_case_collisions(self):
        for name in ("bad:name", "file.", "file ", "NUL.txt", "COM1", "bad\\path"):
            with self.subTest(name=name):
                path = self.app / name
                path.write_bytes(b"unsafe")
                try:
                    with self.assertRaisesRegex(ValueError, "Unsafe Windows"):
                        payload_inventory(self.app)
                finally:
                    path.unlink()
        (self.app / "ANTIGRAVITY LAB.EXE").write_bytes(b"case alias")
        with self.assertRaisesRegex(ValueError, "collision"):
            payload_inventory(self.app)

    def test_refuses_payload_links(self):
        link = self.app / "linked-file"
        try:
            link.symlink_to(self.app / "resources/app.asar")
        except (OSError, NotImplementedError):
            self.skipTest("Creating links is unavailable in this environment")
        with self.assertRaisesRegex(ValueError, "link or reparse"):
            payload_inventory(self.app)

    def test_refuses_unpinned_compiler(self):
        completed = subprocess.CompletedProcess([], 0, stdout="v3.12\n", stderr="")
        with patch("package_windows.subprocess.run", return_value=completed):
            with self.assertRaisesRegex(RuntimeError, "Expected NSIS 3.13"):
                find_makensis(self.compiler)

    def test_refuses_compiler_success_without_executable(self):
        def run(arguments, **kwargs):
            return subprocess.CompletedProcess(arguments, 0, stdout="v3.13\n", stderr="")
        with patch("package_windows.subprocess.run", side_effect=run):
            with self.assertRaisesRegex(RuntimeError, "did not produce"):
                package_windows(self.app, "1.2.3", self.output, self.compiler)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_refuses_payload_changed_during_compilation(self):
        compile_fixture = self.compiler_run({})
        def run(arguments, **kwargs):
            result = compile_fixture(arguments, **kwargs)
            if arguments[-1].lstrip("-/").upper() != "VERSION":
                (self.app / "resources/app.asar").write_bytes(b"concurrent modification")
            return result
        with patch("package_windows.subprocess.run", side_effect=run):
            with self.assertRaisesRegex(RuntimeError, "changed while packaging"):
                package_windows(self.app, "1.2.3", self.output, self.compiler)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_escapes_nsis_literals_and_rejects_control_characters(self):
        self.assertEqual(nsis_string('file $name "quoted"'), 'file $$name $\\"quoted$\\"')
        self.assertEqual(nsis_source('source $name'), 'source $name')
        with self.assertRaises(ValueError):
            nsis_string("path\nwith control character")
        with self.assertRaises(ValueError):
            nsis_source("path/${NSISDIR}/file")


class WindowsSourceMappingTest(unittest.TestCase):
    def setUp(self):
        self.app = PureWindowsPath(r'D:\verified application')
        self.devices = {}
        self.commands = []
        self.start_patch(patch.dict(os.environ, {'SystemRoot': r'C:\Windows'}))
        self.drives = self.start_patch(patch('package_windows._logical_drive_mask', return_value=(1 << 2) | (1 << 3)))
        self.start_patch(patch('package_windows._query_dos_device', side_effect=lambda drive: self.devices.get(drive)))
        self.runner = self.start_patch(patch('package_windows.subprocess.run', side_effect=self.run_subst))

    def start_patch(self, patcher):
        value = patcher.start()
        self.addCleanup(patcher.stop)
        return value

    def run_subst(self, arguments, **kwargs):
        self.commands.append(arguments)
        drive = arguments[1]
        if arguments[2] == '/D':
            self.devices.pop(drive)
        else:
            if drive in self.devices:
                return subprocess.CompletedProcess(arguments, 1, stdout='', stderr='occupied')
            self.devices[drive] = '\\??\\' + arguments[2]
        return subprocess.CompletedProcess(arguments, 0, stdout='', stderr='')

    def test_maps_verified_source_and_removes_own_mapping(self):
        with windows_packager._temporary_subst(self.app) as source:
            self.assertEqual(source, PureWindowsPath('Z:\\'))
            self.assertEqual(self.devices['Z:'], '\\??\\' + str(self.app))
        self.assertEqual(self.devices, {})
        self.assertEqual(self.commands[-1][1:], ['Z:', '/D'])

    def test_cleans_mapping_after_compiler_failure(self):
        with self.assertRaisesRegex(RuntimeError, 'compiler failure'):
            with windows_packager._temporary_subst(self.app):
                raise RuntimeError('compiler failure')
        self.assertEqual(self.devices, {})
        self.assertEqual(self.commands[-1][1:], ['Z:', '/D'])

    def test_preserves_an_existing_drive_mapping(self):
        self.devices['Z:'] = r'\??\E:\another application'
        self.drives.return_value |= 1 << (ord('Z') - ord('A'))
        with windows_packager._temporary_subst(self.app) as source:
            self.assertEqual(source, PureWindowsPath('Y:\\'))
        self.assertEqual(self.devices, {'Z:': r'\??\E:\another application'})
        self.assertFalse(any(command[1] == 'Z:' for command in self.commands))

    def test_does_not_remove_a_mapping_replaced_by_another_owner(self):
        foreign = r'\??\E:\another application'
        with self.assertRaisesRegex(RuntimeError, 'no longer belongs'):
            with windows_packager._temporary_subst(self.app):
                self.devices['Z:'] = foreign
        self.assertEqual(self.devices, {'Z:': foreign})
        self.assertFalse(any(command[-1] == '/D' for command in self.commands))

    def test_fails_without_modifying_drives_when_none_are_free(self):
        self.drives.return_value = (1 << 26) - 1
        with self.assertRaisesRegex(RuntimeError, 'free temporary'):
            with windows_packager._temporary_subst(self.app):
                self.fail('No drive should have been yielded')
        self.runner.assert_not_called()


@unittest.skipUnless(os.name == "nt", "Real NSIS/PE metadata acceptance requires Windows")
class RealWindowsCompilerTest(unittest.TestCase):
    def test_maintenance_verifies_payload_without_the_hash_cmdlet(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            install = root / "Programs" / "AGY Lab"
            install.mkdir(parents=True)
            (install / "verified.bin").write_bytes(b"abc")
            (install / "modified.bin").write_bytes(b"modified after packaging")
            # Known SHA-256 of b"abc": the first file must pass before the
            # second file proves that the ownership guard still fails closed.
            digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
            payload = {"schema": 1, "id": "com.local.agy-lab", "version": "1.2.3",
                       "files": [{"path": name, "sha256": digest}
                                 for name in ("verified.bin", "modified.bin")]}
            (install / ".agy-lab-payload.json").write_text(json.dumps(payload), encoding="utf-8")
            helper = root / "maintenance.ps1"
            helper.write_text(MAINTENANCE, encoding="utf-8-sig")
            command = r"""
$ErrorActionPreference = 'Stop'
# Never run this isolated helper check against an existing installation's
# registrations. It writes only into the temporary LOCALAPPDATA below.
foreach ($path in @('Software\Microsoft\Windows\CurrentVersion\Uninstall\com.local.agy-lab', 'Software\Classes\agy-lab')) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path)
    if ($null -ne $key) { $key.Dispose(); exit 77 }
}
function Get-FileHash { throw 'Get-FileHash is unavailable in the installer host.' }
& $env:AGY_TEST_HELPER -Action Commit -InstallDir $env:AGY_TEST_INSTALL
exit $LASTEXITCODE
"""
            completed = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", command],
                                       env={**os.environ, "LOCALAPPDATA": str(root),
                                            "AGY_TEST_HELPER": str(helper), "AGY_TEST_INSTALL": str(install),
                                            "AGY_LAB_INSTALL_LOG": str(root / "maintenance.log")},
                                       capture_output=True, text=True)
            if completed.returncode == 77:
                self.skipTest("An existing AGY Lab registration must be preserved")
            self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
            self.assertIn("Installed payload verification failed: " + str(install / "modified.bin"), completed.stdout)
            self.assertNotIn("Get-FileHash is unavailable", completed.stdout)
            self.assertFalse((install / ".agy-lab-owner.json").exists())

    def test_native_powershell_scripts_parse(self):
        with tempfile.TemporaryDirectory() as temporary:
            helper = Path(temporary) / "maintenance.ps1"
            helper.write_text(MAINTENANCE, encoding="utf-8-sig")
            verifier = Path(__file__).resolve().parent.parent / "scripts/verify_windows.ps1"
            command = "$ErrorActionPreference='Stop'; foreach($path in @($env:AGY_TEST_HELPER,$env:AGY_TEST_VERIFIER)){ $tokens=$null; $errors=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors); if($errors.Count){$errors|Format-List|Out-String|Write-Host; exit 1} }"
            subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", command],
                           env={**os.environ, "AGY_TEST_HELPER": str(helper), "AGY_TEST_VERIFIER": str(verifier)}, check=True)

    def test_compiles_fixture_and_exposes_expected_pe_metadata(self):
        candidate = os.environ.get("AGY_NSIS_COMPILER") or shutil.which("makensis") or shutil.which("makensis.exe")
        if not candidate:
            self.skipTest("NSIS 3.13 is not installed")
        compiler = find_makensis(Path(candidate))
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            app = root / ('workspace-' + 'x' * 75) / ('project-' + 'y' * 75) / 'Antigravity Lab'
            app.mkdir(parents=True)
            fixture(app)
            (app / '.agy-lab-release.json').write_text('{"version":"1.2.3-rc.1"}\n', encoding='utf-8')
            self.assertGreater(len(str(app / 'resources/bin/language_server.exe')), 259)
            result = package_windows(app, "v1.2.3-rc.1", root / "release", compiler)
            command = "$v=(Get-Item -LiteralPath $env:AGY_TEST_INSTALLER).VersionInfo; @{Product=$v.ProductName;Version=$v.ProductVersion;File=$v.FileVersion}|ConvertTo-Json -Compress"
            completed = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", command],
                                       env={**os.environ, "AGY_TEST_INSTALLER": str(result)}, check=True, capture_output=True, text=True)
            metadata = json.loads(completed.stdout)
            self.assertEqual(metadata["Product"], "Antigravity Lab")
            self.assertEqual(metadata["Version"], "1.2.3-rc.1")
            self.assertEqual(metadata["File"], "1.2.3.0")


if __name__ == "__main__":
    unittest.main()
