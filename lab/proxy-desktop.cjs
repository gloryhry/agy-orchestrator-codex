'use strict';

const { DIRECT, validateProxyConfig, readProxyConfig, writeProxyConfig, parseProxyUrl,
  parsePacRoutes, hasProxyEnv, resolveEnvProxy, proxyEnvFor, applyProxyEnv,
  isLoopbackHost, matchesNoProxy } = require('./proxy-config.cjs');
const { setProxyResolver } = require('./proxy-transport.cjs');

const CLOUD_PROBE = 'https://daily-cloudcode-pa.googleapis.com';
const GOOGLE_AUTH_DESTINATIONS = [
  'https://accounts.google.com', 'https://oauth2.googleapis.com',
  'https://openidconnect.googleapis.com', 'https://www.googleapis.com',
];
let desktop;

function electronOptions(config) {
  if (config.mode !== 'custom') return { mode: config.mode };
  return { mode: 'fixed_servers', proxyRules: config.url, proxyBypassRules: '127.0.0.1;localhost;[::1];<local>' };
}

function initProxy(app, session, {
  restartLanguageServer = () => require('./ls-restart.cjs').restartWith(() => {}),
} = {}) {
  const userData = app.getPath('userData');
  let config;
  let configError;
  try { config = readProxyConfig(userData); } catch (error) { configError = error; }
  let applying;
  let applyError;
  let busy = false;
  let activeLsProxy = null;

  async function applyElectron(next) {
    if (hasProxyEnv(process.env)) return;
    await session.defaultSession.setProxy(electronOptions(next));
  }

  function ready() {
    if (configError) return;
    applying = applyElectron(config).catch(() => { applyError = new Error('无法应用 Lab 网络代理设置。'); });
  }

  async function explicitRoute() {
    if (configError) throw configError;
    await applying;
    if (applyError) throw applyError;
    if (config.mode === 'direct') return DIRECT;
    if (config.mode === 'custom') return parseProxyUrl(config.url);
  }

  async function systemRoutes(target) {
    if (!app.isReady()) throw new Error('系统代理尚未就绪。');
    // HTTP PAC can use the path; HTTPS keeps Chromium's origin-only privacy boundary.
    const pacUrl = target.protocol === 'http:' ? target.origin + target.pathname : target.origin;
    const route = await session.defaultSession.resolveProxy(pacUrl).catch(error => {
      throw new Error('无法读取系统代理线路。', { cause: error });
    });
    return parsePacRoutes(route);
  }

  async function routeFor(target) {
    const env = process.env;
    if (isLoopbackHost(target.hostname) || matchesNoProxy(target, env.no_proxy || env.NO_PROXY)) return [DIRECT];
    if (hasProxyEnv(env)) return [resolveEnvProxy(target, env)];
    const route = await explicitRoute();
    return route ? [route] : systemRoutes(target);
  }

  function languageServerOrigins(env, cloudEndpoint) {
    const destinations = new Set(GOOGLE_AUTH_DESTINATIONS);
    if (cloudEndpoint) {
      const cloud = new URL(cloudEndpoint);
      if (!isLoopbackHost(cloud.hostname)) destinations.add(cloud.origin);
    }
    // Explicit NO_PROXY entries are expressible independently of the default route in Go.
    const bypass = [env.NO_PROXY, env.no_proxy].filter(Boolean).join(',');
    return [...destinations].filter(url => !matchesNoProxy(url, bypass));
  }

  async function resolveCommonSystemRoute(origins) {
    const routes = await Promise.all(origins.map(async url => {
      const [route] = await systemRoutes(new URL(url));
      return route;
    }));
    // Go cannot run PAC: only use the same preferred route shared by these known destinations.
    const first = routes[0] || DIRECT;
    if (routes.some(route => route.type !== first.type || route.url !== first.url)) {
      const message = '系统代理为语言服务的不同目标指定了不同线路，无法转换成固定代理。请在 Lab 网络代理设置或启动环境（HTTPS_PROXY）中配置网络策略允许的固定代理。';
      throw Object.assign(new Error(message), { code: 'AGY_LAB_PROXY_ROUTE_CONFLICT' });
    }
    return first;
  }

  async function languageServerProxyEnv({ env = process.env, cloudEndpoint, trackMainServer = false } = {}) {
    if (hasProxyEnv(env)) {
      if (trackMainServer) activeLsProxy = { inherited: true, origins: [], key: '' };
      return { env: {} };
    }
    const fixed = await explicitRoute();
    if (fixed && !trackMainServer) return { env: proxyEnvFor(fixed) };
    const origins = languageServerOrigins(env, cloudEndpoint);
    const route = fixed || await resolveCommonSystemRoute(origins);
    if (trackMainServer) activeLsProxy = { inherited: false, origins, key: route.url ?? '' };
    return { env: proxyEnvFor(route) };
  }

  async function languageServerRouteChanged() {
    if (!activeLsProxy) return true;
    const { inherited, origins, key } = activeLsProxy;
    if (inherited) return false;
    // Reuse the launch-time destinations after NO_PROXY filtering, not the Electron environment.
    const nextRoute = (await explicitRoute()) || await resolveCommonSystemRoute(origins);
    return (nextRoute.url ?? '') !== key;
  }

  async function getProxyState({ startupRecovery = false } = {}) {
    const current = config || { mode: 'system', url: '' };
    if (startupRecovery) return { ...current, activeSummary: '语言服务未启动，请配置网络策略允许的固定代理。' };
    try {
      const [route] = await routeFor(new URL(CLOUD_PROBE));
      let label = route.url;
      if (route.type === 'direct') {
        label = current.mode === 'system' && !hasProxyEnv(process.env)
          ? '未命中系统代理（直连或由 TUN 接管）' : '直连';
      }
      return { ...current, activeSummary: `当前线路：${label}` };
    } catch {
      return { ...current, activeSummary: '无法确定当前代理线路，请检查设置后重新应用。' };
    }
  }

  async function saveProxySettings(input, { restart = true, onlyRestartIfChanged = false } = {}) {
    if (busy) throw new Error('正在应用代理设置。');
    const next = validateProxyConfig(input);
    const previous = config;
    busy = true;
    try {
      await applying;
      await applyElectron(next);
      try {
        config = writeProxyConfig(userData, next);
      } catch (error) {
        if (previous) await applyElectron(previous);
        throw error;
      }
      configError = applyError = undefined;
      if (restart && !require('./wsl.cjs').isActive() && (!onlyRestartIfChanged || await languageServerRouteChanged())) {
        await restartLanguageServer();
      }
      return getProxyState();
    } finally {
      busy = false;
    }
  }

  async function childProxyEnvFor(origins, env = process.env) {
    if (hasProxyEnv(env)) return {};
    const fixed = await explicitRoute();
    if (fixed) return proxyEnvFor(fixed);
    const bypass = [env.NO_PROXY, env.no_proxy].filter(Boolean).join(',');
    const targets = origins.filter(url => !matchesNoProxy(url, bypass));
    if (!targets.length) return {};
    const route = await resolveCommonSystemRoute(targets);
    return proxyEnvFor(route);
  }

  setProxyResolver(routeFor);
  if (app.isReady()) ready();
  else app.once('ready', ready);
  desktop = {
    getProxyState,
    customProxy: () => config?.mode === 'custom' ? config.url : undefined,
    saveProxySettings,
    languageServerProxyEnv,
    childProxyEnvFor,
  };
  return desktop;
}

function languageServerProxyEnv(...args) {
  if (!desktop) throw new Error('网络代理尚未初始化。');
  return desktop.languageServerProxyEnv(...args);
}

function childProxyEnvFor(...args) {
  if (!desktop) return Promise.resolve({});
  return desktop.childProxyEnvFor(...args);
}

module.exports = { customProxy: () => desktop?.customProxy(), initProxy, applyEnv: applyProxyEnv, languageServerProxyEnv, childProxyEnvFor };
