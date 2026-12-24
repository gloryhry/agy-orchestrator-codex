function agyLabBaseLabel(label) {
    return typeof label === 'string' ? label.replace(/\s+\([^)]+\)$/, '').trim() : '';
}

function agyLabStripProvider(label) {
    if (typeof label !== 'string') return label ?? '';
    const sep = label.lastIndexOf(' · ');
    if (sep < 0) return label;
    const effortMatch = /\s+\([^)]+\)$/.exec(label);
    const effortSuffix = effortMatch ? effortMatch[0] : '';
    const body = effortMatch ? label.slice(0, effortMatch.index) : label;
    const head = body.slice(0, sep).trim();
    const tail = body.slice(sep + 3).trim();
    if (!head) return label;
    const speedMatch = /\s+(Ultra Fast|Fast)$/.exec(tail);
    let short = head;
    if (speedMatch) {
        const speed = speedMatch[1];
        if (!new RegExp(`\\s+${speed.replace(/\s+/g, '\\s+')}$`, 'i').test(short)) {
            short = `${short} ${speed}`;
        }
    }
    return short + effortSuffix;
}

function agyLabBuildConflicts(labels) {
    const byShort = new Map();
    for (const label of labels || []) {
        const base = agyLabBaseLabel(label);
        if (!base) continue;
        const short = agyLabStripProvider(base).toLowerCase();
        if (!byShort.has(short)) byShort.set(short, new Set());
        byShort.get(short).add(base.toLowerCase());
    }
    const conflicts = new Set();
    for (const [short, variants] of byShort) {
        if (variants.size > 1) conflicts.add(short);
    }
    return conflicts;
}

function agyLabGroupConflicts(groups) {
    const labels = [];
    for (const group of groups || []) {
        for (const option of group?.options || []) {
            if (!agyLabIsExecutorCompanion(option)) labels.push(option.label);
        }
    }
    return agyLabBuildConflicts(labels);
}

function agyLabRowsConflicts(rows) {
    const labels = [];
    for (const row of rows || []) {
        const label = row?.kind === 'family' ? row.group?.base : row.option?.label;
        if (label) labels.push(label);
    }
    return agyLabBuildConflicts(labels);
}

function agyLabDisplayLabel(label, conflicts) {
    const short = agyLabStripProvider(label);
    if (short === label) return label;
    // Remove the effort before the provider, as in agyLabBuildConflicts: the model ID itself may end in parentheses.
    if (conflicts && conflicts.has(agyLabStripProvider(agyLabBaseLabel(label)).toLowerCase())) return label;
    return short;
}

function agyLabFullTitle(label, conflicts) {
    return agyLabDisplayLabel(label, conflicts) !== label ? label : void 0;
}

function agyLabDiffTitle(display, full) {
    return full && full !== display ? full : void 0;
}

function agyLabShortFormatted(option, formatted, conflicts) {
    if (!formatted || !option?.label) return formatted;
    const base = agyLabBaseLabel(option.label);
    const displayBase = agyLabDisplayLabel(base, conflicts);
    if (displayBase === base) return formatted;
    if (formatted.startsWith(base)) return displayBase + formatted.slice(base.length);
    return agyLabDisplayLabel(formatted, conflicts);
}

function agyLabTriggerSingleLabel(fullLabel, effortLabel, existingTooltip) {
    const shortLabel = agyLabStripProvider(fullLabel);
    if (!shortLabel || shortLabel === fullLabel) {
        return {label: fullLabel, tooltipContent: existingTooltip};
    }
    const fullTip = effortLabel ? `${fullLabel} ${effortLabel}` : fullLabel;
    return {label: shortLabel, tooltipContent: existingTooltip || fullTip};
}

function agyLabTriggerOrchestrator(isDef, plan, curPlan, defPlan, fmt, planIdx, exec, curExec, defExec, execIdx, hide) {
    if (isDef) return {pair: 'Default (Gemini Pro)', tip: ''};
    const formatRole = (options, value, fallback, index) => {
        if (value < 0) return {full: 'Unavailable', short: 'Unavailable'};
        const option = options.find(item => item.value === value) ?? fallback;
        const full = option ? fmt(option, index, hide) : '';
        const short = option ? agyLabShortFormatted(option, full) : full;
        return {full, short};
    };
    const planner = formatRole(plan, curPlan, defPlan, planIdx);
    const executor = formatRole(exec, curExec, defExec, execIdx);
    return {
        pair: agyLabOrchestratorLabel(planner.short, executor.short),
        tip: agyLabOrchestratorLabel(planner.full, executor.full),
    };
}
