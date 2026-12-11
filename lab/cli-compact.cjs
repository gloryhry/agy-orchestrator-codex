'use strict';

const {
  createCompactController, defaultCompactConfig, MIN_AUTO_COMPACT_THRESHOLD, MAX_AUTO_COMPACT_THRESHOLD,
} = require('./compact-config.cjs');
const { probeCompactModel } = require('./compact-probe.cjs');
const { REASONING_EFFORTS } = require('./model-discovery.cjs');
const { withCliLock } = require('./cli-lock.cjs');

const USAGE = 'agy-lab compact [show | default | model <连接ID> [--account <序号|active>] [--effort <档位|default>] | ' +
  'auto <on|off> [--rounds N] | auto --rounds N | test]';

function optionsFor(args, allowed) {
  const options = {};
  const positional = [];
  for (let index = 0; index < args.length; index++) {
    if (!args[index].startsWith('--')) {
      positional.push(args[index]);
      continue;
    }
    const match = /^--([a-z]+)(?:=(.*))?$/.exec(args[index]);
    if (!match || !allowed.includes(match[1]) || Object.hasOwn(options, match[1])) throw new Error(USAGE);
    const value = match[2] ?? args[++index];
    if (!value || value.startsWith('--')) throw new Error(USAGE);
    options[match[1]] = value;
  }
  if (options.effort && options.effort !== 'default' && !REASONING_EFFORTS.includes(options.effort)) {
    throw new Error('Compact 推理档位无效。' + USAGE);
  }
  return { options, positional };
}

function parseRounds(value) {
  if (!/^[0-9]+$/.test(value)) throw new Error(`自动 Compact 轮次需为 ${MIN_AUTO_COMPACT_THRESHOLD} 至 ${MAX_AUTO_COMPACT_THRESHOLD} 的整数。`);
  const rounds = Number(value);
  if (rounds < MIN_AUTO_COMPACT_THRESHOLD || rounds > MAX_AUTO_COMPACT_THRESHOLD) {
    throw new Error(`自动 Compact 轮次需为 ${MIN_AUTO_COMPACT_THRESHOLD} 至 ${MAX_AUTO_COMPACT_THRESHOLD} 的整数。`);
  }
  return rounds;
}

const accountLabel = row => row.account?.email || row.account?.name || row.id;
const autoFields = config => ({ autoCompactEnabled: config.autoCompactEnabled, autoCompactThreshold: config.autoCompactThreshold });
const modelFields = config => config.mode === 'connection'
  ? { mode: 'connection', connectionId: config.connectionId, accountId: config.accountId, effort: config.effort }
  : { mode: 'default' };

async function runCompactCommand(args, { directory, connections, account, print = console.log, probe = probeCompactModel }) {
  const controller = createCompactController({
    directory,
    listConnections: () => connections.listConnections(),
    getConnection: (id, signal) => connections.getConnection(id, signal),
    getChatgptAccessToken: (signal, id) => account().getAccessToken(signal, id),
    listChatgptAccounts: async () => {
      const chatgpt = account();
      await chatgpt.ready();
      return chatgpt.accounts.list();
    },
    withLock: withCliLock,
  });
  // A broken file is replaced by the user's next choice; its other settings start from defaults.
  const current = () => {
    try { return controller.read(); } catch { return defaultCompactConfig(); }
  };
  const [action = 'show', ...rest] = args;
  if (action === 'show' && !rest.length) {
    let config;
    try {
      config = controller.read();
    } catch (error) {
      print(`警告：${error.message} Compact 将使用原版默认模型，自动 Compact 不会触发。运行 agy-lab compact default 可恢复默认。`);
      return;
    }
    if (config.mode === 'default') print('Compact 模型：原版默认。');
    else {
      const row = connections.listConnections().find(item => item.id === config.connectionId);
      print(`Compact 模型：${config.connectionId}${row ? ` · ${row.model}${row.authType === 'siwc' ? '（ChatGPT 订阅）' : ''}` : ''}`);
      if (!row) print('警告：指定的模型连接已移除，Compact 将回退到原模型。');
      else if (row.authType === 'siwc') {
        const chatgpt = account();
        await chatgpt.ready();
        const accounts = chatgpt.accounts.list();
        const item = config.accountId ? accounts.find(entry => entry.id === config.accountId) : accounts.find(entry => entry.active);
        print(`ChatGPT 账号：${config.accountId ? '固定账号' : '跟随当前活动账号'}${item ? ` · ${accountLabel(item)}` : ''}`);
        if (!item || item.status !== 'connected' || !item.sharing) {
          print('警告：指定账号不可用或未授权订阅共享，Compact 将回退到原模型。');
        }
      }
      print(`推理档位：${config.effort || '默认（不指定）'}。`);
    }
    print(`自动 Compact：${config.autoCompactEnabled ? '开启' : '关闭'}，每个模型 ${config.autoCompactThreshold} 轮。`);
    return;
  }
  if (action === 'default' && !rest.length) {
    await controller.write({ mode: 'default', ...autoFields(current()) });
    print('Compact 模型已恢复原版默认。');
    return;
  }
  if (action === 'model') {
    const { options, positional } = optionsFor(rest, ['account', 'effort']);
    if (positional.length !== 1) throw new Error(USAGE);
    const target = positional[0];
    const id = target.startsWith('agy-ext-') ? target.slice('agy-ext-'.length) : target;
    const row = connections.listConnections().find(item => item.id === id);
    if (!row) throw new Error('找不到用于 Compact 的模型连接，请检查连接 ID。');
    let accountId = null;
    if (options.account) {
      if (row.authType !== 'siwc') throw new Error('--account 仅适用于 ChatGPT 订阅连接。');
      if (options.account !== 'active') {
        if (!/^[1-9][0-9]*$/.test(options.account)) throw new Error('请填写 agy-lab chatgpt list 中的账号序号，或 active。');
        const chatgpt = account();
        await chatgpt.ready();
        const item = chatgpt.accounts.list()[Number(options.account) - 1];
        if (!item) throw new Error('请填写 agy-lab chatgpt list 中的账号序号。');
        accountId = item.id;
      }
    }
    const effort = options.effort && options.effort !== 'default' ? options.effort : null;
    await controller.write({ mode: 'connection', connectionId: row.id, accountId, effort, ...autoFields(current()) });
    print(`Compact 模型已设为 ${row.model}（${row.id}${row.authType === 'siwc' ? `，${accountId ? '固定账号' : '跟随当前活动账号'}` : ''}），下次 Compact 生效。`);
    return;
  }
  if (action === 'auto') {
    const { options, positional } = optionsFor(rest, ['rounds']);
    if (positional.length > 1 || (positional.length && !['on', 'off'].includes(positional[0])) ||
        (!positional.length && !options.rounds)) {
      throw new Error(USAGE);
    }
    const config = current();
    const next = {
      ...modelFields(config),
      autoCompactEnabled: positional.length ? positional[0] === 'on' : config.autoCompactEnabled,
      autoCompactThreshold: options.rounds ? parseRounds(options.rounds) : config.autoCompactThreshold,
    };
    const saved = await controller.write(next);
    print(`自动 Compact 已${saved.autoCompactEnabled ? '开启' : '关闭'}，每个模型 ${saved.autoCompactThreshold} 轮。`);
    return;
  }
  if (action === 'test' && !rest.length) {
    const signal = AbortSignal.timeout(60000);
    const target = await controller.resolve(signal);
    if (!target) throw new Error('请先用 agy-lab compact model <连接ID> 选择 Compact 模型，再运行 agy-lab compact test。');
    const result = await probe({ connection: target.connection, reasoningEffort: target.variant.effort }, signal);
    if (!result.ok) throw new Error(result.message);
    print(result.message);
    return;
  }
  throw new Error(USAGE);
}

module.exports = { runCompactCommand };
