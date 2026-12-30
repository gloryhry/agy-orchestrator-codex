import importlib.util
import json
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from http.client import HTTPMessage
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from bundle_cli_linux import LINUX_CLI_CAP_PATCHES, LINUX_CLI_LAYOUTS  # noqa: E402
from bundle_login import (  # noqa: E402
    STORAGE_LITERALS, X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer, _x64_originals,
    literal_block, patch_x64_layout,
)
from bundle_base import patch_language_server, patch_wsl_auth_app  # noqa: E402
from bundle_linux_server import (  # noqa: E402
    LINUX_X64_CAP_PATCHES,
    LINUX_X64_LAYOUTS,
    LINUX_X64_SERVER_SHA256,
    ElfX64Image,
)

peer_spec = importlib.util.spec_from_file_location("wsl_http_peer", ROOT / "lab" / "wsl-http-peer.py")
wsl_peer = importlib.util.module_from_spec(peer_spec)
peer_spec.loader.exec_module(wsl_peer)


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

    def code_regions(self):
        yield 0, bytes(self.data)

    def address_slots(self, target_rva):
        return []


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
        for layout in set(LINUX_X64_LAYOUTS.values()) | set(LINUX_CLI_LAYOUTS.values()):
            targets = _x64_originals(layout)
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
        self.assertEqual(set(LINUX_CLI_CAP_PATCHES), set(LINUX_CLI_LAYOUTS))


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


def make_relocated_elf(duplicate=False, unlisted=False):
    """Text at 0 holding the native names and the cave; two service name headers at 0x1000
    whose addresses come from R_X86_64_RELATIVE entries reached through PT_DYNAMIC."""
    data = bytearray(0x400)
    data[:4] = b"\x7fELF"
    data[4], data[5] = 2, 1
    struct.pack_into("<H", data, 18, 62)
    struct.pack_into("<Q", data, 32, 0x40)
    struct.pack_into("<HH", data, 54, 56, 3)
    for index, (kind, offset, vaddr, size) in enumerate(((1, 0, 0, 0x200), (1, 0x200, 0x1000, 0x100), (2, 0x300, 0x1100, 0x40))):
        struct.pack_into("<IIQQQQ", data, 0x40 + 56 * index, kind, 4, offset, vaddr, vaddr, size)
    natives = {"account": (0x100, b"antigravity"), "fallback": (0x110, b".gemini"),
               "plugin": (0x120, b"antigravity.plugins"), "byok": (0x140, b"antigravity.byok")}
    for offset, name in natives.values():
        data[offset:offset + len(name)] = name
    data[0x17F:0x1D0] = b"\xcc" * 0x51
    struct.pack_into("<QQ", data, 0x200, 0, 19)
    struct.pack_into("<QQ", data, 0x210, 0, 16)
    entries = [(0x1000, 8, 0x120), (0x1010, 8, 0x140)] + ([(0x1010, 8, 0x140)] if duplicate else [])
    entries += [(0x1020, 8, 0x140)] if unlisted else []
    for index, entry in enumerate(entries):
        struct.pack_into("<QQq", data, 0x240 + 24 * index, *entry)
    for index, entry in enumerate(((7, 0x1040), (8, 24 * len(entries)), (9, 24), (0, 0))):
        struct.pack_into("<qQ", data, 0x300 + 16 * index, *entry)
    layout = X64Layout(
        cave_rva=0x180, account_rva=0x180, fallback_rva=0x18C, plugin_rva=0x195, byok_rva=0x1A9,
        original_account_rva=0x100, original_fallback_rva=0x110, original_plugin_rva=0x120,
        original_byok_rva=0x140, loads=(), length_loads=(),
        pointers=(X64Pointer(0x1000, "plugin", "synthetic.plugins"), X64Pointer(0x1010, "byok", "synthetic.byok")),
    )
    return data, layout


class RelocatedPointerTest(unittest.TestCase):
    def test_service_name_headers_follow_relative_relocations(self):
        import io
        data, layout = make_relocated_elf()
        stream = io.BytesIO(bytes(data))
        patch_x64_layout(ElfX64Image(stream), layout, empty_byte=0xCC)
        image = ElfX64Image(stream)
        for pointer, name in zip(layout.pointers, (b"agy-lab-001.plugins", b"agy-lab-001.byok")):
            address = image.read_address(pointer.rva)
            self.assertEqual(image.read_rva(address, len(name) + 1), name + b"\0")
        # The loader ignores the in-place word; only the relocation addend changes.
        self.assertEqual(image.read_rva(0x1000, 16), struct.pack("<QQ", 0, 19))

    def test_ambiguous_relocation_is_refused_before_any_write(self):
        import io
        data, layout = make_relocated_elf(duplicate=True)
        stream = io.BytesIO(bytes(data))
        with self.assertRaisesRegex(ValueError, "relative relocation"):
            patch_x64_layout(ElfX64Image(stream), layout, empty_byte=0xCC)
        self.assertEqual(stream.getvalue(), bytes(data))

    def test_unlisted_relocated_service_name_is_refused_before_any_write(self):
        import io
        data, layout = make_relocated_elf(unlisted=True)
        stream = io.BytesIO(bytes(data))
        with self.assertRaisesRegex(ValueError, "byok storage name is also used at 0x1020"):
            patch_x64_layout(ElfX64Image(stream), layout, empty_byte=0xCC)
        self.assertEqual(stream.getvalue(), bytes(data))


class X64LayoutPatchTest(unittest.TestCase):
    def test_trap_filled_cave_is_accepted(self):
        data, layout = populated_flat(0xCC)
        patch_x64_layout(FlatImage(data), layout, empty_byte=0xCC)
        names = literal_block(STORAGE_LITERALS, set())[0]
        self.assertEqual(data[layout.cave_rva:layout.cave_rva + len(names)], names)

    def test_unlisted_plugin_name_load_is_refused_before_any_write(self):
        data, layout = populated_flat(0xCC)
        data[0x90:0x97] = lea(0x40, 0x90)
        original = bytes(data)
        with self.assertRaisesRegex(ValueError, "plugin storage name is also used at 0x90"):
            patch_x64_layout(FlatImage(data), layout, empty_byte=0xCC)
        self.assertEqual(bytes(data), original)

    def test_zero_filled_cave_is_rejected(self):
        data, layout = populated_flat(0)
        with self.assertRaisesRegex(ValueError, "credential storage literal region is not empty"):
            patch_x64_layout(FlatImage(data), layout, empty_byte=0xCC)


WSL_EXEC = 'ANTIGRAVITY_VSCODE_HOST=1 exec "${wsl.binaryPath}" "$@"'
WSL_BOOTSTRAP = '''const wslBootstrap = wslEnvExports
    ? `eval "$${wsl_1.WSL_ENV_EXPORTS_VAR}"; unset ${wsl_1.WSL_ENV_EXPORTS_VAR}; ANTIGRAVITY_VSCODE_HOST=1 exec "${wsl.binaryPath}" "$@"`
    : `ANTIGRAVITY_VSCODE_HOST=1 exec "${wsl.binaryPath}" "$@"`;
'''
LAB_WSL_EXEC = "ANTIGRAVITY_AUTH_SUCCESS_APP=antigravity-cli " + WSL_EXEC


class WslDesktopLaunchTest(unittest.TestCase):
    def test_patched_launch_keeps_native_auth_and_closes_each_relay(self):
        native = r"""
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
process.env = {};
let shellEnv = {};
let distroExports = '';
const shellEnvReads = { take: async () => shellEnv };
const wsl_1 = { WSL_ENV_EXPORTS_VAR: 'AGY_WSL_ENV_EXPORTS', wslShellArgs: (_distro, script) => [script] };
const lsDefaults_1 = { LS_CLOUD_CODE_ENDPOINT: 'https://google.example', baseLsArgs: () => ['--cloud_code_endpoint', 'https://google.example'] };
const authBootstrap_1 = { appendWslAuthEnvForwarding: env => { env.WSLENV = 'native/u'; } };
const LS_RESTART_EXIT_CODE = 42;
let _intentionalTermination = false;
let _lsProcess;
let lastSpawn;
function clearLsProcess() { _lsProcess = null; }
async function startLanguageServer(port, csrf, options = {}) {
    const { hostBridgeUrl, hostBridgeToken, wsl } = options;
    const [loginShellEnv, wslEnvExports] = await Promise.all([
        shellEnvReads.take(),
        wsl
            ? Promise.resolve(distroExports)
            : Promise.resolve(''),
    ]);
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
        let spawnArgs = args;
        if (wsl) {
            /* wslBootstrap */
            spawnArgs = (0, wsl_1.wslShellArgs)(wsl.distro, wslBootstrap, args);
            (0, authBootstrap_1.appendWslAuthEnvForwarding)(env);
        }
        _lsProcess = new EventEmitter();
        const stdin = [];
        _lsProcess.stdin = { write: value => stdin.push(value), end: () => stdin.push('closed') };
        lastSpawn = { args, env, stdin, spawnArgs };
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
    const options = { wsl: { distro: 'Ubuntu', binaryPath: '/test/language_server' }, hostBridgeUrl: 'http://127.0.0.1:8005', hostBridgeToken: 'test-auth' };
    const relay = require('./lab/wsl.cjs');
    const handle = await startLanguageServer(0, 'test-csrf', options);
    assert.deepEqual(relay.sessions[0].requested, ['Ubuntu', 'http://127.0.0.1:8000', 'https://google.example',
        { hostBridgeUrl: options.hostBridgeUrl }]);
    const cloudFlag = lastSpawn.args.indexOf('--cloud_code_endpoint');
    assert.notEqual(cloudFlag, -1);
    assert.equal(lastSpawn.args[cloudFlag + 1], 'http://127.0.0.1:8007');
    assert.ok(lastSpawn.args.includes('--host_bridge_url=http://127.0.0.1:8006'));
    assert.ok(lastSpawn.args.includes('--read_host_bridge_token_from_stdin'));
    assert.deepEqual(lastSpawn.stdin, ['test-auth\n']);
    assert.equal(lastSpawn.env.WSLENV, 'native/u:ANTIGRAVITY_AUTH_SUCCESS_APP/u');
    assert.equal(lastSpawn.env.ANTIGRAVITY_AUTH_SUCCESS_APP, 'antigravity-cli');
    assert.equal(lastSpawn.env.AGY_LAB_REVIEW_INTERVAL, undefined);
    assert.deepEqual(lastSpawn.spawnArgs, ['unset AGY_LAB_REVIEW_INTERVAL; ANTIGRAVITY_AUTH_SUCCESS_APP=antigravity-cli ANTIGRAVITY_VSCODE_HOST=1 exec "/test/language_server" "$@"']);
    assert.equal(lastSpawn.env.AGY_LAB_GEMINI_API_URL, undefined);
    assert.equal(lastSpawn.env.HTTP_PROXY, undefined);
    assert.equal(lastSpawn.env.http_proxy, undefined);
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
    assert.equal(lastSpawn.env.ANTIGRAVITY_AUTH_SUCCESS_APP, 'antigravity-cli');
    assert.ok(lastSpawn.args.includes('--host_bridge_url=http://127.0.0.1:8005'));
    assert.equal(lastSpawn.env.AGY_LAB_GEMINI_API_URL, 'http://127.0.0.1:8000');
    assert.equal(lastSpawn.env.HTTP_PROXY, 'http://127.0.0.1:8010');
    const proxy = require('./lab/proxy-desktop.cjs');
    assert.equal(proxy.lookups, 1);
    proxy.failLookup = true;
    shellEnv = { https_proxy: 'http://shell.invalid:8118' };
    await startLanguageServer(0, 'test-csrf', { ...options, wsl: null });
    assert.equal(lastSpawn.env.https_proxy, 'http://shell.invalid:8118');
    assert.equal(lastSpawn.env.AGY_LAB_GEMINI_API_URL, 'http://127.0.0.1:8000');
    assert.equal(lastSpawn.env.HTTP_PROXY, undefined);
    assert.equal(proxy.lookups, 1);
    assert.equal(relay.sessions.length, 4);
    if (process.platform !== 'win32') {
        shellEnv = { HTTP_PROXY: 'http://parent.invalid:3128', http_proxy: 'http://parent.invalid:3129' };
        const linuxOptions = { ...options, wsl: { ...options.wsl, binaryPath: '/bin/sh' } };
        const reviewUserData = require('electron').app.getPath('userData');
        const review = require('./lab/orchestrator-review.cjs');
        const runShellCase = async (distroApp, interval, exportReview) => {
            review.writeReviewInterval(reviewUserData, interval);
            const distroProxy = ['http://distro.invalid:8080', 'http://distro.invalid:8081'];
            distroExports = distroApp
                ? `export ANTIGRAVITY_AUTH_SUCCESS_APP=${distroApp}\n`
                  + `${exportReview ? 'export AGY_LAB_REVIEW_INTERVAL=55\n' : ''}`
                  + `export HTTP_PROXY=${distroProxy[0]}\nexport http_proxy=${distroProxy[1]}`
                : (exportReview ? 'export AGY_LAB_REVIEW_INTERVAL=55' : '');
            const launch = await startLanguageServer(0, 'test-csrf', linuxOptions);
            const result = spawnSync('/bin/sh', ['-c', lastSpawn.spawnArgs[0], 'sh', '-c',
                'printf "%s|%s|%s|%s|%s" "$ANTIGRAVITY_AUTH_SUCCESS_APP" "$ANTIGRAVITY_VSCODE_HOST" "$HTTP_PROXY" "$http_proxy" "${AGY_LAB_REVIEW_INTERVAL-unset}"'],
                { env: { ...lastSpawn.env, AGY_WSL_ENV_EXPORTS: distroExports, AGY_LAB_REVIEW_INTERVAL: '99' }, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
            const expectedProxy = distroApp ? distroProxy : [shellEnv.HTTP_PROXY, shellEnv.http_proxy];
            const expectedReview = interval === 30 ? 'unset' : String(interval);
            assert.equal(result.stdout, ['antigravity-cli', '1', ...expectedProxy, expectedReview].join('|'));
            launch.process.emit('exit', 0, null);
            await launch.exitPromise;
        };
        for (const distroApp of ['', 'antigravity', 'agy-lab']) {
            await runShellCase(distroApp, 30, Boolean(distroApp));
        }
        await runShellCase('', 45, false);
        await runShellCase('agy-lab', 45, true);
        await runShellCase('agy-lab', 30, true);
        review.writeReviewInterval(reviewUserData, 30);
    }
    const lsRestart = require('./lab/ls-restart.cjs');
    const restartProc = new EventEmitter();
    restartProc.kill = () => true;
    const manualRestart = lsRestart.createRestarter(() => restartProc, () => {});
    lsRestart.beforeRestart = (...args) => manualRestart.beforeRestart(...args);
    let pendingRanWith;
    const pendingSave = manualRestart.restartWith(async wasRunning => {
        pendingRanWith = wasRunning;
        return 'saved';
    });
    const selfRestart = await shouldRestart(42, null);
    assert.equal(pendingRanWith, true);
    assert.equal(await pendingSave, 'saved');
    assert.equal(selfRestart, true);
    assert.equal(await manualRestart.beforeRestart(), false);
    assert.equal(await shouldRestart(42, null), true);
    assert.equal(await shouldRestart(0, null), false);
    assert.equal(await shouldRestart(42, 'SIGTERM'), false);
    let noProcArg;
    const directResult = await lsRestart.createRestarter(() => null, () => {}).restartWith(wasRunning => {
        noProcArg = wasRunning;
        return 'direct';
    });
    assert.equal(noProcArg, false);
    assert.equal(directResult, 'direct');
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / "dist"
            (runtime / "lab").mkdir(parents=True)
            electron = root / "node_modules" / "electron"
            electron.mkdir(parents=True)
            user_data = root / "user-data"
            user_data.mkdir()
            (electron / "index.js").write_text(
                f"exports.app = {{ getPath: () => {json.dumps(str(user_data))} }};", encoding="utf-8"
            )
            (runtime / "languageServer.js").write_text(native.replace("/* wslBootstrap */", WSL_BOOTSTRAP), encoding="utf-8")
            (runtime / "lab" / "build-info.json").write_text(
                json.dumps({"orchestratorReview": True}), encoding="utf-8"
            )
            shutil.copy2(ROOT / "lab" / "orchestrator-review.cjs", runtime / "lab" / "orchestrator-review.cjs")
            shutil.copy2(ROOT / "lab" / "clone-env.cjs", runtime / "lab" / "clone-env.cjs")
            shutil.copy2(ROOT / "lab" / "ls-restart.cjs", runtime / "lab" / "ls-restart.cjs")
            (runtime / "lab" / "cloud-desktop.cjs").write_text(
                "exports.cloudEndpoint = async () => 'http://127.0.0.1:8000';"
                "exports.geminiEnvironment = url => ({ AGY_LAB_GEMINI_API_URL: url });", encoding="utf-8",
            )
            (runtime / "lab" / "proxy-desktop.cjs").write_text("""
exports.lookups = 0;
exports.languageServerProxyEnv = async ({ env, cloudEndpoint }) => {
    if (cloudEndpoint !== 'http://127.0.0.1:8000') throw new Error('unexpected native cloud endpoint');
    if (env.https_proxy) return { env: {} };
    exports.lookups++;
    if (exports.failLookup) throw new Error('PAC lookup failed');
    return { env: { HTTP_PROXY: 'http://127.0.0.1:8010' } };
};
exports.applyEnv = (env, descriptor) => Object.assign(env, descriptor.env);
""", encoding="utf-8")
            (runtime / "lab" / "wsl.cjs").write_text("""
exports.sessions = [];
exports.prepareServer = async (...requested) => {
    const session = { requested, closed: false };
    exports.sessions.push(session);
    return {
        geminiDir: '/home/fixture/.agy-lab/gemini',
        cloudEndpoint: 'http://127.0.0.1:8007',
        hostBridgeUrl: 'http://127.0.0.1:8006',
        close: () => { session.closed = true; },
        onDisconnect: stop => { session.disconnect = stop; },
    };
};
exports.forwardEnv = (env) => {
    env.WSLENV += ':ANTIGRAVITY_AUTH_SUCCESS_APP/u';
};
""", encoding="utf-8")
            patch_language_server(root, wsl_nat=True)
            result = subprocess.run(["node", str(runtime / "languageServer.js")], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_callback_patch_rejects_unexpected_hook_counts(self):
        for source, expected, found in (("", 1, 0), ("WSL_ENV_EXPORTS_VAR " + WSL_EXEC, 2, 1)):
            with self.subTest(expected=expected):
                with self.assertRaisesRegex(RuntimeError, f"expected {expected} WSL language-server exec hooks, found {found}"):
                    patch_wsl_auth_app(source)

    def test_standard_launch_patch_accepts_parallel_environment_reads(self):
        native = """async function startLanguageServer() {
    const [loginShellEnv, wslEnvExports] = await Promise.all([
        shellEnvReads.take(),
        wsl
            ? resolveWslServerEnvironment()
            : Promise.resolve(''),
    ]);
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
            script.write_text(native.replace("        if (wsl) {\n", "        if (wsl) {\n" + WSL_BOOTSTRAP), encoding="utf-8")
            patch_language_server(app)
            result = script.read_text(encoding="utf-8")
            self.assertEqual(result.count(LAB_WSL_EXEC), 2)
            self.assertIn("    ]);\n    const labCloudEndpoint = await", result)
            self.assertIn("prepareServer(wsl.distro, labCloudEndpoint, lsDefaults_1.LS_CLOUD_CODE_ENDPOINT)", result)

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
            spawn = f'            spawnArgs = (0, wsl_1.wslShellArgs)(wsl.distro, `{WSL_EXEC}`, args);\n'
            script.write_text(native.replace("        if (wsl) {\n", "        if (wsl) {\n" + spawn), encoding="utf-8")
            patch_language_server(app)
            result = script.read_text(encoding="utf-8")
            self.assertEqual(result.count(LAB_WSL_EXEC), 1)
            self.assertIn("prepareServer(wsl.distro, labCloudEndpoint, lsDefaults_1.LS_CLOUD_CODE_ENDPOINT)", result)
            self.assertIn("forwardEnv(env);", result)
            self.assertNotIn("onDisconnect", result)


class WslHttpPeerAuthTest(unittest.TestCase):
    client_port = 55001
    server_port = 55002
    uid = 1000

    @staticmethod
    def linux_row(local_port, remote_port, state, uid):
        return f"   0: 0100007F:{local_port:04X} 0100007F:{remote_port:04X} {state} 0:0 0:0 0 {uid} 0 1234\n"

    def test_linux_checks_client_tuple_owner_and_state(self):
        with tempfile.TemporaryDirectory() as directory:
            proc = Path(directory) / "tcp"
            server_row = self.linux_row(self.server_port, self.client_port, "01", self.uid)
            for state, owner, expected_uid, accepted in (
                ("01", 1000, 1000, True), ("04", 1000, 1000, True), ("05", 1000, 1000, True),
                ("01", 1001, 1000, False), ("01", 0, 0, True), ("06", 0, 0, False),
                ("0A", 1000, 1000, False), ("FF", 1000, 1000, False),
            ):
                with self.subTest(state=state, owner=owner, expected_uid=expected_uid):
                    client_row = self.linux_row(self.client_port, self.server_port, state, owner)
                    proc.write_text("sl local_address rem_address st queues timer retrnsmt uid\n" + server_row + client_row,
                                    encoding="ascii")
                    self.assertEqual(wsl_peer.peer_same_uid_linux(self.client_port, self.server_port, expected_uid, proc), accepted)

    def test_linux_refuses_unknown_or_missing_socket_table_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            proc = Path(directory) / "tcp"
            self.assertFalse(wsl_peer.peer_same_uid_linux(self.client_port, self.server_port, self.uid, proc))
            proc.write_text("header\n" + self.linux_row(self.server_port, self.client_port, "01", self.uid),
                            encoding="ascii")
            self.assertFalse(wsl_peer.peer_same_uid_linux(self.client_port, self.server_port, self.uid, proc))

    def test_darwin_requires_client_tuple_owner_and_active_state_in_one_record(self):
        client = f"127.0.0.1:{self.client_port}"
        server = f"127.0.0.1:{self.server_port}"
        target = f"{client}->{server}"
        for fields, accepted in (
            (f"p42\nu1000\nf4\nn{target}\nTST=ESTABLISHED\n", True),
            (f"p42\nu1000\nf4\nn{target}\nTST=FIN_WAIT_1\n", True),
            (f"p42\nu1000\nf4\nn{target}\nTST=FIN_WAIT_2\n", True),
            (f"p42\nu1000\nf4\nn{target}\nTST=TIME_WAIT\n", False),
            (f"p42\nu1001\nf4\nn{target}\nTST=ESTABLISHED\n", False),
            (f"p42\nu1000\nf4\nn{server}->{client}\nTST=ESTABLISHED\n", False),
            (f"p42\nu1000\nf4\nn{target}\nf5\nTST=ESTABLISHED\n", False),
            (f"p42\nu1000\np43\nf4\nn{target}\nTST=ESTABLISHED\n", False),
            ("", False),
        ):
            with self.subTest(fields=fields):
                self.assertEqual(wsl_peer.parse_darwin_lsof(fields, self.client_port, self.server_port, self.uid), accepted)

    def test_handler_rejects_uid_mismatch_on_cloud_and_host_routes(self):
        def unexpected_open():
            self.fail("Rejected request reached the relay session")

        session = SimpleNamespace(host_bridge=True, open_request=unexpected_open)
        for service, target in (
            ("cloud", "/v1internal:fetchAvailableModels"),
            ("host", "/exa.host_bridge_pb.HostBridgeService/GetUpdateStatus"),
        ):
            with self.subTest(service=service):
                handler = wsl_peer.PeerHandler.__new__(wsl_peer.PeerHandler)
                handler.requestline = f"GET {target} HTTP/1.1"
                handler.request_version = "HTTP/1.1"
                handler.server = SimpleNamespace(server_port=self.server_port, session=session)
                handler.connection = object()
                handler.headers = HTTPMessage()
                handler.headers["Host"] = f"127.0.0.1:{self.server_port}"
                if service == "host":
                    handler.headers["Authorization"] = "Bearer synthetic-fixture"
                handler.wfile = BytesIO()
                with patch.object(wsl_peer, "peer_same_uid", return_value=True):
                    self.assertEqual(handler.request_target(session), (service, target))
                with patch.object(wsl_peer, "peer_same_uid", return_value=False) as check_uid:
                    handler.do_GET()
                check_uid.assert_called_once_with(handler.connection, self.server_port)
                self.assertTrue(handler.close_connection)
                self.assertEqual(handler.wfile.getvalue().splitlines()[0], b"HTTP/1.1 403 Forbidden")


if __name__ == "__main__":
    unittest.main()
