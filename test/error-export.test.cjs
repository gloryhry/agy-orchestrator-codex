'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { createErrorHistory } = require('../lab/error-history.cjs');

test('exports the selected conversation after restart, and includes other failures only for the all scope', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-error-export-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const history = createErrorHistory(directory);
  history.record({ conversationId: 'child-a', rootConversationId: 'root-a', fullError: 'HTTP 429: quota exhausted' });
  history.record({ conversationId: 'root-b', shortError: 'Stream interrupted' });
  history.close();

  const app = Object.assign(new EventEmitter(), { getVersion: () => 'test', getPath: () => directory });
  t.after(() => app.emit('will-quit'));
  const handlers = new Map();
  let picker;
  class Window extends EventEmitter {
    constructor() {
      super(); picker = this;
      this.webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {} });
    }
    async loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; }
    isDestroyed() { return false; }
    show() {}
    setMenu() {}
  }
  const filePath = path.join(directory, 'report.txt');
  let canceled = true;
  let revealed;
  const electron = {
    app, BrowserWindow: Window, ipcMain: { handle: (key, fn) => handlers.set(key, fn) },
    dialog: { showSaveDialog: async () => ({ canceled, filePath }) },
    shell: { showItemInFolder(file) { revealed = file; } },
  };
  const host = {};
  const contents = {
    isDestroyed: () => false, isLoadingMainFrame: () => false,
    executeJavaScript: script => vm.runInNewContext(script, {
      document: { querySelectorAll: () => [{ checkVisibility: () => true, getAttribute: () => 'child-a' }] },
    }),
  };
  const auxiliary = new Set();
  const utils = {
    getHubWindows: () => [host, picker].filter(win => win && !auxiliary.has(win)),
    getFocusedHubWindow: () => undefined,
    getHubWebContents: win => win === host ? contents : undefined,
  };
  const load = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    if (name === 'electron') return electron;
    if (name === '../utils') return utils;
    if (name === '../hubWindows') return { registerAuxWindow: win => auxiliary.add(win) };
    return load.call(this, name, ...args);
  });
  const open = require('../lab/error-export.cjs').installErrorExport();
  await open(null, {});
  assert.deepEqual(utils.getHubWindows(), [host]);
  const event = { sender: picker.webContents, senderFrame: picker.webContents.mainFrame };
  const scopes = handlers.get('agy-lab:error-scopes')(event);
  assert.equal(scopes.current, 'root-a');
  assert.deepEqual(scopes.groups.map(group => group.id).sort(), ['root-a', 'root-b']);
  const save = scope => handlers.get('agy-lab:save-errors')(event, scope);
  assert.equal(await save(scopes.current), false);
  await assert.rejects(fs.access(filePath), { code: 'ENOENT' });
  canceled = false;
  await save(scopes.current);
  assert.equal(revealed, filePath);
  let report = await fs.readFile(filePath, 'utf8');
  assert.match(report, /会话 ID：root-a/);
  assert.match(report, /子会话 ID：child-a/);
  assert.match(report, /HTTP 429: quota exhausted/);
  assert.doesNotMatch(report, /root-b|Stream interrupted/);
  await save('*');
  report = await fs.readFile(filePath, 'utf8');
  assert.match(report, /HTTP 429: quota exhausted/);
  assert.match(report, /会话 ID：root-b[\s\S]*Stream interrupted/);
  await assert.rejects(save('missing'), /暂无可导出的错误/);
});
