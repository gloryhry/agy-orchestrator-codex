"""Resolve the pinned catalog carried by a desktop installer, never a moving latest release."""

import json
import os
import sys
from contextlib import closing, contextmanager
from pathlib import Path

from bundle_base import PROJECT_ROOT, read_lab_version
from bundled_resources import BUNDLED_ROOT, read_manifest
from installer_components import ComponentStore

OAUTH_ENV = 'AGY_LAB_GOOGLE_OAUTH_CLIENT_FILE'


def desktop_cache():
    # Use the same application profile as Electron, including for the first install.
    if sys.platform == 'darwin':
        base = Path.home() / 'Library/Application Support'
    elif sys.platform == 'win32':
        base = Path(os.environ.get('APPDATA') or Path.home() / 'AppData/Roaming')
    else:
        base = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    return base / 'AGY Lab' / 'updater-cache'


@contextmanager
def open_bootstrap(cache_dir=None):
    manifest = read_manifest()
    path = PROJECT_ROOT / BUNDLED_ROOT / 'components.json'
    if not manifest.get('component_bootstrap'):
        if path.exists():
            raise RuntimeError('组件安装器缺少有效的引导标记，请重新解压完整安装包。')
        yield None
        return
    index = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(index, dict) or index.get('labVersion') != read_lab_version():
        raise RuntimeError('组件索引与当前安装器版本不一致，请重新下载安装包。')
    if not isinstance(index.get('components'), dict) or not isinstance(index.get('assets'), dict):
        raise RuntimeError('安装包组件索引无效。')
    cache_dir = cache_dir or desktop_cache()
    with closing(ComponentStore(index, cache_dir)) as store:
        yield Bootstrap(manifest, index['components'], store, cache_dir)


class Bootstrap:
    def __init__(self, manifest, components, store, cache_dir):
        self.manifest = manifest
        self.components = components
        self.store = store
        self.cache_dir = cache_dir

    def ui_available(self, kind, version):
        if kind != 'powertools':
            return False
        compatible = self.manifest.get(f'{kind}_compatible')
        return kind in self.components and (compatible is None or version in compatible)

    def ui(self, kind, version):
        if kind != 'powertools':
            raise ValueError('不支持的界面组件。')
        if not self.ui_available(kind, version):
            # Prior desktop updaters recognize this message and ask before switching to native UI.
            raise RuntimeError('当前更新包未内置 Agy Powertools 资源。')
        return self.store.ui(kind)

    def configure_build(self, env, *, updating):
        # Old updaters supply a temporary client file when preserving a local import installation.
        if updating and env.get(OAUTH_ENV):
            return
        env.pop(OAUTH_ENV, None)
        if self.manifest.get('google_import'):
            env[OAUTH_ENV] = str(self.store.oauth())

    def install_servers(self, version, supplied, arches, native_linux=None):
        resolved = {}
        for arch in arches:
            if arch == native_linux:
                continue
            server = supplied.get(arch) or self.store.server(version, arch)
            if not server:
                raise RuntimeError(
                    f'缺少 Antigravity {version} 的 Linux {arch} 服务。'
                    '请指定可用的 --ssh-arches，或用 --no-ssh 安装 Lite。'
                )
            resolved[arch] = server
        return resolved
