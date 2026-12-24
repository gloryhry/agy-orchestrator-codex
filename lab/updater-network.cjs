'use strict';

const { hasProxyEnv, parsePacResult, parseProxyUrl } = require('./proxy-config.cjs');
const { createElectronFetch } = require('./updater-swap.cjs');

// Only the updater uses these in-memory sessions. Keep one network selection for
// the manifest, redirects, archive and build, even if Lab settings change mid-update.
function createUpdaterNetwork(net, session, getCustomProxy, env = process.env) {
  const sessions = new Map();

  function isolated(mode, proxy) {
    const options = proxy ? { mode: 'fixed_servers', proxyRules: proxy } : { mode: 'system' };
    const current = sessions.get(mode);
    if (current && current.proxy === proxy) return current.ready;
    const ready = (async () => {
      const partition = session.fromPartition('agy-lab-update-' + mode, { cache: false });
      await partition.setProxy(options);
      if (current) await partition.closeAllConnections();
      return partition;
    })();
    sessions.set(mode, { proxy, ready });
    ready.catch(() => {
      if (sessions.get(mode)?.ready === ready) sessions.delete(mode);
    });
    return ready;
  }

  function network(mode, proxy) {
    const getSession = () => isolated(mode, proxy);
    return {
      async fetchImpl(url, init) {
        const partition = await getSession();
        return createElectronFetch(net, partition)(url, init);
      },
      async resolveProxy(url, { signal }) {
        if (proxy) return parseProxyUrl(proxy);
        const partition = await getSession();
        signal.throwIfAborted();
        const route = await partition.resolveProxy(new URL(url).origin);
        signal.throwIfAborted();
        return parsePacResult(route);
      },
      ...(proxy && { retrySystem: () => network('system') }),
    };
  }

  return () => {
    if (hasProxyEnv(env)) return undefined;
    const configured = getCustomProxy();
    return configured ? network('custom', configured) : undefined;
  };
}

function isUpdateNetworkError(error) {
  if (error?.name === 'AbortError') return false;
  if (error?.name === 'TimeoutError') return true;
  const detail = [error?.code, error?.message].join(' ');
  if (/\bERR_(?:ABORTED|INVALID_URL)\b/.test(detail)) return false;
  // Electron may omit "net::" on a request error after response headers.
  if (/net::ERR_|\bERR_(?:CONNECTION_|TUNNEL_|PROXY_|SOCKS_|NAME_NOT_RESOLVED|TIMED_OUT|STREAM_PREMATURE_CLOSE)/i.test(detail)) return true;
  return /ECONN|ENOTFOUND|ETIMEDOUT|代理|响应连接已(?:中断|提前关闭)|网络|EAI_AGAIN|ENETUNREACH|timed out|tunnel connection failed|HTTP [45]\d\d/i.test(detail);
}

module.exports = { createUpdaterNetwork, isUpdateNetworkError };
