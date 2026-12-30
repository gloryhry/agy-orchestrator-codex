'use strict';
const path = require('node:path');
const { credentialStorage } = require('./credential-storage.cjs');
const { createGoogleAccountStore } = require('./google-account-store.cjs');
const { EventEmitter } = require('node:events');
const { credentialOf, readLogin, labSlot } = require('./google-credential-slot.cjs');
const restarter = require('./ls-restart.cjs');
const {
  REFRESH_MARGIN, needsRefresh, needsSavedRenewal, matchesRenewal, pausedRenewal,
  backgroundPriority, markRenewed, refreshStoredAccount, renewalFailure, renewalSource,
} = require('./google-renewal.cjs');
const { createRenewalQueue, LIMIT } = require('./google-renewal-queue.cjs');
const { createRenewalLogger } = require('./google-renewal-log.cjs');
const { ACCESS_REJECTED, CLIENT_MISMATCH, verifyRenewedGoogleProfile } = require('./google-backup.cjs');

function withoutWriterId(slot, value) {
  const profile = JSON.parse(slot.payloadOf(value));
  if (!Object.hasOwn(profile, 'writer_id')) return value;
  // A stopped language server's writer marker does not belong to the next process.
  delete profile.writer_id;
  return slot.valueFromPayload(JSON.stringify(profile));
}
const sameEmail = (left, right) => left?.toLowerCase() === right?.toLowerCase();
function createGoogleAccounts({ storageFile, encryption, slot, restartWith, refresh, logFailure,
  verifyAccess = verifyRenewedGoogleProfile, verifyBeforeSwitch = false, isAccountLeased = () => null }) {
  let mutating = false;
  let queue = Promise.resolve();
  let resumeAfterMutation = false;
  const runQueue = createRenewalQueue((attempted, capacity) =>
    serialize(() => startBackgroundBatch(attempted, capacity)));
  const { readStore, writeStore, hasAccounts } = createGoogleAccountStore(
    storageFile, encryption, value => credentialOf(slot, value).email);
  const renewals = new Map();
  const renewalFailures = new Map();
  const renewalEvents = new EventEmitter();
  function serialize(action) {
    const task = queue.then(action);
    queue = task.then(() => undefined, () => undefined);
    return task;
  }
  function saveCredential(data, value, imported = false) {
    const { email, refreshToken } = credentialOf(slot, value);
    const matching = data.accounts.filter(row => credentialOf(slot, row.value).refreshToken === refreshToken);
    const saved = data.accounts.find(row => row.email === email)
      ?? data.accounts.find(row => row.email.toLowerCase() === email.toLowerCase()) ?? matching[0];
    const duplicates = new Set(matching.filter(row => row !== saved));
    const supersedesPending = saved?.pendingRefreshToken && credentialOf(slot, saved.value).refreshToken !== refreshToken;
    const changed = !saved || saved.value !== value || saved.email !== email;
    if (changed || duplicates.size || supersedesPending || imported) {
      if (saved) {
        // Reading an imported account back from the active slot is not a new login.
        if (imported || !ownsToken(saved, refreshToken)) {
          saved.renewalSource = imported ? 'oauth' : 'native';
          delete saved.imported;
        }
        Object.assign(saved, { email, value });
        if (changed || imported) {
          delete saved.nativeVerifiedAt;
          delete saved.reauthRequired;
          delete saved.renewAfter;
          renewalFailures.delete(email.toLowerCase());
        }
        if (supersedesPending) delete saved.pendingRefreshToken;
      } else data.accounts.push({ email, value, renewalSource: imported ? 'oauth' : 'native' });
      if (duplicates.size) data.accounts = data.accounts.filter(row => !duplicates.has(row));
      writeStore(data);
    }
  }
  async function sync(options) {
    const data = readStore();
    const login = await readLogin(slot, options);
    if (!login) return { data };
    if (login.identityMissing) return { data, identityMissing: true };
    const { value, email: current, hasAccess } = login;
    if (!hasAccess) {
      // A refresh-only value identifies the selected account only if this exact login was verified.
      const now = Date.now();
      const selected = data.accounts.some(row => row.value === value &&
        Number.isFinite(row.nativeVerifiedAt) && row.nativeVerifiedAt <= now && !row.pendingRefreshToken);
      return selected ? { data, current, slotEmail: current } : { data, slotEmail: current };
    }
    saveCredential(data, value);
    return { data, current, slotEmail: current };
  }
  async function listNow() {
    if (slot.isAvailable && !await slot.isAvailable()) return { supported: false, accounts: [] };
    const { data, current, identityMissing } = await sync({ allowMissingIdentity: true });
    return { supported: true, ...(identityMissing && { identityMissing }), accounts: data.accounts.map(row => {
      const credential = credentialOf(slot, row.value);
      const leased = isAccountLeased(row.email);
      const leasedField = leased ? { leasedBy: { cloneId: leased.cloneId, label: leased.label } } : {};
      if (sameEmail(row.email, current)) return { email: row.email, current: true, ...leasedField };
      const refreshing = matchesRenewal(row, renewals.get(row.email.toLowerCase()));
      const failure = failureFor(row);
      return { email: row.email, current: false, ...leasedField,
        ...((failure?.rejected || needsSavedRenewal(row, credential, REFRESH_MARGIN)) && { needsRefresh: true }),
        ...(refreshing && { refreshing: true }),
        ...(!refreshing && failure?.message && { refreshError: failure.message }),
      };
    }) };
  }
  function assertNotLeased(email, allowedCloneId = null) {
    const leased = isAccountLeased(email);
    if (leased && leased.cloneId !== allowedCloneId) {
      throw new Error(`该 Google 账号正被「${leased.label || leased.cloneId}」使用，请先在该窗口停止或切换账号。`);
    }
  }
  function list() {
    return serialize(listNow);
  }
  async function requireAvailableSlot() {
    if (slot.isAvailable && !await slot.isAvailable()) {
      throw new Error('系统密钥环（Secret Service）或 Python 的 libsecret 绑定不可用，暂不支持切换 Google 账号。');
    }
  }
  async function withMutation(action) {
    if (mutating) throw new Error('正在切换 Google 账号。');
    mutating = true;
    try {
      return await action();
    } finally {
      mutating = false;
      if (resumeAfterMutation) {
        resumeAfterMutation = false;
        void renewSavedAccounts().catch(() => console.warn('[agy-lab] 无法恢复 Google 账号续期。'));
      }
    }
  }
  function mutation(action) {
    return withMutation(() => serialize(async () => {
      await requireAvailableSlot();
      return action();
    }));
  }
  async function refreshCredential(job, credential, previous) {
    if (typeof refresh !== 'function') throw new Error('此平台暂不支持续期 Google 账号。');
    const result = await refresh(job.refreshToken, {
      renewalSource: job.preferNative ? 'native' : renewalSource(job),
      onRoute: route => { job.route = route; },
      canUseNative: () => updateRenewal(job, (_data, row) => !job.rotatedToken && matchesRenewal(row, job)),
      savedProfile: credential.profile, onRotation: token => saveRotation(job, token),
      pendingVerification: previous?.pendingVerification,
      onPendingVerification: candidate => { job.pendingVerification = candidate; },
    });
    const verifiedNativeSession = result.kind === 'verified-native-session';
    const value = slot.valueFromPayload(JSON.stringify(verifiedNativeSession ? result.profile : result));
    const next = credentialOf(slot, value);
    if (!sameEmail(next.email, credential.email)) {
      const message = 'Google 返回的账号与已保存的账号不一致，未切换。';
      throw Object.assign(new Error(message), {
        renewalHint: message, renewalStage: 'identity', renewalReason: 'identity_mismatch',
      });
    }
    if (!verifiedNativeSession && needsRefresh(next, 0)) throw new Error('Google 未返回可用的访问令牌，请重新登录。');
    return { value, verifiedNativeSession, next };
  }
  function failureFor(row) {
    const key = row.email.toLowerCase();
    const failure = renewalFailures.get(key);
    if (matchesRenewal(row, failure)) return failure;
    if (failure) renewalFailures.delete(key);
    return pausedRenewal(row);
  }
  function onRenewalChange(listener) {
    renewalEvents.on('change', listener);
    return () => renewalEvents.off('change', listener);
  }
  function findTarget(data, email) {
    const target = data.accounts.find(row => sameEmail(row.email, email));
    if (!target) throw new Error('该 Google 账号已移除。');
    return target;
  }
  function isCurrentRenewal(job) {
    return !job.removed && renewals.get(job.email.toLowerCase()) === job;
  }
  function updateRenewal(job, update, { checkpoint = false } = {}) {
    return serialize(async () => {
      if (!isCurrentRenewal(job)) return undefined;
      // Rotation only checkpoints the already saved authorization, never the live login.
      if (!checkpoint) {
        const login = await readLogin(slot, { allowMissingIdentity: true });
        if (login?.identityMissing) return undefined;
        if ((job.background || login?.hasAccess) && sameEmail(job.email, login?.email)) return undefined;
      }
      const data = readStore();
      const row = data.accounts.find(account => sameEmail(account.email, job.email));
      if (row) return update(data, row);
      return undefined;
    }).catch(cause => {
      const message = '无法读写本机 Google 账号，请检查密钥存储和目录权限。';
      throw Object.assign(new Error(message, { cause }), {
        renewalStage: 'storage', renewalReason: 'storage_failed', renewalHint: message,
      });
    });
  }
  function checkpointRotation(data, row, previous, token, route) {
    if ((row.pendingRefreshToken || credentialOf(slot, row.value).refreshToken) !== previous) return false;
    row.pendingRefreshToken = token;
    if (route === 'native' && renewalSource(row) !== 'oauth') row.renewalSource = 'native';
    delete row.nativeVerifiedAt;
    delete row.reauthRequired;
    delete row.renewAfter;
    writeStore(data);
    return true;
  }
  function saveRotation(job, token) {
    job.rotatedToken = token;
    return updateRenewal(job, (data, row) => {
      const matching = matchesRenewal(row, job);
      // A reimport can replace the access token while still relying on the token Google just rotated.
      if (checkpointRotation(data, row, job.refreshToken, token, job.route) && matching) {
        job.renewalSource = row.renewalSource;
        job.pendingRefreshToken = token;
        delete job.nativeVerifiedAt;
      }
    }, { checkpoint: true });
  }
  async function runRenewal(job, credential, previous) {
    const { value, verifiedNativeSession, next } = await refreshCredential(job, credential, previous);
    return updateRenewal(job, (data, row) => {
      if (!matchesRenewal(row, job)) return undefined;
      row.value = value;
      row.email = next.email;
      if (job.route === 'native' && renewalSource(row) !== 'oauth') row.renewalSource = 'native';
      markRenewed(row, next, verifiedNativeSession);
      writeStore(data);
      renewalFailures.delete(job.email.toLowerCase());
      return value;
    });
  }
  function pauseAuthorization(job, error) {
    return serialize(() => {
      if (!isCurrentRenewal(job)) return;
      const data = readStore();
      const row = data.accounts.find(item => sameEmail(item.email, job.email));
      if (!matchesRenewal(row, job)) return;
      row.reauthRequired = error.renewalReason === 'missing_scope' ? 'missing_scope' : 'reauth';
      writeStore(data);
    });
  }
  function startRenewal(row, credential, { background = false, rejected = false, preferNative = false } = {}) {
    const key = row.email.toLowerCase();
    const job = { ...row, background, refreshToken: row.pendingRefreshToken || credential.refreshToken };
    renewals.set(key, job);
    const previous = failureFor(row);
    job.preferNative = !renewalSource(row) && (preferNative || previous?.route === 'native');
    job.rejected = rejected || previous?.rejected === true;
    let retryAt;
    job.result = runRenewal(job, credential, previous).catch(async error => {
      if (isCurrentRenewal(job)) {
        const failure = renewalFailure(job, error, previous);
        if (failure.message || failure.attempts) {
          renewalFailures.set(key, failure);
          retryAt = failure.retryAt;
        } else renewalFailures.delete(key);
        logFailure?.({ email: job.email, error, background, retryAt, route: job.route });
        if (retryAt === Infinity) await pauseAuthorization(job, error);
      }
      throw error;
    }).finally(() => {
      if (renewals.get(key) !== job) return;
      renewals.delete(key);
      renewalEvents.emit('change', retryAt);
    });
    renewalEvents.emit('change');
    return job;
  }
  async function switchAccount(value, verifiedAccessExpiresAt) {
    await restartWith(async () => {
      // The outgoing account may renew its credentials while Google handles this request.
      await sync();
      if (verifiedAccessExpiresAt !== undefined && verifiedAccessExpiresAt <= Date.now()) {
        throw new Error('已保存的 Google 登录已过期，请重试续期。');
      }
      await slot.write(withoutWriterId(slot, value));
    });
    return listNow();
  }
  function unchangedAccess(job) {
    const row = readStore().accounts.find(account => sameEmail(account.email, job.email));
    if (!matchesRenewal(row, job) || row.pendingRefreshToken || job.rotatedToken) return undefined;
    const credential = credentialOf(slot, row.value);
    if (credential.hasAccess && Date.parse(credential.expiry) > Date.now()) return credential;
    return undefined;
  }
  async function switchAfterTemporaryFailure(job, error) {
    if (job.rejected || error.retryableRenewal !== true) throw error;
    const candidate = await serialize(() => unchangedAccess(job));
    if (!candidate) throw error;
    const verified = await verifyAccess(candidate.profile, job.email, { signal: AbortSignal.timeout(5000) });
    const expiresAt = Math.min(Date.parse(candidate.expiry), Date.parse(verified.token.expiry));
    return serialize(async () => {
      // The user may have signed in to this account in the main window during the renewal.
      const { current } = await sync();
      if (sameEmail(current, job.email)) return listNow();
      if (!unchangedAccess(job) || !(expiresAt > Date.now())) throw error;
      return switchAccount(job.value, expiresAt);
    });
  }
  function waitForCapacity() {
    // The caller holds the mutation lock. No new background work can start while it waits.
    if (renewals.size < LIMIT) return undefined;
    return Promise.race([...renewals.values()].map(job => job.result.then(() => {}, () => {})));
  }
  async function prepareSwitch(email, renewed, previous, { forceRenewValue, verifiedValue, verifiedExpiresAt, preferNative }, { forClone = false, allowedCloneId = null } = {}) {
    assertNotLeased(email, allowedCloneId);
    const { data, current } = await sync();
    const target = findTarget(data, email);
    if (sameEmail(current, email)) {
      if (forClone) throw new Error('该 Google 账号正由主体使用，请先在主体切换其他账号。');
      return { result: await listNow() };
    }
    const credential = credentialOf(slot, target.value);
    const active = renewals.get(target.email.toLowerCase());
    const token = target.pendingRefreshToken || credential.refreshToken;
    if (matchesRenewal(target, active)) return { job: active };
    if (active && (token === active.refreshToken || token === active.rotatedToken)) return { previous: active };

    // Removing and reimporting the same authorization still cannot consume a refresh token twice.
    if (previous?.removed && previous.rotatedToken && token === previous.refreshToken) {
      target.pendingRefreshToken = previous.rotatedToken;
      delete target.nativeVerifiedAt;
      writeStore(data);
    }
    const forceRenew = (target.value === forceRenewValue || failureFor(target)?.rejected) && target.value !== renewed;
    const needsRenewal = needsSavedRenewal(target, credential, REFRESH_MARGIN);
    if (forceRenew || (needsRenewal && (target.pendingRefreshToken || target.value !== renewed))) {
      const available = waitForCapacity();
      if (available) return { available };
      return { job: startRenewal(target, credential, { rejected: forceRenew, preferNative }) };
    }
    const verified = target.value === verifiedValue;
    if (verifyBeforeSwitch && target.value !== renewed && !verified && !Number.isFinite(target.nativeVerifiedAt)) {
      return { verify: { email: target.email, value: target.value, credential, source: renewalSource(target) } };
    }
    const expiresAt = verified ? verifiedExpiresAt : undefined;
    if (forClone) {
      if (expiresAt !== undefined && expiresAt <= Date.now()) {
        throw new Error('已保存的 Google 登录已过期，请重试续期。');
      }
      return { result: { email: target.email, value: withoutWriterId(slot, target.value) } };
    }
    return { result: await switchAccount(target.value, expiresAt) };
  }
  async function verifySwitchCandidate({ email, value, credential, source }) {
    try {
      const verified = await verifyAccess(credential.profile, email, { signal: AbortSignal.timeout(5000) });
      const verifiedExpiry = Date.parse(verified.token.expiry);
      const savedExpiry = Date.parse(credential.expiry);
      const expiresAt = Number.isFinite(savedExpiry) ? Math.min(savedExpiry, verifiedExpiry) : verifiedExpiry;
      if (expiresAt > Date.now() + REFRESH_MARGIN) return { verifiedValue: value, verifiedExpiresAt: expiresAt };
    } catch (error) {
      if (typeof refresh !== 'function') throw error;
      if (error.code === CLIENT_MISMATCH && source !== 'oauth') return { forceRenewValue: value, preferNative: true };
      if (error.code !== ACCESS_REJECTED) throw error;
    }
    return { forceRenewValue: value };
  }
  async function switchTo(email) {
    return withMutation(async () => {
      assertNotLeased(email);
      await serialize(requireAvailableSlot);
      let renewed;
      let previous;
      let verification = {};
      while (true) {
        const plan = await serialize(() => prepareSwitch(email, renewed, previous, verification));
        if (plan.result) return plan.result;
        if (plan.available) {
          await plan.available;
        } else if (plan.verify) {
          verification = await verifySwitchCandidate(plan.verify);
        } else if (plan.previous) {
          previous = plan.previous;
          try { await previous.result; } catch { /* Recheck the replacement before using it. */ }
        } else {
          try { renewed = await plan.job.result; }
          catch (error) { return switchAfterTemporaryFailure(plan.job, error); }
        }
      }
    });
  }
  async function checkoutForClone(email, { allowedCloneId = null } = {}) {
    return withMutation(async () => {
      assertNotLeased(email, allowedCloneId);
      await serialize(requireAvailableSlot);
      let renewed;
      let previous;
      let verification = {};
      while (true) {
        const plan = await serialize(() => prepareSwitch(
          email, renewed, previous, verification, { forClone: true, allowedCloneId },
        ));
        if (plan.result) return plan.result;
        if (plan.available) {
          await plan.available;
        } else if (plan.verify) {
          verification = await verifySwitchCandidate(plan.verify);
        } else if (plan.previous) {
          previous = plan.previous;
          try { await previous.result; } catch { /* Recheck the replacement before using it. */ }
        } else {
          try {
            renewed = await plan.job.result;
          } catch (error) {
            const candidate = await serialize(() => unchangedAccess(plan.job));
            if (!candidate) throw error;
            const verified = await verifyAccess(candidate.profile, plan.job.email, { signal: AbortSignal.timeout(5000) });
            const expiresAt = Math.min(Date.parse(candidate.expiry), Date.parse(verified.token.expiry));
            if (!(expiresAt > Date.now())) throw error;
            return { email: plan.job.email, value: withoutWriterId(slot, plan.job.value) };
          }
        }
      }
    });
  }
  async function ingestCloneCredential(email, value, { reauthRequired = false } = {}) {
    return serialize(() => {
      const data = readStore();
      const row = data.accounts.find(item => sameEmail(item.email, email));
      if (!row) throw new Error('该 Google 账号已不在账号池中。');
      if (reauthRequired) {
        row.reauthRequired = 'reauth';
        writeStore(data);
        renewalEvents.emit('change');
        return { updated: true, reauthRequired: true };
      }
      const clean = withoutWriterId(slot, value);
      const cred = credentialOf(slot, clean);
      if (!sameEmail(cred.email, email)) throw new Error('分身回传的账号与已保存的账号不一致。');
      if (!cred.hasAccess) throw new Error('分身回传的登录缺少访问令牌。');
      saveCredential(data, clean);
      renewalEvents.emit('change');
      return { updated: true, email: cred.email };
    });
  }
  async function startBackgroundBatch(attempted, capacity) {
    if (mutating) {
      resumeAfterMutation = true;
      return [];
    }
    if (!hasAccounts()) return [];
    const due = [];
    for (const row of readStore().accounts) {
      if (isAccountLeased(row.email)) continue;
      const key = row.email.toLowerCase();
      const failure = failureFor(row);
      if (renewals.has(key) || failure?.retryAt > Date.now()) continue;
      if (!failure && attempted.has(key)) continue;
      const credential = credentialOf(slot, row.value);
      const priority = backgroundPriority(row, credential, failure);
      if (priority !== undefined) due.push({ row, credential, priority });
    }
    if (!due.length || (slot.isAvailable && !await slot.isAvailable())) return [];
    const login = await readLogin(slot, { allowMissingIdentity: true });
    if (login?.identityMissing) return [];
    // A legacy alias may still reference the live session before list() reconciles it.
    const liveToken = login && credentialOf(slot, login.value).refreshToken;
    return due.filter(({ row, credential }) => !sameEmail(login?.email, row.email) &&
      (row.pendingRefreshToken || credential.refreshToken) !== liveToken)
      .sort((a, b) => a.priority - b.priority)
      .slice(0, capacity)
      .map(({ row, credential }) => startRenewal(row, credential, { background: true }));
  }
  function renewSavedAccounts() {
    return typeof refresh === 'function' ? runQueue() : Promise.resolve();
  }
  async function prepareAdd() {
    return mutation(async () => {
      const { slotEmail } = await sync();
      if (slotEmail !== undefined) {
        await restartWith(async () => {
          // Keep credentials the language server renewed just before it stopped.
          await sync();
          await slot.remove();
        });
      }
      return listNow();
    });
  }
  function ownsToken(row, token) {
    return row.pendingRefreshToken === token || credentialOf(slot, row.value).refreshToken === token;
  }
  async function restoreVerified(profile) {
    const value = slot.valueFromPayload(JSON.stringify(profile));
    const { email, refreshToken, hasAccess } = credentialOf(slot, value);
    if (!hasAccess) throw new Error('该账号缺少访问令牌，请重新登录。');
    const { data, current } = await sync();
    // Existing incomplete aliases can be repaired, but a pending rotation always has an owner.
    if (data.accounts.some(row => {
      if (sameEmail(row.email, email)) return false;
      const saved = credentialOf(slot, row.value);
      return row.pendingRefreshToken === refreshToken || (saved.hasAccess && saved.refreshToken === refreshToken);
    })) throw new Error('备份中的刷新令牌属于另一个已保存的账号。');
    if (sameEmail(current, email)) return { email: current, current: true };
    saveCredential(data, value, true);
    return { email, current: false };
  }
  function restore(profile) {
    return mutation(() => restoreVerified(profile));
  }
  async function importBackup(text, index, options = {}) {
    const { fields, recordsOf } = require('./google-import.cjs');
    const { verifyBackup } = require('./google-backup.cjs');
    const { email, refreshToken } = fields(recordsOf(text)[index]);
    return withMutation(async () => {
      options.signal?.throwIfAborted();
      const { data, current } = await serialize(async () => {
        await requireAvailableSlot();
        return sync();
      });
      const owner = data.accounts.find(row => ownsToken(row, refreshToken));
      if (owner && email && !sameEmail(owner.email, email)) {
        throw new Error('备份中的刷新令牌属于另一个已保存的账号。');
      }
      if (owner && sameEmail(owner.email, current)) return { email: current, current: true };
      // An earlier background operation must finish outside the store queue.
      const active = [...renewals.values()].find(job =>
        job.refreshToken === refreshToken || job.rotatedToken === refreshToken);
      if (active) {
        if (active.removed || !owner || !sameEmail(active.email, owner.email) || !await active.result) {
          throw new Error('该账号的续期状态已变化，请重新导入。');
        }
        return { email: owner.email, current: false };
      }
      if (owner?.pendingRefreshToken && owner.pendingRefreshToken !== refreshToken) {
        throw new Error('这份备份的刷新令牌已更新，请切换到已保存的账号重试。');
      }
      const onRotation = owner && (token => serialize(() => {
        const latest = readStore();
        checkpointRotation(latest, findTarget(latest, owner.email), refreshToken, token);
      }));
      await waitForCapacity();
      options.signal?.throwIfAborted();
      const profile = await verifyBackup(text, index, { ...options, onRotation });
      options.signal?.throwIfAborted();
      return serialize(() => restoreVerified(profile));
    });
  }
  async function remove(email) {
    return mutation(async () => {
      assertNotLeased(email);
      const { data, slotEmail } = await sync();
      if (!data.accounts.some(row => sameEmail(row.email, email))) throw new Error('该 Google 账号已移除。');
      if (sameEmail(slotEmail, email)) await restartWith(async () => {
        const login = await readLogin(slot);
        if (login && !sameEmail(login.email, email)) throw new Error('当前 Google 账号已变化，请确认后再移除。');
        await slot.remove();
      });
      data.accounts = data.accounts.filter(row => !sameEmail(row.email, email));
      writeStore(data);
      const key = email.toLowerCase();
      const job = renewals.get(key);
      if (job) job.removed = true;
      renewalFailures.delete(key);
      return listNow();
    });
  }
  return { list, switchTo, prepareAdd, restore, importBackup, remove, renewSavedAccounts, onRenewalChange, checkoutForClone, ingestCloneCredential };
}

let singleton;
let leaseChecker = () => null;
function defaults() {
  if (!singleton) {
    const slot = labSlot();
    if (!slot) {
      const unsupported = async () => { throw new Error('此平台暂不支持切换 Google 账号。'); };
      singleton = { list: async () => ({ supported: false, accounts: [] }),
        switchTo: unsupported, prepareAdd: unsupported, restore: unsupported, importBackup: unsupported, remove: unsupported,
        checkoutForClone: unsupported, ingestCloneCredential: unsupported,
        renewSavedAccounts: async () => {}, onRenewalChange: () => () => {} };
    } else {
      const { app, safeStorage } = require('electron');
      singleton = createGoogleAccounts({ storageFile: path.join(app.getPath('userData'), 'google-accounts.json'), slot,
        encryption: credentialStorage(safeStorage), restartWith: restarter.restartWith,
        logFailure: createRenewalLogger(app.getPath('userData')), refresh: refreshStoredAccount, verifyBeforeSwitch: true, isAccountLeased: email => leaseChecker(email) });
    }
  }
  return singleton;
}
module.exports = { createGoogleAccounts,
  setLeaseChecker: fn => { leaseChecker = typeof fn === 'function' ? fn : () => null; },
  onRenewalChange: listener => defaults().onRenewalChange(listener),
  ...Object.fromEntries(['list', 'switchTo', 'prepareAdd', 'restore', 'importBackup', 'remove', 'renewSavedAccounts', 'checkoutForClone', 'ingestCloneCredential'].map(key => [key, (...args) => {
    if (process.platform === 'win32' && require('./wsl.cjs').isActive()) {
      if (key === 'list') return Promise.resolve({ supported: false, accounts: [] });
      if (key === 'renewSavedAccounts') return Promise.resolve();
      return Promise.reject(new Error('WSL 工作区暂不支持切换 Google 账号。'));
    }
    return defaults()[key](...args);
  }])) };
