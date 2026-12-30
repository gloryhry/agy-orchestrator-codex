'use strict';

// Unified tool executor for Master Bot: clone lifecycle, quota selection, task dispatch,
// workspace conflict/worktree isolation, progress inspection, and task handoff.
// Pure Node module: no Electron or CLI imports.
const path = require('node:path');
const convClient = require('./clone-conversation-client.cjs');
const { createWorkspaceGuard } = require('./workspace-guard.cjs');
const {
  REMOTE_ALLOWED_TOOLS,
  TOOL_DECLARATIONS,
  minRemainingFraction,
  chatgptRemainingFraction,
} = require('./bot-tool-schemas.cjs');

function createBotTools({
  masterDir,
  cloneManager,
  googleQuota = null,
  chatgptQuota = null,
  conversationClient = convClient,
  workspaceGuard = createWorkspaceGuard(),
  focusClone = null,
} = {}) {
  function getDeclarations(scope = 'desktop') {
    return scope === 'remote'
      ? TOOL_DECLARATIONS.filter(item => REMOTE_ALLOWED_TOOLS.has(item.name))
      : TOOL_DECLARATIONS;
  }

  function resolveEndpoint(cloneId) {
    if (!cloneId || cloneId === 'master') return cloneManager.getMasterEndpoint?.() || null;
    return cloneManager.getCloneEndpoint?.(cloneId) || null;
  }

  function appDirOf(cloneId) {
    if (!masterDir) return null;
    return cloneId === 'master'
      ? path.join(masterDir, 'gemini', 'agy-lab')
      : path.join(masterDir, 'clones', cloneId, 'gemini', 'agy-lab');
  }

  async function getQuotaOverview() {
    let googleAccounts = [];
    try {
      const gSnap = await googleQuota?.getSnapshot?.();
      googleAccounts = (gSnap?.accounts || []).map(acct => {
        const remainingFraction = minRemainingFraction(acct);
        return {
          email: acct.email,
          current: Boolean(acct.current),
          leasedBy: acct.leasedBy || null,
          remainingFraction,
          remainingPercent: remainingFraction === null ? null : Math.round(remainingFraction * 100),
        };
      });
    } catch { /* unavailable */ }
    let chatgptAccounts = [];
    try {
      const cSnap = await chatgptQuota?.getSnapshot?.({ force: false });
      chatgptAccounts = (cSnap?.accounts || []).map(acct => {
        const remainingFraction = chatgptRemainingFraction(acct);
        return {
          id: acct.id,
          email: acct.email || acct.planType || acct.id,
          active: Boolean(acct.active),
          remainingFraction,
          remainingPercent: remainingFraction === null ? null : Math.round(remainingFraction * 100),
        };
      });
    } catch { /* unavailable */ }
    return { google: googleAccounts, chatgpt: chatgptAccounts };
  }

  async function listTasks({ cloneId = null, includeArchived = false } = {}) {
    const state = await cloneManager.getState();
    const targets = [];
    if (cloneId) {
      const clone = state.clones.find(c => c.id === cloneId);
      targets.push({ cloneId, name: clone?.name || cloneId });
    } else {
      for (const clone of state.clones) {
        if (clone.running && clone.connected) targets.push({ cloneId: clone.id, name: clone.name });
      }
      if (cloneManager.getMasterEndpoint?.()) targets.push({ cloneId: 'master', name: '主体' });
    }
    const results = [];
    for (const target of targets) {
      const endpoint = resolveEndpoint(target.cloneId);
      if (!endpoint) continue;
      try {
        const res = await conversationClient.listConversations(endpoint, {
          pageSize: 20,
          includeArchived: Boolean(includeArchived),
        });
        const conversations = (res?.conversations || []).map(conv => ({
          id: conv.id,
          title: conv.annotations?.title || conv.state?.summary || '未命名会话',
          summary: conv.state?.summary || '',
          runState: conv.state?.runState || 'RUN_STATE_IDLE',
          updateTime: conv.state?.updateTime || '',
        }));
        results.push({ cloneId: target.cloneId, name: target.name, conversations });
      } catch (error) {
        results.push({ cloneId: target.cloneId, name: target.name, error: error.message, conversations: [] });
      }
    }
    return { targets: results };
  }

  async function pickAutoClone(state, quota) {
    const tasks = await listTasks({});
    const runningCount = new Map();
    for (const target of (tasks.targets || [])) {
      const count = (target.conversations || []).filter(c =>
        c.runState === 'RUN_STATE_RUNNING' || c.runState === 'RUN_STATE_CANCELLING').length;
      runningCount.set(target.cloneId, count);
    }
    const quotaByEmail = new Map((quota.google || []).map(g => [String(g.email).toLowerCase(), g.remainingFraction]));
    const idle = state.clones.filter(clone =>
      clone.running && clone.connected && resolveEndpoint(clone.id) && (runningCount.get(clone.id) || 0) === 0,
    );
    if (!idle.length) return null;
    idle.sort((a, b) => {
      const qa = a.leasedEmail ? quotaByEmail.get(a.leasedEmail.toLowerCase()) : null;
      const qb = b.leasedEmail ? quotaByEmail.get(b.leasedEmail.toLowerCase()) : null;
      const sa = typeof qa === 'number' ? qa : 0.25;
      const sb = typeof qb === 'number' ? qb : 0.25;
      if (sb !== sa) return sb - sa;
      return a.id.localeCompare(b.id);
    });
    return idle[0];
  }

  async function dispatchTask({
    cloneId = 'auto',
    prompt,
    projectId,
    workspacePath,
    title,
    model,
    useWorktree = false,
  } = {}) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('任务描述不能为空。');
    const state = await cloneManager.getState();
    let targetClone = null;
    if (!cloneId || cloneId === 'auto') {
      const quota = await getQuotaOverview();
      targetClone = await pickAutoClone(state, quota);
      if (!targetClone) {
        return {
          ok: false,
          error: '没有空闲且已连接主体通道的运行中分身；请先启动分身或等待当前任务结束。',
        };
      }
    } else {
      targetClone = state.clones.find(c => c.id === cloneId);
      if (!targetClone) return { ok: false, error: `未找到分身：${cloneId}` };
    }
    const endpoint = resolveEndpoint(targetClone.id);
    if (!endpoint) {
      return { ok: false, error: `分身「${targetClone.name}」尚未连接语言服务，请稍后重试。` };
    }

    let finalPrompt = prompt;
    let worktreePath = null;
    if (workspacePath) {
      const conflict = workspaceGuard.checkConflict(workspacePath, targetClone.id);
      if (conflict.conflict && !useWorktree) {
        return {
          ok: false,
          conflict: true,
          holders: conflict.holders,
          suggestion: '该工作目录正被其他分身使用；请传 useWorktree: true 创建独立 git worktree 或更换项目。',
        };
      }
      if (conflict.conflict && useWorktree) {
        const branch = `bot/${targetClone.id}-${Date.now()}`;
        const worktreeRoot = path.join(masterDir || process.cwd(), 'clones', targetClone.id, 'worktrees');
        const wt = await workspaceGuard.createWorktree({ repoDir: workspacePath, branchName: branch, worktreeRoot });
        worktreePath = wt.worktreePath;
        finalPrompt = `[已在独立工作区 ${worktreePath} 运行，请仅修改此目录内代码]\n${prompt}`;
      }
    }

    const conv = await conversationClient.createConversation(endpoint, {
      projectId,
      title: title || prompt.trim().slice(0, 40),
      model,
      tags: ['agy-lab-bot'],
      prompt: [{ text: finalPrompt }],
    });
    workspaceGuard.registerTask({
      holderId: targetClone.id,
      label: targetClone.name,
      conversationId: conv.id,
      workspacePath: worktreePath || workspacePath,
    });
    return {
      ok: true,
      cloneId: targetClone.id,
      cloneName: targetClone.name,
      conversationId: conv.id,
      title: conv.annotations?.title || conv.state?.summary || title || prompt.trim().slice(0, 40),
      ...(worktreePath ? { worktreePath } : {}),
    };
  }

  async function getTaskProgress({ cloneId, conversationId } = {}) {
    const endpoint = resolveEndpoint(cloneId);
    if (!endpoint) return { ok: false, error: `分身 ${cloneId} 未连接语言服务。` };
    const res = await conversationClient.getConversation(endpoint, conversationId);
    const conv = res?.conversation || res;
    const appDir = appDirOf(cloneId);
    const transcriptTail = appDir ? conversationClient.readTranscriptTail(appDir, conversationId, 12) : [];
    return {
      ok: true,
      cloneId,
      conversationId,
      title: conv?.annotations?.title || conv?.state?.summary || '',
      summary: conv?.state?.summary || '',
      runState: conv?.state?.runState || 'RUN_STATE_IDLE',
      updateTime: conv?.state?.updateTime || '',
      transcriptTail,
    };
  }

  async function handoffTask({ fromCloneId, conversationId, toCloneId, note = '' } = {}) {
    let progress = null;
    try { progress = await getTaskProgress({ cloneId: fromCloneId, conversationId }); } catch { /* fallback */ }
    const summaryLine = progress?.ok
      ? `${progress.title || '未命名'}（状态：${progress.runState}）`
      : `会话 ${conversationId}`;
    const tailText = (progress?.transcriptTail || [])
      .map(item => `[${item.role}] ${item.text}`)
      .filter(Boolean)
      .slice(-8)
      .join('\n');
    const prompt = [
      `任务接力：请接续完成来自 ${fromCloneId} / ${conversationId} 的任务。`,
      `原任务：${summaryLine}`,
      tailText ? `最近进展：\n${tailText}` : '最近进展：暂无可用记录。',
      note ? `补充说明：${note}` : '',
    ].filter(Boolean).join('\n');
    const dispatched = await dispatchTask({
      cloneId: toCloneId,
      title: `接力: ${progress?.title || conversationId}`,
      prompt,
    });
    if (!dispatched.ok) return dispatched;
    return {
      ok: true,
      fromCloneId,
      toCloneId,
      sourceConversationId: conversationId,
      newConversationId: dispatched.conversationId,
      title: dispatched.title,
    };
  }

  const handlers = {
    list_clones: async () => {
      const state = await cloneManager.getState();
      return {
        supported: state.supported,
        clones: state.clones.map(c => ({
          id: c.id, name: c.name, running: c.running, connected: c.connected,
          leasedEmail: c.leasedEmail || c.preferredGoogleEmail || null,
        })),
      };
    },
    get_quota_overview: getQuotaOverview,
    launch_clone: async ({ cloneId, googleEmail }) => cloneManager.launchClone(cloneId, googleEmail ? { googleEmail } : {}),
    stop_clone: async ({ cloneId }) => cloneManager.stopClone(cloneId),
    switch_clone_account: async ({ cloneId, googleEmail }) => cloneManager.switchCloneAccount(cloneId, googleEmail),
    focus_clone: async ({ cloneId }) => {
      if (typeof focusClone === 'function') return focusClone(cloneId);
      return { ok: false, error: '当前环境不支持聚焦分身窗口。' };
    },
    dispatch_task: dispatchTask,
    list_tasks: listTasks,
    get_task_progress: getTaskProgress,
    handoff_task: handoffTask,
    sync_history: async ({ cloneId } = {}) => cloneManager.syncHistory(cloneId ? { cloneId } : {}),
  };

  async function execute(name, args = {}, { scope = 'desktop' } = {}) {
    if (scope === 'remote' && !REMOTE_ALLOWED_TOOLS.has(name)) {
      throw new Error(`远程通道不允许调用工具：${name}`);
    }
    const handler = handlers[name];
    if (!handler) throw new Error(`未知工具：${name}`);
    return handler(args || {});
  }

  return {
    getDeclarations, execute, getQuotaOverview, listTasks,
    dispatchTask, getTaskProgress, handoffTask, workspaceGuard,
  };
}

module.exports = {
  createBotTools,
  TOOL_DECLARATIONS,
  REMOTE_ALLOWED_TOOLS,
  minRemainingFraction,
};
