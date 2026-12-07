import path from 'node:path';

function patchHost(src, replaceOnce) {
  const stamp = "            const execStamp = ex ? JSON.stringify(ex) : '';";
  src = replaceOnce(src, stamp, `${stamp}
            const labActivity = globalThis.__agyLabExternalActivity?.forConversation(cid) ?? null;
            const labActivityStamp = globalThis.__agyLabExternalActivity?.fingerprintFor(cid) ?? '';`, 'external progress snapshot');
  src = replaceOnce(src, 'JSON.stringify([filesStamp, execStamp, pricingMode, date, fxRates])',
    'JSON.stringify([filesStamp, execStamp, labActivityStamp, pricingMode, date, fxRates])', 'external progress cache stamp');
  return replaceOnce(src, 'parseSessionData(cid, { includeSessions: false, strict: true, execution: request.execution })',
    'parseSessionData(cid, { includeSessions: false, strict: true, execution: request.execution, labActivity })', 'local session progress');
}

function patchParser(src, replaceOnce) {
  src = replaceOnce(src, 'strict = false, execution = null, appDataDir }',
    'strict = false, execution = null, labActivity = null, appDataDir }', 'external progress parser input');
  return replaceOnce(src, 'readProgress(dir, conversationId, turns, steps, Date.now(), database, execution)',
    'readProgress(dir, conversationId, turns, steps, Date.now(), database, execution, labActivity)', 'external progress parser output');
}

function patchProgress(src, replaceOnce) {
  src = replaceOnce(src, 'database = null, execution = null) {', 'database = null, execution = null, labActivity = null) {',
    'external progress input');
  return replaceOnce(src, `    if ((phase === 'streaming' || phase === 'thinking') && Number.isFinite(live?.lastActivityAtMs)) {
      silentSinceMs = live.lastActivityAtMs;
      silentMs = Math.max(0, now - silentSinceMs);
    }`, `    // Native execution/approval/retry state remains authoritative.
    if (phase === 'thinking' && (!phaseDetail || phaseDetail === 'waiting-model')) {
      const externalPhase = labActivity?.phase;
      if (externalPhase === 'tool-args' || externalPhase === 'thinking' || externalPhase === 'streaming') {
        phase = externalPhase === 'tool-args' ? 'preparing' : externalPhase;
        phaseDetail = phase === 'preparing' ? friendlyToolLabel(labActivity.toolName) : (phase === 'thinking' ? 'thinking' : '');
        if (Number.isFinite(labActivity.phaseStartedAtMs)) phaseElapsedMs = Math.max(0, now - labActivity.phaseStartedAtMs);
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
}
