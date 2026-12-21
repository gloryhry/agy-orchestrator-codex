import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from renderer_selection import patch_external_selection


# Minimal 2.41 picker, reducer and follow-up boundary. No browser or user data.
HOST = """
const assert=require('node:assert/strict');
function choose(fa,v,n,ma,t){
    var va=fa.isCustom?fa:g_d(v,t,fa.label);if(va){fa=n?.getState();
    return {conversationId:"a",model:va.value,customLabel:va.isCustom?va.label:void 0,contextWindow:ma,pick:{}};
    }
}
function g_d(v,t,label){return v.find(row=>row.label===label)}
function applyPick(a,d){a.byConversation[d.conversationId]={model:d.model}}
const reducers={
    modelPicked:(a,b)=>{var {pick:c,...d}=b.payload;applyPick(a,d,d.fallbackConversationId===void 0);
        a.trajectorySync[d.conversationId]={pick:c};
    },
    modePresetsReconciled:(a,b)=>{
        var c=b.payload.conversationUpdates,d;
        if(c)for(let [f,g]of Object.entries(c))b=f,d=g,(c=a.byConversation[b])&&c.scope===void 0&&
        d!==0&&(a.byConversation[b]={model:d});
    }
};
function observe(a,f){
    const q=a.byConversation.a,n=a.trajectorySync.a,l=undefined,k=false,b={};
    var {apply:t,pick:u}=resolve(n.pick,b.payload);if(!k||t)a.trajectorySync.a={pick:u};
    if(t)applyPick(a,{conversationId:'a',model:f});
}
function resolve(){return {apply:true}}
function Veb(a,b){var c=a.customModels,d=a.modelSorts;if(a.visibleModelConfigs.length!==0)
    return a.visibleModelConfigs.find(row=>row.value===b.model)??d[0]}
const NA={},catalog=a=>a.catalog,select=(state,models,id)=>Veb(models,state.byConversation[id]);
var $eb=(a,b,c,d,f=!1)=>select(a.modelSelection??NA,catalog(a,d),b,c,d,f),other=null;
function dispatch(F,b,t,ya,Ba=false,Za=false,J=null){
    let rb={...ya,cascadeConfig:Za?void 0:ya.cascadeConfig,customAgentSpec:Za?void 0:J};return wrap(F,ya.cascadeId,()=>rb);
}
const wrap=(store,id,fn)=>fn();
const gemini={label:'Gemini',value:1050,modelId:'gemini'};
const gpt={label:'GPT',value:2200,modelId:'agy-ext-gpt'};
const hidden={...gpt,value:2100,modelId:'agy-ext--exec-gpt'};
const state={byConversation:{a:{model:1050},b:{model:1050}},trajectorySync:{}};
const models={visibleModelConfigs:[gemini,hidden,gpt],modelSorts:[gemini]};
const store={getState:()=>({modelSelection:state,catalog:models})};
const send=(row,planModel=row.value,flags=[],customModelInfoOverride)=>dispatch(store,'a',row,
    {cascadeId:'a',cascadeConfig:{plannerConfig:{planModel,customModelInfoOverride}}},...flags);
const pick=row=>reducers.modelPicked(state,{payload:choose(row,models.visibleModelConfigs)});
const selected=()=>$eb(store.getState(),'a');
"""


class ExternalSelectionTest(unittest.TestCase):
    def run_scenario(self, scenario):
        subprocess.run(["node", "-e", patch_external_selection(HOST) + scenario], check=True)

    def test_missing_catalogue_does_not_fall_back_or_reuse_a_slot(self):
        self.run_scenario("""
            pick(gpt);
            assert.equal(selected(),gpt);
            assert.equal($eb(store.getState(),'b'),gemini);
            models.visibleModelConfigs=[gemini];
            assert.equal(selected(),undefined);
            assert.throws(()=>send(gpt),/reselect/);
            models.visibleModelConfigs.push({...gemini,value:gpt.value});
            assert.equal(selected(),undefined);
            models.visibleModelConfigs=[gemini,gpt];
            assert.equal(selected(),gpt);
            send(gpt);
            pick(gemini);
            assert.equal(selected(),gemini);
            send(gemini);
        """)

    def test_mode_reconciliation_cannot_erase_the_external_pick(self):
        self.run_scenario("""
            pick(gpt);
            models.visibleModelConfigs=[gemini];
            reducers.modePresetsReconciled(state,{payload:{conversationUpdates:{a:1050,b:1051}}});
            assert.equal(state.byConversation.b.model,1051);
            assert.equal(selected(),undefined);
            assert.throws(()=>send(gemini),/reselect/);
            models.visibleModelConfigs.push(gpt);
            assert.equal(selected(),gpt);
            send(gpt);
            pick(gemini);
            reducers.modePresetsReconciled(state,{payload:{conversationUpdates:{a:1051}}});
            assert.equal(state.byConversation.a.model,1051);
        """)

    def test_late_gemini_turn_and_pending_send(self):
        self.run_scenario("""
            pick(gpt);
            observe(state,1050);
            assert.equal(selected(),gpt);
            assert.throws(()=>send(gemini),/reselect/);
            assert.throws(()=>send(gpt,1050),/reselect/);
            send(gpt);
            observe(state,2200);
            assert.equal(state.trajectorySync.a.pick,undefined);
            pick(gemini);
            assert.throws(()=>send(gpt),/reselect/);
            send(gemini);
        """)

    def test_local_key_and_independent_deliveries(self):
        self.run_scenario("""
            const byok={modelId:44,modelName:'gemini-api://127.0.0.1/models/agy-ext-gpt'};
            const keyRow={...gpt,agyLabByok:byok};
            models.visibleModelConfigs=[gemini,keyRow];
            pick(keyRow);
            send(keyRow,44,[],byok);
            assert.throws(()=>send(keyRow,44,[],{modelName:'other'}),/reselect/);
            assert.equal(send(gemini,1050,[true]).cascadeConfig.plannerConfig.planModel,1050);
            assert.equal(send(gemini,1050,[false,true]).cascadeConfig,undefined);
        """)

    def test_renamed_store_variable_is_captured_for_242_dispatch(self):
        modern_host = HOST.replace(
            "function dispatch(F,b,t,ya,Ba=false,Za=false,J=null){\n"
            "    let rb={...ya,cascadeConfig:Za?void 0:ya.cascadeConfig,customAgentSpec:Za?void 0:J};return wrap(F,ya.cascadeId,()=>rb);\n"
            "}",
            "function dispatch(I,b,t,Da,Ba=false,Za=false,M=null){\n"
            "    let lb={...Da,cascadeConfig:Za?void 0:Da.cascadeConfig,customAgentSpec:Za?void 0:M};return wrap(I,Da.cascadeId,()=>lb);\n"
            "}",
        )
        patched = patch_external_selection(modern_host)
        self.assertIn("agyLabCheckFollowUp(I.getState(),b,t,Da.cascadeConfig)", patched)
        subprocess.run(["node", "-e", patched + "pick(gpt);assert.throws(()=>send(gemini),/reselect/);send(gpt);"], check=True)

    def test_incompatible_host_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "pending follow-up"):
            patch_external_selection(HOST.replace('let rb=', 'const rb='))
        with self.assertRaisesRegex(RuntimeError, "pending follow-up"):
            patch_external_selection(HOST.replace('return wrap(F,ya.cascadeId,()=>rb);', 'return rb;'))
