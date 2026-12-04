import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from bundle_login import STORAGE_LITERALS, X64Layout, X64LeaPatch, X64LengthPatch, patch_x64_layout  # noqa: E402
from bundle_base import patch_language_server  # noqa: E402
from bundle_linux_server import (  # noqa: E402
    LINUX_X64_CAP_PATCHES,
    LINUX_X64_LAYOUTS,
    LINUX_X64_SERVER_SHA256,
    ElfX64Image,
)


def make_elf(vaddr=0, filesz=0x80):
    data = bytearray(0x100)
    data[:4] = b"\x7fELF"
    data[4] = 2
    data[5] = 1
    struct.pack_into("<H", data, 18, 62)
    struct.pack_into("<Q", data, 32, 0x40)
    struct.pack_into("<HH", data, 54, 56, 1)
    struct.pack_into("<I", data, 0x40, 1)
    struct.pack_into("<Q", data, 0x48, 0)
    struct.pack_into("<Q", data, 0x50, vaddr)
    struct.pack_into("<Q", data, 0x60, filesz)
    return data


def lea(target_rva, instruction_rva):
    displacement = target_rva - (instruction_rva + 7)
    return b"\x48\x8d\x15" + struct.pack("<i", displacement)


class FlatImage:
    def __init__(self, data):
        self.data = data

    def read_rva(self, rva, size):
        return bytes(self.data[rva:rva + size])

    def write_rva(self, rva, payload):
        self.data[rva:rva + len(payload)] = payload


def synthetic_layout():
    return X64Layout(
        cave_rva=0xC0,
        account_rva=0xC0,
        fallback_rva=0xCC,
        plugin_rva=0xD5,
        original_account_rva=0x20,
        original_fallback_rva=0x30,
        original_plugin_rva=0x40,
        loads=(
            X64LeaPatch(0x60, lea(0x20, 0x60).hex(), "account", "synthetic.account"),
            X64LeaPatch(0x68, lea(0x30, 0x68).hex(), "fallback", "synthetic.fallback"),
            X64LeaPatch(0x70, lea(0x40, 0x70).hex(), "plugin", "synthetic.plugin"),
        ),
        length_loads=(X64LengthPatch(0x78, "48c744245007000000", 5, "synthetic.length"),),
    )


def populated_flat(fill):
    data = bytearray(0x100)
    data[0x20:0x20 + 11] = b"antigravity"
    data[0x30:0x30 + 7] = b".gemini"
    data[0x40:0x40 + 19] = b"antigravity.plugins"
    layout = synthetic_layout()
    for patch in layout.loads:
        data[patch.rva:patch.rva + 7] = bytes.fromhex(patch.expected_hex)
    for patch in layout.length_loads:
        payload = bytes.fromhex(patch.expected_hex)
        data[patch.rva:patch.rva + len(payload)] = payload
    data[layout.cave_rva - 1:layout.cave_rva + 48] = bytes([fill]) * 49
    return data, layout


class LinuxLayoutTest(unittest.TestCase):
    def test_instruction_templates_target_native_literals(self):
        for layout in set(LINUX_X64_LAYOUTS.values()):
            targets = {
                "account": layout.original_account_rva,
                "fallback": layout.original_fallback_rva,
                "plugin": layout.original_plugin_rva,
            }
            for patch in layout.loads:
                with self.subTest(rva=hex(patch.rva), function=patch.function):
                    expected = bytes.fromhex(patch.expected_hex)
                    self.assertEqual(len(expected), 7)
                    displacement = struct.unpack_from("<i", expected, 3)[0]
                    self.assertEqual(patch.rva + 7 + displacement, targets[patch.literal])
            for patch in layout.length_loads:
                immediate = struct.unpack_from("<I", bytes.fromhex(patch.expected_hex), patch.immediate_offset)[0]
                self.assertEqual(immediate, 7)

    def test_supported_version_key_sets_match(self):
        expected = set(LINUX_X64_LAYOUTS)
        self.assertEqual(set(LINUX_X64_CAP_PATCHES), expected)
        self.assertEqual(set(LINUX_X64_SERVER_SHA256), expected)


class ElfImageTest(unittest.TestCase):
    def open_image(self, data):
        import io
        return ElfX64Image(io.BytesIO(bytes(data)))

    def test_first_pt_load_maps_file_offset_zero(self):
        image = self.open_image(make_elf())
        self.assertEqual(image.filesz, 0x80)
        self.assertEqual(image.read_rva(0, 4), b"\x7fELF")
        with self.assertRaises(ValueError):
            image.read_rva(0x70, 0x20)

    def test_rejects_non_elf_and_nonzero_first_load_vaddr(self):
        with self.assertRaises(ValueError):
            self.open_image(bytearray(0x100))
        with self.assertRaises(ValueError):
            self.open_image(make_elf(vaddr=0x1000))


class X64LayoutPatchTest(unittest.TestCase):
    def test_trap_filled_cave_is_accepted(self):
        data, layout = populated_flat(0xCC)
        patch_x64_layout(FlatImage(data), layout, empty_byte=0xCC)
        self.assertEqual(data[layout.cave_rva:layout.cave_rva + len(STORAGE_LITERALS)], STORAGE_LITERALS)

    def test_zero_filled_cave_is_rejected(self):
        data, layout = populated_flat(0)
        with self.assertRaisesRegex(ValueError, "credential storage literal region is not empty"):
            patch_x64_layout(FlatImage(data), layout, empty_byte=0xCC)


class WslDesktopLaunchTest(unittest.TestCase):
    def test_patched_launch_keeps_native_auth_and_closes_each_relay(self):
        native = r"""
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const shellEnvReads = { take: async () => ({}) };
const lsDefaults_1 = { LS_CLOUD_CODE_ENDPOINT: 'https://google.example', baseLsArgs: () => ['--cloud_code_endpoint', 'https://google.example'] };
const authBootstrap_1 = { appendWslAuthEnvForwarding: env => { env.WSLENV = 'native/u'; } };
const LS_RESTART_EXIT_CODE = 42;
let _intentionalTermination = false;
let _lsProcess;
let lastSpawn;
function clearLsProcess() { _lsProcess = null; }
async function startLanguageServer(port, csrf, options = {}) {
    const { hostBridgeUrl, hostBridgeToken, wsl } = options;
    const loginShellEnv = await shellEnvReads.take();
    if (_intentionalTermination) {
        throw new Error('Language server startup aborted during shutdown');
    }
    return new Promise((resolve, reject) => {
        const args = [
            ...lsDefaults_1.baseLsArgs(),
            '--enable_sidecars',
        ];
        const hasHostBridgeToken = Boolean(hostBridgeUrl && hostBridgeToken);
        if (hasHostBridgeToken) {
            args.push(`--host_bridge_url=${hostBridgeUrl}`, '--read_host_bridge_token_from_stdin');
        }
        const env = { ...process.env, ...loginShellEnv };
        if (wsl) {
            (0, authBootstrap_1.appendWslAuthEnvForwarding)(env);
        }
        _lsProcess = new EventEmitter();
        const stdin = [];
        _lsProcess.stdin = { write: value => stdin.push(value), end: () => stdin.push('closed') };
        lastSpawn = { args, env, stdin };
        if (wsl && hasHostBridgeToken) _lsProcess.stdin.write(hostBridgeToken + '\n');
        let resolved = false;
        const rl = { close() {} };
        const timer = setTimeout(() => {
            if (!resolved) {
                resolved = true;
                reject(new Error(`Timeout: language server did not report its port`));
            }
        }, options.timeout ? 1 : 1000);
        const proc = _lsProcess;
        const exitPromise = new Promise(exitResolve => {
            proc.on('exit', (code, signal) => {
                if (_lsProcess === proc) {
                    clearLsProcess();
                }
                exitResolve({ code, signal });
            });
        });
        if (options.timeout) return;
        queueMicrotask(() => {
            if (options.spawnError) return proc.emit('error', new Error('spawn failed'));
            resolved = true;
            clearTimeout(timer);
            resolve({ process: proc, exitPromise });
        });
    });
}
/** Sets whether the termination was intentional */
function markIntentionalTermination(value) { _intentionalTermination = value; }
async function shouldRestart(code, signal) {
        const isSelfRestart = code === LS_RESTART_EXIT_CODE && !signal;
        return isSelfRestart;
}

(async () => {
    const options = { wsl: { distro: 'Ubuntu' }, hostBridgeUrl: 'http://127.0.0.1:8005', hostBridgeToken: 'test-auth' };
    const relay = require('./lab/wsl.cjs');
    const handle = await startLanguageServer(0, 'test-csrf', options);
    assert.deepEqual(relay.sessions[0].requested, ['Ubuntu', 'http://127.0.0.1:8000', 'https://google.example',
        { hostBridgeUrl: options.hostBridgeUrl }]);
    assert.ok(lastSpawn.args.includes('--host_bridge_url=http://127.0.0.1:8006'));
    assert.ok(lastSpawn.args.includes('--read_host_bridge_token_from_stdin'));
    assert.deepEqual(lastSpawn.stdin, ['test-auth\n']);
    assert.equal(lastSpawn.env.WSLENV, 'native/u:HTTP_PROXY/u');
    assert.equal(lastSpawn.env.HTTP_PROXY, 'http://127.0.0.1:8007');
    assert.equal(relay.sessions[0].closed, false);
    relay.sessions[0].disconnect();
    assert.deepEqual(lastSpawn.stdin, ['test-auth\n', 'closed']);
    handle.process.emit('exit', 42, null);
    await handle.exitPromise;
    assert.equal(relay.sessions[0].closed, true);
    await assert.rejects(startLanguageServer(0, 'test-csrf', { ...options, spawnError: true }), /spawn failed/);
    assert.equal(relay.sessions[1].closed, true);
    await assert.rejects(startLanguageServer(0, 'test-csrf', { ...options, timeout: true }), /Timeout/);
    assert.equal(relay.sessions[2].closed, true);
    assert.deepEqual(lastSpawn.stdin, ['test-auth\n', 'closed']);
    markIntentionalTermination(true);
    await assert.rejects(startLanguageServer(0, 'test-csrf', options), /during shutdown/);
    assert.equal(relay.sessions[3].closed, true);
    markIntentionalTermination(false);
    await startLanguageServer(0, 'test-csrf', { ...options, wsl: null });
    assert.ok(lastSpawn.args.includes('--host_bridge_url=http://127.0.0.1:8005'));
    assert.notEqual(lastSpawn.env.HTTP_PROXY, 'http://127.0.0.1:8007');
    assert.equal(relay.sessions.length, 4);
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / "dist"
            (runtime / "lab").mkdir(parents=True)
            electron = root / "node_modules" / "electron"
            electron.mkdir(parents=True)
            (electron / "index.js").write_text("exports.app = { getPath: () => '.' };", encoding="utf-8")
            (runtime / "languageServer.js").write_text(native, encoding="utf-8")
            (runtime / "lab" / "cloud-desktop.cjs").write_text(
                "exports.cloudEndpoint = async () => 'http://127.0.0.1:8000';", encoding="utf-8",
            )
            (runtime / "lab" / "wsl.cjs").write_text("""
exports.sessions = [];
exports.prepareServer = async (...requested) => {
    const session = { requested, closed: false };
    exports.sessions.push(session);
    return {
        geminiDir: '/home/fixture/.agy-lab/gemini',
        cloudEndpoint: 'http://127.0.0.1:8007',
        hostBridgeUrl: 'http://127.0.0.1:8006',
        proxyEnv: 'http://127.0.0.1:8007',
        close: () => { session.closed = true; },
        onDisconnect: stop => { session.disconnect = stop; },
    };
};
exports.forwardEnv = (env, relay) => {
    env.HTTP_PROXY = relay;
    env.WSLENV += ':HTTP_PROXY/u';
};
""", encoding="utf-8")
            patch_language_server(root, wsl_nat=True)
            result = subprocess.run(["node", str(runtime / "languageServer.js")], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_standard_launch_patches_do_not_require_nat_anchors(self):
        native = """async function startLanguageServer() {
    const loginShellEnv = await shellEnvReads.take();
    return new Promise((resolve, reject) => {
        const args = [
            '--enable_sidecars',
        ];
        const env = { ...process.env, ...loginShellEnv };
        if (wsl) {
            (0, authBootstrap_1.appendWslAuthEnvForwarding)(env);
        }
    });
}
async function shouldRestart(code, signal) {
        const isSelfRestart = code === LS_RESTART_EXIT_CODE && !signal;
        return isSelfRestart;
}
"""
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory)
            script = app / "dist" / "languageServer.js"
            script.parent.mkdir()
            script.write_text(native, encoding="utf-8")
            patch_language_server(app)
            result = script.read_text(encoding="utf-8")
            self.assertIn("prepareServer(wsl.distro, labCloudEndpoint, lsDefaults_1.LS_CLOUD_CODE_ENDPOINT)", result)
            self.assertIn("forwardEnv(env);", result)
            self.assertNotIn("onDisconnect", result)


if __name__ == "__main__":
    unittest.main()
