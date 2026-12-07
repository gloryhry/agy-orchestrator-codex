import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from renderer_patch import patch_source
from renderer_roles import ROLE_FILTER, replace_one


NATIVE_PICKER = (
    'const E$=/-(low|medium|high|xhigh|max)$/;'
    'function choices(a,b,c){var d=new Set(b==="orchestrator"?c.orchestrators:c.executors);'
    'return a.filter(f=>!f.disabled&&!f.isCustom&&f.value!==0&&!f.coordinator&&'
    'f.modelId!==void 0&&d.has(f.modelId.replace(E$,"")))}'
)

# The relevant host contracts, with React hooks evaluated synchronously and the
# coordinator's server-managed default represented by an absent request override.
NATIVE_REQUEST = """
const G={Model:{UNSPECIFIED:0}}, F={useMemo:fn=>fn()}, K={}, ic=(_,value)=>value;
const actions={orchestratorModelPicked:payload=>payload}, pick=actions.orchestratorModelPicked;
const source={rootProvider:{getState:()=>({userConfig:{userSettings:prefs}})},serverUserConfigReceived:true};
let prefs={orchestratorModel:525,orchestratorExecutorModel:1202},current=0;
let catalog=[525,532,1202,1205].map(value=>({value,modelId:String(value)}));
const roles={orchestrators:['532'],executors:['525']},read=selector=>selector();
const localPrefs=new Map();
function pref(key){const a=source,c=localPrefs;switch(key){
case "contextUsageIndicatorEnabled":return a.rootProvider.getState().userConfig?.userSettings?.contextUsageIndicatorEnabled??c?.get("contextUsageIndicatorEnabled")==="true";
case "orchestratorModel":return a.rootProvider.getState().userConfig?.userSettings?.orchestratorModel??G.Model.UNSPECIFIED;
case "orchestratorExecutorModel":return prefs.orchestratorExecutorModel??0;}}
function choose(option){
    let x=!!(prefs.orchestratorModel||prefs.orchestratorExecutorModel),v=true,ea={value:prefs.orchestratorModel};
    let A=model=>current=model,b=()=>{},t,L,label=v?"planner":"The Orchestrator's own planner";L=()=>{A(x?"default":G.Model.UNSPECIFIED);b(t)};
    let row={onPick:ha=>{ha=ha.value;A((v?x&&ha===ea?.value:ha===ea?.value)?G.Model.UNSPECIFIED:ha);b(t)},submenuCollisionBoundary:"viewport"};
    if(option==='default')L();else row.onPick({value:option});
}
const selected=()=>({modelId:"coordinator"}),host=()=>({settings:{isVisible:()=>true}});
const eligible=(id,options)=>options.some(option=>option.value===id)?id:0;
function pair(d,{planner,executor,defaultPlanner,defaultExecutor}){
    if(!planner&&!executor)return;
    planner=planner||defaultPlanner;executor=executor||defaultExecutor;
    if(planner&&executor)return planner===executor?{planModel:planner}:{planModel:planner,executionModel:executor};
}
function request(a,b=!0,c){var d=selected(a,c)?.modelId,f=host().settings?.isVisible("orchestratorModel")??!1;
    var m=b&&f,n=current,p=pref("orchestratorModel",m)??G.Model.UNSPECIFIED,
    q=pref("orchestratorExecutorModel",m)??G.Model.UNSPECIFIED,r=read(()=>catalog),t=roles;b=(0,F.useMemo)(()=>{
    if(m){{let y=choices(r,"orchestrator",t),z=choices(r,"executor",t),A=532,B=525;if(n==="default")var x={planner:G.Model.UNSPECIFIED,executor:G.Model.UNSPECIFIED,defaultPlanner:A,defaultExecutor:B};else x=eligible(n,y),x={planner:x!==G.Model.UNSPECIFIED?x:eligible(p,y),executor:eligible(q,z),defaultPlanner:A,defaultExecutor:B}}x=pair(d,x)}else x=void 0;return x},[m,d,r,n,p,q,t]);var v=b?.planModel,w=b?.executionModel;return(0,F.useMemo)(()=>v===void 0?void 0:w===void 0?{planModel:v}:{planModel:v,executionModel:w},[v,w])}
function config(a,{orchestratorModels:b=true}={}){
    const l=request(a,b),t=true;
    return (0,F.useMemo)(()=>{if(t)return ic(K.CascadeConfigSchema,{plannerConfig:ic(K.CascadePlannerConfigSchema,{
        planModel:l?.planModel??900,planExecuteConfig:l?.executionModel?{executionModel:l.executionModel}:undefined})})},[l,t]);
}
function composer(a){
    const on=true,active=false,h=undefined,ids=[],cfg=config(a,{orchestratorModels:on,fallbackConversationId:h}),
    reason=!active||ids.includes(a)?void 0:`The selected project can't be found.`;
    return {reason};
}
function send(){const c=config();if(!c)throw Error("No base config available");return c.plannerConfig}
function feedback(){const n=config(),get=()=>n||ic(K.CascadeConfigSchema,{plannerConfig:ic(K.CascadePlannerConfigSchema,{planModel:G.Model.PLACEHOLDER_M7,plannerTypeConfig:{}})});return get().plannerConfig}
async function start(B,U,m){U.features.storageService&&!m&&(B.dispatch(startNative(U.features.storageService)))}
"""


def run_renderer(source, scenario):
    return json.loads(subprocess.check_output(["node"], input=source + scenario, text=True))


class RendererRolesTest(unittest.TestCase):
    def test_context_indicator_defaults_on_and_respects_native_preferences(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            const key='contextUsageIndicatorEnabled', readValue=()=>pref(key), values=[readValue()];
            localPrefs.set(key,'false');values.push(readValue());
            prefs[key]=true;values.push(readValue());
            localPrefs.set(key,'true');prefs[key]=false;values.push(readValue());
            delete prefs[key];values.push(readValue());
            console.log(JSON.stringify(values));
        """)
        self.assertEqual(result, [True, False, True, False, True])

    def test_both_roles_offer_the_same_eligible_models(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            const options = [
                {modelId: 'planner-high'}, {modelId: 'executor'}, {modelId: 'chat-only'},
                {modelId: 'agy-ext-local'}, {modelId: 'disabled', disabled: true},
                {modelId: 'custom', isCustom: true}, {modelId: 'coordinator', coordinator: true},
                {modelId: 'alias', value: 0}, {},
            ];
            console.log(JSON.stringify(['orchestrator','executor'].map(role =>
                choices(options,role,roles).map(option=>option.modelId))));
        """)
        expected = ["planner-high", "executor", "chat-only", "agy-ext-local"]
        self.assertEqual(result, [expected, expected])

    def test_issue_20_from_explicit_pick_to_user_message(self):
        source = NATIVE_PICKER + NATIVE_REQUEST
        scenario = """
            choose(525);
            const pin=current, initial=send();
            source.serverUserConfigReceived=false;prefs={};
            function attempt(fn){try{return fn()}catch(error){return error.message}}
            const cold=[attempt(send),attempt(feedback),composer('conversation').reason];
            source.serverUserConfigReceived=true;prefs={orchestratorModel:532,orchestratorExecutorModel:1205};
            const next=send();
            catalog=catalog.filter(model=>model.value!==1205);
            const missing=[attempt(send),attempt(feedback)];
            choose('default');
            const reset=send();
            console.log(JSON.stringify({pin,initial,cold,next,missing,reset}));
        """
        # v0.9.0 and Claude's change have the same outgoing role resolution.
        baseline = replace_one(source, ROLE_FILTER, r"\1", "role filter")
        old = run_renderer(baseline, scenario)
        self.assertEqual(old["pin"], 0)
        self.assertEqual(old["cold"][0], {"planModel": 900})  # coordinator: server fills Neon/Hydrogen
        fixed = run_renderer(patch_source(source), scenario)
        self.assertEqual(fixed["pin"], 525)
        self.assertEqual(fixed["initial"], {"planModel": 525, "planExecuteConfig": {"executionModel": 1202}})
        self.assertEqual(fixed["next"], {"planModel": 525, "planExecuteConfig": {"executionModel": 1205}})
        for message in fixed["cold"] + fixed["missing"]:
            self.assertIn("Orchestrator Settings", message)
        self.assertEqual(fixed["reset"], {"planModel": 900})

    def test_default_selected_before_settings_change_stays_server_managed(self):
        result = run_renderer(patch_source(NATIVE_PICKER + NATIVE_REQUEST), """
            prefs={};
            choose('default');
            prefs={orchestratorModel:525,orchestratorExecutorModel:1202};
            console.log(JSON.stringify([current,send()]));
        """)
        self.assertEqual(result, ["default", {"planModel": 900}])

    def test_unknown_selection_persistence_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "Unsupported runtime"):
            patch_source(NATIVE_PICKER)
