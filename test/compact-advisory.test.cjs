'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  CONTEXT_THRESHOLD_TOKENS, QUOTA_LOW_FRACTION, GOOGLE_SNAPSHOT_MAX_AGE_MS,
  CONVERSATION_TTL_MS, SWITCH_GUARD_TTL_MS, googlePoolForModel, createCompactAdvisory,
} = require('../lab/compact-advisory.cjs');

const START = 1_760_000_000_000;

function makeClock(start = START) {
  let value = start;
  return {
    now: () => value,
    advance(ms) { value += ms; },
  };
}

function chatgptQuota(clock, {
  accountId = 'acc-1', fiveHour = 0.15, weekly = 0.8,
  limitHitAt = null, limitRetryAt = null, source = 'wham-oauth',
} = {}) {
  return {
    accounts: [{
      accountId, active: true, status: 'connected', sharing: true, source,
      email: 'secret-chatgpt@example.com',
      fiveHour: source === 'local-only' || fiveHour == null ? null
        : { remainingFraction: fiveHour, resetsAt: Math.floor((clock.now() + 3_600_000) / 1000) },
      weekly: source === 'local-only' || weekly == null ? null
        : { remainingFraction: weekly, resetsAt: Math.floor((clock.now() + 86_400_000) / 1000) },
      limitHitAt, limitRetryAt,
    }],
  };
}

function googleQuota(clock, {
  email = 'g-secret@example.com', syncedAtMs = clock.now(), groups = [],
} = {}) {
  return {
    supported: true,
    accounts: [{ email, current: true, syncedAtMs, groups }],
  };
}

test('ChatGPT low 5h/weekly quota + high context triggers Mode A and Mode B with no PII', () => {
  const clock = makeClock();
  const advisory = createCompactAdvisory({ now: clock.now });
  advisory.updateChatgptQuota(chatgptQuota(clock, { fiveHour: 0.15, weekly: 0.8 }));

  advisory.recordContext({ conversationId: 'conv-1', channel: 'chatgpt', accountId: 'acc-1', model: 'gpt-6.3-astra', promptTokens: 220_000 });
  let snap = advisory.getSnapshot();
  assert.equal(snap.thresholds.contextTokens, CONTEXT_THRESHOLD_TOKENS);
  assert.equal(snap.thresholds.quotaFraction, QUOTA_LOW_FRACTION);
  assert.deepEqual(snap.conversations['conv-1'], {
    conversationId: 'conv-1',
    channel: 'chatgpt',
    promptTokens: 220_000,
    remainingFraction: 0.15,
    remainingPercent: 15,
    window: '5h',
    limitReached: false,
    dismissed: false,
    updatedAt: clock.now(),
  });
  assert.deepEqual(snap.switchGuard.chatgpt, { count: 1, maxPromptTokens: 220_000 });
  assert.doesNotMatch(JSON.stringify(snap), /secret-chatgpt/);

  // Weekly lower than 5h selects the weekly window.
  advisory.updateChatgptQuota(chatgptQuota(clock, { fiveHour: 0.5, weekly: 0.12 }));
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-1'].window, 'weekly');
  assert.equal(snap.conversations['conv-1'].remainingPercent, 12);

  // Context below 200K never triggers Mode A or Mode B.
  advisory.recordContext({ conversationId: 'conv-small', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 199_999 });
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-small'], undefined);
  assert.equal(snap.switchGuard.chatgpt.count, 1);

  // Quota above 20% suppresses Mode A while Mode B still guards switching for high context.
  advisory.updateChatgptQuota(chatgptQuota(clock, { fiveHour: 0.21, weekly: 0.8 }));
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-1'], undefined);
  assert.deepEqual(snap.switchGuard.chatgpt, { count: 1, maxPromptTokens: 220_000 });
});

test('ChatGPT limitHitAt triggers Mode A with limitReached, while local-only does not', () => {
  const clock = makeClock();
  const advisory = createCompactAdvisory({ now: clock.now });
  advisory.updateChatgptQuota(chatgptQuota(clock, { source: 'local-only', fiveHour: null, weekly: null }));
  advisory.recordContext({ conversationId: 'conv-local', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 250_000 });
  let snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-local'], undefined);
  assert.deepEqual(snap.switchGuard.chatgpt, { count: 1, maxPromptTokens: 250_000 });

  advisory.updateChatgptQuota(chatgptQuota(clock, {
    source: 'wham-oauth', fiveHour: null, weekly: null,
    limitHitAt: clock.now(), limitRetryAt: clock.now() + 60_000,
  }));
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-local'].limitReached, true);
  assert.equal(snap.conversations['conv-local'].remainingPercent, 0);
  assert.equal(snap.conversations['conv-local'].window, 'limit');
});

test('successful checkpoint clears Mode A/B while failed checkpoint preserves them', () => {
  const clock = makeClock();
  const advisory = createCompactAdvisory({ now: clock.now });
  advisory.updateChatgptQuota(chatgptQuota(clock, { fiveHour: 0.15 }));
  advisory.recordContext({ conversationId: 'conv-1', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 300_000 });
  assert.ok(advisory.getSnapshot().conversations['conv-1']);
  assert.ok(advisory.getSnapshot().switchGuard.chatgpt);

  // Failed checkpoint must not clear the high-context warning.
  advisory.recordContext({ conversationId: 'conv-1', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 300_000, requestType: 'checkpoint', completed: false });
  assert.ok(advisory.getSnapshot().conversations['conv-1']);

  // Completed checkpoint clears both Mode A and Mode B regardless of its pre-compaction promptTokens.
  advisory.recordContext({ conversationId: 'conv-1', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 300_000, requestType: 'checkpoint', completed: true });
  assert.equal(advisory.getSnapshot().conversations['conv-1'], undefined);
  assert.equal(advisory.getSnapshot().switchGuard.chatgpt, null);

  // Switching the active conversation to a non-subscription channel clears it; low context re-arms dismissal.
  advisory.recordContext({ conversationId: 'conv-2', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 250_000 });
  advisory.dismiss('conv-2');
  assert.equal(advisory.getSnapshot().conversations['conv-2'].dismissed, true);
  advisory.recordContext({ conversationId: 'conv-2', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 100_000 });
  assert.equal(advisory.getSnapshot().conversations['conv-2'], undefined);
  advisory.recordContext({ conversationId: 'conv-2', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 260_000 });
  assert.equal(advisory.getSnapshot().conversations['conv-2'].dismissed, false);

  advisory.recordContext({ conversationId: 'conv-2', channel: 'other', promptTokens: 260_000 });
  assert.equal(advisory.getSnapshot().conversations['conv-2'], undefined);
  assert.equal(advisory.getSnapshot().switchGuard.chatgpt, null);
});

test('Google model pool matching triggers only the affected pool and honors freshness/reset guards', () => {
  const clock = makeClock();
  const advisory = createCompactAdvisory({ now: clock.now });
  assert.equal(googlePoolForModel('gemini-4-neon-high'), 'gemini');
  assert.equal(googlePoolForModel('claude-opus-4-6'), '3p');
  assert.equal(googlePoolForModel('gpt-6.3-astra'), '3p');
  assert.equal(googlePoolForModel('gemini-4-argon'), 'argon');

  advisory.updateGoogleQuota(googleQuota(clock, {
    groups: [
      { displayName: 'Gemini', buckets: [
        { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.12, resetTimeMs: clock.now() + 3_600_000 },
        { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8, resetTimeMs: clock.now() + 86_400_000 },
      ] },
      { displayName: 'Claude and GPT', buckets: [
        { bucketId: 'claude-gpt-5h', window: '5h', remainingFraction: 0.9, resetTimeMs: clock.now() + 3_600_000 },
      ] },
    ],
  }));
  advisory.recordContext({ conversationId: 'g-gemini', channel: 'google', model: 'gemini-4-neon-high', promptTokens: 210_000 });
  advisory.recordContext({ conversationId: 'g-claude', channel: 'google', model: 'claude-opus-4-6', promptTokens: 210_000 });
  let snap = advisory.getSnapshot();
  assert.equal(snap.conversations['g-gemini'].remainingPercent, 12);
  assert.equal(snap.conversations['g-gemini'].window, '5h');
  assert.equal(snap.conversations['g-claude'], undefined);
  assert.equal(JSON.stringify(snap).includes('g-secret@example.com'), false);

  // Flipping pools low triggers Claude/GPT and suppresses Gemini.
  advisory.updateGoogleQuota(googleQuota(clock, {
    groups: [
      { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTimeMs: clock.now() + 3_600_000 }] },
      { displayName: 'Claude and GPT', buckets: [{ bucketId: 'claude-gpt-5h', window: '5h', remainingFraction: 0.08, resetTimeMs: clock.now() + 3_600_000 }] },
    ],
  }));
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['g-gemini'], undefined);
  assert.equal(snap.conversations['g-claude'].remainingPercent, 8);

  // Stale googleQuota snapshot (>30m old) must not trigger.
  clock.advance(GOOGLE_SNAPSHOT_MAX_AGE_MS + 1);
  advisory.updateGoogleQuota(googleQuota(clock, {
    syncedAtMs: clock.now() - GOOGLE_SNAPSHOT_MAX_AGE_MS - 1000,
    groups: [{ displayName: 'Claude and GPT', buckets: [{ bucketId: 'claude-gpt-5h', window: '5h', remainingFraction: 0.05 }] }],
  }));
  advisory.recordContext({ conversationId: 'g-claude', channel: 'google', model: 'claude-opus-4-6', promptTokens: 210_000 });
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['g-claude'], undefined);

  // Reset-passed or expired bucket does not trigger.
  advisory.updateGoogleQuota(googleQuota(clock, {
    groups: [{ displayName: 'Claude and GPT', buckets: [
      { bucketId: 'claude-gpt-5h', window: '5h', remainingFraction: 0.05, resetPassed: true, resetTimeMs: clock.now() - 1000 },
    ] }],
  }));
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['g-claude'], undefined);
});

test('Google catalogue fallback works without googleQuota cache and yields to fresh pool quota', () => {
  const clock = makeClock();
  const advisory = createCompactAdvisory({ now: clock.now });
  advisory.recordCatalogue({
    models: {
      'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_PLACEHOLDER_M1201',
        quotaInfo: { remainingFraction: 0.14, resetTime: new Date(clock.now() + 3_600_000).toISOString() } },
      'agy-ext-deadbeef-high': { displayName: 'gpt · external', quotaInfo: { remainingFraction: 0.01 } },
    },
  });
  advisory.recordContext({ conversationId: 'g-1', channel: 'google', model: 'gemini-4-neon-high', promptTokens: 240_000 });
  let snap = advisory.getSnapshot();
  assert.equal(snap.conversations['g-1'].remainingPercent, 14);
  assert.equal(snap.conversations['g-1'].window, 'model');

  // Fresh googleQuota pool value above 20% must suppress the catalogue fallback.
  advisory.updateGoogleQuota(googleQuota(clock, {
    groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.75, resetTimeMs: clock.now() + 3_600_000 }] }],
  }));
  assert.equal(advisory.getSnapshot().conversations['g-1'], undefined);

  // Account switch clears Google contexts and catalogue state.
  advisory.onAccountSwitched('google');
  assert.equal(advisory.getSnapshot().conversations['g-1'], undefined);
  assert.equal(advisory.getSnapshot().switchGuard.google, null);
});

test('dismissal is scoped to channel/account, resets on account switch, and snapshots stay private', () => {
  const clock = makeClock();
  const advisory = createCompactAdvisory({ now: clock.now });
  advisory.updateChatgptQuota(chatgptQuota(clock, { accountId: 'acc-1', fiveHour: 0.1 }));
  advisory.recordContext({ conversationId: 'conv-1', channel: 'chatgpt', accountId: 'acc-1', promptTokens: 230_000 });
  advisory.dismiss('conv-1');
  let snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-1'].dismissed, true);
  assert.deepEqual(snap.switchGuard.chatgpt, { count: 1, maxPromptTokens: 230_000 });

  // Switching to another ChatGPT account hides the old account's conversation and clears dismissals.
  advisory.updateChatgptQuota(chatgptQuota(clock, { accountId: 'acc-2', fiveHour: 0.15 }));
  advisory.onAccountSwitched('chatgpt');
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-1'], undefined);
  assert.equal(snap.switchGuard.chatgpt, null);

  // Switching back to acc-1 re-arms the advisory (dismissal was cleared).
  advisory.updateChatgptQuota(chatgptQuota(clock, { accountId: 'acc-1', fiveHour: 0.1 }));
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-1'].dismissed, false);

  // Expired conversations age out after CONVERSATION_TTL_MS and SWITCH_GUARD_TTL_MS.
  clock.advance(CONVERSATION_TTL_MS + 1);
  snap = advisory.getSnapshot();
  assert.equal(snap.conversations['conv-1'], undefined);
  assert.equal(snap.switchGuard.chatgpt, null);
  assert.ok(SWITCH_GUARD_TTL_MS < CONVERSATION_TTL_MS);
});
