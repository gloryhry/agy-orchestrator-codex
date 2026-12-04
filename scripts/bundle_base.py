#!/usr/bin/env python3
"""Shared steps for building the isolated AGY Lab app."""

import hashlib
import json
import os
import plistlib
import re
import shutil
import stat
import subprocess
import zipfile
from pathlib import Path

from bundle_binary import sha256_file


PROJECT_ROOT = Path(__file__).resolve().parent.parent
INSTALLER_OAUTH_CONFIG = Path("build/source/google-oauth-client.json")
DEFAULT_CHECKSUMS = PROJECT_ROOT / "build" / "source" / "electron-44.9.1-SHASUMS256.txt"
ANTIGRAVITY_2360_ASAR_SHA256 = "d2bc25eab00f2ff6f14395e45f13347eef605af5a63f28db7edbfd2ab42a7571"
ANTIGRAVITY_2370_ASAR_SHA256 = "7781b2aa00300902a2a3e2e5f6722eedc32216c290f426b47b767c7ce8c08e5f"
ANTIGRAVITY_UNPACKED_TREE_SHA256 = "6e7ec1d5d3ec795c1690199398b7f8f54527939fe96966de786fc54628f88ecb"
# Visible name only: the profile, keychain entries and URL scheme keep the "AGY Lab" identity.
DISPLAY_NAME = "Antigravity Lab"
BUNDLE_ID = "com.local.agy-lab"
OFFICIAL_REQUIREMENT = (
    '=identifier "com.google.antigravity" and anchor apple generic '
    'and certificate 1[field.1.2.840.113635.100.6.2.6] '
    'and certificate leaf[field.1.2.840.113635.100.6.1.13] '
    'and certificate leaf[subject.OU] = EQHXZ8M8AV'
)
WSL_HELPER_FILES = ("wsl-nat.cjs", "wsl-http-peer.py", "wsl-history.py")
TEAM_BOUND_ENTITLEMENTS = {
    "application-identifier",
    "com.apple.application-identifier",
    "com.apple.developer.team-identifier",
    "com.apple.security.application-groups",
    "keychain-access-groups",
}


def run(*args):
    subprocess.run([str(value) for value in args], check=True)


def tree_sha256(root):
    digest = hashlib.sha256()
    files = sorted(
        (path for path in root.rglob("*") if path.is_file()),
        key=lambda path: [part.lower() for part in path.relative_to(root).parts],
    )
    for path in files:
        digest.update(path.relative_to(root).as_posix().encode("utf-8"))
        digest.update(b"\0")
        digest.update(bytes.fromhex(sha256_file(path)))
    return digest.hexdigest()


def extract_zip_safely(archive, destination, *, preserve_unix_modes=False):
    destination = destination.resolve()
    seen = set()
    with zipfile.ZipFile(archive) as zip_file:
        for member in zip_file.infolist():
            target = (destination / member.filename).resolve()
            mode = member.external_attr >> 16
            if (not target.is_relative_to(destination) or target == destination
                    or "\\" in member.filename or target in seen
                    or stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR)):
                raise RuntimeError(f"Electron archive contains an unsafe path: {member.filename!r}")
            seen.add(target)
            if member.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zip_file.open(member) as source, target.open("wb") as output:
                shutil.copyfileobj(source, output)
            if preserve_unix_modes:
                target.chmod(0o755 if mode & 0o111 else 0o644)


def verified_electron_archive(archive, checksums):
    matches = []
    for line in checksums.read_text(encoding="utf-8").splitlines():
        fields = line.split()
        if len(fields) == 2 and fields[1].lstrip("*") == archive.name:
            matches.append(fields[0])
    if len(matches) != 1:
        raise RuntimeError("Electron checksum manifest has no unique entry for the archive")
    if sha256_file(archive) != matches[0].lower():
        raise RuntimeError("Electron archive checksum does not match the official manifest")


def bundle_chinese(project, renderer_source, scratch, app_root):
    renderer = scratch / "renderer-main.js"
    renderer.write_text(renderer_source, encoding="utf-8")
    run("node", PROJECT_ROOT / "scripts" / "zh_bundle.mjs", project, renderer,
        app_root / "dist" / "lab" / "zh-runtime.js")
    shutil.copy2(project / 'LICENSE', app_root / 'dist' / 'lab' / 'antigravity-zh-LICENSE.txt')


def bundle_context_speed(project, app_root):
    """Copy the patched context panel payload into an enhanced Lab build."""
    project = Path(project).resolve(strict=True)
    payload = app_root / "dist" / "lab" / "context-speed-payload"
    payload.mkdir(parents=True, exist_ok=False)
    required = [project / "plugin.json", project / "README.md", project / "sidecars"]
    if not all(path.exists() and not path.is_symlink() for path in required):
        raise RuntimeError("The context-speed checkout is missing its plugin payload")
    plugin = json.loads((project / 'plugin.json').read_text(encoding='utf-8'))
    sidecar = json.loads((project / 'sidecars/monitor/sidecar.json').read_text(encoding='utf-8'))
    if (plugin.get('name') != 'agy-context-speed' or sidecar.get('command') != 'node'
            or not isinstance(sidecar.get('args'), list) or 'main.mjs' not in sidecar['args']):
        raise RuntimeError('Unsupported Context & Speed plugin identity or startup command')
    for entry in (project / 'sidecars').rglob('*'):
        if entry.is_symlink() or not (entry.is_dir() or entry.is_file()):
            raise RuntimeError(f'Unsupported context-speed payload entry: {entry}')
    shutil.copy2(project / "plugin.json", payload / "plugin.json")
    shutil.copy2(project / "README.md", payload / "README.md")
    shutil.copytree(project / "sidecars", payload / "sidecars", symlinks=False)
    shutil.copy2(PROJECT_ROOT / 'lab/context-speed-bootstrap.mjs', payload / 'sidecars/monitor/lab-bootstrap.mjs')
    if (project / 'LICENSE').is_file():
        shutil.copy2(project / 'LICENSE', payload / 'LICENSE')


def find_asar(search_path=None):
    local_mjs = PROJECT_ROOT / "node_modules" / "@electron" / "asar" / "bin" / "asar.mjs"
    if local_mjs.is_file():
        node = shutil.which("node", path=search_path)
        if node:
            return [node, str(local_mjs)]
    local_bin = PROJECT_ROOT / "node_modules" / ".bin" / "asar"
    if local_bin.is_file():
        return [str(local_bin)]
    executable = shutil.which("asar", path=search_path)
    if executable:
        return [executable]
    raise RuntimeError(
        "The @electron/asar command is required to build the app. "
        "Run 'npm install' or install '@electron/asar' globally."
    )


def replace_once(text, expected, replacement, description):
    count = text.count(expected)
    if count != 1:
        raise RuntimeError(f"Unsupported runtime: expected one {description}, found {count}")
    return text.replace(expected, replacement, 1)


def update_file(path, transform):
    original = path.read_text(encoding="utf-8")
    path.write_text(transform(original), encoding="utf-8")


def patch_main(app_root, *, linux_desktop=False):
    path = app_root / "dist" / "main.js"
    bootstrap = '''"use strict";
{
    const app = require("electron").app;
    if (process.platform === "win32") app.setAppUserModelId("com.local.agy-lab");
    const path = require("node:path");
    const fs = require("node:fs");
    const profile = path.join(app.getPath("appData"), "AGY Lab");
    const session = path.join(profile, "Session Data");
    const logs = path.join(profile, "logs");
    for (const dir of [profile, session, logs]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    app.setName("AGY Lab");
    app.setPath("userData", profile);
    app.setPath("sessionData", session);
    app.setPath("logs", logs);
}
'''
    def transform(source):
        source = replace_once(source, '"use strict";\n', bootstrap, "main strict directive")
        lock_guard = '''if (!gotTheLock) {
    electron_1.app.quit();
    process.exit(0);
}'''
        source = replace_once(
            source,
            lock_guard,
            lock_guard + '''
try {
    require("./lab/main.cjs");
} catch (error) {
    console.error('[agy-lab] startup failed:', error);
    electron_1.app.once('ready', () => {
        try {
            electron_1.dialog.showErrorBox('AGY Lab 无法启动', error.message);
        } finally {
            electron_1.app.exit(1);
        }
    });
    return;
}''',
            "Lab initialization after single-instance lock",
        )
        source = replace_once(
            source,
            "        await (0, ideInstall_1.maybeShowIdeInstallWizard)(storageManager);",
            "        // The independent copy has no IDE data migration.",
            "IDE migration wizard",
        )
        source = replace_once(
            source,
            "const PROTOCOL = (0, signInReturn_1.protocolSchemeFor)(electron_1.app.getName());",
            "const PROTOCOL = 'agy-lab';",
            "protocol selection",
        )
        tray_setup = """        if (process.platform === "win32") require('./lab/main.cjs').addTrayMenu(tray_1.insertTrayMenuItem);"""
        if linux_desktop:
            tray_setup = """        const lab = require('./lab/main.cjs');
        lab.addTrayMenu(tray_1.insertTrayMenuItem);
        lab.linuxDesktopAction.ready();"""
            source = replace_once(
                source,
                """if (!electron_1.app.isDefaultProtocolClient(PROTOCOL, ...protocolClientArgs)) {
    electron_1.app.setAsDefaultProtocolClient(PROTOCOL, ...protocolClientArgs);
}""",
                "// The Linux installers own the desktop entry and URL handler.",
                "Linux protocol registration",
            )
            anchor = '    const url = commandLine.find((arg) => arg.startsWith(`${PROTOCOL}://`));'
            source = replace_once(
                source,
                anchor,
                anchor + "\n    if (!url && !HEADLESS && require('./lab/main.cjs').linuxDesktopAction.handle(commandLine)) return;",
                "Linux second-instance arguments",
            )
        return replace_once(
            source,
            "        });\n        // The app menu bar isn't reachable on Windows (hidden title bar), so",
            "        });\n" + tray_setup + "\n        // The app menu bar isn't reachable on Windows (hidden title bar), so",
            "tray insertion point",
        )

    update_file(path, transform)


def patch_paths(app_root):
    path = app_root / "dist" / "paths.js"

    def transform(source):
        source = replace_once(
            source,
            """function getAppDataDirName() {
    if (!electron_1.app.isPackaged) {
        return 'antigravity-dev';
    }
    return electron_1.app.getName().toLowerCase().replace(/\\s+/g, '');
}""",
            "function getAppDataDirName() {\n    return 'agy-lab';\n}",
            "application data directory",
        )
        source = replace_once(
            source,
            "return path_1.default.join(os_1.default.homedir(), '.gemini', getAppDataDirName());",
            "return path_1.default.join(electron_1.app.getPath('userData'), 'gemini', getAppDataDirName());",
            "application data path",
        )
        return replace_once(
            source,
            "return path_1.default.join(os_1.default.homedir(), '.gemini', 'config', 'config.json');",
            "return path_1.default.join(electron_1.app.getPath('userData'), 'gemini', 'config', 'config.json');",
            "settings path",
        )

    update_file(path, transform)


def patch_language_server(app_root, *, wsl_nat=False):
    path = app_root / "dist" / "languageServer.js"
    wsl_options = ", { hostBridgeUrl }" if wsl_nat else ""
    proxy_env = ", labWsl.proxyEnv" if wsl_nat else ""

    def transform(source):
        source = replace_once(
            source,
            "            '--enable_sidecars',",
            """            '--gemini_dir',
            labWsl ? labWsl.geminiDir : require("path").join(require("electron").app.getPath("userData"), "gemini"),
            '--config_dir',
            'config',
            '--enable_sidecars',""",
            "language-server argument list",
        )
        source = replace_once(
            source,
            "    const loginShellEnv = await shellEnvReads.take();",
            f"""    const loginShellEnv = await shellEnvReads.take();
    const labCloudEndpoint = await require('./lab/cloud-desktop.cjs').cloudEndpoint(lsDefaults_1.LS_CLOUD_CODE_ENDPOINT);
    const labWsl = wsl ? await require('./lab/wsl.cjs').prepareServer(wsl.distro, labCloudEndpoint, lsDefaults_1.LS_CLOUD_CODE_ENDPOINT{wsl_options}) : null;""",
            "language-server startup",
        )
        source = replace_once(
            source,
            "            '--enable_sidecars',\n        ];",
            """            '--enable_sidecars',
        ];
        const labCloudFlag = args.indexOf('--cloud_code_endpoint');
        if (labCloudFlag < 0) throw new Error('Language server arguments have no Cloud Code endpoint');
        args[labCloudFlag + 1] = labWsl ? labWsl.cloudEndpoint : labCloudEndpoint;""",
            "language-server cloud endpoint",
        )
        source = replace_once(
            source,
            "        const env = { ...process.env, ...loginShellEnv };",
            """        const env = { ...process.env, ...loginShellEnv };
        env['ANTIGRAVITY_AUTH_SUCCESS_APP'] = 'agy-lab';""",
            "language-server environment",
        )
        source = replace_once(
            source,
            "            (0, authBootstrap_1.appendWslAuthEnvForwarding)(env);",
            f"""            (0, authBootstrap_1.appendWslAuthEnvForwarding)(env);
            require('./lab/wsl.cjs').forwardEnv(env{proxy_env});""",
            "WSL environment forwarding",
        )
        if wsl_nat:
            source = patch_wsl_language_server_lifetime(source)
        return replace_once(
            source,
            "        const isSelfRestart = code === LS_RESTART_EXIT_CODE && !signal;",
            "        const isSelfRestart = (code === LS_RESTART_EXIT_CODE && !signal) || await require('./lab/ls-restart.cjs').beforeRestart();",
            "language-server restart request",
        )

    update_file(path, transform)


def patch_wsl_language_server_lifetime(source):
    source = replace_once(
        source,
        "        throw new Error('Language server startup aborted during shutdown');",
        "        labWsl?.close?.();\n        throw new Error('Language server startup aborted during shutdown');",
        "WSL relay shutdown during startup",
    )
    source = replace_once(
        source,
        '            args.push(`--host_bridge_url=${hostBridgeUrl}`,',
        '            args.push(`--host_bridge_url=${labWsl?.hostBridgeUrl ?? hostBridgeUrl}`,',
        "WSL host bridge endpoint",
    )
    source = replace_once(
        source,
        """                resolved = true;
                reject(new Error(`Timeout: language server did not report its port""",
        """                resolved = true;
                if (labWsl?.close) proc.stdin?.end();
                reject(new Error(`Timeout: language server did not report its port""",
        "WSL relay startup timeout",
    )
    source = replace_once(
        source,
        """        const proc = _lsProcess;
        const exitPromise""",
        """        const proc = _lsProcess;
        if (labWsl?.close) {
            proc.once('error', (error) => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timer);
                rl.close();
                if (_lsProcess === proc) clearLsProcess();
                reject(error);
            });
        }
        const exitPromise""",
        "WSL relay process startup failure",
    )
    source = replace_once(
        source,
        """            proc.on('exit', (code, signal) => {
                if (_lsProcess === proc) {""",
        """            proc.on('exit', (code, signal) => {
                labWsl?.close?.();
                if (_lsProcess === proc) {""",
        "WSL relay process exit",
    )
    return replace_once(
        source,
        """        });
    });
}
/** Sets whether the termination was intentional""",
        """        });
        labWsl?.onDisconnect?.(() => proc.stdin?.end());
    }).catch((error) => {
        labWsl?.close?.();
        throw error;
    });
}
/** Sets whether the termination was intentional""",
        "WSL relay startup cleanup",
    )


def patch_error_backend(app_root):
    path = app_root / "dist" / "authBootstrap.js"

    def transform(source):
        anchor = "        _activeLsCsrfToken = params.csrfToken;\n    }\n}"
        return replace_once(
            source, anchor,
            "        _activeLsCsrfToken = params.csrfToken;\n    }\n"
            "    require('./lab/error-backends.cjs').setLocalErrorBackend(_activeLsPort, _activeLsCsrfToken);\n}",
            "language server error monitoring lifecycle",
        )

    update_file(path, transform)


def patch_wsl(app_root):
    path = app_root / "dist" / "wsl.js"

    def transform(source):
        source = replace_once(
            source,
            "    return `$HOME/.antigravity-server/bin/${version}`;",
            "    return require('./lab/wsl.cjs').installDir(version);",
            "WSL server install directory",
        )
        return replace_once(
            source,
            "    const override = process.env.ANTIGRAVITY_WSL_LS_PATH;",
            "    const override = require('./lab/wsl.cjs').bundledServer();",
            "WSL server binary override",
        )

    update_file(path, transform)


def patch_menu(app_root):
    path = app_root / "dist" / "menu.js"

    def transform(source):
        start = '    // Add "Check for Updates" to the application menu on macOS.\n'
        end = '    // Adds Docs to the Help menu.\n'
        if source.count(start) != 1 or source.count(end) != 1:
            raise RuntimeError("Unsupported runtime: updater menu is unrecognized")
        before, remainder = source.split(start, 1)
        _, after = remainder.split(end, 1)
        source = before + end + after
        marker = "    electron_1.Menu.setApplicationMenu(menu);"
        if source.count(marker) != 2:
            raise RuntimeError("Unsupported runtime: expected two application menu hooks")
        return source.replace(
            marker,
            "    require('./lab/main.cjs').addModelMenu(menu);\n" + marker,
        )

    update_file(path, transform)


def patch_updater(app_root):
    path = app_root / "dist" / "updater.js"
    functions = {
        "function initAutoUpdater(isHeadless, settingsService) {": "return;",
        "function checkForUpdates(isManual = false) {": "return;",
        "async function quitAndInstall(isSilent = false) {": "return;",
        "function applyHostUpdate() {": "return false;",
        "function headlessQuitAndInstall(downloadedFilePath) {": "return;",
    }

    def transform(source):
        for signature, guard in functions.items():
            source = replace_once(
                source,
                signature,
                signature + "\n    " + guard + " // This independent copy is rebuilt from a verified source.",
                "updater " + signature,
            )
        return source

    update_file(path, transform)


def read_google_oauth_client():
    config_file = os.environ.get("AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE")
    if config_file is None:
        config_file = PROJECT_ROOT / INSTALLER_OAUTH_CONFIG
        if not config_file.exists():
            return None
    try:
        config = json.loads(Path(config_file).read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        raise RuntimeError("Could not read the Google OAuth client configuration") from None

    installed = config.get("installed") if isinstance(config, dict) and "web" not in config else None
    if not isinstance(installed, dict):
        raise RuntimeError("Google OAuth configuration must contain an installed client")
    client_id = installed.get("client_id")
    client_secret = installed.get("client_secret")
    if not isinstance(client_id, str) or not client_id.strip():
        raise RuntimeError("Google OAuth configuration has an invalid client ID")
    if "client_secret" in installed and (not isinstance(client_secret, str) or not client_secret.strip()):
        raise RuntimeError("Google OAuth configuration has an invalid client secret")

    client = {"client_id": client_id}
    if client_secret is not None:
        client["client_secret"] = client_secret
    return client


def bundle_google_oauth_client(lab_root):
    client = read_google_oauth_client()
    if client is not None:
        (lab_root / "google-oauth-client.json").write_text(json.dumps(client), encoding="utf-8")


def install_lab(app_root, lab_dir, *, chinese=False, context_speed=False, linux_desktop=False, ssh=True,
                wsl_nat=False):
    from bundle_ssh import patch_ssh  # bundle_ssh builds on this module's helpers

    if not (lab_dir / "main.cjs").is_file():
        raise RuntimeError("Missing lab/main.cjs")
    # Lite source archives can still be built with a manually supplied WSL server.
    wsl_nat = wsl_nat and all((lab_dir / name).is_file() for name in WSL_HELPER_FILES)
    excluded = ([] if chinese else ['zh.cjs', 'zh-runtime.js'])
    excluded += ['google-oauth-client.json', '__pycache__', '*.pyc']
    # The desktop signature store also imports this shared CLI persistence helper.
    excluded += [file.name for file in lab_dir.glob('cli-*.cjs') if file.name != 'cli-signatures.cjs']
    # The sidecar bootstrap is copied into the payload, not the Electron module directory.
    excluded.append('context-speed-bootstrap.mjs')
    if not context_speed:
        excluded += ['context-speed.cjs', 'context-speed-payload']
    if not wsl_nat:
        excluded += WSL_HELPER_FILES
    shutil.copytree(lab_dir, app_root / "dist" / "lab", symlinks=False,
                    ignore=shutil.ignore_patterns(*excluded))
    bundle_google_oauth_client(app_root / "dist" / "lab")
    hooks = []
    if chinese:
        hooks.append("require('./zh.cjs').enableChinese(app, session);")
    if context_speed:
        hooks.append("try { require('./context-speed.cjs').install(app); }\n"
                     "catch (error) { console.error('[agy-lab] Context & Speed setup failed:', error.message); }")
    update_file(app_root / 'dist/lab/main.cjs', lambda source: replace_once(
        source, '// Optional build features are initialized here before the language server starts.',
        '\n'.join(hooks), 'optional Lab features'))
    patch_main(app_root, linux_desktop=linux_desktop)
    patch_paths(app_root)
    patch_language_server(app_root, wsl_nat=wsl_nat)
    patch_error_backend(app_root)
    patch_wsl(app_root)
    patch_ssh(app_root, enabled=ssh)
    patch_menu(app_root)
    patch_updater(app_root)


def sign_item(original, target, entitlement_file):
    entitlements = subprocess.run(
        ["codesign", "-d", "--entitlements", "-", "--xml", str(original)],
        capture_output=True,
    )
    metadata = subprocess.run(
        ["codesign", "-d", "--verbose=2", str(original)],
        capture_output=True,
        text=True,
    )
    arguments = ["codesign", "--force", "--sign", "-", "--timestamp=none"]
    flags = re.search(r"flags=0x([0-9a-fA-F]+)", metadata.stderr)
    if flags and int(flags.group(1), 16) & 0x10000:
        arguments.extend(["--options", "runtime"])
    if entitlements.returncode == 0 and entitlements.stdout.lstrip().startswith(b"<"):
        values = plistlib.loads(entitlements.stdout)
        for key in TEAM_BOUND_ENTITLEMENTS:
            values.pop(key, None)
        entitlement_file.write_bytes(plistlib.dumps(values))
        arguments.extend(["--entitlements", entitlement_file])
    run(*arguments, target)
