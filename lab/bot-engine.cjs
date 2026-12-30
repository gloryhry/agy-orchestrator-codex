'use strict';

// Master Bot engine: multi-turn LLM tool-calling loop, persistent config/history,
// and proactive monitoring for task completion & quota alerts.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_CONFIG, SYSTEM_INSTRUCTION, runSlashCommand } = require('./bot-commands.cjs');

const CONFIG_FILE = 'bot-config.json';
const HISTORY_FILE = 'bot-history.json';
const MAX_HISTORY = 60;
const MAX_EVENTS = 50;
const QUOTA_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const MONITOR_INTERVAL_MS = 15_000;

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function createBotEngine({
  masterDir,
  botTools,
  listConnections = () => [],
  resolveConnection = null,
  generateFn = null,
} = {}) {
  const configFile = path.join(masterDir, CONFIG_FILE);
  const historyFile = path.join(masterDir, HISTORY_FILE);

  const listeners = new Set();
  const events = [];
  const rateAlerts = new Map();
  const lastRunStates = new Map();
  let monitorTimer = null;

  function loadConfig() {
    const saved = readJson(configFile, {});
    return {
      connectionId: typeof saved.connectionId === 'string' && saved.connectionId ? saved.connectionId : null,
      maxToolRounds: Number.isInteger(saved.maxToolRounds) && saved.maxToolRounds >= 1 && saved.maxToolRounds <= 12
        ? saved.maxToolRounds : DEFAULT_CONFIG.maxToolRounds,
      autoNotifyEvents: saved.autoNotifyEvents !== false,
      quotaAlertThreshold: typeof saved.quotaAlertThreshold === 'number' && saved.quotaAlertThreshold >= 0 && saved.quotaAlertThreshold <= 1
        ? saved.quotaAlertThreshold : DEFAULT_CONFIG.quotaAlertThreshold,
    };
  }

  function loadHistory() {
    const saved = readJson(historyFile, { messages: [] });
    return Array.isArray(saved.messages) ? saved.messages.slice(-MAX_HISTORY) : [];
  }

  let config = loadConfig();
  let messages = loadHistory();

  function saveHistory() {
    writeJsonAtomic(historyFile, { messages: messages.slice(-MAX_HISTORY) });
  }

  function emitEvent(event) {
    const entry = { ...event, timestamp: event.timestamp || new Date().toISOString() };
    events.push(entry);
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    for (const listener of [...listeners]) {
      try { listener(entry); } catch { /* listener error isolated */ }
    }
    return entry;
  }

  function getState() {
    const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
    return {
      config,
      connections: conns.map(c => ({
        id: c.id,
        name: c.displayName || c.name || c.model || c.id,
        model: c.model || '',
        baseUrl: c.baseUrl || '',
      })),
      messages: messages.slice(),
      events: events.slice(),
    };
  }

  function setConfig(patch = {}) {
    if (Object.hasOwn(patch, 'connectionId')) {
      const value = patch.connectionId;
      if (value === null || value === '') config.connectionId = null;
      else if (typeof value === 'string') config.connectionId = value;
      else throw new Error('无效的模型连接标识。');
    }
    if (Object.hasOwn(patch, 'autoNotifyEvents')) config.autoNotifyEvents = Boolean(patch.autoNotifyEvents);
    if (Object.hasOwn(patch, 'maxToolRounds')) {
      const n = Number(patch.maxToolRounds);
      if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error('工具调用轮次需为 1 至 12 的整数。');
      config.maxToolRounds = n;
    }
    if (Object.hasOwn(patch, 'quotaAlertThreshold')) {
      const t = Number(patch.quotaAlertThreshold);
      if (!Number.isFinite(t) || t < 0 || t > 1) throw new Error('额度提醒阈值需在 0 到 1 之间。');
      config.quotaAlertThreshold = t;
    }
    writeJsonAtomic(configFile, config);
    return getState();
  }

  function clearHistory() {
    messages = [];
    saveHistory();
    return getState();
  }

  async function runToolRounds(connection, clean, scope, signal, onDelta) {
    const contents = [{ role: 'user', parts: [{ text: clean }] }];
    const toolTrace = [];
    for (let round = 0; round < config.maxToolRounds; round++) {
      let textOut = '';
      const fnCalls = [];
      const request = {
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents,
        tools: [{ functionDeclarations: botTools.getDeclarations(scope) }],
      };
      await generateFn({
        connection, request, signal,
        onChunk: chunk => {
          for (const candidate of (chunk?.candidates || [])) {
            for (const part of (candidate?.content?.parts || [])) {
              if (part?.text && !part.thought) {
                textOut += part.text;
                if (typeof onDelta === 'function') { try { onDelta(part.text); } catch { /* ignore */ } }
              } else if (part?.functionCall?.name) {
                fnCalls.push({ name: part.functionCall.name, args: part.functionCall.args || {} });
              }
            }
          }
        },
      });
      if (!fnCalls.length) return { reply: textOut.trim() || '（模型未返回文本内容）', toolTrace };
      const modelParts = [];
      if (textOut.trim()) modelParts.push({ text: textOut });
      for (const call of fnCalls) modelParts.push({ functionCall: { name: call.name, args: call.args } });
      contents.push({ role: 'model', parts: modelParts });
      const resultParts = [];
      for (const call of fnCalls) {
        emitEvent({ type: 'tool_call', name: call.name, args: call.args });
        let result;
        let ok = true;
        try { result = await botTools.execute(call.name, call.args, { scope }); }
        catch (error) { ok = false; result = { ok: false, error: error.message }; }
        toolTrace.push({ name: call.name, ok, args: call.args, summary: ok ? 'ok' : result.error });
        emitEvent({ type: 'tool_result', name: call.name, ok, summary: ok ? '完成' : result.error });
        resultParts.push({ functionResponse: { name: call.name, response: result } });
      }
      contents.push({ role: 'user', parts: resultParts });
    }
    return { reply: '已达到最大工具调用轮次上限，请缩小范围或继续追问。', toolTrace };
  }

  async function sendMessage({ text, channel = 'desktop', senderId = 'local', signal = null, onDelta = null } = {}) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) throw new Error('消息不能为空。');
    const scope = channel === 'desktop' ? 'desktop' : 'remote';
    messages.push({ role: 'user', text: clean, channel, timestamp: new Date().toISOString() });
    saveHistory();

    if (clean.startsWith('/')) {
      const reply = await runSlashCommand(clean, botTools);
      messages.push({ role: 'assistant', text: reply, channel, timestamp: new Date().toISOString() });
      saveHistory();
      return { reply, toolTrace: [] };
    }
    if (!config.connectionId || typeof resolveConnection !== 'function' || typeof generateFn !== 'function') {
      const reply = '当前尚未配置主控 Bot 模型连接。请在 Bot 面板选择模型，或直接输入 /help 使用内置命令。';
      messages.push({ role: 'assistant', text: reply, channel, timestamp: new Date().toISOString() });
      saveHistory();
      return { reply, toolTrace: [] };
    }
    const connection = await resolveConnection(config.connectionId, signal);
    const result = await runToolRounds(connection, clean, scope, signal, onDelta);
    messages.push({ role: 'assistant', text: result.reply, channel, timestamp: new Date().toISOString() });
    saveHistory();
    return result;
  }

  async function pollEvents() {
    if (!botTools) return [];
    const emitted = [];
    try {
      const clusters = await botTools.listTasks({});
      for (const target of (clusters.targets || [])) {
        for (const conv of (target.conversations || [])) {
          const key = `${target.cloneId}:${conv.id}`;
          const running = conv.runState === 'RUN_STATE_RUNNING' || conv.runState === 'RUN_STATE_CANCELLING';
          const prev = lastRunStates.get(key);
          lastRunStates.set(key, running);
          if (prev === true && !running) {
            emitted.push(emitEvent({
              type: 'task_completed',
              cloneId: target.cloneId,
              cloneName: target.name,
              conversationId: conv.id,
              title: conv.title,
            }));
          }
        }
      }
      const quota = await botTools.getQuotaOverview();
      const threshold = config.quotaAlertThreshold;
      const stamp = Date.now();
      for (const acct of (quota.google || [])) {
        if (!acct.leasedBy || acct.remainingFraction === null) continue;
        if (acct.remainingFraction > threshold) continue;
        const key = acct.email.toLowerCase();
        if (stamp - (rateAlerts.get(key) || 0) < QUOTA_ALERT_COOLDOWN_MS) continue;
        rateAlerts.set(key, stamp);
        emitted.push(emitEvent({
          type: 'quota_alert',
          email: acct.email,
          remainingPercent: acct.remainingPercent,
          cloneId: acct.leasedBy.cloneId,
          cloneLabel: acct.leasedBy.label,
        }));
      }
    } catch { /* ignore transient errors */ }
    return emitted;
  }

  function startMonitor(intervalMs = MONITOR_INTERVAL_MS) {
    if (monitorTimer) return;
    monitorTimer = setInterval(() => { void pollEvents(); }, intervalMs);
    monitorTimer.unref?.();
  }

  function stopMonitor() {
    if (!monitorTimer) return;
    clearInterval(monitorTimer);
    monitorTimer = null;
  }

  return {
    getState, setConfig, clearHistory, sendMessage, pollEvents, startMonitor, stopMonitor,
    getRecentEvents: () => events.slice(),
    onEvent: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

module.exports = { createBotEngine, SYSTEM_INSTRUCTION, DEFAULT_CONFIG };
