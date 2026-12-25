import io
import json
import mmap
import subprocess
import sys
import unittest
import zlib
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
sys.path.insert(0, str(SCRIPTS))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_renderer_roles import NATIVE_PICKER, NATIVE_REQUEST  # noqa: E402

import renderer_patch  # noqa: E402
import renderer_selection  # noqa: E402
from renderer_model_labels import patch_model_labels  # noqa: E402
from renderer_patch import patch_source  # noqa: E402


def run_node(script):
    return json.loads(subprocess.check_output(
        ["node", "-e", script], text=True,
    ))


class ModelLabelsHelpersTest(unittest.TestCase):
    def test_model_id_keeps_separators_and_parentheses(self):
        helpers = (SCRIPTS / "model_labels.js").read_text(encoding="utf-8")
        result = run_node(helpers + """
            const model = 'Vendor · Model (preview)';
            const first = `${model} · a.example`;
            const conflicts = agyLabBuildConflicts([first, `${model} · b.example`]);
            console.log(JSON.stringify([
                agyLabDisplayLabel(first, new Set()),
                agyLabDisplayLabel(first, conflicts),
                agyLabDisplayLabel(`${first} (High)`, conflicts),
            ]));
        """)
        self.assertEqual(result, [
            'Vendor · Model (preview)',
            'Vendor · Model (preview) · a.example',
            'Vendor · Model (preview) · a.example (High)',
        ])

    def test_provider_stripping_speed_tiers_and_conflicts(self):
        helpers = (
            (SCRIPTS / "model_labels.js").read_text(encoding="utf-8")
            + "\n"
            + (SCRIPTS / "orchestrator_picks.js").read_text(encoding="utf-8")
        )
        result = run_node(helpers + """
            const out = {
                plain: agyLabStripProvider('deepseek-v4.1-flash · opencode.ai'),
                effort: agyLabStripProvider('deepseek-v4.1-flash · opencode.ai (Max)'),
                fast: agyLabStripProvider('gpt-6.2-sol · ChatGPT 订阅 Fast (High)'),
                ultra: agyLabStripProvider('gpt-6.2-sol · ChatGPT 订阅 Ultra Fast (High)'),
                fastHost: agyLabStripProvider('deepseek-v4.1-flash · fast'),
                official: agyLabStripProvider('Gemini Neon High'),
                already: agyLabStripProvider('gpt-6.2-sol Fast · ChatGPT 订阅 Fast (High)'),
            };
            const unique = agyLabBuildConflicts([
                'deepseek-v4.1-flash · opencode.ai (High)',
                'deepseek-v4.1-flash · opencode.ai (Max)',
                'Gemini Neon High',
            ]);
            out.uniqueHas = unique.has('deepseek-v4.1-flash');
            out.uniqueDisplay = agyLabDisplayLabel('deepseek-v4.1-flash · opencode.ai (Max)', unique);
            out.uniqueTitle = agyLabFullTitle('deepseek-v4.1-flash · opencode.ai (Max)', unique);
            out.uniqueSameTitle = Boolean(agyLabFullTitle('Gemini Neon High', unique));

            const multi = agyLabBuildConflicts([
                'deepseek-v4.1-flash · opencode.ai (High)',
                'deepseek-v4.1-flash · openrouter.ai (High)',
                'qwen-max · opencode.ai',
            ]);
            out.multiHas = multi.has('deepseek-v4.1-flash');
            out.multiOtherHas = multi.has('qwen-max');
            out.multiDisplay = agyLabDisplayLabel('deepseek-v4.1-flash · opencode.ai (High)', multi);
            out.multiTitle = Boolean(agyLabFullTitle('deepseek-v4.1-flash · opencode.ai (High)', multi));
            out.multiOtherDisplay = agyLabDisplayLabel('qwen-max · opencode.ai', multi);

            const dupId = agyLabBuildConflicts([
                'deepseek-v4.1-flash · opencode.ai #abc123',
                'deepseek-v4.1-flash · opencode.ai #def456',
            ]);
            out.dupIdHas = dupId.has('deepseek-v4.1-flash');

            const officialClash = agyLabBuildConflicts([
                'Gemini Pro',
                'Gemini Pro · opencode.ai',
            ]);
            out.officialClashHas = officialClash.has('gemini pro');
            out.officialClashDisplay = agyLabDisplayLabel('Gemini Pro · opencode.ai', officialClash);

            out.single = agyLabTriggerSingleLabel('deepseek-v4.1-flash · opencode.ai (Max)', 'Max', '');
            out.singleOfficial = agyLabTriggerSingleLabel('Gemini Neon High', 'High', '');
            const plan = [{value: 1, label: 'Gemini Neon High'}];
            const exec = [{value: 2, label: 'deepseek-v4.1-flash · opencode.ai (Max)'}];
            const fmt = (opt, idx, hide) => {
                if (opt.value === 2) return hide ? 'deepseek-v4.1-flash · opencode.ai' : 'deepseek-v4.1-flash · opencode.ai Max';
                return opt.label;
            };
            out.orch = agyLabTriggerOrchestrator(false, plan, 1, plan[0], fmt, 0, exec, 2, exec[0], 0, false);
            out.orchHide = agyLabTriggerOrchestrator(false, plan, 1, plan[0], fmt, 0, exec, 2, exec[0], 0, true);
            out.orchDefault = agyLabTriggerOrchestrator(true, plan, 0, plan[0], fmt, 0, exec, 0, exec[0], 0, false);
            out.orchUnavailable = agyLabTriggerOrchestrator(false, plan, -1, plan[0], fmt, 0, exec, 2, exec[0], 0, false);
            console.log(JSON.stringify(out));
        """)
        self.assertEqual(result["plain"], "deepseek-v4.1-flash")
        self.assertEqual(result["effort"], "deepseek-v4.1-flash (Max)")
        self.assertEqual(result["fast"], "gpt-6.2-sol Fast (High)")
        self.assertEqual(result["ultra"], "gpt-6.2-sol Ultra Fast (High)")
        self.assertEqual(result["fastHost"], "deepseek-v4.1-flash")
        self.assertEqual(result["official"], "Gemini Neon High")
        self.assertEqual(result["already"], "gpt-6.2-sol Fast (High)")

        self.assertFalse(result["uniqueHas"])
        self.assertEqual(result["uniqueDisplay"], "deepseek-v4.1-flash (Max)")
        self.assertEqual(result["uniqueTitle"], "deepseek-v4.1-flash · opencode.ai (Max)")
        self.assertFalse(result["uniqueSameTitle"])

        self.assertTrue(result["multiHas"])
        self.assertFalse(result["multiOtherHas"])
        self.assertEqual(result["multiDisplay"], "deepseek-v4.1-flash · opencode.ai (High)")
        self.assertFalse(result["multiTitle"])
        self.assertEqual(result["multiOtherDisplay"], "qwen-max")

        self.assertTrue(result["dupIdHas"])
        self.assertTrue(result["officialClashHas"])
        self.assertEqual(result["officialClashDisplay"], "Gemini Pro · opencode.ai")

        self.assertEqual(result["single"], {
            "label": "deepseek-v4.1-flash (Max)",
            "tooltipContent": "deepseek-v4.1-flash · opencode.ai (Max) Max",
        })
        self.assertEqual(result["singleOfficial"], {
            "label": "Gemini Neon High",
            "tooltipContent": "",
        })
        self.assertEqual(result["orch"], {
            "pair": "Gemini Neon High / deepseek-v4.1-flash Max",
            "tip": "Gemini Neon High / deepseek-v4.1-flash · opencode.ai Max",
        })
        self.assertEqual(result["orchHide"], {
            "pair": "Gemini Neon High / deepseek-v4.1-flash",
            "tip": "Gemini Neon High / deepseek-v4.1-flash · opencode.ai",
        })
        self.assertEqual(result["orchDefault"], {"pair": "Default (Gemini Pro)", "tip": ""})
        self.assertEqual(result["orchUnavailable"], {
            "pair": "Unavailable / deepseek-v4.1-flash Max",
            "tip": "Unavailable / deepseek-v4.1-flash · opencode.ai Max",
        })


class PatchModelLabelsSyntheticTest(unittest.TestCase):
    def test_patch_model_labels_rewrites_and_runs_strict(self):
        renderer = r"""
        'use strict';
        const React = {
            createElement: (type, props, ...children) => ({type, props: props || {}, children}),
            Fragment: 'Fragment',
            useMemo: fn => fn(),
        };
        const chrome = {i18n: {getMessage: id => 'Fallback ' + id}};
        let S, h, G, D, N, r, q, m, F, k, l, p, E, K, B, A, Z, ea;
        let agyLabMenuConflicts = new Set();
        let agyRowConflicts = new Set();
        const U = null, Item = 'Item', Icon = 'Icon';
        function renderButton() {
            return (0,React.useMemo)(()=>{
                var xa="",qa="",oa="",ra=!1,na="";
                if(S){}else h&&(G?(xa="Orchestrator",na=K?"Default (Gemini Pro)":N?zYc(N,q,m):""):(ea=uYc(h,l),xa=m?j_(h,l):ea.name,ea.effort&&(ra=!0,m||(oa=k_(ea.effort,l,h)))));return{label:xa,tooltipContent:qa,effortLabel:oa,hasEffort:ra,plannerLabel:na};
            },[h]);
        }
        const uYc = (m, i) => ({name: m.name, effort: m.effort});
        const j_ = (m, i) => m.name;
        const k_ = (e, i, m) => e === 'max' ? 'Max' : 'High';
        const zYc = (o, i, hide) => hide ? o.label.replace(/\s+\([^)]+\)$/, '') : o.label;
        function Dropdown() {
            const u = {effortGroup: {base: 'deepseek-v4.1-flash · opencode.ai (Max)'}};
            const label = 'deepseek-v4.1-flash · opencode.ai (Max)';
            return [
                React.createElement("span",{ref:U,"data-testid":"model-selector-effort-group","data-model-base":u.effortGroup.base,className:"min-w-0"},u.effortGroup.base),
                React.createElement("span",{"data-testid":"model-selector-row-label-text",className:"min-w-0"},label),
            ];
        }
        function Submenu() {
            const x = 'deepseek-v4.1-flash · opencode.ai (Max)';
            const y = {base: 'deepseek-v4.1-flash · opencode.ai'};
            return [
                React.createElement(Item,{key:1,"data-testid":"orchestrator-picker-row","data-model-label":x,selected:false},React.createElement(Icon,{}),React.createElement("span",{className:"min-w-0"},x)),
                React.createElement(Item,{key:2,"data-testid":"orchestrator-picker-row","data-model-base":y.base,selected:false},React.createElement(Icon,{}),React.createElement("span",{className:"min-w-0 text-left"},y.base)),
            ];
        }
        """
        patched = patch_model_labels(renderer)
        self.assertIn("agyLabTriggerSingleLabel(", patched)
        self.assertIn("agyLabFullTitle(u.effortGroup.base,agyLabMenuConflicts)", patched)
        self.assertIn("agyLabFullTitle(label,agyLabMenuConflicts)", patched)
        self.assertIn("agyLabFullTitle(x,agyRowConflicts)", patched)
        self.assertIn("agyLabFullTitle(y.base,agyRowConflicts)", patched)

        helpers = (SCRIPTS / "model_labels.js").read_text(encoding="utf-8")
        result = run_node(helpers + "\n" + patched + """
            h = {name: 'deepseek-v4.1-flash · opencode.ai', effort: 'max'};
            l = 0; m = false;
            const singleUnique = renderButton();
            h = {name: 'Gemini Neon', effort: 'high'};
            const singleOfficial = renderButton();
            agyLabMenuConflicts = new Set();
            const uniqueRows = Dropdown();
            agyLabMenuConflicts = new Set(['deepseek-v4.1-flash']);
            const multiRows = Dropdown();
            agyRowConflicts = new Set();
            const uniqueSub = Submenu();
            agyRowConflicts = new Set(['deepseek-v4.1-flash']);
            const multiSub = Submenu();
            console.log(JSON.stringify({
                singleUnique,
                singleOfficial,
                uniqueRows: uniqueRows.map(n => ({title: n.props.title, text: n.children[0]})),
                multiRows: multiRows.map(n => ({title: Boolean(n.props.title), text: n.children[0]})),
                uniqueSub: uniqueSub.map(n => ({title: n.children[1].props.title, text: n.children[1].children[0]})),
                multiSub: multiSub.map(n => ({title: Boolean(n.children[1].props.title), text: n.children[1].children[0]})),
            }));
        """)
        self.assertEqual(result["singleUnique"], {
            "label": "deepseek-v4.1-flash",
            "tooltipContent": "deepseek-v4.1-flash · opencode.ai Max",
            "effortLabel": "Max",
            "hasEffort": True,
            "plannerLabel": "",
        })
        self.assertEqual(result["singleOfficial"], {
            "label": "Gemini Neon",
            "tooltipContent": "",
            "effortLabel": "High",
            "hasEffort": True,
            "plannerLabel": "",
        })
        self.assertEqual(result["uniqueRows"], [
            {"title": "deepseek-v4.1-flash · opencode.ai (Max)", "text": "deepseek-v4.1-flash (Max)"},
            {"title": "deepseek-v4.1-flash · opencode.ai (Max)", "text": "deepseek-v4.1-flash (Max)"},
        ])
        self.assertEqual(result["multiRows"], [
            {"title": False, "text": "deepseek-v4.1-flash · opencode.ai (Max)"},
            {"title": False, "text": "deepseek-v4.1-flash · opencode.ai (Max)"},
        ])
        self.assertEqual(result["uniqueSub"], [
            {"title": "deepseek-v4.1-flash · opencode.ai (Max)", "text": "deepseek-v4.1-flash (Max)"},
            {"title": "deepseek-v4.1-flash · opencode.ai", "text": "deepseek-v4.1-flash"},
        ])
        self.assertEqual(result["multiSub"], [
            {"title": False, "text": "deepseek-v4.1-flash · opencode.ai (Max)"},
            {"title": False, "text": "deepseek-v4.1-flash · opencode.ai"},
        ])

    def test_patch_source_compact_labels_strict_mode_trigger_and_row(self):
        source = "'use strict';\n" + NATIVE_PICKER + NATIVE_REQUEST
        patched = patch_source(source)
        scenario = """
            const results = {};
            prefs = {orchestratorModel: 532, orchestratorExecutorModel: 525};
            catalog = [
                {value: 532, modelId: '532', label: 'Gemini Neon High'},
                {value: 525, modelId: '525', label: 'deepseek-v4.1-flash · opencode.ai'},
            ];
            results.uniqueTrigger = renderTrigger();
            const uniqueRow = renderOrchestratorRow();
            results.uniqueRowText = uniqueRow.children[0].children[1].children[0];
            results.uniqueRowTitle = uniqueRow.children[0].children[1].props.title;

            catalog = [
                {value: 532, modelId: '532', label: 'deepseek-v4.1-flash · openrouter.ai'},
                {value: 525, modelId: '525', label: 'deepseek-v4.1-flash · opencode.ai'},
            ];
            prefs = {orchestratorModel: 532, orchestratorExecutorModel: 525};
            results.conflictTrigger = renderTrigger();
            const conflictRow = renderOrchestratorRow();
            results.conflictRowText = conflictRow.children[0].children[1].children[0];
            results.conflictRowTitle = Boolean(conflictRow.children[0].children[1].props.title);
            console.log(JSON.stringify(results));
        """
        result = run_node(patched + "\n" + scenario)
        self.assertEqual(result["uniqueTrigger"]["plannerLabel"], "Gemini Neon High / deepseek-v4.1-flash")
        self.assertEqual(result["uniqueTrigger"]["tooltipContent"], "Gemini Neon High / deepseek-v4.1-flash · opencode.ai")
        self.assertEqual(result["uniqueRowText"], "Gemini Neon High / deepseek-v4.1-flash")
        self.assertEqual(result["uniqueRowTitle"], "Gemini Neon High / deepseek-v4.1-flash · opencode.ai")
        self.assertEqual(result["conflictTrigger"]["plannerLabel"], "deepseek-v4.1-flash / deepseek-v4.1-flash")
        self.assertEqual(result["conflictTrigger"]["tooltipContent"], "deepseek-v4.1-flash · openrouter.ai / deepseek-v4.1-flash · opencode.ai")
        self.assertEqual(result["conflictRowText"], "deepseek-v4.1-flash · openrouter.ai / deepseek-v4.1-flash · opencode.ai")
        self.assertFalse(result["conflictRowTitle"])


class RealRendererModelLabelsSmokeTest(unittest.TestCase):
    def test_real_binaries_patch_parse_and_fit(self):
        for version in ("2.41.1", "2.41.2", "2.42.0", "2.43.0", "2.43.1"):
            base = ROOT / "build" / "source" / f"macos-arm64-{version}"
            binaries = list(base.rglob("language_server"))
            if not binaries:
                continue
            binary = binaries[0]
            with binary.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
                _, _, data_start, size = renderer_patch.find_renderer(data)
                source = zlib.decompress(data[data_start:data_start + size], -15).decode("utf-8")
            source = renderer_selection.patch_external_selection(source)
            source = renderer_patch.patch_native_i18n(source)
            patched = patch_source(
                source,
                compact_model_labels=True,
                powertools_scope_bridge=(version in ("2.42.0", "2.43.0", "2.43.1")),
            )
            encoded = patched.encode("utf-8")
            with redirect_stdout(io.StringIO()):
                compressed = renderer_patch.compress_renderer(encoded, size)
            self.assertLessEqual(len(compressed), size)
            check = subprocess.run(
                ["node", "-e", "const vm=require('vm');new vm.Script(require('fs').readFileSync(0,'utf8'));console.log('ok');"],
                input=patched.encode("utf-8"), capture_output=True, check=True,
            )
            self.assertEqual(check.stdout.strip(), b"ok")


if __name__ == "__main__":
    unittest.main()
