import path from 'node:path';

function patchHost(src, replaceOnce) {
  const stamp = "            const execStamp = ex ? JSON.stringify(stableExecutionForCache(ex)) : '';";
  src = replaceOnce(src, stamp, `${stamp}
            const labActivity = globalThis.__agyLabExternalActivity?.forConversation(cid) ?? null;
            const labActivityStamp = globalThis.__agyLabExternalActivity?.fingerprintFor(cid) ?? '';`, 'external progress snapshot');
  const stampKey = src.includes('JSON.stringify([sourceStamp, execStamp, pricingMode, date, fxRates])')
    ? 'sourceStamp' : 'filesStamp';
  src = replaceOnce(src, `JSON.stringify([${stampKey}, execStamp, pricingMode, date, fxRates])`,
    `JSON.stringify([${stampKey}, execStamp, labActivityStamp, pricingMode, date, fxRates])`, 'external progress cache stamp');
  // A cached local snapshot can already contain a newer activity from the external model stream.
  src = replaceOnce(src, 'const syncedProg = applyLocalSilentActivity(cached.payload.progress, ex, Date.now());',
    `const cachedProgress = cached.payload.progress;
              const syncedProg = ex?.live?.lastActivityAtMs < cachedProgress?.silentSinceMs
                ? cachedProgress
                : applyLocalSilentActivity(cachedProgress, ex, Date.now());`, 'cached local progress activity');
  src = replaceOnce(src,
    'return execution => parseSessionData(id, { includeSessions: false, strict: true, includeToolDetails: false, appDataDir, ...(execution === undefined ? {} : { execution }) });',
    'return (execution, labActivity) => parseSessionData(id, { includeSessions: false, strict: true, includeToolDetails: false, appDataDir, ...(execution === undefined ? {} : { execution }), ...(labActivity === undefined ? {} : { labActivity }) });',
    'custom session progress resolver');
  const parsedLine = /^([ \t]*)(const )?parsed = resolve\(request\.execution\);$/m.exec(src);
  if (!parsedLine) throw new Error('Agy Powertools adaptation anchor mismatch (local session progress)');
  return replaceOnce(src, parsedLine[0], `${parsedLine[1]}${parsedLine[2] || ''}parsed = resolve(request.execution, labActivity);`, 'local session progress');
}

function patchParser(src, replaceOnce) {
  src = replaceOnce(src, `export function parseSessionData(requestedId, { execution = null, ...options } = {}) {
  return sessionFileSnapshot(requestedId, options)(execution);`, `export function parseSessionData(requestedId, { execution = null, labActivity = null, ...options } = {}) {
  return sessionFileSnapshot(requestedId, options)(execution, labActivity);`, 'external progress parser input');
  src = replaceOnce(src, '  return execution => {', '  return (execution, labActivity = null) => {',
    'external progress snapshot resolver');
  return replaceOnce(src, 'readProgress(dir, conversationId, progressTurns, latestTurnSteps, Date.now(), database, execution, progressSnapshot)',
    'readProgress(dir, conversationId, progressTurns, latestTurnSteps, Date.now(), database, execution, progressSnapshot, labActivity)',
    'external progress parser output');
}

function patchProgress(src, replaceOnce) {
  const snapshot = 'snapshot = readProgressSnapshot(appDataDir, conversationId, steps, database)';
  src = replaceOnce(src, `${snapshot}) {`, `${snapshot}, labActivity = null) {`, 'external progress input');
  return replaceOnce(src, `    if ((phase === 'streaming' || phase === 'thinking') && Number.isFinite(live?.lastActivityAtMs)) {
      silentSinceMs = live.lastActivityAtMs;
      silentMs = Math.max(0, now - silentSinceMs);
    }`, `    // Native execution/approval/retry state remains authoritative.
    if (phase === 'thinking' && (!phaseDetail || phaseDetail === 'waiting-model')) {
      const externalPhase = labActivity?.phase;
      if (externalPhase === 'tool-args' || externalPhase === 'thinking' || externalPhase === 'streaming' || externalPhase === 'retrying') {
        if (externalPhase === 'retrying') {
          phase = 'retrying';
          phaseDetail = '';
          retryCount = Number.isSafeInteger(labActivity.retryCount) && labActivity.retryCount > 0 && labActivity.retryCount <= 10 ? labActivity.retryCount : 0;
          retrySummary = { zh: '等待响应时连接被重置', en: 'Connection reset while waiting for a response' };
          if (Number.isFinite(labActivity.phaseStartedAtMs)) phaseElapsedMs = Math.max(0, now - labActivity.phaseStartedAtMs);
        } else {
          phase = externalPhase === 'tool-args' ? 'preparing' : externalPhase;
          phaseDetail = phase === 'preparing' ? friendlyToolLabel(labActivity.toolName) : (phase === 'thinking' ? 'thinking' : '');
          if (Number.isFinite(labActivity.phaseStartedAtMs)) phaseElapsedMs = Math.max(0, now - labActivity.phaseStartedAtMs);
        }
      }
    }
    if (phase === 'streaming' || phase === 'thinking' || phase === 'preparing') {
      const latestActivity = Math.max(...[live?.lastActivityAtMs, labActivity?.lastActivityAtMs].filter(Number.isFinite));
      if (Number.isFinite(latestActivity)) {
        silentSinceMs = latestActivity;
        silentMs = Math.max(0, now - silentSinceMs);
      }
    }`, 'external model phase and silence');
}

function patchPanels(src, replaceOnce) {
  src = replaceOnce(src, "      if(phase==='tool'){\n        const activeCall=", "      if(phase==='tool'||phase==='preparing'){\n        const activeCall=",
    'external progress orb');
  const streaming = "          :p.phase==='streaming'?text('正在生成回复','Generating response')";
  src = replaceOnce(src, streaming,
    "          :p.phase==='preparing'?text(p.phaseDetail?`正在准备：${p.phaseDetail}`:'正在准备工具调用',p.phaseDetail?`Preparing: ${p.phaseDetail}`:'Preparing tool call')+(waitSec>=3?` (${waitSec}s)`:'')\n" + streaming,
    'external progress label');
  const silentClock = `      const liveSilentMs=isLive&&(p.phase==='streaming'||p.phase==='thinking')&&Number.isFinite(p.silentSinceMs)
        ?Math.max(p.silentMs||0,nowMs-p.silentSinceMs)
        :(isLive&&(p.phase==='streaming'||p.phase==='thinking')&&Number.isFinite(p.silentMs)?p.silentMs:null);`;
  return replaceOnce(src, silentClock, silentClock.replaceAll("p.phase==='streaming'||p.phase==='thinking'", "p.phase==='streaming'||p.phase==='thinking'||p.phase==='preparing'"),
    'external progress silence clock');
}

export async function adaptExternalProgress(libDir, { patchFile, replaceOnce }) {
  for (const [name, patch] of [['native-host.mjs', patchHost], ['session-parser.mjs', patchParser],
    ['progress.mjs', patchProgress], ['native-panels.js', patchPanels]]) {
    await patchFile(path.join(libDir, name), source => patch(source, replaceOnce));
  }
  await patchFile(path.join(libDir, 'native-ui.js'), src =>
    replaceOnce(src, 'prog.silentSinceMs !== actMs', 'actMs > prog.silentSinceMs', 'unchanged progress activity'));
}
