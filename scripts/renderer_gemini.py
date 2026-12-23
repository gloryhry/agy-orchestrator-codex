"""Keep Lab selections available in the local desktop Gemini API key catalogue."""

import re
from pathlib import Path

from renderer_roles import IDENT, replace_one


def patch_role_catalogue(source):
    # The original role hook reads the local list even for a remote conversation.
    # Use the same scope selector as the ordinary picker so local overrides stay local.
    scope = re.search(
        rf'var {IDENT}=\(a,b\)=>\{{var c=({IDENT})\(a,b\);return {IDENT}\(\(0,{IDENT}\.useCallback\)'
        rf'\(d=>{IDENT}\(d,a,b,c(?:,!0)?\),\[a,b,c\]\)\)\}}', source)
    catalog = re.search(
        rf'function ({IDENT})\(a,b\)\{{return b===void 0\?{IDENT}\(a\):{IDENT}\(a,b\)\}}'
        rf'(?:function {IDENT}\(a,b\)\{{return b===void 0\?{IDENT}\(a\):{IDENT}\(a,b\)\.visibleModelConfigs\}})?\s*'
        rf'function {IDENT}\(\{{visibleModelConfigs:a,customModels:b(?:,modelSorts:c)?\}},{IDENT}\)', source)
    if not scope or not catalog:
        raise RuntimeError("Unsupported runtime: missing Gemini model scope selector")
    # 2.42 already selects the role catalogue with the conversation scope.
    scoped = re.search(
        rf'agyReady={IDENT}\("agyLabRoleSettingsReady",m\),r={scope[1]}\(a,c\),({IDENT})={IDENT}\({IDENT}=>m\?\s*{IDENT}\({IDENT},\s*r\):{IDENT}\),',
        source,
    )
    if scoped:
        return source, scoped[1]
    return replace_one(
        source, rf'(agyReady={IDENT}\("agyLabRoleSettingsReady",m\),)r=({IDENT})\(({IDENT})\),',
        rf'\1agyScope={scope[1]}(a,c),r=\2(state=>agyScope===void 0?\3(state):'
        rf'{catalog[1]}(state,agyScope).visibleModelConfigs),', "Gemini role catalogue",
    ), "r"


def patch_gemini_models(source):
    # Hook the asynchronous user-status read before the native disposal/account check.
    binding = re.search(rf'if\(typeof a\.getUserStatus!=="function"\)[^;]{{1,100}}?\(({IDENT})\(({IDENT})\.UserStatusSchema', source)
    if not binding:
        raise RuntimeError("Unsupported runtime: missing Gemini user status binding")
    create, proto = binding.groups()
    # Use the same local language service as getUserStatus. The public Cloud
    # Code wrapper forces a refresh, which is unnecessary for a cached catalogue.
    models = re.search(rf'\.getAvailableModels\(({IDENT})\(({IDENT}),\{{forceRefresh:!0\}}\)\)', source)
    if not models:
        raise RuntimeError("Unsupported runtime: missing Gemini catalogue request")
    # 2.41 forwards the manual refresh option. Keep the host request intact
    # and use a separate, non-refreshing read for Lab's catalogue.
    source = replace_one(
        source, rf'getUserStatus:async(?:\(\)| (?P<opts>{IDENT}))=>(?P<call>{IDENT})\((?P<client>{IDENT})=>'
        rf'(?P=client)\.getUserStatus\({IDENT}\({IDENT},(?(opts)(?P=opts)\?\.forceRefresh\?\{{forceRefresh:!0\}}:)\{{\}}\)\)\)',
        rf'\g<0>,agyLabLocalCatalogue:()=>\g<call>(client=>client.getAvailableModels({models[1]}({models[2]},{{forceRefresh:!1}})))',
        "Gemini local catalogue client",
    )
    # 2.42 checks the fetch sequence numbers alongside the disposal guard.
    hook = (rf'(?:var|let) \{{userStatus:(?P<status>{IDENT})\}}={IDENT}\(await {IDENT}\('
            rf'(?:{IDENT}\?a\.getUserStatus\(\{{forceRefresh:!0\}}\):)?a\.getUserStatus\(\)\)\);(?=if\(!(?:\()?f\(\))')
    source = replace_one(source, hook,
                         lambda m: m[0] + f'if({m["status"]}?.isUsingLocalGeminiApiKey)'
                         f'{m["status"]}=await agyLabGeminiStatus({m["status"]},{create},{proto},a);',
                         "Gemini local catalogue")
    source = replace_one(source, r'modelUrl:a\.modelUrl,\s*modelId:a\.modelId\|\|void 0',
                         r'\g<0>,agyLabByok:a.agyLabByok,agyLabKeyNative:a.agyLabKeyNative', "Gemini local model option")
    source, role_catalog = patch_role_catalogue(source)
    source = replace_one(
        source, rf'(for\(let f of b==="orchestrator"\?c\.orchestrators:c\.executors\)'
        rf'if\(b=a\.filter\(g=>g\.modelId!==void 0&&g\.modelId\.replace\({IDENT},""\)===f\),'
        rf'b\.length>0\)return b\.find\([^{{}}]+?\))\}}',
        r'const agyFallback=agyLabKeyDefault(a,b);\1;return agyFallback}', "Gemini role defaults",
    )
    # Resolve after validating persistent picks but before either live or cached sends.
    source = replace_one(
        source, rf'const agyRoles=\(0,({IDENT})\.useMemo\)([^;]+);return b===null\?null:agyRoles\}}',
        rf'const agyRoles=(0,\1.useMemo)\2;return (0,\1.useMemo)(()=>'
        rf'b===null?null:agyLabKeyRequest(agyRoles,{role_catalog},{create},{proto}),[b,agyRoles,{role_catalog}])}}', "Gemini role request",
    )
    picker = re.search(
        rf'([,;])(?P<pair>{IDENT})=({IDENT})\(a,b,c\),(?=(?P<alias>{IDENT})=(?P<sel>{IDENT})\?\.modelAlias)',
        source,
    )
    if not picker:
        raise RuntimeError("Unsupported runtime: missing Gemini unresolved picker row")
    pair_var, sel_var, alias_var = picker["pair"], picker["sel"], picker["alias"]
    source = replace_one(
        source,
        rf'([,;]){re.escape(pair_var)}=({IDENT})\(a,b,c\),(?={re.escape(alias_var)}={re.escape(sel_var)}\?\.modelAlias)',
        rf'\1agyPair=\2(a,b,c),{pair_var}={sel_var}?.modelId==="gemini-pro-orchestrator-lab"&&!agyPair?null:agyPair,',
        "Gemini unresolved picker row",
    )
    model = re.search(
        rf'(?<![\w$]){re.escape(alias_var)}=(?P<sel>{re.escape(sel_var)})\?\.modelAlias,'
        rf'(?P<val>{IDENT})=(?P=sel)\?\.value,(?P<lbl>{IDENT})=(?P=sel)\?\.label,(?P<cust>{IDENT})=(?P=sel)\?\.isCustom',
        source,
    )
    if not model:
        raise RuntimeError("Unsupported runtime: missing Gemini request model")
    val_var, lbl_var, cust_var = model["val"], model["lbl"], model["cust"]
    source = replace_one(
        source,
        rf'(?<![\w$]){re.escape(alias_var)}={re.escape(sel_var)}\?\.modelAlias,'
        rf'{re.escape(val_var)}={re.escape(sel_var)}\?\.value,{re.escape(lbl_var)}={re.escape(sel_var)}\?\.label,{re.escape(cust_var)}={re.escape(sel_var)}\?\.isCustom',
        rf'{alias_var}={sel_var}?.modelAlias,{val_var}={sel_var}?.agyLabByok?.modelId??{sel_var}?.value,'
        rf'{lbl_var}={sel_var}?.label,{cust_var}={sel_var}?.isCustom',
        "Gemini request model",
    )
    source = replace_one(
        source,
        rf'(?<![\w$])({IDENT}=\(0,{IDENT}\.useMemo\)\(\(\)=>\{{)(if\({re.escape(cust_var)}&&{re.escape(lbl_var)}\)'
        rf'(?:\{{var {IDENT}={IDENT}\?\.customModels\?{IDENT}\.customModels\[{re.escape(lbl_var)}\]:void 0;'
        rf'\s*return {IDENT}\}}|return {IDENT}\({re.escape(lbl_var)},\s*\{{customModels:{IDENT}\}}\))\}},\s*)'
        rf'\[{re.escape(cust_var)},{re.escape(lbl_var)},(?P<cat>{IDENT})\]',
        rf'\1if({pair_var}?.agyLabByok)return {pair_var}.agyLabByok;'
        rf'if({sel_var}?.agyLabByok)return {sel_var}.agyLabByok;\2'
        rf'[{pair_var},{sel_var},{cust_var},{lbl_var},\g<cat>]',
        "Gemini request settings",
    )
    source = replace_one(
        source, r'a=c\.isCustom&&c\.label&&a\?a\(c\.label\):void 0;if\(c=c\.value\)',
        r'if(c.modelId==="gemini-pro-orchestrator-lab")return b;a=c.agyLabByok??(c.isCustom&&c.label&&a?a(c.label):void 0);if(c=c.agyLabByok?.modelId??c.value)',
        "Gemini model override",
    )
    source = replace_one(
        source,
        r'l\.value&&\(b\.plannerConfig\.planModel=l\.value,l\.value!==',
        r'l.modelId!=="gemini-pro-orchestrator-lab"&&l.value&&(b.plannerConfig.planModel=l.agyLabByok?.modelId??l.value,b.plannerConfig.planModel!==',
        "Gemini help model override",
    )
    source = replace_one(
        source,
        rf'(?:"Using your Gemini API key"|chrome\.i18n\.getMessage\("\d+"\)'
        rf'(?=,\s*{IDENT}=chrome\.i18n\.getMessage\("\d+"\)\);.{{0,160}}?"model-selector-api-key-note"))'
        rf'(?=.{{0,1600}}?selectedModel:(?P<selected>{IDENT}),setSelectedModel:)',
        lambda m: f'agyLabKeyBilling({m["selected"]},{m[0]})', "Gemini billing note", flags=re.S,
    )
    helpers = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")
    return replace_one(source, r'function agyLabParsePick\(value\)', lambda m: helpers + "\n" + m[0],
                       "Gemini catalogue helpers")
