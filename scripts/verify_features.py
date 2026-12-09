"""Check installed edition payloads and the enhanced first-start configuration."""

import argparse
import json
from pathlib import Path
import re
import struct


def asar_file(archive, name):
    """Read a packed file without depending on Node on the acceptance runner."""
    with Path(archive).open('rb') as stream:
        prefix = stream.read(16)
        if len(prefix) != 16:
            raise ValueError('Incomplete application ASAR header')
        size, header_size, _, json_size = struct.unpack('<4I', prefix)
        if size != 4 or json_size > header_size or header_size > 64 * 1024 * 1024:
            raise ValueError('Unexpected application ASAR header')
        entry = json.loads(stream.read(json_size))
        for part in name.split('/'):
            entry = entry.get('files', {}).get(part)
            if entry is None:
                return None
        if entry.get('unpacked') or 'offset' not in entry:
            raise ValueError(f'Expected a packed ASAR file: {name}')
        stream.seek(8 + header_size + int(entry['offset']))
        data = stream.read(entry['size'])
        if len(data) != entry['size']:
            raise ValueError(f'Incomplete ASAR file: {name}')
        return data


def verify_payload(app, edition):
    app = Path(app)
    macos = (app / 'Contents/Resources').is_dir()
    resources = app / 'Contents/Resources' if macos else app / 'resources'
    metadata = resources / '.agy-lab-release.json' if macos else app / '.agy-lab-release.json'
    identity = json.loads(metadata.read_text(encoding='utf-8'))
    if identity.get('edition') != edition:
        raise ValueError(f'Installed release edition differs; expected {edition}')
    archive = resources / 'app.asar'
    # native-signatures is a desktop dependency even though one of its shared
    # implementations has a cli- prefix. Do not scan deferred optional WSL imports.
    for name in ('main.cjs', 'native-signatures.cjs', 'desktop-signatures.cjs',
                 'cli-signatures.cjs', 'canonical-json.cjs'):
        if not asar_file(archive, 'dist/lab/' + name):
            raise ValueError(f'Installed desktop startup module is missing: {name}')
    for name in ('zh-runtime.js', 'antigravity-zh-LICENSE.txt'):
        if asar_file(archive, 'dist/lab/' + name):
            raise ValueError(f'Unexpected standalone Chinese UI resource: {name}')
    names = ['powertools/declared-names.json', 'powertools/package.json', 'powertools/LICENSE',
             'powertools/lib/native-host.mjs', 'powertools/lib/session-parser.mjs',
             'powertools/lib/native-cache.mjs', 'context-speed.cjs',
             'context-speed-payload/plugin.json', 'context-speed-payload/sidecars/monitor/main.mjs',
             'context-speed-payload/sidecars/monitor/sidecar.json',
             'context-speed-payload/sidecars/monitor/lab-bootstrap.mjs',
             'context-speed-payload/sidecars/monitor/panel-controls.js']
    for name in names:
        value = asar_file(archive, 'dist/lab/' + name)
        if (edition == 'enhanced') != bool(value):
            raise ValueError(f'Unexpected {edition} payload: {name}')
    main = asar_file(archive, 'dist/lab/main.cjs') or b''
    enhanced = edition == 'enhanced'
    preload = asar_file(archive, 'dist/preload.js') or b''
    if enhanced != (b'AGY Lab Powertools IPC bridge (no CDP port).' in preload):
        raise ValueError('Installed Powertools preload bridge does not match the edition')
    if enhanced != (b"require('./context-speed.cjs').install" in main):
        raise ValueError('Installed Context & Speed startup hook does not match the edition')
    if enhanced:
        if b"require('./powertools.cjs').enablePowertools" not in main:
            raise ValueError('Installed Powertools startup hook is missing')
        version = identity.get('powertools_version')
        pkg = json.loads(asar_file(archive, 'dist/lab/powertools/package.json'))
        declared = json.loads(asar_file(archive, 'dist/lab/powertools/declared-names.json'))
        if (not isinstance(version, str) or not version
                or pkg.get('version') != version or declared.get('powertoolsVersion') != version
                or not declared.get('names')):
            raise ValueError('Installed Powertools payload does not match release provenance')
    return identity


def verify_profile(profile, edition, expected_enabled=None):
    if edition == 'basic':
        return  # Existing plugins intentionally remain active when switching back.
    profile = Path(profile)
    host_log = (profile / 'powertools/host.log').read_text(encoding='utf-8', errors='replace')
    if 'Powertools host initialized' not in host_log or 'failed to start:' in host_log:
        raise ValueError('Bundled Powertools did not initialize successfully')
    config_dir = profile / 'gemini/config'
    plugin = config_dir / 'plugins/agy-context-speed'
    if json.loads((plugin / 'plugin.json').read_text())['name'] != 'agy-context-speed':
        raise ValueError('Context & Speed was not deployed to the Lab profile')
    sidecar = json.loads((plugin / 'sidecars/monitor/sidecar.json').read_text())
    if (not Path(sidecar['command']).is_absolute()
            or sidecar.get('env', {}).get('ELECTRON_RUN_AS_NODE') != '1'
            or 'lab-bootstrap.mjs' not in sidecar.get('args', [])):
        raise ValueError('The bundled sidecar runtime was not configured')
    config = json.loads((config_dir / 'config.json').read_text(encoding='utf-8-sig'))
    enabled = config['sidecars']['agy-context-speed/monitor']['enabled']
    if type(enabled) is not bool or (expected_enabled is not None and enabled != expected_enabled):
        raise ValueError('Context & Speed default/retained enabled state differs')
    if not (config_dir / '.agy-lab-context-speed.json').is_file():
        raise ValueError('Enhanced first-start initialization did not finish')


def verify_startup(logs, window_titles=()):
    """Reject main-process startup failures even while an error dialog stays alive."""
    for filename in logs:
        filename = Path(filename)
        if not filename.exists():
            continue  # Electron may not have created its log yet during polling.
        text = filename.read_text(encoding='utf-8', errors='replace')
        if ('[agy-lab] startup failed:' in text
                or '[agy-lab] Powertools failed to start:' in text
                or 'A JavaScript error occurred in the main process' in text
                or re.search(r'Uncaught Exception:\s*(?:Error:\s*)?Cannot find module\b', text)):
            raise ValueError(f'Installed application startup failed; see {filename}')
    for title in window_titles:
        if title.strip() in ('AGY Lab 无法启动', 'Error launching app',
                             'A JavaScript error occurred in the main process'):
            raise ValueError(f'Installed application displayed a startup error dialog: {title}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', required=True, type=Path)
    parser.add_argument('--edition', required=True, choices=('basic', 'enhanced'))
    parser.add_argument('--profile', type=Path)
    parser.add_argument('--startup-log', type=Path, action='append', default=[])
    parser.add_argument('--window-title', action='append', default=[])
    state = parser.add_mutually_exclusive_group()
    state.add_argument('--expect-enabled', action='store_true')
    state.add_argument('--expect-disabled', action='store_true')
    args = parser.parse_args()
    verify_payload(args.app, args.edition)
    verify_startup(args.startup_log, args.window_title)
    if args.profile:
        enabled = True if args.expect_enabled else False if args.expect_disabled else None
        verify_profile(args.profile, args.edition, enabled)
    print(f'{args.edition} edition payload and requested profile checks passed')


if __name__ == '__main__':
    main()
