'use strict';

// Formatting and deterministic slash-command handlers for Master Bot.
// Pure Node module: no Electron or CLI imports.

const DEFAULT_CONFIG = {
  connectionId: null,
  maxToolRounds: 6,
  autoNotifyEvents: true,
  quotaAlertThreshold: 0.1,
};

const SYSTEM_INSTRUCTION = [
  '你是 AGY Lab 主体窗口的主控 Bot，负责调度分身、统筹多任务与管理历史同步。',
  '原则：',
  '1. 用简洁中文或英文（跟随用户语言）回复，先给结论与下一步。',
  '2. 不要要求或输出任何账号密码、令牌或密钥。',
  '3. 派发任务前若涉及同一代码目录，优先使用 list_tasks 或通过 dispatch_task 检测冲突；冲突时可建议 useWorktree: true。',
  '4. 账号额度紧张或任务卡住时，可建议 handoff_task 接力给其他分身。',
].join('\n');

function formatClonesReply(res) {
  const clones = res?.clones || [];
  if (!clones.length) return '当前还没有分身。可在「分身」面板新建并绑定 Google 账号。';
  return clones.map(c => {
    const state = c.running ? (c.connected ? '运行中' : '启动中') : '已停止';
    return `- ${c.name} (${c.id}) · ${state} · 账号：${c.leasedEmail || '未绑定'}`;
  }).join('\n');
}

function formatQuotaReply(res) {
  const lines = [];
  if (res?.google?.length) {
    lines.push('Google 账号：');
    for (const g of res.google) {
      const pct = g.remainingPercent == null ? '未知' : `${g.remainingPercent}%`;
      const flags = [g.current ? '主体当前' : '', g.leasedBy ? `${g.leasedBy.label}占用` : ''].filter(Boolean).join('，');
      lines.push(`- ${g.email}：剩余 ${pct}${flags ? `（${flags}）` : ''}`);
    }
  } else {
    lines.push('Google 账号：暂无额度缓存。');
  }
  if (res?.chatgpt?.length) {
    lines.push('ChatGPT 订阅：');
    for (const c of res.chatgpt) {
      const pct = c.remainingPercent == null ? '未知' : `${c.remainingPercent}%`;
      lines.push(`- ${c.email}：剩余 ${pct}${c.active ? '（当前）' : ''}`);
    }
  }
  return lines.join('\n');
}

function formatTasksReply(res) {
  const targets = res?.targets || [];
  if (!targets.length) return '当前没有已连接的分身或主体会话。';
  const lines = [];
  for (const t of targets) {
    lines.push(`【${t.name} (${t.cloneId})】`);
    if (t.error) { lines.push(`  无法读取：${t.error}`); continue; }
    if (!t.conversations.length) { lines.push('  暂无会话'); continue; }
    for (const c of t.conversations.slice(0, 8)) {
      const badge = c.runState === 'RUN_STATE_RUNNING' ? '运行中' : '空闲';
      lines.push(`  - [${badge}] ${c.title} (${c.id})`);
    }
  }
  return lines.join('\n');
}

async function runSlashCommand(text, botTools) {
  const [rawCmd, ...rest] = text.trim().split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const argText = rest.join(' ').trim();
  if (cmd === '/help') {
    return '可用命令：/clones（或 /status）、/quota、/tasks、/sync、/help。也可以直接用自然语言让 Bot 派活、查看进度或接力任务。';
  }
  if (cmd === '/clones' || cmd === '/status') {
    return formatClonesReply(await botTools.execute('list_clones', {}, { scope: 'desktop' }));
  }
  if (cmd === '/quota') {
    return formatQuotaReply(await botTools.execute('get_quota_overview', {}, { scope: 'desktop' }));
  }
  if (cmd === '/tasks') {
    return formatTasksReply(await botTools.execute('list_tasks', {}, { scope: 'desktop' }));
  }
  if (cmd === '/sync') {
    const res = await botTools.execute('sync_history', argText ? { cloneId: argText } : {}, { scope: 'desktop' });
    return `历史同步完成：归档 ${res?.committed?.length || 0} 条，分发更新 ${res?.updated?.length || 0} 条，清理 ${res?.removed?.length || 0} 条。`;
  }
  return `未知命令：${rawCmd}。输入 /help 查看可用命令。`;
}

module.exports = { DEFAULT_CONFIG, SYSTEM_INSTRUCTION, runSlashCommand };
