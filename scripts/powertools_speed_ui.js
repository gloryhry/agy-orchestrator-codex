(() => {
  const CHART_WIDTH = 260, CHART_HEIGHT = 56, PAD = 5;
  const CHART_COLOR = 'var(--agy-lab-chart)';
  const missing = '—';
  const percentage = value => value == null ? missing : `${value}%`;
  const speedNumber = (value, mode) => `${mode === 'effective' ? '~' : ''}${value}`;
  const rate = (value, mode) => value == null ? missing : `${speedNumber(value, mode)} tok/s`;
  const recentSpeed = speed => speed?.lastTps ?? speed?.history?.at(-1)?.tps ?? null;
  const latestSpeed = speed => recentSpeed(speed) ?? speed?.tps ?? null;
  const clampPercent = value => Math.min(100, Math.max(0, value));
  let nextGradient = 0;

  function roleLabel(role, text) {
    if (role === 'planner') return text('规划', 'Plan');
    if (role === 'executor') return text('执行', 'Exec');
    return '';
  }

  function timeLabel(timestamp, language) {
    if (!Number.isFinite(timestamp)) return '';
    try {
      return new Date(timestamp).toLocaleTimeString(language || 'zh-CN', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      });
    } catch {
      return '';
    }
  }

  function contextSize(context, tokens) {
    if (context?.usedTokens == null) return missing;
    const used = tokens(context.usedTokens);
    return context.maxTokens > 0 ? `${used} / ${tokens(context.maxTokens)}` : used;
  }

  function contextAvailable(context, tokens) {
    if (context?.usedTokens == null || !(context.maxTokens > 0)) return missing;
    return tokens(Math.max(0, context.maxTokens - context.usedTokens));
  }

  const contextPercent = context => context?.maxTokens > 0 ? context.usedPercent : null;

  function contextTone(percent) {
    if (percent >= 90) return 'var(--error)';
    return percent >= 70 ? 'var(--warning)' : CHART_COLOR;
  }

  function ContextBar({ percent, h }) {
    if (percent == null) return null;
    return h('span', { className: 'agy-lab-model-track', 'aria-hidden': true },
      h('span', { style: { width: `${clampPercent(percent)}%`, background: contextTone(percent) } }));
  }

  function ActivityDot({ active, h }) {
    return h('span', { className: 'agy-lab-model-active', 'data-active': Boolean(active), 'aria-hidden': true });
  }

  function compactionTip(context, text) {
    const count = context?.compactions;
    return count > 0 ? text(`已压缩 ${count} 次`, `Compactions: ${count}`) : undefined;
  }

  function contextTip(context, { tokens, uiText }) {
    const size = contextSize(context, tokens);
    const percent = contextPercent(context);
    const value = percent == null ? size : `${size} (${percentage(percent)})`;
    return [uiText(`上下文 ${value}`, `Context ${value}`), compactionTip(context, uiText)].filter(Boolean).join(' · ');
  }

  function ModelSwitcher({ models, selected, select, helpers }) {
    const { h, uiText } = helpers;
    function tab(key, name, tip, active, role) {
      return h('button', { key: key ?? '__all__', type: 'button', className: 'agy-lab-model-tab',
        'aria-pressed': key === selected, 'aria-label': tip || name, 'data-pt-tip': tip, onClick: () => select(key) },
        key != null && h(ActivityDot, { active, h }),
        role && h('span', { className: 'agy-spark-tag' }, role),
        h('span', { className: 'agy-lab-model-tab-name' }, name));
    }
    return h('div', { className: 'agy-lab-model-tabs', role: 'group', 'aria-label': uiText('模型', 'Models'), 'data-testid': 'agy-lab-model-switcher' },
      tab(null, uiText('全部', 'All')),
      h('div', { className: 'agy-lab-model-tab-scroll' }, ...models.map(model => {
        const role = roleLabel(model.role, uiText);
        const calls = uiText(`${model.calls} 次调用`, `${model.calls} requests`);
        const average = rate(model.speed.tps, model.speed.mode);
        const tip = [model.fullName, role, calls, uiText(`均值 ${average}`, `Avg ${average}`), contextTip(model.context, helpers)].filter(Boolean).join(' · ');
        return tab(model.key, model.shortName, tip, model.active, role);
      })));
  }

  function SpeedGauge({ speed, helpers }) {
    const { h, uiText } = helpers;
    const { tps, mode, history = [] } = speed;
    const scale = Math.max(160, (tps ?? 0) * 1.15, ...history.map(point => point.tps * 1.15));
    const timing = mode === 'effective'
      ? uiText('按端到端耗时估算，包含首字等待', 'Estimated from end-to-end duration, including first-token wait')
      : uiText('近 20 次流式单次速度均值，不含首字等待', 'Average per-request streaming speed of recent requests, excluding first-token wait');
    const rates = [
      [tps, uiText('均值', 'Avg')], [recentSpeed(speed), uiText('最近', 'Latest')], [speed.peakTps, uiText('峰值', 'Peak')],
    ].filter(([value]) => value != null).map(([value, label]) => `${label} ${rate(value, mode)}`);
    const tip = [timing, ...rates].join(' · ');
    function arc(d, stroke) { return h('path', { d, fill: 'none', stroke, strokeWidth: 7 }); }
    return h('div', { className: 'agy-lab-gauge', tabIndex: 0, 'data-pt-tip': tip, 'data-testid': 'agy-lab-speed-gauge' },
      h('div', { className: 'agy-lab-gauge-graphic' },
        h('svg', { viewBox: '0 0 86 54', className: 'agy-lab-speed-dial', 'aria-hidden': true },
          h('circle', { cx: 7, cy: 46, r: 3.5, fill: 'var(--warning)' }),
          arc('M 7 46 A 36 36 0 0 1 25 14.82', 'var(--warning)'),
          arc('M 25 14.82 A 36 36 0 0 1 61 14.82', 'var(--success)'),
          arc('M 61 14.82 A 36 36 0 0 1 79 46', CHART_COLOR),
          h('circle', { cx: 79, cy: 46, r: 3.5, fill: CHART_COLOR }),
          tps != null && h('g', { transform: `rotate(${tps / scale * 180 - 90} 43 46)` },
            h('line', { x1: 43, y1: 46, x2: 43, y2: 15, stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round' }),
            h('circle', { cx: 43, cy: 46, r: 3.6, fill: 'currentColor' }))),
        h('strong', { className: 'agy-lab-speed-readout' }, rate(tps, mode))),
      h('span', { className: 'text-muted-foreground' }, uiText('平均速度', 'Average speed')));
  }

  function ContextGauge({ context, helpers }) {
    const { h, uiText, tokens } = helpers;
    const percent = contextPercent(context);
    const available = contextAvailable(context, tokens);
    const tip = `${contextTip(context, helpers)} · ${uiText(`可用 ${available}`, `Available ${available}`)}`;
    return h('div', { className: 'agy-lab-gauge', tabIndex: 0, 'data-pt-tip': tip, 'data-testid': 'agy-lab-context-gauge' },
      h('div', { className: 'agy-lab-gauge-graphic' },
        h('svg', { viewBox: '0 0 76 76', className: 'agy-lab-context-ring', 'aria-hidden': true },
          h('circle', { cx: 38, cy: 38, r: 31, fill: 'none', stroke: 'var(--border)', strokeWidth: 7 }),
          percent > 0 && h('circle', { cx: 38, cy: 38, r: 31, fill: 'none', stroke: contextTone(percent), strokeWidth: 7, strokeLinecap: 'round',
            pathLength: 100, strokeDasharray: `${clampPercent(percent)} 100`, transform: 'rotate(-90 38 38)' })),
        h('strong', { className: 'agy-lab-context-readout' }, percentage(percent))),
      h('span', { className: 'text-muted-foreground' }, uiText('上下文', 'Context')));
  }

  function chartPoints(history, average) {
    const ceiling = Math.max(1, average ?? 0, ...history.map(point => point.tps)) * 1.08;
    const toY = value => CHART_HEIGHT - PAD - (value / ceiling) * (CHART_HEIGHT - 2 * PAD);
    const points = history.map((call, index) => ({ ...call,
      x: history.length === 1 ? CHART_WIDTH / 2 : PAD + (CHART_WIDTH - 2 * PAD) * index / (history.length - 1), y: toY(call.tps),
    }));
    return { points, averageY: average == null ? null : toY(average) };
  }

  function SpeedPlot({ points, averageY, hovered, setHovered, title, h, R }) {
    const [gradientId] = R.useState(() => `agy-lab-speed-fill-${++nextGradient}`);
    const line = points.map(({ x, y }) => `${x},${y}`).join(' ');
    const baseline = CHART_HEIGHT - PAD;
    function selectIndex(index) {
      setHovered(points[Math.max(0, Math.min(points.length - 1, index))].idx);
    }
    function move(event) {
      const bounds = event.currentTarget.getBoundingClientRect();
      if (!bounds.width) return;
      const position = (event.clientX - bounds.left) / bounds.width;
      selectIndex(Math.round(position * (points.length - 1)));
    }
    function step(event) {
      const direction = event.key === 'ArrowLeft' ? -1 : Number(event.key === 'ArrowRight');
      if (!direction) return;
      event.preventDefault();
      selectIndex(points.indexOf(hovered) + direction);
    }
    return h('svg', {
      viewBox: `0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`, preserveAspectRatio: 'none', className: 'agy-lab-speed-plot',
      role: 'img', 'aria-label': title, 'data-testid': 'agy-spark-svg', tabIndex: 0,
      onMouseMove: move, onMouseLeave: () => setHovered(null), onKeyDown: step,
      onFocus: () => setHovered(points.at(-1).idx), onBlur: () => setHovered(null),
    },
    h('defs', null, h('linearGradient', { id: gradientId, gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: 0, y2: baseline },
      h('stop', { offset: '0%', stopColor: CHART_COLOR, stopOpacity: 0.58 }),
      h('stop', { offset: '100%', stopColor: CHART_COLOR, stopOpacity: 0.06 }))),
    points.length > 1 && h('polygon', { points: `${points[0].x},${baseline} ${line} ${points.at(-1).x},${baseline}`, fill: `url(#${gradientId})` }),
    averageY != null && h('line', { x1: PAD, x2: CHART_WIDTH - PAD, y1: averageY, y2: averageY, stroke: 'var(--muted-foreground)', strokeDasharray: '3 3' }),
    h('polyline', { points: line, fill: 'none', stroke: CHART_COLOR, strokeWidth: 1.6, strokeLinejoin: 'round' }),
    hovered && h('line', { x1: hovered.x, x2: hovered.x, y1: 0, y2: CHART_HEIGHT, stroke: 'var(--muted-foreground)', strokeDasharray: '2 2' }),
    (hovered || points.length === 1) && h('circle', { cx: (hovered || points[0]).x, cy: (hovered || points[0]).y, r: 3, fill: CHART_COLOR, stroke: 'var(--background)' }));
  }

  function SpeedHistory({ speed, helpers }) {
    const { h, R, uiText, tokens, formatLatency, language } = helpers;
    const [hoveredIndex, setHovered] = R.useState(null);
    const { points, averageY } = chartPoints(speed.history ?? [], speed.tps);
    const hovered = points.find(point => point.idx === hoveredIndex);
    const detail = hovered ?? points.at(-1);
    const title = uiText('速度历史', 'Speed history');
    const meta = hovered ? timeLabel(hovered.timestampMs, language) : detail && uiText(`近 ${points.length} 次`, `Last ${points.length}`);
    return h('div', { className: 'agy-spark-card agy-lab-speed-history', 'data-testid': 'agy-throughput-sparkline' },
      h('div', { className: 'agy-spark-head' }, h('span', { className: 'text-muted-foreground' }, title),
        h('span', { className: 'agy-spark-meta' }, meta)),
      detail ? h(SpeedPlot, { points, averageY, hovered, setHovered, title, h, R })
        : h('div', { className: 'agy-lab-plot-empty text-muted-foreground' }, uiText('暂无测速样本', 'No speed samples')),
      detail && h('div', { className: 'agy-spark-detail' },
        h('span', null, `#${detail.idx} · ${rate(detail.tps, speed.mode)}`),
        h('span', null, `${uiText('输出', 'Output')} ${tokens(detail.outputTokens)}`),
        detail.ttftMs != null && h('span', null, `TTFT ${formatLatency(detail.ttftMs)}`),
        detail.retries > 0 && h('span', { className: 'agy-spark-tag', 'data-tone': 'warn' }, `${uiText('重试', 'Retries')} ${detail.retries}`)));
  }

  function MetricRow({ label, value, tip, id, helpers }) {
    const { h } = helpers;
    return h('div', { className: 'flex items-center justify-between gap-2 px-2 py-1 text-compact tabular-nums',
      'data-testid': id, 'data-pt-tip': tip, tabIndex: tip ? 0 : undefined },
      h('span', { className: 'text-muted-foreground' }, label), h('span', { className: 'text-foreground whitespace-nowrap' }, value));
  }

  function CacheRows({ calls, percent, all, helpers }) {
    const { h, R, uiText, tokens, ChevronIcon, language } = helpers;
    const [expanded, setExpanded] = R.useState(false);
    return h(R.Fragment, null,
      h('button', { type: 'button', className: 'agy-stats-models-toggle', 'data-testid': 'agy-stats-cache-row',
        'aria-expanded': expanded, disabled: !calls.length, onClick: () => setExpanded(!expanded) },
        h('span', { className: 'inline-flex items-center gap-1' },
          calls.length > 0 && h('span', { className: 'agy-ctx-chevron', 'aria-hidden': true }, ChevronIcon()),
          uiText('缓存命中', 'Cache hit')),
        h('span', { className: 'text-foreground tabular-nums' }, percentage(percent))),
      expanded && calls.length > 0 && h('div', { className: 'agy-lab-call-list', 'data-testid': 'agy-lab-cache-calls' },
        ...calls.slice(0, 20).map(call => h('div', { key: call.idx, className: 'agy-stats-model-row text-compact', tabIndex: 0,
          'data-pt-tip': uiText(`新增 ${tokens(call.inputTokens)} · 缓存 ${tokens(call.cacheReadTokens)} · 输出 ${tokens(call.outputTokens)}`,
            `Fresh ${tokens(call.inputTokens)} · Cached ${tokens(call.cacheReadTokens)} · Output ${tokens(call.outputTokens)}`) },
        h('span', { className: 'truncate text-muted-foreground' }, [timeLabel(call.timestampMs, language) || `#${call.idx}`, all && call.shortName].filter(Boolean).join(' · ')),
        h('span', { className: 'shrink-0' }, percentage(call.cacheHitPercent))))));
  }

  function ModelBreakdown({ models, select, helpers }) {
    const { h, uiText, tokens, moneyText } = helpers;
    return h('section', { className: 'agy-stats-models-list agy-lab-model-overview', 'data-testid': 'agy-lab-model-breakdown' },
      h(SectionLabel, { label: uiText('模型一览', 'Models'), h }),
      ...models.map(model => {
        const role = roleLabel(model.role, uiText);
        const calls = uiText(`${model.calls} 次`, `${model.calls} reqs`);
        const source = model.source || (model.isExternal ? uiText('外部', 'External') : uiText('原生', 'Native'));
        const details = [role, source, calls].filter(Boolean).join(' · ');
        const average = rate(model.speed.tps, model.speed.mode);
        const percent = contextPercent(model.context);
        const total = `${tokens(model.totals.totalTokens)} tok`;
        const price = model.costUsd == null ? total : moneyText(model.costUsd);
        const tip = [model.fullName, details, uiText(`均值 ${average}`, `Avg ${average}`), contextTip(model.context, helpers), total,
          model.costUsd != null && uiText(`参考费用 ${price}`, `Est. cost ${price}`),
          model.unpricedCalls > 0 && uiText(`${model.unpricedCalls} 次未计价`, `${model.unpricedCalls} unpriced`)].filter(Boolean).join(' · ');
        return h('button', { key: model.key, type: 'button', onClick: () => select(model.key),
          className: 'agy-stats-model-row text-compact agy-lab-button-row', 'data-pt-tip': tip },
          h('span', { className: 'flex flex-col min-w-0' },
            h('span', { className: 'flex items-center gap-1 min-w-0' }, h(ActivityDot, { active: model.active, h }),
              h('span', { className: 'truncate' }, model.shortName)),
            h('span', { className: 'truncate text-muted-foreground' }, details),
            h('span', { className: 'agy-lab-model-context text-muted-foreground', 'data-testid': 'agy-lab-model-context' },
              h(ContextBar, { percent, h }),
              h('span', null, `${uiText('上下文', 'Context')} ${percentage(percent)}`))),
          h('span', { className: 'flex flex-col text-right whitespace-nowrap shrink-0' }, h('span', null, price),
            h('span', { className: 'text-muted-foreground' }, average)));
      }));
  }

  function MoreStats({ totals, all, helpers }) {
    const { h, uiText, tokens, duration, row, k0 } = helpers;
    return h(k0, { trigger: uiText('更多统计', 'More statistics'), defaultExpanded: false },
      all && row('轮次 / 步数', `${totals.turnCount ?? 0} / ${totals.stepCount ?? 0}`, 'turns'),
      row('输入', tokens(totals.inputTokens), 'input'), row('缓存读取', tokens(totals.cacheReadTokens), 'cache-tokens'),
      row('思考 Token', tokens(totals.thinkingTokens), 'thinking'),
      row('请求次数', String(totals.requestCount), 'requests'), row('错误次数', String(totals.errorCount), 'errors'),
      totals.retryCount > 0 && row(uiText('自动重试', 'Auto retries'), String(totals.retryCount), 'retries'),
      all && row('工具调用', String(totals.toolCount ?? 0), 'tool-count'),
      all && row('模型用时', duration(totals.modelTimeMs), 'model'),
      all && row('工具用时', duration(totals.toolTimeMs), 'tools'));
  }

  function UsageMetrics({ totals, cost, calls, external, all, helpers }) {
    const { h, R, t, uiText, tokens, moneyText, row } = helpers;
    const { totalUsd, unpricedCalls, cacheSavingsUsd } = cost;
    const costTip = [external && uiText('等价 API 费用，不代表实际账单', 'Equivalent API cost, not the actual bill'),
      cacheSavingsUsd > 0 && uiText(`缓存预估节省 ${moneyText(cacheSavingsUsd)}`, `Est. cache savings ${moneyText(cacheSavingsUsd)}`),
      unpricedCalls > 0 && uiText(`${unpricedCalls} 次未收录费率`, `${unpricedCalls} requests without rates`)].filter(Boolean).join(' · ');
    const outputTip = totals.thinkingTokens > 0 ? uiText(`含思考 ${tokens(totals.thinkingTokens)} Token`, `Includes ${tokens(totals.thinkingTokens)} thinking tokens`) : undefined;
    return h(R.Fragment, null,
      row('累计 Token', tokens(totals.totalTokens), 'tokens'),
      h(MetricRow, { label: t('输出'), value: tokens(totals.outputTokens), tip: outputTip, helpers }),
      h(CacheRows, { calls, percent: totals.cacheHitPercent, all, helpers }),
      (totalUsd != null || unpricedCalls > 0) && h(MetricRow, { label: t('API 参考费用'), id: 'agy-stats-cost-row',
        value: totalUsd == null ? missing : moneyText(totalUsd), tip: costTip, helpers }));
  }

  function ModelMetrics({ speed, context, helpers }) {
    const { h, R, t, uiText, tokens, formatLatency, row } = helpers;
    const percent = contextPercent(context);
    const latest = recentSpeed(speed);
    return h(R.Fragment, null,
      h('div', { className: 'agy-lab-gauges', 'data-testid': 'agy-lab-speed-gauges' },
        h(SpeedGauge, { speed, helpers }), h(ContextGauge, { context, helpers })),
      h(SpeedHistory, { speed, helpers }),
      h(SectionLabel, { label: uiText('详细信息', 'Details'), h }),
      h(MetricRow, { label: uiText('上下文用量 / 上限', 'Context used / limit'), value: contextSize(context, tokens),
        id: 'agy-lab-context-used', tip: compactionTip(context, uiText), helpers }),
      percent != null && h('div', { className: 'agy-lab-context-detail-bar' }, h(ContextBar, { percent, h })),
      h(MetricRow, { label: uiText('可用上下文', 'Context available'), value: contextAvailable(context, tokens), id: 'agy-lab-context-available', helpers }),
      latest != null && row('最近速度', rate(latest, speed.mode), 'latest'),
      speed.peakTps != null && row('峰值速度', rate(speed.peakTps, speed.mode), 'peak'),
      h(MetricRow, { label: t('首 Token 延迟'), value: formatLatency(speed.ttftMs), id: 'agy-lab-speed-ttft', helpers,
        tip: speed.ttftMedianMs != null ? uiText(`近期中位 ${formatLatency(speed.ttftMedianMs)}`, `Recent median ${formatLatency(speed.ttftMedianMs)}`) : undefined }));
  }

  function SectionLabel({ label, h }) {
    return h('div', { className: 'agy-lab-speed-section text-muted-foreground' }, label);
  }

  function LabSpeedCard({ liveData, labCompactBadge, stepCache, subagentSummary, subagentContexts, helpers }) {
    const { h, R, t, uiText } = helpers;
    const [selected, select] = R.useState(null);
    const { models, overall, recentCalls } = liveData.labSpeed;
    const multi = models.length > 1;
    const model = multi ? models.find(item => item.key === selected) : null;
    const all = !model;
    const metrics = model ?? models[0] ?? overall;
    const totals = model?.totals ?? overall.totals;
    const cost = model ? { totalUsd: model.costUsd, unpricedCalls: model.unpricedCalls } : overall.cost;
    const external = model ? model.isExternal : models.some(item => item.isExternal);
    return h('div', { className: 'flex flex-col pb-0.5', 'data-testid': 'agy-session-stats' },
      h('div', { className: 'px-2 pt-1.5 pb-1 flex items-center justify-between gap-2 text-compact font-medium text-muted-foreground' },
        t('会话统计'), all && labCompactBadge),
      multi && h(ModelSwitcher, { models, selected: model?.key ?? null, select, helpers }),
      multi && all ? h(ModelBreakdown, { models, select, helpers })
        : h(ModelMetrics, { key: `metrics:${model?.key ?? ''}`, speed: metrics.speed, context: metrics.context, helpers }),
      multi && all && h(SectionLabel, { label: uiText('会话汇总', 'Session totals'), h }),
      h(UsageMetrics, { key: `usage:${model?.key ?? ''}`, totals, cost, calls: model?.recentCalls ?? recentCalls, external, all, helpers }),
      h(MoreStats, { totals, all, helpers }),
      stepCache,
      all && subagentSummary,
      all && subagentContexts);
  }

  function resolveComposerSpeed(data) {
    const timed = (data?.labSpeed?.models ?? []).flatMap(({ shortName, role, active, speed }) => {
      const tps = latestSpeed(speed);
      return tps == null ? [] : [{ shortName, role, active: Boolean(active), tps, averageTps: speed.tps ?? null, mode: speed.mode }];
    });
    const planner = timed.find(model => model.role === 'planner');
    const executor = timed.find(model => model.role === 'executor');
    const pair = planner && executor ? [planner, executor] : timed.slice(0, 2);
    const dual = pair.length === 2 ? pair : null;
    const overall = data?.labSpeed?.overall?.speed;
    const tps = timed[0]?.tps ?? latestSpeed(overall) ?? data?.telemetry?.latestTps ?? data?.telemetry?.tps ?? null;
    const mode = timed[0]?.mode ?? overall?.mode ?? data?.telemetry?.tpsMode ?? null;
    const iconTps = (dual?.find(model => model.active) ?? dual?.[0])?.tps ?? tps;
    return { tps, mode, iconTps, dual };
  }

  function composerSpeedSignature(data) {
    const { dual, mode, tps } = resolveComposerSpeed(data);
    return dual ? JSON.stringify(dual) : `${mode || ''}:${tps ?? ''}`;
  }

  function composerSpeedTooltip({ dual }, uiText) {
    return dual?.map(model => {
      const name = [roleLabel(model.role, uiText), model.shortName].filter(Boolean).join(' ');
      const average = rate(model.averageTps, model.mode);
      const avgTip = model.averageTps == null || model.averageTps === model.tps ? '' : uiText(`（均值 ${average}）`, ` (avg ${average})`);
      return `${name}${uiText('：', ': ')}${rate(model.tps, model.mode)}${avgTip}`;
    }).join(' · ');
  }

  function speedTone(tps, muted) {
    if (muted || tps == null) return undefined;
    if (tps >= 60) return 'var(--success)';
    return tps < 25 ? 'var(--warning)' : undefined;
  }

  function renderComposerSpeedLabel(info, { h, muted, uiText }) {
    const base = 'text-sm tabular-nums agy-composer-label';
    if (!info.dual) {
      const text = rate(info.tps);
      const label = info.mode === 'effective' ? uiText(`约 ${text}`, `~${text}`) : text;
      return h('span', { className: base }, label);
    }
    const [primary, secondary] = info.dual;
    const speed = (model, key) => {
      const color = speedTone(model.tps, muted);
      return h('span', { style: color ? { color } : undefined, 'data-testid': `agy-composer-speed-${key}` }, speedNumber(model.tps, model.mode));
    };
    return h('span', { className: `inline-flex items-center gap-1 ${base}`, 'data-testid': 'agy-composer-speed-dual' },
      speed(primary, 'primary'),
      h('span', { style: { color: 'color-mix(in srgb, var(--muted-foreground) 50%, transparent)', fontSize: '0.85em' }, 'aria-hidden': true }, '/'),
      speed(secondary, 'secondary'),
      h('span', { className: 'text-muted-foreground', style: { fontSize: '0.85em' } }, 'tok/s'));
  }

  globalThis.__agyLabComposerSpeed = {
    resolve: resolveComposerSpeed, signature: composerSpeedSignature, tooltip: composerSpeedTooltip, renderLabel: renderComposerSpeedLabel,
  };
  globalThis.__agyLabSpeedCard = LabSpeedCard;
})();
