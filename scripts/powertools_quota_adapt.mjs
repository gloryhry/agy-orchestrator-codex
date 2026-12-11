// Adapt bundled Agy Powertools quota surfaces so AGY Lab renders:
// 1) Overview sidebar ChatGPT row (real 5h/7d % or local usage / limit status),
// 2) Management Quotas tab: saved multi-Google account quotas + pure-Google local usage,
//    plus ChatGPT subscription cards matching native Powertools styling.
import path from 'node:path';

function patchSettings(src, replaceOnce) {
  return replaceOnce(
    src,
    "        current = labSafe(normalizeSettings(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}));",
    `        const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
        const seeded = globalThis.__agyLabPowertoolsPaths && raw && typeof raw === 'object' && !Object.hasOwn(raw, 'overviewCodexQuota')
          ? { overviewCodexQuota: true, ...raw } : raw;
        current = labSafe(normalizeSettings(seeded));`,
    'settings.mjs default overviewCodexQuota on in Lab',
  );
}

function patchQuotaTracker(src, replaceOnce) {
  return replaceOnce(src, '    recordSnapshot,\n    snapshots(now = Date.now()) {', `    recordSnapshot,
    removeSnapshot(accountKey) {
      const email = normalizeEmail(accountKey);
      if (!email || !Object.hasOwn(offlineSnapshots, email)) return false;
      delete offlineSnapshots[email];
      saveSnapshots();
      return true;
    },
    snapshots(now = Date.now()) {`, 'remove cached Powertools quota for a deleted Lab account');
}

function patchHost(src, replaceOnce) {
  src = replaceOnce(
    src,
    'portFile, listTargets, labMode = false,',
    'portFile, listTargets, labMode = false, labChatgptQuota = null,',
    'native-host.mjs labChatgptQuota param',
  );
  src = replaceOnce(
    src,
    '  const knownAccountCount = () => { try { return accounts.count?.() ?? accounts.list().accounts.length; } catch { return 0; } };',
    '  let cachedLabGoogleCount = 0;\n  const knownAccountCount = () => { try { return Math.max(accounts.count?.() ?? accounts.list().accounts.length, cachedLabGoogleCount); } catch { return cachedLabGoogleCount; } };',
    'native-host.mjs knownAccountCount includes Lab Google accounts',
  );
  src = replaceOnce(
    src,
    '          if (!sshHost && activeEmail && accounts.canRecordQuota(activeEmail, { multiAccountEnabled: multiAccount })) {',
    `          const labGoogleEmails = (!sshHost && labMode && typeof labChatgptQuota?.readGoogleEmails === 'function')
            ? await Promise.resolve(labChatgptQuota.readGoogleEmails()).catch(() => [])
            : [];
          if (!sshHost && labMode && Array.isArray(labGoogleEmails)) cachedLabGoogleCount = labGoogleEmails.length;
          if (!sshHost && activeEmail && accounts.canRecordQuota(activeEmail, { multiAccountEnabled: multiAccount })) {`,
    'native-host.mjs dashboard prefetch Lab Google emails',
  );
  src = replaceOnce(
    src,
    `            const accountEmails = sshHost
              ? [...new Set([...sshAccounts.accounts(sshHost), ...requests.map(r => r.accountEmail).filter(Boolean)])]
              : [...new Set([...quota.accounts(), ...requests.map(r => r.accountEmail).filter(Boolean)])];`,
    `            const accountEmails = sshHost
              ? [...new Set([...sshAccounts.accounts(sshHost), ...requests.map(r => r.accountEmail).filter(Boolean)])]
              : [...new Set([...(Array.isArray(labGoogleEmails) ? labGoogleEmails : []), ...quota.accounts(), ...requests.map(r => r.accountEmail).filter(Boolean)])];`,
    'native-host.mjs dashboard saved Google accountEmails',
  );
  src = replaceOnce(
    src,
    `        else if (labMode && request.method === 'codexQuota.read') {
          reply = { codexQuota: null, labManaged: true };
        }`,
    `        else if (labMode && request.method === 'codexQuota.read') {
          const allowed = !isSshWindow() && !isRemoteSshEnvironment({ platform, env, wsl }) && codexQuotaEnabled();
          if (allowed && typeof labChatgptQuota?.readSnapshot === 'function') {
            const chatgpt = await labChatgptQuota.readSnapshot({ force: request.force === true });
            const codexQuota = chatgpt.accounts.find(item => item.active && item.status === 'connected' && item.sharing) ?? null;
            reply = { codexQuota, chatgpt, labManaged: true };
          } else {
            const codexQuota = allowed && typeof labChatgptQuota?.read === 'function'
              ? await labChatgptQuota.read({ force: request.force === true }) : null;
            reply = { codexQuota, labManaged: true };
          }
        }
        else if (labMode && request.method === 'codexQuota.openUsage') {
          if (typeof labChatgptQuota?.openUsage === 'function') await labChatgptQuota.openUsage();
          reply = { ok: true, labManaged: true };
        }
        else if (labMode && request.method === 'labQuota.read') {
          const allowed = !isSshWindow() && !isRemoteSshEnvironment({ platform, env, wsl });
          const data = allowed && typeof labChatgptQuota?.readAll === 'function'
            ? await labChatgptQuota.readAll({ force: request.force === true })
            : { chatgpt: null, google: { supported: false, accounts: [] } };
          if (allowed && Array.isArray(data?.google?.accounts)) cachedLabGoogleCount = data.google.accounts.length;
          reply = { ...data, labManaged: true };
        }
        else if (labMode && request.method === 'labQuota.recordGoogle') {
          const allowed = !isSshWindow() && !isRemoteSshEnvironment({ platform, env, wsl });
          if (allowed && typeof labChatgptQuota?.recordGoogle === 'function' && request.snapshot) {
            await labChatgptQuota.recordGoogle(request.snapshot);
          }
          reply = { ok: true, labManaged: true };
        }`,
    'native-host.mjs labQuota RPCs',
  );
  src = replaceOnce(
    src,
    '  const broadcastCustomCss = ',
    `  const unsubscribeLabChatgptQuota = labMode && typeof labChatgptQuota?.subscribe === 'function'
    ? labChatgptQuota.subscribe(event => {
      if (stopped) return;
      if (event?.removedGoogleEmail) {
        try { quota.removeSnapshot(event.removedGoogleEmail); }
        catch (error) { onStatus('Failed to remove offline Google quota snapshot: ' + error.message); }
      }
      const parts = [];
      if (codexQuotaEnabled() && event && Object.hasOwn(event, 'overview')) {
        parts.push(\`globalThis.__agyPowertoolsSetCodexQuota?.(\${JSON.stringify(event.overview ?? null)})\`);
      }
      if (event?.labQuota) {
        if (Array.isArray(event.labQuota?.google?.accounts)) cachedLabGoogleCount = event.labQuota.google.accounts.length;
        parts.push(\`globalThis.__agyPowertoolsSetLabQuota?.(\${JSON.stringify(event.labQuota)})\`);
      }
      if (!parts.length) return;
      const expression = parts.join(';');
      for (const client of clients.values()) {
        if (!client.sshHost && client.sshKind !== 'ssh') void client.send('Runtime.evaluate', { expression }).catch(() => {});
      }
    }) : null;
  const broadcastCustomCss = `,
    'native-host.mjs labQuota subscribe',
  );
  src = replaceOnce(src, '              const observeNow = Date.now();\n              const observed = quota.observe(\n                request.groups,',
    `              const hostNow = Date.now();
              const ts = request.observedAt;
              const observeNow = labMode && Number.isFinite(ts) && ts > 0 && ts <= hostNow ? ts : hostNow;
              let freshGroups = request.groups;
              let skipLabObservation = false;
              if (labMode) {
                const scope = canRecord ? accountKey : '';
                const snapshots = quota.snapshots(hostNow);
                const history = quota.allBurnHistory(hostNow);
                const lastTimeline = quota.timeline().at(-1);
                const snapshot = scope ? snapshots[scope] : null;
                skipLabObservation = Boolean(
                  (scope && lastTimeline && lastTimeline.email !== scope && observeNow < lastTimeline.sinceMs) ||
                  (snapshot && Number.isFinite(snapshot.observedAt) && observeNow < snapshot.observedAt)
                );
                if (Array.isArray(request.groups)) {
                  const burnByBucket = history[scope || '__default__'] || {};
                  let validBuckets = 0, freshBuckets = 0;
                  freshGroups = request.groups.map(group => {
                    if (!Array.isArray(group?.buckets)) return group;
                    const buckets = group.buckets.filter(bucket => {
                      if (typeof bucket?.bucketId !== 'string' || !bucket.bucketId) return true;
                      validBuckets++;
                      const burn = burnByBucket[bucket.bucketId];
                      const latestAt = Math.max(Number(burn?.lastAt) || 0, Number(burn?.points?.at(-1)?.atMs) || 0);
                      if (observeNow < latestAt) return false;
                      freshBuckets++;
                      return true;
                    });
                    return { ...group, buckets };
                  });
                  if (validBuckets && !freshBuckets) skipLabObservation = true;
                }
              }
              const observed = skipLabObservation ? { estimates: [], skipped: true } : quota.observe(
                freshGroups,`, 'preserve and order local Lab quota observations');
  src = replaceOnce(src, 'history: quota.allBurnHistory(observeNow),\n                snapshots: quota.snapshots(observeNow)',
    'history: quota.allBurnHistory(hostNow),\n                snapshots: quota.snapshots(hostNow)', 'report local quota freshness at current host time');
  return replaceOnce(
    src,
    '    await wslBridge?.close?.();',
    '    try { unsubscribeLabChatgptQuota?.(); } catch {}\n    await wslBridge?.close?.();',
    'native-host.mjs labQuota unsubscribe',
  );
}

function patchClient(src, replaceOnce) {
  return replaceOnce(src, '    const mqData = store()?.getState?.()?.modelQuotaApi?.queries?.all?.data;',
    `    if (globalThis.__agyLabManaged) {
      const mqEntry = store()?.getState?.()?.modelQuotaApi?.queries?.all;
      if (mqEntry?.status !== 'fulfilled' || mqEntry.data?.readFailed === true ||
          !Array.isArray(mqEntry.data?.groups) || !mqEntry.data.groups.length) {
        throw new Error('Antigravity quota service is unavailable');
      }
      return { response: mqEntry.data, __labReduxCache: {
        status: mqEntry.status, requestId: mqEntry.requestId,
        startedTimeStamp: mqEntry.startedTimeStamp, fulfilledTimeStamp: mqEntry.fulfilledTimeStamp
      } };
    }
    const mqData = store()?.getState?.()?.modelQuotaApi?.queries?.all?.data;`, 'tag Redux quota fallback with its original query metadata');
}

function patchNativeQuotaSync(src, replaceOnce) {
  src = replaceOnce(src, '    }\n    async function loadQuotaHistory() {', `    }
    let lastNativeQuotaKey;
    let unsubscribeNativeQuota;
    let nativeQuotaStore;
    function watchNativeQuotaStore() {
      const store = adapter.store?.();
      if (store === nativeQuotaStore) return;
      unsubscribeNativeQuota?.();
      nativeQuotaStore = store;
      unsubscribeNativeQuota = store?.subscribe?.(syncNativeStoreQuota);
    }
    const initialQuotaFetchEmails = new Set();
    let lastObservedCapEmail = '';
    let accountChangedAtMs = 0;
    function observeCapAccount(cap) {
      const email = quotaEmail(cap?.email);
      const changed = Boolean(lastObservedCapEmail && email !== lastObservedCapEmail);
      if (changed) accountChangedAtMs = Date.now();
      if (email) lastObservedCapEmail = email;
      return { email, changed };
    }
    function validateNativeReduxQuota(entry, cap, { requireNewKey = false } = {}) {
      const { email, changed } = observeCapAccount(cap);
      if (!email || changed || entry?.status !== 'fulfilled') return null;
      const started = entry.startedTimeStamp;
      const ts = entry.fulfilledTimeStamp;
      const key = JSON.stringify([entry.requestId, started, ts]);
      if (requireNewKey && key === lastNativeQuotaKey) return null;
      // The query key has no account scope; at the transition boundary ownership is uncertain.
      if (!Number.isFinite(started) || started <= accountChangedAtMs || !Number.isFinite(ts) || ts < started) return null;
      const rawData = entry.data;
      if (rawData?.readFailed === true || !Array.isArray(rawData?.groups) || !rawData.groups.length) return null;
      const active = currentQuota();
      if (active?.email === email && ts <= active.fetchedAt) return null;
      const groups = serializeQuotaGroups(rawData.groups);
      if (!groups.length) return null;
      return { email, ts, key, rawData, active, groups };
    }
    function syncNativeStoreQuota() {
      if (disposed || !globalThis.__agyLabManaged) return false;
      const entry = adapter.store?.()?.getState?.()?.modelQuotaApi?.queries?.all;
      const cap = adapter.capabilities?.() || {};
      const validated = validateNativeReduxQuota(entry, cap, { requireNewKey: true });
      if (!validated || !options.enabled || switchingInProgress) return false;
      const { email, ts, key, rawData, active, groups } = validated;
      lastNativeQuotaKey = key;
      lastAccountAt = Math.max(lastAccountAt, ts);
      const snapshot = {
        response: rawData, fetchedAt: ts, email, multiAccount: Boolean(options.multiAccount),
        scope: accountScope(accountsState), accountKey: email, estimates: active?.estimates || []
      };
      quotaSnapshot = snapshot;
      if (!isRemoteSshWindow()) {
        void request('labQuota.recordGoogle', {
          snapshot: { email: cap.email, planName: cap.plan || cap.subscription?.label || '', groups, syncedAtMs: ts }
        }, 10000).catch(() => {});
      }
      void observeQuota(snapshot).catch(() => null);
      emit();
      return true;
    }
    function ensureQuotaOnce() {
      if (disposed || !globalThis.__agyLabManaged || !options.enabled || switchingInProgress || currentQuota()) return;
      if (syncNativeStoreQuota()) return;
      const email = quotaEmail(adapter.capabilities?.()?.email);
      if (!email || initialQuotaFetchEmails.has(email)) return;
      initialQuotaFetchEmails.add(email);
      void refreshAccount(false).catch(() => null);
    }
    async function loadQuotaHistory() {`, 'adopt timestamped native Google quota without requesting it');
  src = replaceOnce(src, '      const cap = adapter.capabilities?.() || {};\n      const email = quotaEmail(cap.email);\n      const multiAccount = Boolean(options.multiAccount);',
    `      const cap = adapter.capabilities?.() || {};
      if (globalThis.__agyLabManaged) observeCapAccount(cap);
      const email = quotaEmail(cap.email);
      const multiAccount = Boolean(options.multiAccount);`, 'track account transitions before quota refresh');
  src = replaceOnce(src, `          const mqData = adapter.store?.()?.getState?.()?.modelQuotaApi?.queries?.all?.data;
          if (mqData && Array.isArray(mqData.groups) && mqData.groups.length) {
            return { response: mqData };
          }`, `          const mqEntry = adapter.store?.()?.getState?.()?.modelQuotaApi?.queries?.all;
          const mqData = mqEntry?.data;
          if (mqData && Array.isArray(mqData.groups) && mqData.groups.length) {
            return { response: mqData, ...(globalThis.__agyLabManaged && { __labReduxCache: {
              status: mqEntry.status, requestId: mqEntry.requestId,
              startedTimeStamp: mqEntry.startedTimeStamp, fulfilledTimeStamp: mqEntry.fulfilledTimeStamp
            } }) };
          }`, 'tag direct Redux quota fallback');
  src = replaceOnce(src, `          if (stale()) return staleResult;
          const fetchedAt = Date.now();
          const response = reply?.response || null;`, `          if (stale()) return staleResult;
          let validated;
          if (globalThis.__agyLabManaged && reply?.__labReduxCache) {
            validated = validateNativeReduxQuota({ ...reply.__labReduxCache, data: reply.response }, adapter.capabilities?.() || cap);
            if (!validated) return staleResult;
            lastNativeQuotaKey = validated.key;
          }
          const fetchedAt = validated ? validated.ts : Date.now();
          const response = reply?.response || null;`, 'validate cached Redux quota before refresh writes');
  src = replaceOnce(src, `          lastAccountAt = fetchedAt;
          lastAccountFailAt = 0;
          const snapshot =`, `          lastAccountAt = validated ? Math.max(lastAccountAt, fetchedAt) : fetchedAt;
          lastAccountFailAt = 0;
          const snapshot =`, 'retain cached quota observation timestamp');
  src = replaceOnce(src, '      if (isForce && refreshQuota) refreshCodexQuota(true);\n      const nowMs = Date.now();',
    `      if (isForce && refreshQuota) refreshCodexQuota(true);
      if (typeof syncNativeStoreQuota === 'function') syncNativeStoreQuota();
      const nowMs = Date.now();`, 'read native quota while loading dashboard');
  src = replaceOnce(src, '      if (isUserInteracting()) return;\n      void refresh(true);\n    };\n    const timer = setInterval(periodicRefresh, 2000);',
    `      if (globalThis.__agyLabManaged) watchNativeQuotaStore();
      if (isUserInteracting()) return;
      syncNativeStoreQuota();
      void refresh(true);
    };
    const timer = setInterval(periodicRefresh, 2000);
    if (globalThis.__agyLabManaged) watchNativeQuotaStore();
    syncNativeStoreQuota();`, 'observe native quota on existing renderer refresh cycle');
  src = replaceOnce(src, '        disposed = true;\n',
    '        disposed = true;\n        unsubscribeNativeQuota?.();\n', 'unsubscribe native quota on renderer disposal');
  return replaceOnce(src, '          emit();\n          if (allowAutoSwitch && !pendingSwitchIgnored && options.enabled && options.multiAccount',
    `          emit();
          if (globalThis.__agyLabManaged && response?.groups?.length && force && explicitManual && options.labForceQuotaRefresh !== true) {
            notify?.({
              title: uiText('已刷新额度', 'Quota refreshed'),
              message: uiText('未开启强制刷新，结果可能来自语言服务缓存。可在「实验与风险」开启「手动强制刷新 Google 额度」。', 'Forced refresh is off, so the result may be cached. You can enable Manual forced Google quota refresh under Experimental & Risky.'),
              tag: 'agy-lab-quota-cached'
            });
          }
          if (allowAutoSwitch && !pendingSwitchIgnored && options.enabled && options.multiAccount`, 'explain ordinary manual Google quota refresh');
}

function patchUi(src, replaceOnce) {
  src = patchNativeQuotaSync(src, replaceOnce);
  src = replaceOnce(src, "request('quota.observe', { groups, accountKey: snapshot.accountKey });",
    "request('quota.observe', { groups, accountKey: snapshot.accountKey, ...(globalThis.__agyLabManaged && { observedAt: snapshot.fetchedAt }) });",
    'send native quota sample time to the Lab host');
  src = replaceOnce(
    src,
    'overviewQuota: false, overviewCodexQuota: false,',
    'overviewQuota: false, overviewCodexQuota: Boolean(globalThis.__agyLabManaged),',
    'native-ui.js default overviewCodexQuota',
  );
  src = replaceOnce(
    src,
    `    const refreshCodexQuota = (force = false) => {
      if (!codexQuotaEnabled()) return;
      void request('codexQuota.read', { force }, 20000).then(reply => setCodexQuota(reply?.codexQuota ?? null)).catch(() => {});
    };`,
    `    const refreshCodexQuota = (force = false) => {
      if (!codexQuotaEnabled()) return;
      void request('codexQuota.read', { force }, 20000).then(reply => {
        if (reply?.chatgpt) setLabQuota({ chatgpt: reply.chatgpt });
        else setCodexQuota(reply?.codexQuota ?? null);
      }).catch(() => {});
    };
    let labQuota = null;
    let labChatgptExpiry;
    const expireLabChatgpt = () => {
      clearTimeout(labChatgptExpiry);
      if (disposed) return;
      const chatgpt = labQuota?.chatgpt;
      if (!Array.isArray(chatgpt?.accounts)) return;
      const now = Date.now();
      let nextExpiry = Infinity;
      let changed = false;
      const accounts = chatgpt.accounts.map(account => {
        const liveWindow = window => {
          if (!window) return null;
          const deadline = window.expiresAt ?? (window.resetsAt ? window.resetsAt * 1000 : Infinity);
          if (deadline <= now) return null;
          nextExpiry = Math.min(nextExpiry, deadline);
          return window;
        };
        const fiveHour = liveWindow(account.fiveHour);
        const weekly = liveWindow(account.weekly);
        if (fiveHour === (account.fiveHour ?? null) && weekly === (account.weekly ?? null)) return account;
        changed = true;
        return { ...account, source: fiveHour || weekly ? account.source : 'local-only', fiveHour, weekly };
      });
      if (changed) labQuota = { ...labQuota, chatgpt: { ...chatgpt, accounts } };
      if (Number.isFinite(nextExpiry)) labChatgptExpiry = setTimeout(() => { expireLabChatgpt(); emit(); }, Math.min(nextExpiry - now, 2147483647));
    };
    const setLabQuota = next => {
      if (disposed || !globalThis.__agyLabManaged || isRemoteSshWindow()) return;
      const previous = labQuota?.chatgpt;
      const incoming = next.chatgpt;
      const chatgpt = incoming && (!Number.isFinite(previous?.revision) || incoming.revision > previous.revision) ? incoming : previous;
      labQuota = { ...labQuota, ...next, chatgpt };
      expireLabChatgpt();
      emit();
    };
    const currentLabCodexQuota = () => {
      if (!codexQuotaEnabled()) return null;
      const chatgpt = labQuota?.chatgpt;
      if (!chatgpt) return codexQuota;
      const active = chatgpt.accounts.find(item => item.active && item.status === 'connected' && item.sharing);
      return active ? { ...active, bridgeEnabled: chatgpt.bridgeEnabled, bridgeStatus: chatgpt.bridgeStatus, usageUrl: chatgpt.usageUrl } : null;
    };
    globalThis.__agyPowertoolsSetLabQuota = setLabQuota;
    const refreshLabQuota = (force = false) => {
      if (!globalThis.__agyLabManaged || isRemoteSshWindow()) return Promise.resolve(null);
      return request('labQuota.read', { force }, 20000)
        .then(reply => { if (reply) setLabQuota(reply); return reply; })
        .catch(() => null);
    };`,
    'native-ui.js labQuota state',
  );
  src = replaceOnce(
    src,
    '          const groups = serializeQuotaGroups(response?.groups);',
    `          const groups = serializeQuotaGroups(response?.groups);
          if (globalThis.__agyLabManaged && !isRemoteSshWindow() && email && Array.isArray(groups) && groups.length > 0) {
            void request('labQuota.recordGoogle', {
              snapshot: { email: cap.email, planName: cap.plan || cap.subscription?.label || '', groups, syncedAtMs: fetchedAt }
            }, 10000).catch(() => {});
          }`,
    'native-ui.js passive recordGoogle quota',
  );
  return replaceOnce(
    src,
    'codexQuota:()=>codexQuotaEnabled()?codexQuota:null, refreshCodexQuota,',
    "codexQuota:currentLabCodexQuota, refreshCodexQuota, labQuota:()=>globalThis.__agyLabManaged&&!isRemoteSshWindow()?labQuota:null, refreshLabQuota, ensureQuotaOnce, openCodexUsage:()=>{if(globalThis.__agyLabManaged)void request('codexQuota.openUsage',{},5000).catch(()=>{});},",
    'native-ui.js panels labQuota bindings',
  );
}

function patchPanels(src, replaceOnce) {
  src = replaceOnce(
    src,
    `      const codexQuotaLabel=text('显示本机 Codex 额度','Show local Codex quota');
      const codexQuotaDescription=text('在概览中显示本机 Codex 的 5 小时与周剩余额度。','Show remaining 5-hour and weekly quota for local Codex in Overview.');`,
    `      const codexQuotaLabel=globalThis.__agyLabManaged?text('显示 ChatGPT 订阅额度','Show ChatGPT subscription quota'):text('显示本机 Codex 额度','Show local Codex quota');
      const codexQuotaDescription=globalThis.__agyLabManaged?text('在概览中显示当前 ChatGPT 订阅账号的剩余额度或本机统计。','Show active ChatGPT subscription remaining quota or local usage in Overview.'):text('在概览中显示本机 Codex 的 5 小时与周剩余额度。','Show remaining 5-hour and weekly quota for local Codex in Overview.');`,
    'native-panels.js lab ChatGPT quota setting label',
  );
  src = replaceOnce(
    src,
    `      if(!rows.length&&!codexPills.length)return null;
      const badge=rows.length?(open?String(rows.length):(minBucket?\`\${minBucket.pct}%\`:String(rows.length))):undefined;
      const badgeTone=!open&&minBucket&&minBucket.tone!=='ok'?minBucket.tone:undefined;
      const renderPills=buckets=>h('span',{className:'pt-ov-quota-pills'},...buckets.map(b=>{
        const winLbl=b.win==='weekly'?text('周','7d'):'5h';
        const resetTip=fmtReset(b.resetMs);
        return h('span',{key:b.id,className:'pt-ov-qpill','data-tone':b.tone,'data-pt-tip':resetTip?\`\${winLbl} \${b.pct}% (\${resetTip})\`:\`\${winLbl} \${b.pct}%\`,'data-pt-tip-place':'left'},
          h('span',{className:'pt-muted',style:{fontSize:10.5}},winLbl),
          h('span',null,\`\${b.pct}%\`),
          h('span',{className:'pt-ov-qpill-bar',style:{width:\`\${b.pct}%\`}}));
      }));
      const children=rows.map(({group,idx,ordered})=>h('button',{
        key:group.displayName||idx,type:'button',className:'pt-ov-quota-row',
        'data-testid':\`agy-overview-quota-row-\${idx}\`,
        onClick:()=>{env.openManagementTab?.('quota');}
      },
        h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},shortLabel(group)),
        renderPills(ordered)));
      if(codexPills.length)children.push(h('div',{key:'codex',className:'pt-ov-quota-row pt-ov-codex-quota','data-testid':'agy-overview-quota-codex'},
        h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},'Codex'),renderPills(codexPills)));`,
    `      const labChatgptRow=Boolean(globalThis.__agyLabManaged&&codexQuota);
      if(!rows.length&&!codexPills.length&&!labChatgptRow)return null;
      const badge=rows.length?(open?String(rows.length):(minBucket?\`\${minBucket.pct}%\`:String(rows.length))):undefined;
      const badgeTone=!open&&minBucket&&minBucket.tone!=='ok'?minBucket.tone:undefined;
      const fmtTok=v=>{const num=Number(v)||0;return num>=1e6?\`\${(num/1e6).toFixed(num>=1e7?0:1)}M\`:num>=1e3?\`\${(num/1e3).toFixed(num>=1e5?0:1)}K\`:String(Math.round(num));};
      const renderPills=buckets=>h('span',{className:'pt-ov-quota-pills'},...buckets.map(b=>{
        const winLbl=b.win==='weekly'?text('周','7d'):'5h';
        const resetTip=fmtReset(b.resetMs);
        return h('span',{key:b.id,className:'pt-ov-qpill','data-tone':b.tone,'data-pt-tip':resetTip?\`\${winLbl} \${b.pct}% (\${resetTip})\`:\`\${winLbl} \${b.pct}%\`,'data-pt-tip-place':'left'},
          h('span',{className:'pt-muted',style:{fontSize:10.5}},winLbl),
          h('span',null,\`\${b.pct}%\`),
          h('span',{className:'pt-ov-qpill-bar',style:{width:\`\${b.pct}%\`}}));
      }));
      const children=rows.map(({group,idx,ordered})=>h('button',{
        key:group.displayName||idx,type:'button',className:'pt-ov-quota-row',
        'data-testid':\`agy-overview-quota-row-\${idx}\`,
        onClick:()=>{env.openManagementTab?.('quota');}
      },
        h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},shortLabel(group)),
        renderPills(ordered)));
      if(labChatgptRow){
        const w5=codexQuota.localUsage?.window5h||{},w7=codexQuota.localUsage?.window7d||{};
        const t5=(w5.inputTokens||0)+(w5.outputTokens||0),t7=(w7.inputTokens||0)+(w7.outputTokens||0);
        const tipLines=[
          [codexQuota.email||'',codexQuota.planLabel?(\`(\${codexQuota.planLabel})\`):''].filter(Boolean).join(' '),
          codexQuota.source==='wham-oauth'?text('来源：ChatGPT 实时额度','Source: ChatGPT live quota')
            :codexQuota.source==='codex-bridge'?text('来源：本机 Codex（邮箱匹配）','Source: local Codex (matched)')
              :codexQuota.source==='siwc-header'?text('来源：SIWC 响应头','Source: SIWC headers')
                :text('来源：本机统计','Source: local usage'),
          w5.requests>0?text(\`本机 5h：\${fmtTok(t5)} tok（\${w5.requests} 次）\`,\`Local 5h: \${fmtTok(t5)} tok (\${w5.requests})\`):'',
          w7.requests>0?text(\`本机 7d：\${fmtTok(t7)} tok（\${w7.requests} 次）\`,\`Local 7d: \${fmtTok(t7)} tok (\${w7.requests})\`):'',
          codexQuota.codexAccountMismatch?text('本机 Codex 登录了其他账号','Local Codex uses another account'):'',
          text('点击打开额度详情','Click to open Quota tab')
        ].filter(Boolean).join(' · ');
        const renderLabFallback=()=>{
          const pills=[];
          if(codexQuota.limitHitAt){
            pills.push(h('span',{key:'hit',className:'pt-ov-qpill','data-tone':'critical','data-pt-tip':tipLines,'data-pt-tip-place':'left'},text('已限额','Limit')));
          }else if(w5.requests>0||w7.requests>0){
            if(w5.requests>0)pills.push(h('span',{key:'l5',className:'pt-ov-qpill','data-tone':'ok','data-pt-tip':tipLines,'data-pt-tip-place':'left'},h('span',{className:'pt-muted',style:{fontSize:10.5}},'5h'),h('span',null,fmtTok(t5))));
            if(w7.requests>0&&(!w5.requests||t7>t5))pills.push(h('span',{key:'l7',className:'pt-ov-qpill','data-tone':'ok','data-pt-tip':tipLines,'data-pt-tip-place':'left'},h('span',{className:'pt-muted',style:{fontSize:10.5}},text('周','7d')),h('span',null,fmtTok(t7))));
          }else{
            pills.push(h('span',{key:'active',className:'pt-ov-qpill','data-tone':'ok','data-pt-tip':tipLines,'data-pt-tip-place':'left'},text('已连接','Active')));
          }
          return h('span',{className:'pt-ov-quota-pills'},...pills);
        };
        const rowLabel=codexQuota.planLabel?\`ChatGPT · \${codexQuota.planLabel}\`:'ChatGPT';
        children.push(h('button',{key:'codex',type:'button',className:'pt-ov-quota-row pt-ov-codex-quota','data-testid':'agy-overview-quota-codex','data-pt-tip':tipLines,'data-pt-tip-place':'left',onClick:()=>{env.openManagementTab?.('quota');}},
          h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},rowLabel),
          codexPills.length?renderPills(codexPills):renderLabFallback()));
      }else if(codexPills.length)children.push(h('div',{key:'codex',className:'pt-ov-quota-row pt-ov-codex-quota','data-testid':'agy-overview-quota-codex'},
        h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},'Codex'),renderPills(codexPills)));`,
    'native-panels.js OverviewQuota Lab ChatGPT row',
  );

  src = replaceOnce(src, "if(opts.multiAccount||!quotaSnapshots||typeof quotaSnapshots!=='object')return [];",
    "if(opts.multiAccount||(globalThis.__agyLabManaged&&!isRemoteSsh)||!quotaSnapshots||typeof quotaSnapshots!=='object')return [];",
    'keep local offline quota in the Lab account table');
  // Enhance management Quotas() page with saved multi-Google accounts + ChatGPT subscription cards.
  src = replaceOnce(
    src,
    '    function Quotas(){',
    '    function Quotas({dashboard:quotaDashboard=null}={}){',
    'native-panels.js Quotas dashboard prop',
  );
  src = replaceOnce(
    src,
    '          env.capabilities?.()?.email,env.isRemoteSsh?.()];',
    '          env.capabilities?.()?.email,env.isRemoteSsh?.(),env.labQuota?.()];',
    'native-panels.js Quotas tracks Lab quota updates',
  );
  src = replaceOnce(
    src,
    `      return h('div',{className:'pt-stack'},
        section(opts.multiAccount?text('当前账号额度','Current account quota'):text('订阅','Subscription'),h(TP,null,h(UP,{label:currentLabel,'data-testid':'agy-setting-row-current-plan',`,
    `      const labQuota=globalThis.__agyLabManaged&&!isRemoteSsh?env.labQuota?.():null;
      R.useEffect?.(()=>{
        if(globalThis.__agyLabManaged&&!isRemoteSsh){
          env.ensureQuotaOnce?.();
          void env.refreshLabQuota?.(false);
        }
      },[isRemoteSsh]);
      const fmtLabReset=ms=>Number.isFinite(ms)&&ms>0?new Date(ms).toLocaleString(lang,{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}):'';
      const labUsageByGoogleEmail=(()=>{
        const map=new Map();
        const reqs=Array.isArray(quotaDashboard?.requests)?quotaDashboard.requests:[];
        const cutoff=now-7*864e5;
        for(const r of reqs){
          if(!r||!(Number(r.timestampMs)>=cutoff))continue;
          const modelStr=String(r.model||'');
          if(/^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(modelStr))continue;
          const em=String(r.accountEmail||'').trim().toLowerCase();
          if(!em)continue;
          const row=map.get(em)||{requests:0,tokens:0,cost:0};
          row.requests+=1;
          row.tokens+=(Number(r.inputTokens)||0)+(Number(r.cacheReadTokens)||0)+(Number(r.outputTokens)||0);
          row.cost+=Number(r.costUsd)||0;
          map.set(em,row);
        }
        return map;
      })();
      const labGoogleAccounts=Array.isArray(labQuota?.google?.accounts)?labQuota.google.accounts:[];
      const renderLabGoogleAccounts=()=>{
        if(!globalThis.__agyLabManaged||isRemoteSsh||labGoogleAccounts.length<=1)return null;
        const poolSummary=(acctGroups,poolRe)=>{
          const grp=(acctGroups||[]).find(g=>poolRe.test(String(g?.displayName||''))||(g?.buckets||[]).some(b=>poolRe.test(String(b?.bucketId||''))));
          if(!grp)return null;
          const wk=(grp.buckets||[]).find(b=>b.window==='weekly'||/weekly/i.test(b.bucketId||''));
          const h5=(grp.buckets||[]).find(b=>b!==wk);
          return {wk,h5};
        };
        const liveFetchedAt=env.accountFetchedAt?.();
        const renderBucketText=(b,lbl,fromCache)=>{
          if(!b)return null;
          const frac=b.effectiveFraction??b.remainingFraction;
          if(frac==null)return null;
          const pct=\`\${b.isReset?'≈':''}\${Math.round(frac*100)}%\`;
          const resetPassed=fromCache?b.resetPassed:liveFetchedAt>0&&frac<1&&liveFetchedAt<b.resetTimeMs&&Date.now()>=b.resetTimeMs;
          if(!b.isReset&&resetPassed)return h('span',{key:lbl,className:'pt-ov-qpill','data-tone':'muted',
            'data-pt-tip':text(\`上次缓存（\${pct}）的重置时间已过，点刷新同步\`,\`Cached value (\${pct}) is past its reset time; click Refresh to sync\`)},
            h('span',{className:'pt-muted',style:{fontSize:10.5}},lbl),h('span',null,text('待同步','Stale')));
          const tone=frac<0.1?'critical':frac<0.25?'warning':'ok';
          const tip=b.isReset?text('已过上次记录的重置时间，切到此账号后将同步实时值','Recorded reset time passed; live value syncs when active')
            :(b.resetTimeMs?text(\`\${lbl} 剩余 \${pct} · \${fmtLabReset(b.resetTimeMs)} 重置\`,\`\${lbl} \${pct} · resets \${fmtLabReset(b.resetTimeMs)}\`):'');
          return h('span',{key:lbl,className:'pt-ov-qpill','data-tone':tone,'data-pt-tip':tip||undefined},
            h('span',{className:'pt-muted',style:{fontSize:10.5}},lbl),
            h('span',null,pct),
            h('span',{className:'pt-ov-qpill-bar',style:{width:\`\${Math.round(frac*100)}%\`}}));
        };
        const renderPoolCell=(acctGroups,poolRe,fromCache)=>{
          const pair=poolSummary(acctGroups,poolRe);
          if(!pair)return h('span',{className:'pt-muted'},'-');
          const pills=[renderBucketText(pair.wk,text('周','7d'),fromCache),renderBucketText(pair.h5,'5h',fromCache)].filter(Boolean);
          return pills.length?h('span',{className:'pt-ov-quota-pills'},...pills):h('span',{className:'pt-muted'},'-');
        };
        const hasArgon=labGoogleAccounts.some(acct=>{
          const key=String(acct.email||'').trim().toLowerCase();
          const isLive=Boolean(acct.current||(capEmail&&key===capEmail));
          const gs=isLive&&liveGroups.length?liveGroups:(acct.groups||[]);
          return Boolean(poolSummary(gs,/argon/i));
        });
        return card(text(\`已登录 Google 账号 (\${labGoogleAccounts.length})\`,\`Signed-in Google accounts (\${labGoogleAccounts.length})\`),
          h('div',{className:'pt-table-wrap','data-testid':'agy-lab-google-accounts-quota'},
            h('table',{className:'pt-table'},
              h('thead',null,h('tr',null,
                h('th',null,text('账号','Account')),
                h('th',null,'Gemini'),
                h('th',null,'Claude / GPT'),
                hasArgon&&h('th',null,'Argon'),
                h('th',{className:'numeric'},text('近 7 天本机用量','Local 7d usage')))),
              h('tbody',null,...labGoogleAccounts.map(acct=>{
                const key=String(acct.email||'').trim().toLowerCase();
                const isLive=Boolean(acct.current||(capEmail&&key===capEmail));
                const hasLive=Boolean(capEmail&&key===capEmail&&liveGroups.length);
                const acctGroups=hasLive?liveGroups:(acct.groups||[]);
                const usage=labUsageByGoogleEmail.get(key);
                const plan=isLive?(cap.plan||acct.planName):acct.planName;
                const statusTag=acct.refreshError?h('span',{className:'pt-acct-pill','data-tone':'critical','data-pt-tip':acct.refreshError},text('续期失败','Refresh failed'))
                  :acct.refreshing?h('span',{className:'pt-acct-pill'},text('续期中','Refreshing'))
                    :acct.needsRefresh?h('span',{className:'pt-acct-pill','data-tone':'warning'},text('待续期','Needs refresh')):null;
                return h('tr',{key:acct.email,'data-testid':\`agy-lab-google-row-\${key}\`},
                  h('td',null,
                    h('div',{style:{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap'}},
                      h('span',{style:{fontWeight:'var(--agy-fw-medium,500)'}},acct.email),
                      isLive&&h('span',{className:'pt-acct-pill','data-tone':'active'},text('当前','Active')),
                      plan&&h('span',{className:'pt-acct-pill'},plan),
                      statusTag),
                    !hasLive&&acct.syncedAtMs&&h('div',{className:'pt-muted',style:{fontSize:11,marginTop:2}},isLive
                      ?text(\`缓存于 \${fmtLabReset(acct.syncedAtMs)}\`,\`Cached \${fmtLabReset(acct.syncedAtMs)}\`)
                      :text(\`上次同步 \${fmtLabReset(acct.syncedAtMs)}\`,\`Synced \${fmtLabReset(acct.syncedAtMs)}\`)),
                    !isLive&&!acct.syncedAtMs&&h('div',{className:'pt-muted',style:{fontSize:11,marginTop:2}},text('切到此账号后自动同步额度','Quota syncs once active'))),
                  h('td',null,renderPoolCell(acctGroups,/gemini/i,!hasLive)),
                  h('td',null,renderPoolCell(acctGroups,/claude|gpt|\\b3p\\b/i,!hasLive)),
                  hasArgon&&h('td',null,renderPoolCell(acctGroups,/argon/i,!hasLive)),
                  h('td',{className:'numeric'},usage
                    ?h('div',null,
                        h('div',null,\`\${n(usage.tokens)} · \${usage.requests} \${text('次','req')}\`),
                        usage.cost>0&&h('div',{className:'pt-muted',style:{fontSize:11}},money(usage.cost)))
                    :h('span',{className:'pt-muted'},'-')));
              })))));
      };
      const labChatgptData=labQuota?.chatgpt||null;
      const labChatgptAccounts=Array.isArray(labChatgptData?.accounts)
        ?labChatgptData.accounts.filter(a=>a&&a.status==='connected'&&a.sharing)
        :[];
      const renderLabChatgptCards=()=>{
        if(!globalThis.__agyLabManaged||isRemoteSsh||!labChatgptAccounts.length)return null;
        const sorted=[...labChatgptAccounts].sort((a,b)=>Number(b.active)-Number(a.active));
        const bridgeNoteMap={
          not_found:text('未检测到本机 Codex，剩余 % 请见官网用量页','Local Codex not found; view % on ChatGPT Usage'),
          unauthenticated:text('本机 Codex 未登录，剩余 % 请见官网用量页','Local Codex not signed in; view % on ChatGPT Usage'),
          store_blocked:text('微软商店版 Codex 受限，剩余 % 请见官网用量页','Microsoft Store Codex restricted; view % on ChatGPT Usage'),
          proxy_conflict:text('分流代理无法自动读取本机 Codex','Split proxy prevents reading local Codex'),
        };
        const bridgeHint=labChatgptData?.bridgeEnabled?bridgeNoteMap[labChatgptData?.bridgeStatus]:'';
        const quotaCell=(label,win,localWin,isFiveHour,acct)=>{
          const hasPct=Number.isFinite(win?.remainingFraction);
          const frac=hasPct?win.remainingFraction:null;
          const resetMs=win?.resetsAt?win.resetsAt*1000:null;
          const totalTok=(localWin?.inputTokens||0)+(localWin?.outputTokens||0);
          const reqs=localWin?.requests||0;
          const rightVal=hasPct?\`\${(frac*100).toFixed(1)}%\`:(isFiveHour&&acct.limitHitAt?text('已触达限额','Limit hit'):'-');
          const rightStyle=isFiveHour&&acct.limitHitAt&&!hasPct?{color:'var(--error)'}:undefined;
          const fillBg=frac!=null?(frac<0.1?'var(--error)':frac<0.25?'var(--warning)':undefined):(isFiveHour&&acct.limitHitAt?'var(--error)':undefined);
          const fillW=frac!=null?Math.max(0,Math.min(1,frac))*100:0;
          const rightFoot=resetMs?fmtLabReset(resetMs)
            :(isFiveHour&&acct.codexAccountMismatch?text('本机 Codex 为其他账号','Local Codex: other account')
              :text(isFiveHour?'本机近 5 小时':'本机近 7 天',isFiveHour?'Local 5h':'Local 7d'));
          return h('div',{key:label,className:'pt-quota'},
            h('div',{className:'pt-row'},
              h('span',null,t(label)),
              h('span',{className:'font-medium tabular-nums',style:rightStyle},rightVal)),
            h('div',{className:'pt-bar'},h('div',{className:'pt-fill',style:{width:\`\${fillW}%\`,background:fillBg}})),
            h('div',{className:'pt-row'},
              h('span',{className:'pt-estimate'},
                h('span',{className:'inline-flex items-center gap-1'},icon('token',14),reqs>0?n(totalTok):'-'),
                reqs>0&&h('span',null,\`\${reqs} \${text('次','req')}\`)),
              h('span',{className:'pt-muted'},rightFoot)));
        };
        return h('div',{className:'pt-stack','data-testid':'agy-lab-chatgpt-quota-section'},
          h('div',{className:'pt-row',style:{minHeight:28,padding:'0 2px'}},
            h('h2',{className:'pt-section-title'},text('ChatGPT 订阅','ChatGPT Subscription')),
            h('div',{className:'pt-toolbar',style:{gap:8}},
              bridgeHint&&h('span',{className:'pt-muted',style:{fontSize:11.5}},bridgeHint),
              h(Uy,{variant:'ghost',size:'sm',type:'button','data-testid':'agy-lab-chatgpt-open-usage',onClick:()=>{env.openCodexUsage?.();}},
                h('span',null,text('官网用量','Usage')),icon('open_in_new',13)))),
          ...sorted.map(acct=>{
            const srcBadge=acct.source==='wham-oauth'?text('实时额度','Live quota')
              :acct.source==='codex-bridge'?text('本机 Codex','Local Codex')
                :acct.source==='siwc-header'?'SIWC'
                  :text('本机统计','Local');
            const titleNode=h('div',{style:{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}},
              h('h2',null,acct.email||text('ChatGPT 账号','ChatGPT Account')),
              acct.active&&h('span',{className:'pt-acct-pill','data-tone':'active'},text('当前','Active')),
              acct.planLabel&&h('span',{className:'pt-acct-pill'},acct.planLabel));
            const rightNode=h('span',{className:'pt-muted',style:{fontSize:11.5}},srcBadge);
            return card(titleNode,h('div',{className:'pt-grid2'},
              quotaCell('周限额',acct.weekly,acct.localUsage?.window7d,false,acct),
              quotaCell('5 小时限额',acct.fiveHour,acct.localUsage?.window5h,true,acct)),rightNode);
          }));
      };
      const labSectionTitle=globalThis.__agyLabManaged&&!isRemoteSsh&&labGoogleAccounts.length>1
        ?text('当前 Google 账号','Current Google account')
        :(opts.multiAccount?text('当前账号额度','Current account quota'):text('订阅','Subscription'));
      const labPlanLabel=globalThis.__agyLabManaged&&!isRemoteSsh&&!opts.multiAccount&&labGoogleAccounts.length>1&&cap.email
        ?h('span',{style:{fontWeight:'var(--agy-fw-medium,500)'}},shownAccountEmail(cap.email,privacyMode))
        :currentLabel;
      return h('div',{className:'pt-stack'},
        section(labSectionTitle,h(TP,null,h(UP,{label:labPlanLabel,'data-testid':'agy-setting-row-current-plan',`,
    'native-panels.js Quotas Lab Google & ChatGPT cards setup',
  );
  src = replaceOnce(
    src,
    '        H&&opts.multiAccount&&sshReadOnly&&h(\'div\',{className:\'pt-acct-warn-box\',role:\'status\',\'data-testid\':\'agy-accounts-ssh-notice\'},',
    '        renderLabGoogleAccounts(),\n        renderLabChatgptCards(),\n        H&&opts.multiAccount&&sshReadOnly&&h(\'div\',{className:\'pt-acct-warn-box\',role:\'status\',\'data-testid\':\'agy-accounts-ssh-notice\'},',
    'native-panels.js Quotas render Lab Google & ChatGPT cards',
  );
  // Wire Page and QuickPopover to pass dashboard into Quotas, fetch dashboard on quota tab, and refresh labQuota on manual refresh.
  src = replaceOnce(
    src,
    "      const tracksDashboard=enabled&&viewMode==='main'&&['overview','requests','errors','pricing'].includes(tab);",
    `      const needsDashboard=['overview','requests','errors','pricing'].includes(tab)||(globalThis.__agyLabManaged&&tab==='quota');
      const tracksDashboard=enabled&&viewMode==='main'&&needsDashboard;`,
    'native-panels.js Page tracks dashboard updates on quota tab',
  );
  src = replaceOnce(
    src,
    '        try{await env.loadDashboard(force,{manualQuota:force});setError(\'\');}',
    '        try{await Promise.all([env.loadDashboard(force,{manualQuota:force}),globalThis.__agyLabManaged?Promise.resolve(env.refreshLabQuota?.(force)).catch(()=>{}):Promise.resolve()]);setError(\'\');}',
    'native-panels.js Page load refreshes labQuota',
  );
  src = replaceOnce(
    src,
    `        const needsDashboard=tab==='overview'||tab==='requests'||tab==='errors'||tab==='pricing';
        if(!enabled||!needsDashboard||viewMode==='subagents')return;`,
    '        if(!enabled||!needsDashboard||viewMode===\'subagents\')return;',
    'native-panels.js Page needsDashboard on quota tab',
  );
  src = replaceOnce(
    src,
    '              :tab===\'quota\'?h(Quotas)\n              :tab===\'pricing\'?h(Pricing,{dashboard})',
    '              :tab===\'quota\'?h(Quotas,{dashboard})\n              :tab===\'pricing\'?h(Pricing,{dashboard})',
    'native-panels.js Page passes dashboard to Quotas',
  );
  src = replaceOnce(
    src,
    '            Promise.resolve(env.loadProxyStatus?.()).catch(()=>{})\n          ]);',
    '            Promise.resolve(env.loadProxyStatus?.()).catch(()=>{}),\n            globalThis.__agyLabManaged?Promise.resolve(env.refreshLabQuota?.(true)).catch(()=>{}):Promise.resolve()\n          ]);',
    'native-panels.js QuickPopover refresh labQuota',
  );
  return replaceOnce(
    src,
    '          :tab===\'quota\'?h(Quotas)\n          :tab===\'pricing\'?h(Pricing,{dashboard})',
    '          :tab===\'quota\'?h(Quotas,{dashboard})\n          :tab===\'pricing\'?h(Pricing,{dashboard})',
    'native-panels.js QuickPopover passes dashboard to Quotas',
  );
}

export async function adaptChatgptQuota(libDir, { patchFile, replaceOnce }) {
  for (const [name, patch] of [
    ['settings.mjs', patchSettings],
    ['quota.mjs', patchQuotaTracker],
    ['native-client.js', patchClient],
    ['native-host.mjs', patchHost],
    ['native-ui.js', patchUi],
    ['native-panels.js', patchPanels],
  ]) {
    await patchFile(path.join(libDir, name), source => patch(source, replaceOnce));
  }
}
