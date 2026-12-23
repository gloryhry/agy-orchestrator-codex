"""Patch desktop renderer to enforce the global subagent model policy at request build time."""

import re

IDENT = r"[\w$]+"

HELPER = (
    "function agyLabSetLiveModels(l){if(!Array.isArray(l))return;"
    "const s=[];for(const m of l){const id=m?.modelId;"
    "if(!id||typeof id!=='string'||/^gemini-pro-orchestrator(?:-|$)/.test(id))continue;"
    "if(typeof agyLabIsExecutorCompanion==='function'&&agyLabIsExecutorCompanion(m))continue;"
    "s.push({id,label:String(m.label||id),isCustom:!!m.isCustom});}"
    "const sig=s.map(x=>x.id+'\\t'+x.label+'\\t'+x.isCustom).join('\\n');"
    "if(globalThis.__agyLabLiveSig===sig)return;"
    "globalThis.__agyLabLiveSig=sig;globalThis.__agyLabLiveModels=s;"
    "try{queueMicrotask(()=>window.dispatchEvent(new CustomEvent('agy-lab-live-models-changed')));}catch{}}\n"
    "function agyLabInvokeSubagent(c,p){const cfg=globalThis.__agyLabSubagentModels;"
    "if(!cfg||!cfg.enabled)return;"
    "const opts=[];"
    "if(cfg.allowInherit){const f=p.SubagentModelOptionSchema?.fields?.find?.(x=>x.localName==='inherit');"
    "opts.push(c(p.SubagentModelOptionSchema,{description:\"Uses your model. Default to 'inherit' unless the user explicitly requests a different model.\","
    "kind:{case:'inherit',value:f?.message?c(f.message,{}):{}}}));}"
    "const live=Array.isArray(globalThis.__agyLabLiveModels)&&globalThis.__agyLabLiveModels.length?new Set(globalThis.__agyLabLiveModels.map(x=>x.id)):null;"
    "for(const item of Array.isArray(cfg.models)?cfg.models:[]){const id=item?.id;"
    "if(!id||typeof id!=='string'||(live&&!live.has(id)))continue;"
    "const name=String(item.label||id).trim()||id;"
    "opts.push(c(p.SubagentModelOptionSchema,{description:'',kind:{case:'namedModel',"
    "value:c(p.SubagentModelOption_NamedModelSchema,{name,model:c(p.ModelCatalogKeySchema,{modelName:id})})}}));}"
    "if(!opts.length)return;"
    "return c(p.InvokeSubagentToolConfigSchema,{alwaysInheritModel:!1,"
    "modelOptions:c(p.SubagentModelOptionsSchema,{options:opts,"
    "description:cfg.allowInherit?\"Model for the subagent. Choose from the allowed models below, or 'inherit'.\":"
    "\"Model for the subagent. You MUST choose one of the allowed models below; 'inherit' is disabled.\"})});}\n"
)


def patch_subagent_models(source):
    if "SubagentModelOptionsSchema" not in source or "InvokeSubagentToolConfigSchema" not in source:
        return source

    # 1. Inject helper once before the CascadeConfig builder.
    patched, count = re.subn(
        rf'(?P<fn>function ({IDENT})\(a,b,c,d,f,g,h(?:,k)?\)\{{return {IDENT}\({IDENT}\.CascadeConfigSchema,\{{plannerConfig:)',
        lambda m: HELPER + m["fn"],
        source,
        count=1,
    )
    if count != 1:
        raise RuntimeError("Unsupported runtime: missing CascadeConfig builder for subagent models")
    source = patched

    # 2. Attach invokeSubagent policy into CascadeToolConfigSchema.
    tool_pattern = (
        rf'antigravityBrowser:(?P<g>{IDENT})===!1\?(?P<cc>{IDENT})\((?P<ns>{IDENT})\.AntigravityBrowserToolConfigSchema,'
        rf'\{{enableBrowserSubagentWebview:!1\}}\):void 0\}}\)'
    )
    source, count = re.subn(
        tool_pattern,
        lambda m: (
            m[0][:-2]
            + f",invokeSubagent:agyLabInvokeSubagent({m['cc']},{m['ns']})"
            + m[0][-2:]
        ),
        source,
        count=1,
    )
    if count != 1:
        raise RuntimeError("Unsupported runtime: missing CascadeToolConfigSchema antigravityBrowser anchor")

    # 3. Force fresh rebuild in getLiveConfig when the policy is active or a cached config still carries invokeSubagent.
    live_pattern = (
        rf'(?P<pre>JSC\$\d+_getHostStatusSnapshot\(\)\.hasBrowserHost[\s\S]{{0,260}}?)'
        rf'return (?P<eq>{IDENT}==={IDENT})\?(?P<cached>{IDENT}):(?P<call>{IDENT}\([^)]+\))'
    )
    source, count = re.subn(
        live_pattern,
        lambda m: (
            f"{m['pre']}return (!globalThis.__agyLabSubagentModels?.enabled&&"
            f"!{m['cached']}?.plannerConfig?.toolConfig?.invokeSubagent&&{m['eq']})"
            f"?{m['cached']}:{m['call']}"
        ),
        source,
        count=1,
    )
    if count != 1:
        raise RuntimeError("Unsupported runtime: missing getLiveConfig host status snapshot anchor")

    # 4. Publish the picker catalogue live so the settings checklist stays in sync with official and local models.
    publish_pattern = rf'modelOptions:(?P<mo>{IDENT})\.modelOptions,selectedModel:'
    source, count = re.subn(
        publish_pattern,
        lambda m: f"modelOptions:(agyLabSetLiveModels({m['mo']}.modelOptions),{m['mo']}.modelOptions),selectedModel:",
        source,
        count=1,
    )
    if count != 1:
        raise RuntimeError("Unsupported runtime: missing ModelSelectorProvider modelOptions anchor")

    return source
