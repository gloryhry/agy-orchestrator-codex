'use strict';

const { createAutoReviewController, CODEX_AUTO_REVIEW_MODEL } = require('./auto-review.cjs');
const { probeAutoReview } = require('./auto-review-probe.cjs');
const { REASONING_EFFORTS } = require('./model-discovery.cjs');
const { withCliLock } = require('./cli-lock.cjs');

const USAGE = 'agy-lab auto-review [show | default | chatgpt [--account <序号|active>] [--effort <档位|default>] | model <连接ID> [--effort <档位|default>] | test]';

function optionsFor(args, allowed) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const match = /^--([a-z]+)(?:=(.*))?$/.exec(args[index]);
    if (!match || !allowed.includes(match[1]) || Object.hasOwn(options, match[1])) throw new Error(USAGE);
    const value = match[2] ?? args[++index];
    if (!value || value.startsWith('--')) throw new Error(USAGE);
    options[match[1]] = value;
  }
  if (options.effort && options.effort !== 'default' && !REASONING_EFFORTS.includes(options.effort)) {
    throw new Error('Auto 审查推理档位无效。' + USAGE);
  }
  return options;
}

const effortOf = options => options.effort && options.effort !== 'default' ? options.effort : null;
const accountLabel = row => row.account?.email || row.account?.name || row.id;

async function runAutoReviewCommand(args, { directory, connections, account, print = console.log, probe = probeAutoReview }) {
  const controller = createAutoReviewController({
    directory,
    listConnections: () => connections.listConnections(),
    getConnection: (id, signal) => connections.getConnection(id, signal),
    getChatgptAccessToken: (signal, id) => account().getAccessToken(signal, id),
    withLock: withCliLock,
  });
  const [action = 'show', ...rest] = args;
  if (action === 'show' && !rest.length) {
    let config;
    try {
      config = controller.read();
    } catch (error) {
      print(`警告：${error.message} 已保持本地错误处理，将请求手动确认。运行 agy-lab auto-review default 可恢复原版默认。`);
      return;
    }
    if (config.mode === 'default') {
      print('Auto 权限审查模型：原版默认。');
      return;
    }
    print(`Auto 权限审查模型：${config.mode === 'chatgpt' ? `ChatGPT 订阅 · ${CODEX_AUTO_REVIEW_MODEL}` : '第三方 API'}`);
    if (config.mode === 'chatgpt') {
      const chatgpt = account();
      await chatgpt.ready();
      const accounts = chatgpt.accounts.list();
      const row = config.accountId ? accounts.find(item => item.id === config.accountId) : accounts.find(item => item.active);
      print(`ChatGPT 账号：${config.accountId ? '固定账号' : '跟随当前活动账号'}${row ? ` · ${accountLabel(row)}` : ''}`);
      if (!row || row.status !== 'connected' || !row.sharing) {
        print('警告：指定账号不可用或未授权订阅共享，审查失败时将请求手动确认。');
      }
    } else {
      const row = connections.listConnections().find(item => item.id === config.connectionId);
      print(`模型连接：${config.connectionId}${row ? ` · ${row.model}` : ''}`);
      if (!row || row.authType === 'siwc') print('警告：指定的第三方模型连接不可用，审查失败时将请求手动确认。');
    }
    print(`推理档位：${config.effort || '默认（不指定）'}。`);
    return;
  }
  if (action === 'default' && !rest.length) {
    await controller.write({ mode: 'default' });
    print('Auto 权限审查模型已恢复原版默认。');
    return;
  }
  if (action === 'chatgpt') {
    const options = optionsFor(rest, ['account', 'effort']);
    let accountId = null;
    if (options.account && options.account !== 'active') {
      if (!/^[1-9][0-9]*$/.test(options.account)) throw new Error('请填写 agy-lab chatgpt list 中的账号序号，或 active。');
      const chatgpt = account();
      await chatgpt.ready();
      const row = chatgpt.accounts.list()[Number(options.account) - 1];
      if (!row) throw new Error('请填写 agy-lab chatgpt list 中的账号序号。');
      accountId = row.id;
    }
    await controller.write({ mode: 'chatgpt', accountId, effort: effortOf(options) });
    print(`Auto 权限审查模型已设为 ChatGPT 订阅 · ${CODEX_AUTO_REVIEW_MODEL}（${accountId ? '固定账号' : '跟随当前活动账号'}），下次审查生效。`);
    return;
  }
  if (action === 'model') {
    const [target, ...flags] = rest;
    if (!target || target.startsWith('-')) throw new Error(USAGE);
    const options = optionsFor(flags, ['effort']);
    const id = target.startsWith('agy-ext-') ? target.slice('agy-ext-'.length) : target;
    const row = connections.listConnections().find(item => item.id === id);
    if (!row) throw new Error('找不到用于 Auto 审查的模型连接，请检查连接 ID。');
    if (row.authType === 'siwc') throw new Error('第三方 API 审查模式仅支持非 ChatGPT 连接。');
    await controller.write({ mode: 'connection', connectionId: row.id, effort: effortOf(options) });
    print(`Auto 权限审查模型已设为 ${row.model}（${row.id}），下次审查生效。`);
    return;
  }
  if (action === 'test' && !rest.length) {
    const signal = AbortSignal.timeout(60000);
    const target = await controller.resolve(signal);
    if (!target) throw new Error('请先选择 ChatGPT 或第三方 API 审查模型，再运行 agy-lab auto-review test。');
    const result = await probe({ connection: target.connection, reasoningEffort: target.variant.effort }, signal);
    if (!result.ok) throw new Error(result.message);
    print(result.message);
    return;
  }
  throw new Error(USAGE);
}

module.exports = { runAutoReviewCommand };
