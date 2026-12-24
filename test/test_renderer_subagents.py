import mmap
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

from renderer_patch import _renderer_archive, patch_source  # noqa: E402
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


@unittest.skipUnless((SCRIPTS.parent / "build/source/macos-arm64-2.43.0/Antigravity.app").is_dir(),
                     "macOS arm64 2.43.0 build source is not staged")
class RealRendererSubagentsTest(unittest.TestCase):
    def _read_main(self, version):
        binary = ROOT / f"build/source/macos-arm64-{version}/Antigravity.app/Contents/Resources/bin/language_server"
        if not binary.is_file():
            return None
        with binary.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
            _, start, end = _renderer_archive(data)
            archive = BytesIO(data[start:end])
        with zipfile.ZipFile(archive) as bundle:
            return bundle.read("main.js").decode("utf-8")

    def test_real_renderers_patch_and_parse(self):
        for version in ("2.41.1", "2.42.0", "2.43.0"):
            source = self._read_main(version)
            if source is None:
                continue
            with self.subTest(version=version):
                patched = patch_source(
                    source,
                    compact_model_labels=True,
                    local_gemini=True,
                    powertools_scope_bridge=(version in ("2.42.0", "2.43.0")),
                )
                self.assertIn("agyLabInvokeSubagent", patched)
                with tempfile.NamedTemporaryFile(suffix=".js", mode="w", delete=False) as handle:
                    handle.write(patched)
                    path = Path(handle.name)
                try:
                    result = subprocess.run(["node", "--check", str(path)], capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, result.stderr[:500])
                finally:
                    path.unlink(missing_ok=True)

    def test_real_protobuf_roundtrip_and_live_filtering(self):
        source = self._read_main("2.43.0")
        self.assertIsNotNone(source)
        end = source.find("N.InvokeSubagentToolConfigSchema=")
        end = source.find(";", end) + 1
        prefix = source[:end]
        script = "globalThis.self=globalThis;globalThis.window=globalThis;globalThis.document={createElement:()=>({})};\n" + prefix + (
            "globalThis.__t={Cc,N,enc:ld};\n}).call(globalThis);\n"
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

    def test_real_2_43_renderer_zip_fits_slot(self):
        binary = ROOT / "build/source/macos-arm64-2.43.0/Antigravity.app/Contents/Resources/bin/language_server"
        source = self._read_main("2.43.0")
        patched = patch_source(source, compact_model_labels=True, local_gemini=True, powertools_scope_bridge=True)
        from renderer_patch import compress_renderer
        compressed = compress_renderer(patched.encode("utf-8"), 4_820_000)
        self.assertLessEqual(len(compressed), 4_824_124)


if __name__ == "__main__":
    unittest.main()
