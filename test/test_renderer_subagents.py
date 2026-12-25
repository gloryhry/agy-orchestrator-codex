import mmap
import re
import subprocess
import sys
import tempfile
import unittest
import zipfile
from io import BytesIO
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
sys.path.insert(0, str(SCRIPTS))

from renderer_patch import _renderer_archive, compress_renderer, patch_external_selection, patch_native_i18n, patch_source  # noqa: E402
from renderer_subagents import HELPER, patch_subagent_models  # noqa: E402

SYNTHETIC = (
    "N.SubagentModelOptionSchema=w(f,cortex,152);"
    "N.SubagentModelOption_NamedModelSchema=w(f,cortex,152,0);"
    "N.SubagentModelOptionsSchema=w(f,cortex,153);"
    "N.InvokeSubagentToolConfigSchema=w(f,cortex,154);"
    "function EQb(a,b,c,d,f,g,h,k){return Cc(N.CascadeConfigSchema,{plannerConfig:Cc(N.CascadePlannerConfigSchema,{"
    "supportsLatexRendering:!0,toolConfig:Cc(N.CascadeToolConfigSchema,{"
    "antigravityBrowser:g===!1?Cc(N.AntigravityBrowserToolConfigSchema,{enableBrowserSubagentWebview:!1}):void 0}),"
    "planModel:h?.planModel}),checkpointConfig:Cc(N.CheckpointConfigSchema,{})});}"
    "function KX(){return (0,I.useCallback)(()=>{if(D&&u){"
    "var G=y?.JSC$13466_getHostStatusSnapshot().hasBrowserHost??A.hasBrowserHost;"
    "G=C?!1:z?rDc(x,G):void 0;return G===B?D:EQb(u,f,v,g,t,G,m,h)}})}"
    "var q=(0,I.useMemo)(()=>({groups:E,modelOptions:a.modelOptions,selectedModel:a.selectedModel}),[1]);"
)


class SubagentRendererPatchTest(unittest.TestCase):
    def test_skips_legacy_renderer_without_schemas(self):
        legacy = "function legacy(){}"
        self.assertEqual(patch_subagent_models(legacy), legacy)

    def test_synthetic_patch_injects_helper_and_hooks_and_parses(self):
        patched = patch_subagent_models(SYNTHETIC)
        self.assertIn("agyLabInvokeSubagent", patched)
        self.assertIn("invokeSubagent:agyLabInvokeSubagent(", patched)
        self.assertIn("agyLabSetLiveModels(", patched)
        self.assertIn("globalThis.__agyLabSubagentModels?.enabled", patched)
        with tempfile.NamedTemporaryFile(suffix=".js", mode="w", delete=False) as handle:
            handle.write(patched)
            path = Path(handle.name)
        try:
            result = subprocess.run(["node", "--check", str(path)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
        finally:
            path.unlink(missing_ok=True)


class RealRendererSubagentsTest(unittest.TestCase):
    def _read_renderer(self, version):
        binary = ROOT / f"build/source/macos-arm64-{version}/Antigravity.app/Contents/Resources/bin/language_server"
        if not binary.is_file():
            self.skipTest(f"macOS arm64 {version} build source is not staged")
        with binary.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
            _, start, end = _renderer_archive(data)
            archive = BytesIO(data[start:end])
        with zipfile.ZipFile(archive) as bundle:
            return bundle.read("main.js").decode("utf-8"), bundle.getinfo("main.js").compress_size

    def test_real_renderers_patch_and_parse(self):
        for version in ("2.41.1", "2.42.0", "2.43.0", "2.43.1"):
            with self.subTest(version=version):
                source, capacity = self._read_renderer(version)
                source = patch_native_i18n(patch_external_selection(source))
                patched = patch_source(
                    source,
                    compact_model_labels=True,
                    local_gemini=True,
                    powertools_scope_bridge=(version in ("2.42.0", "2.43.0", "2.43.1")),
                )
                self.assertIn("invokeSubagent:agyLabInvokeSubagent(", patched)
                if version.startswith("2.43."):
                    self.assertLessEqual(len(compress_renderer(patched.encode(), capacity)), capacity)
                    self._check_protobuf_and_live_filtering(patched)
                with tempfile.NamedTemporaryFile(suffix=".js", mode="w", delete=False) as handle:
                    handle.write(patched)
                    path = Path(handle.name)
                try:
                    result = subprocess.run(["node", "--check", str(path)], capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, result.stderr[:500])
                finally:
                    path.unlink(missing_ok=True)

    def _check_protobuf_and_live_filtering(self, patched):
        binding = re.search(r"invokeSubagent:agyLabInvokeSubagent\(([\w$]+),([\w$]+)\)", patched)
        self.assertIsNotNone(binding)
        create, namespace = binding.groups()
        start = patched.index(f"{namespace}.InvokeSubagentToolConfigSchema=")
        prefix = patched[:patched.index(";", start) + 1]
        script = "globalThis.self=globalThis;globalThis.window=globalThis;globalThis.document={createElement:()=>({})};\n" + prefix + (
            f"globalThis.__t={{Cc:{create},N:{namespace},enc:ld}};\n}}).call(globalThis);\n"
            + HELPER
            + """
const { Cc, N, enc } = globalThis.__t;
globalThis.__agyLabSubagentModels = { enabled: false, allowInherit: false, models: [] };
const off = agyLabInvokeSubagent(Cc, N);
if (off !== undefined) throw new Error('expected undefined when disabled');

globalThis.__agyLabSubagentModels = {
  enabled: true, allowInherit: true,
  models: [{ id: 'agy-ext-a', label: 'Ext A' }, { id: 'agy-ext-b', label: 'Ext B' }],
};
globalThis.__agyLabLiveModels = [{ id: 'agy-ext-a', label: 'Ext A' }];
const msg = agyLabInvokeSubagent(Cc, N);
const bytes = enc(N.InvokeSubagentToolConfigSchema, msg);
const names = msg.modelOptions.options.map(o => o.kind.case === 'inherit' ? 'inherit' : o.kind.value.model.modelName);
if (names.join(',') !== 'inherit,agy-ext-a') throw new Error('unexpected options: ' + names.join(','));
globalThis.__agyLabLiveModels = [];
const noInherit = { enabled: true, allowInherit: false, models: [{ id: 'agy-ext-a', label: 'Ext A' }] };
globalThis.__agyLabSubagentModels = noInherit;
const msg2 = agyLabInvokeSubagent(Cc, N);
const bytes2 = enc(N.InvokeSubagentToolConfigSchema, msg2);
console.log(JSON.stringify({ bytes: bytes.length, bytes2: bytes2.length, opts: msg2.modelOptions.options.length }));
"""
        )
        result = subprocess.run(["node"], input=script, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr[:800])
        self.assertIn('"opts":1', result.stdout)


if __name__ == "__main__":
    unittest.main()
