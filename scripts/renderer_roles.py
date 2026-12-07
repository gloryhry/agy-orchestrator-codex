"""Keep the desktop Orchestrator picker and the config used to send in agreement."""

import re
from pathlib import Path


IDENT = r"[\w$]+"
# The protobuf namespace is minified differently per release (G in 2.37.0, H in 2.38.0).
UNSPECIFIED = rf"{IDENT}\.Model\.UNSPECIFIED"
ROLE_FILTER = (
    r'var d=new Set\(b==="orchestrator"\?c\.orchestrators:c\.executors\);'
    r'(return a\.filter\(f=>[^;{}]+?f\.modelId!==void 0)'
    rf'&&d\.has\(f\.modelId\.replace\({IDENT},""\)\)'
)

ROLE_MESSAGE = (
    "Orchestrator cannot use the selected models yet. Wait for settings to load, "
    "or reselect the planner in this conversation and the executor in Orchestrator Settings."
)


def replace_one(source, pattern, replacement, description):
    patched, count = re.subn(pattern, replacement, source)
    if count != 1:
        raise RuntimeError(f"Unsupported runtime: expected one {description}, found {count}")
    return patched


def patch_picks(source):
    picks = re.findall(rf'(?<![\w$])({IDENT})={IDENT}\.orchestratorModelPicked\b', source)
    if len(picks) != 1:
        raise RuntimeError(f"Unsupported runtime: expected one Orchestrator pick action, found {len(picks)}")
    helpers = Path(__file__).with_name("orchestrator_picks.js").read_text(encoding="utf-8")
    # The host has finished selecting the app variant, but no window can send yet.
    source = replace_one(
        source,
        rf'(?<![\w$]){IDENT}\.features\.storageService&&!{IDENT}&&\((?P<store>{IDENT})\.dispatch\(',
        lambda m: (
            'if(window.nativeStorage){try{await agyLabRestorePicks('
            f'{m["store"]},{picks[0]},window.nativeStorage)'
            '}catch(error){agyLabPicksRestored=false;console.error("[AGY Lab] Could not restore Orchestrator models",error)}}'
            + m[0]
        ),
        "desktop storage startup",
    )
    source = replace_one(
        source,
        rf'onPick:(?P<option>{IDENT})=>\{{(?P=option)=(?P=option)\.value;(?P<select>{IDENT})\('
        rf'\({IDENT}\?{IDENT}&&(?P=option)===(?P<global>{IDENT})\?\.value:(?P=option)===(?P=global)\?\.value\)'
        rf'\?{UNSPECIFIED}:(?P=option)\)(?=;{IDENT}\({IDENT}\)\}},submenuCollisionBoundary:)',
        r'onPick:\g<option>=>{\g<select>(\g<option>.value)',
        "concrete Orchestrator model pick",
    )
    source = replace_one(
        source, rf'("The Orchestrator\x27s own planner";{IDENT}=\(\)=>\{{{IDENT}\(){IDENT}\?"default":{UNSPECIFIED}(?=\);)',
        r'\1"default"', "explicit Orchestrator Default pick",
    )
    return replace_one(
        source, r'(?<![\w$])function (?=[\w$]+\(a,b=!0,c\)\{var d=[\w$]+\(a,c\)\?\.modelId,'
        r'f=[\w$]+\(\)\.settings\?\.isVisible\("orchestratorModel"\))',
        lambda m: helpers + '\nlet agyLabPicksRestored=true;\n'
        + f'const agyLabRoleMessage="{ROLE_MESSAGE}";\n'
        + 'function agyLabCheckedConfig(config){if(config===null)throw Error(agyLabRoleMessage);return config}\n'
        + m[0],
        "Orchestrator request hook",
    )


def patch_role_resolution(source):
    # A preference of zero is meaningful only after the first userConfig snapshot.
    source = replace_one(
        source, r'case "orchestratorModel":return a\.rootProvider\.getState\(\)\.userConfig',
        r'case "agyLabRoleSettingsReady":return a.serverUserConfigReceived;\g<0>',
        "Orchestrator settings provider",
    )
    source = replace_one(
        source, rf'q=(?P<pref>{IDENT})\("orchestratorExecutorModel",m\)\?\?(?P<unspecified>{UNSPECIFIED}),r=',
        r'q=\g<pref>("orchestratorExecutorModel",m)??\g<unspecified>,'
        r'agyReady=\g<pref>("agyLabRoleSettingsReady",m),r=', "Orchestrator settings subscription",
    )
    # null means custom roles cannot be sent. undefined remains the host's ordinary
    # single-model / server-managed case. Keep the host's eligibility and mode gates.
    source = replace_one(
        source, rf'if\(n==="default"\)var x=\{{[^;{{}}]+\}};'
        rf'else x=(?P<eligible>{IDENT})\(n,y\),x=\{{planner:x!=={UNSPECIFIED}'
        rf'\?x:(?P=eligible)\(p,y\),executor:(?P=eligible)\(q,z\),defaultPlanner:A,defaultExecutor:B\}}'
        rf'\}}x={IDENT}\(d,x\)',
        lambda m: (
            'if(n!=="default"){if(!agyReady||(!agyLabPicksRestored&&!n))return null;'
            'const planner=n||p;'
            f'if((planner&&!{m["eligible"]}(planner,y))||(q&&!{m["eligible"]}(q,z)))return null;}}'
            + m[0] + ';if(n!=="default"&&!x&&(n||p||q))return null'
        ), "Orchestrator role resolution",
    )
    source = replace_one(
        source, r'(\[m,d,r,n,p,q,[\w$]+)\]\);var v=b\?\.planModel,w=b\?\.executionModel;return'
        r'(\(0,[\w$]+\.useMemo\)\(\(\)=>[^;]+?,\[v,w\]\))\}',
        r'\1,agyReady]);var v=b?.planModel,w=b?.executionModel;const agyRoles=\2;return b===null?null:agyRoles}',
        "Orchestrator resolved pair",
    )
    return replace_one(
        source, r'(\(\)=>\{)(if\([\w$]+\)return [\w$]+\([\w$]+\.CascadeConfigSchema,\{plannerConfig:)',
        r'\1if(l===null)return null;\2', "Orchestrator request config",
    )


def patch_sends(source):
    source = replace_one(
        source, r'if\(!c\)throw Error\("No base config available"\)',
        r'agyLabCheckedConfig(c);\g<0>', "composer send",
    )
    source = replace_one(
        source, rf'\(\)=>(?P<config>{IDENT})\|\|(?P<proto>{IDENT}\({IDENT}\.CascadeConfigSchema,'
        rf'\{{plannerConfig:{IDENT}\({IDENT}\.CascadePlannerConfigSchema,\{{planModel:{IDENT}\.Model\.PLACEHOLDER_M7)',
        lambda m: f'()=>agyLabCheckedConfig({m["config"]})||{m["proto"]}', "artifact feedback send",
    )
    # 2.37.0 writes the reason as `!x...?void 0:`The selected...``, 2.38.0 as `x?`The selected...`:...`.
    return replace_one(
        source, rf'(?<![\w$])(?P<config>{IDENT})={IDENT}\({IDENT},\s*\{{orchestratorModels:{IDENT},'
        rf'fallbackConversationId:[^}}]+\}}\)[^;]{{0,850}}?,\s*{IDENT}='
        rf'(?=(?:![^;]{{1,210}}?\?void 0:|{IDENT}\?)`The selected )',
        lambda m: m[0] + m['config'] + '===null?agyLabRoleMessage:', "composer disabled reason",
    )


def patch_source(source):
    source = replace_one(source, ROLE_FILTER, r"\1", "Orchestrator role filter")
    source = patch_picks(source)
    source = patch_role_resolution(source)
    return patch_sends(source)
