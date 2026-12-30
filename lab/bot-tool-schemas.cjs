'use strict';

// Gemini function declarations and quota helpers for Master Bot tools.
// Pure Node module: no Electron or CLI imports.

const REMOTE_ALLOWED_TOOLS = new Set([
  'list_clones', 'get_quota_overview', 'dispatch_task', 'list_tasks',
  'get_task_progress', 'handoff_task', 'sync_history', 'launch_clone', 'stop_clone',
]);

const TOOL_DECLARATIONS = [
  {
    name: 'list_clones',
    description: 'List all configured clones, their running/connected state, and leased Google accounts.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_quota_overview',
    description: 'Get remaining quota fractions for Google accounts and ChatGPT subscription accounts.',
    parametersJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'launch_clone',
    description: 'Launch a stopped clone bound to a Google account.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' }, googleEmail: { type: 'string' } },
      required: ['cloneId'],
    },
  },
  {
    name: 'stop_clone',
    description: 'Stop a running clone cleanly.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' } },
      required: ['cloneId'],
    },
  },
  {
    name: 'switch_clone_account',
    description: 'Switch the Google account bound to a clone (restarts the clone if running).',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' }, googleEmail: { type: 'string' } },
      required: ['cloneId', 'googleEmail'],
    },
  },
  {
    name: 'focus_clone',
    description: 'Focus/bring a clone window to the foreground.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' } },
      required: ['cloneId'],
    },
  },
  {
    name: 'dispatch_task',
    description: 'Dispatch a new task conversation to a specific clone or auto-pick the idle clone with the most remaining quota.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        cloneId: { type: 'string', description: 'Target clone ID or "auto".' },
        prompt: { type: 'string' },
        projectId: { type: 'string' },
        workspacePath: { type: 'string' },
        title: { type: 'string' },
        model: { type: 'string' },
        useWorktree: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'list_tasks',
    description: 'List conversations/tasks across connected clones (and optionally a specific clone).',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' }, includeArchived: { type: 'boolean' } },
    },
  },
  {
    name: 'get_task_progress',
    description: 'Inspect a conversation run state, metadata, and recent transcript tail.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' }, conversationId: { type: 'string' } },
      required: ['cloneId', 'conversationId'],
    },
  },
  {
    name: 'handoff_task',
    description: 'Hand off an in-progress or quota-limited task to another clone with transcript context.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        fromCloneId: { type: 'string' },
        conversationId: { type: 'string' },
        toCloneId: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['fromCloneId', 'conversationId', 'toCloneId'],
    },
  },
  {
    name: 'sync_history',
    description: 'Synchronize idle conversation history between Master and Clones.',
    parametersJsonSchema: {
      type: 'object',
      properties: { cloneId: { type: 'string' } },
    },
  },
];

function minRemainingFraction(account) {
  const fractions = [];
  for (const group of (account?.groups || [])) {
    for (const bucket of (group?.buckets || [])) {
      const frac = bucket.effectiveFraction ?? bucket.remainingFraction;
      if (typeof frac === 'number' && Number.isFinite(frac)) fractions.push(frac);
    }
  }
  return fractions.length ? Math.min(...fractions) : null;
}

function chatgptRemainingFraction(account) {
  const fractions = [];
  for (const key of ['fiveHour', 'weekly']) {
    const frac = account?.[key]?.remainingFraction;
    if (typeof frac === 'number' && Number.isFinite(frac)) fractions.push(frac);
  }
  return fractions.length ? Math.min(...fractions) : null;
}

module.exports = {
  REMOTE_ALLOWED_TOOLS,
  TOOL_DECLARATIONS,
  minRemainingFraction,
  chatgptRemainingFraction,
};
