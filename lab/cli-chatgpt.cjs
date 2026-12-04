'use strict';

// ChatGPT subscription accounts for the terminal: the desktop account logic with the system
// keychain in place of Electron safeStorage. Accounts are separate from desktop Lab's.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createSiwcAccounts } = require('./siwc-accounts.cjs');
const { SIWC_ISSUER, createSiwcAuth, waitForSiwcOperation } = require('./siwc.cjs');
const { createKeyringEncryption } = require('./cli-keyring.cjs');
const { withCliLock } = require('./cli-lock.cjs');

const USAGE = 'agy-lab chatgpt [list | login [序号] | use <序号> | logout <序号>]';

function openUrl(href) {
  const target = new URL(href);
  if (target.origin !== SIWC_ISSUER) throw new Error('无效的 ChatGPT 授权地址。');
  process.stderr.write(`请在浏览器中完成 ChatGPT 授权：\n${target.href}\n`);
  const [command, args] = process.platform === 'darwin' ? ['open', [target.href]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', target.href]]
      : ['xdg-open', [target.href]];
  // The address is printed above, so a missing opener only means copying it by hand.
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

function createLockedAuth(options) {
  const auth = createSiwcAuth(options);
  const locked = (operation, signal) => withCliLock(options.storageFile, operation, signal);
  return {
    ...auth,
    getAccessToken(signal) {
      signal?.throwIfAborted();
      // Refresh continues after a request is cancelled; its lock must remain held until
      // the provider's response has been written, or another CLI can reuse the old token.
      return waitForSiwcOperation(locked(() => {
        signal?.throwIfAborted();
        return auth.getAccessToken();
      }, signal), signal);
    },
    signIn(settings = {}) {
      settings.signal?.throwIfAborted();
      return locked(() => {
        settings.signal?.throwIfAborted();
        return auth.signIn(settings);
      }, settings.signal);
    },
    signOut() {
      return locked(() => auth.signOut());
    },
  };
}

function createCliChatgpt(directory, { encryption = createKeyringEncryption(directory), openBrowser = openUrl } = {}) {
  const accounts = createSiwcAccounts({ directory: path.join(directory, 'chatgpt'), encryption, createAuth: createLockedAuth });
  // Surfaces the keychain's own error; siwc only reports that secure storage is unavailable.
  let keyReady = false;
  const ready = async signal => {
    if (keyReady) return;
    await withCliLock(encryption.keyLockResource ?? path.join(directory, 'credential-key'), () => {
      if (keyReady) return;
      encryption.masterKey();
      keyReady = true;
    }, signal);
  };
  return {
    accounts,
    async getAccessToken(signal, accountId) {
      signal?.throwIfAborted();
      await ready(signal);
      return accounts.getAccessToken(signal, accountId);
    },
    ready,
    openBrowser,
  };
}

function stateOf(status, sharing) {
  if (status === 'unreadable') return '登录文件无法读取，请 logout 后重新登录';
  if (status !== 'connected') return '需要重新登录';
  return sharing ? '' : '未授权订阅共享';
}

function describe(accounts) {
  if (!accounts.length) return '尚未登录 ChatGPT。运行 agy-lab chatgpt login 添加账号。';
  return accounts.map(({ active, status, sharing, account }, index) => {
    const name = account?.email ?? account?.name ?? '未知账号';
    return [`${active ? '*' : ' '} ${index + 1}`, name, stateOf(status, sharing)].filter(Boolean).join('\t');
  }).join('\n');
}

function pick(accounts, value) {
  const index = Number(value);
  if (!Number.isInteger(index) || index < 1 || index > accounts.length) {
    throw new Error('请填写 agy-lab chatgpt list 中的账号序号。');
  }
  return accounts[index - 1].id;
}

async function withInterrupt(operation) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('已取消 ChatGPT 登录。'));
  process.once('SIGINT', abort);
  try {
    return await operation(controller.signal);
  } finally {
    process.off('SIGINT', abort);
  }
}

async function runChatgptCommand(args, chatgpt, print = console.log) {
  const { accounts, openBrowser } = chatgpt;
  const [action = 'list', target, ...rest] = args;
  if (rest.length) throw new Error(USAGE);
  await chatgpt.ready();
  if (action === 'list' && target === undefined) return print(describe(accounts.list()));
  if (action === 'login') {
    const signIn = target === undefined
      ? signal => accounts.add({ signal, openBrowser })
      : signal => accounts.signIn(pick(accounts.list(), target), { signal, openBrowser, reconsent: true });
    return print(describe(await withInterrupt(signIn)));
  }
  if (action === 'use' && target !== undefined) return print(describe(accounts.setActive(pick(accounts.list(), target))));
  if (action === 'logout' && target !== undefined) {
    const { accounts: remaining, warning } = await accounts.remove(pick(accounts.list(), target));
    if (warning) process.stderr.write(warning + '\n');
    return print(describe(remaining));
  }
  throw new Error(USAGE);
}

module.exports = { createCliChatgpt, runChatgptCommand };
