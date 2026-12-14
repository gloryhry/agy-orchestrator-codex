import hashlib
import io
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import subprocess
import shutil
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from bundle_linux import ELF64Image, VERSIONS, patch_login_linux, patch_context_linux
from bundle_base import extract_zip_safely
from platform_linux import identify_verified_source, tree_sha256, discover_source
from install_linux import install, uninstall, check_owned, desktop_entry, apparmor_profile


def elf_fixture():
    d = bytearray(0x800)
    d[:7] = b'\x7fELF\x02\x01\x01'
    struct.pack_into('<HHI', d, 16, 3, 62, 1)
    struct.pack_into('<Q', d, 32, 64)
    struct.pack_into('<HHH', d, 52, 64, 56, 1)
    struct.pack_into('<II6Q', d, 64, 1, 5, 0x200, 0x1000, 0, 0x600, 0x700, 0x1000)
    return d


def fixture_layout(d):
    def put(addr, b): d[addr-0x1000+0x200:addr-0x1000+0x200+len(b)] = b
    originals = {'account': '0x1100', 'fallback': '0x1120', 'plugin': '0x1140'}
    for key, value in [('account', b'antigravity'), ('fallback', b'.gemini'), ('plugin', b'antigravity.plugins')]: put(int(originals[key], 16), value)
    loads = []
    for i, key in enumerate(originals):
        addr = 0x1200+i*16
        b = b'\x48\x8d\x15'+struct.pack('<i', int(originals[key], 16)-addr-7)
        put(addr, b); loads.append({'address': hex(addr), 'bytes': b.hex(), 'literal': key})
    length = bytes.fromhex('48c744245007000000'); put(0x1240, length)
    cap = bytes.fromhex('8b54244c81fa00e80300be00e803000f42f289742450'); put(0x1280, cap)
    return {'cave': '0x1300', 'originals': originals, 'loads': loads,
            'lengths': [{'address':'0x1240','bytes':length.hex()}],
            'context':{'address':'0x1280','bytes':cap.hex(),'selection_offset':15}}


class LinuxTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_elf_mapping_and_bss_bounds(self):
        image = ELF64Image(io.BytesIO(elf_fixture()))
        self.assertEqual(image.offset(0x1100, 4), 0x300)
        for addr, size in [(0x0, 4), (0x1600, 1), (0x15ff, 2), (0x1100, 0)]:
            with self.assertRaises(ValueError): image.offset(addr, size)

    def test_wrong_arch_truncation_and_permissions(self):
        for mutation in ['arch', 'short', 'segment', 'permissions']:
            d = elf_fixture()
            if mutation == 'arch': struct.pack_into('<H', d, 18, 183)
            if mutation == 'short': d = d[:30]
            if mutation == 'segment': struct.pack_into('<Q', d, 64+32, 0x900)
            if mutation == 'permissions': struct.pack_into('<I', d, 68, 4)
            with self.assertRaises(ValueError): ELF64Image(io.BytesIO(d)).offset(0x1100, 4, True)

    def test_login_and_cap_patches_preserve_length(self):
        d = elf_fixture(); layout = fixture_layout(d); p = self.root/'server'; p.write_bytes(d)
        patch_login_linux(p, 'synthetic', layout); patch_context_linux(p, 'synthetic', layout)
        after = p.read_bytes(); image = ELF64Image(io.BytesIO(after))
        self.assertEqual(len(after), len(d))
        for load in layout['loads']:
            addr = int(load['address'],16); target = addr+7+struct.unpack('<i', image.read(addr+3,4))[0]
            self.assertTrue(image.read(target, 8).startswith((b'agy-lab-', b'.agy-lab')))
        self.assertEqual(image.read(0x1245,4), struct.pack('<I',8))
        self.assertEqual(image.read(0x128f,3), bytes.fromhex('8bf290'))
        self.assertEqual(image.read(0x1100,11), b'antigravity')

    def test_login_patch_accepts_registered_trap_padding_and_preserves_guards(self):
        from bundle_linux import STORAGE_LITERALS
        data = elf_fixture()
        layout = fixture_layout(data)
        layout['cave_fill'] = 'cc'
        cave = int(layout['cave'], 16)
        offset = ELF64Image(io.BytesIO(data)).offset(cave, 1)
        data[offset - 1:offset + 48] = b'\xcc' * 49
        server = self.root / 'trap-padded-server'
        server.write_bytes(data)
        patch_login_linux(server, 'synthetic', layout)
        patched = server.read_bytes()
        image = ELF64Image(io.BytesIO(patched))
        self.assertEqual(len(patched), len(data))
        self.assertEqual(image.read(cave, len(STORAGE_LITERALS)), STORAGE_LITERALS)
        self.assertEqual(image.read(cave - 1, 1), b'\xcc')
        self.assertEqual(image.read(cave + len(STORAGE_LITERALS), 1), b'\xcc')
        for invalid in ('', 'cccc', 'not-hex'):
            with self.subTest(fill=invalid):
                server.write_bytes(data)
                with self.assertRaises(ValueError):
                    patch_login_linux(server, 'synthetic', {**layout, 'cave_fill': invalid})
                self.assertEqual(server.read_bytes(), data)

    def test_registered_linux_storage_loads_reference_the_recorded_literals(self):
        for version, entry in VERSIONS.items():
            layout = entry['patches']
            for load in layout['loads']:
                with self.subTest(version=version, function=load['function']):
                    instruction = bytes.fromhex(load['bytes'])
                    self.assertEqual(len(instruction), 7)
                    address = int(load['address'], 16)
                    displacement = struct.unpack_from('<i', instruction, 3)[0]
                    self.assertEqual(address + 7 + displacement, int(layout['originals'][load['literal']], 16))

    def test_mismatch_never_partially_writes(self):
        for address in [0x1100, 0x1220, 0x1240, 0x1300]:
            d = elf_fixture(); layout = fixture_layout(d); d[address-0xe00] ^= 1
            p = self.root/'server'; p.write_bytes(d)
            with self.assertRaises(ValueError): patch_login_linux(p, 'synthetic', layout)
            self.assertEqual(p.read_bytes(),d)
        with self.assertRaises(ValueError): patch_login_linux(p, '99.0')
        with self.assertRaises(ValueError): patch_context_linux(p, '99.0')

    def test_registered_patch_layouts(self):
        for version, entry in VERSIONS.items():
            self.assertEqual(len(entry['patches']['loads']),12, version)
            self.assertEqual(len(entry['patches']['lengths']),2, version)
            self.assertIn('authclient.NewAuthClient',[x['function'] for x in entry['patches']['loads']])

    def test_archive_modes_and_unsafe_entries(self):
        p = self.root/'electron.zip'
        with zipfile.ZipFile(p,'w') as z:
            item = zipfile.ZipInfo('electron'); item.external_attr = 0o100755<<16; z.writestr(item,b'binary')
        extract_zip_safely(p,self.root/'out',preserve_unix_modes=True)
        self.assertEqual((self.root/'out/electron').stat().st_mode & 0o777,0o755)
        for name, mode in [('../escape',0o100644),('/tmp/escape',0o100644),('link',0o120777)]:
            with zipfile.ZipFile(p,'w') as z:
                item=zipfile.ZipInfo(name);item.external_attr=mode<<16;z.writestr(item,b'/outside')
            with self.assertRaises(RuntimeError): extract_zip_safely(p,self.root/'unsafe')

    def test_input_hashes_and_extra_bin(self):
        (self.root/'antigravity').touch()
        resources = self.root/'resources'; (resources/'bin').mkdir(parents=True)
        (resources/'app.asar.unpacked').mkdir(); (resources/'app.asar.unpacked/a').write_bytes(b'a')
        (resources/'app.asar').write_bytes(b'asar'); (resources/'bin/language_server').write_bytes(elf_fixture())
        entry={'files':{n:hashlib.sha256((resources/n).read_bytes()).hexdigest() for n in ['app.asar','bin/language_server']},'unpacked_sha256':tree_sha256(resources/'app.asar.unpacked')}
        with patch.dict(VERSIONS,{'test':entry},clear=True):
            self.assertEqual(identify_verified_source(self.root),'test')
            (resources/'bin/extra').write_text('extra')
            with self.assertRaises(RuntimeError): identify_verified_source(self.root)
            (resources/'bin/extra').unlink(); (resources/'app.asar.unpacked/a').write_text('changed')
            with self.assertRaises(RuntimeError): identify_verified_source(self.root)
        with patch('platform_linux.shutil.which',return_value=None):
            with self.assertRaises(RuntimeError): discover_source()

    def source(self):
        source=self.root/'source'; source.mkdir()
        (source/'.agy-lab-build.json').write_text(json.dumps({'id':'com.local.agy-lab','platform':'linux','arch':'x64'}))
        for f in ['agy-lab','agy-lab-bin','icon.png']:(source/f).write_text('fixture')
        return source

    def test_install_upgrade_uninstall_and_config_preservation(self):
        source=self.source(); destination=self.root/'中文 空格/app'; data=self.root/'data'; bins=self.root/'bin'
        config=self.root/'user-config'; config.write_text('keep')
        with patch('install_linux.shutil.which',return_value=None):
            install(source,destination,data,bins,register=False)
            check_owned(destination)
            install(source,destination,data,bins,register=False)
            uninstall(destination,register=False)
        self.assertFalse(destination.exists()); self.assertFalse((bins/'agy-lab').is_symlink()); self.assertEqual(config.read_text(),'keep')

    def test_conflicts_do_not_remove_user_files(self):
        source=self.source();dest=self.root/'app';data=self.root/'data';bins=self.root/'bin'; bins.mkdir()
        command=bins/'agy-lab'; command.write_text('user')
        with self.assertRaises(RuntimeError): install(source,dest,data,bins,register=False)
        self.assertEqual(command.read_text(),'user'); command.unlink()
        with patch('install_linux.shutil.which',return_value=None): install(source,dest,data,bins,register=False)
        (dest/'custom').write_text('preserve')
        with self.assertRaises(RuntimeError): uninstall(dest,register=False)
        self.assertEqual((dest/'custom').read_text(),'preserve')

    @unittest.skipUnless(shutil.which('gio'), 'gio is unavailable')
    def test_desktop_launch_preserves_callback_argument(self):
        destination = self.root / '中文 a% b$[x]'
        destination.mkdir()
        result = self.root / 'arguments.json'
        launcher = destination / 'agy-lab'
        launcher.write_text('#!/usr/bin/python3\nimport sys,json,pathlib\npathlib.Path(' + repr(str(result)) + ').write_text(json.dumps(sys.argv[1:]))\n')
        launcher.chmod(0o755)
        entry = self.root / 'lab.desktop'; entry.write_text(desktop_entry(destination))
        uri = 'agy-lab://callback/?code=a%20b&state=test'
        subprocess.run(['gio', 'launch', str(entry), uri], check=True, capture_output=True)
        import time
        deadline = time.monotonic() + 5
        while not result.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(json.loads(result.read_text()), [uri])

    def test_uninstall_preserves_other_mime_handlers(self):
        source=self.source(); destination=self.root/'app'; data=self.root/'data'; bins=self.root/'bin'
        config=self.root/'config'; config.mkdir()
        mime=config/'mimeapps.list'
        with patch('install_linux.shutil.which',return_value=None):
            install(source,destination,data,bins,register=False)
            mime.write_text('[Added Associations]\nx-scheme-handler/agy-lab=com.local.agy-lab.desktop;other.desktop;\ntext/plain=editor.desktop;\n')
            with patch.dict(os.environ,{'XDG_CONFIG_HOME':str(config),'XDG_DATA_HOME':str(data)}), patch('install_linux.mime_query',return_value='com.local.agy-lab.desktop'):
                uninstall(destination)
        self.assertIn('x-scheme-handler/agy-lab=other.desktop;',mime.read_text())
        self.assertIn('text/plain=editor.desktop;',mime.read_text())
        self.assertNotIn('com.local.agy-lab.desktop',mime.read_text())

    def test_desktop_and_apparmor_literal_paths(self):
        path=Path('/tmp/中文 a% b$[x]')
        entry = desktop_entry(path)
        self.assertIn('%%',entry); self.assertIn(' %u\n',entry)
        self.assertIn('Actions=Connections;CloudInventory;ExportErrors;CheckForUpdates;\n', entry)
        for action, flag in [('Connections', '--agy-lab-open-connections'),
                             ('CloudInventory', '--agy-lab-show-cloud-inventory'),
                             ('ExportErrors', '--agy-lab-export-errors'),
                             ('CheckForUpdates', '--agy-lab-check-for-updates')]:
            self.assertIn(f'[Desktop Action {action}]\n', entry)
            self.assertIn(f' {flag}\n', entry)
        self.assertIn('MimeType=x-scheme-handler/agy-lab;\n', entry)
        self.assertIn('\\[x\\]',apparmor_profile(path))
        self.assertNotIn('--no-sandbox',entry)

if __name__ == '__main__': unittest.main()
