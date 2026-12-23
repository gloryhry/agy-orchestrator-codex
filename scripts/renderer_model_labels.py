"""Display-layer provider stripping for external model labels in the renderer."""

import re

from renderer_roles import IDENT, replace_one


def patch_model_labels(source):
    source = replace_one(
        source,
        rf'(?P<head>\((?P<tmp>{IDENT})={IDENT}\((?P<model>{IDENT}),(?P<idx>{IDENT})\),\s*'
        rf'(?P<lbl>{IDENT})=(?P<hide>{IDENT})\?{IDENT}\((?P=model),(?P=idx)\):(?P=tmp)\.name,\s*'
        rf'(?P=tmp)\.effort&&\((?P<hasEff>{IDENT})=!0,(?P=hide)\|\|\((?P<eff>{IDENT})={IDENT}\((?P=tmp)\.effort,(?P=idx),(?P=model)\)\)\))'
        rf'(?P<tail>\)\);return\{{label:(?P=lbl),tooltipContent:(?P<tip>{IDENT}),)',
        r'\g<head>,({label:\g<lbl>,tooltipContent:\g<tip>}=agyLabTriggerSingleLabel(\g<lbl>,\g<eff>,\g<tip>))\g<tail>',
        "single-model trigger provider stripping",
    )
    source = replace_one(
        source,
        rf'(?P<attrs>"data-testid":"model-selector-row-label-text",)(?P<cls>className:"[^"]+"\}},)\s*(?P<expr>{IDENT})\)',
        r'\g<attrs>title:agyLabFullTitle(\g<expr>,agyLabMenuConflicts),\g<cls>agyLabDisplayLabel(\g<expr>,agyLabMenuConflicts))',
        "dropdown row provider stripping",
    )
    source = replace_one(
        source,
        rf'(?P<attrs>"data-testid":"model-selector-effort-group","data-model-base":(?P<expr>{IDENT}\.effortGroup\.base),)(?P<cls>className:"[^"]+"\}},)\s*(?P=expr)\)',
        r'\g<attrs>title:agyLabFullTitle(\g<expr>,agyLabMenuConflicts),\g<cls>agyLabDisplayLabel(\g<expr>,agyLabMenuConflicts))',
        "dropdown effort group provider stripping",
    )
    source = replace_one(
        source,
        rf'(?P<head>"data-testid":"orchestrator-picker-row","data-model-label":(?P<expr>{IDENT}),.{{0,450}}?createElement\("span",\s*\{{)(?P<cls>className:"[^"]+"\}},)\s*(?P=expr)\)',
        r'\g<head>title:agyLabFullTitle(\g<expr>,agyRowConflicts),\g<cls>agyLabDisplayLabel(\g<expr>,agyRowConflicts))',
        "orchestrator submenu model row provider stripping",
        flags=re.S,
    )
    return replace_one(
        source,
        rf'(?P<head>"data-testid":"orchestrator-picker-row","data-model-base":(?P<expr>{IDENT}\.base),.{{0,450}}?createElement\("span",\s*\{{)(?P<cls>className:"[^"]+"\}},)\s*(?P=expr)\)',
        r'\g<head>title:agyLabFullTitle(\g<expr>,agyRowConflicts),\g<cls>agyLabDisplayLabel(\g<expr>,agyRowConflicts))',
        "orchestrator submenu family row provider stripping",
        flags=re.S,
    )
