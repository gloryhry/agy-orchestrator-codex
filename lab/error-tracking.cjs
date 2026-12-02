'use strict';

const { createErrorHistory } = require('./error-history.cjs');
const { startErrorCollector } = require('./error-collector.cjs');
const { watchErrorBackends } = require('./error-backends.cjs');

function trackConversationErrors(app, changed) {
  let history;
  let startError;
  let stopWatching;
  try {
    history = createErrorHistory(app.getPath('userData'));
    stopWatching = watchErrorBackends(backend => {
      const collector = startErrorCollector({
        ...backend,
        record(error) { if (history.record(error)) changed(); },
        onError({ stage, code }) { console.warn('[agy-lab] 错误记录暂不可用：', stage, code ?? ''); },
      });
      return collector.stop;
    });
  } catch (error) {
    startError = error;
    console.error('[agy-lab] 无法启动错误记录：', error.message);
  }
  app.once('will-quit', () => { stopWatching?.(); history?.close(); });
  return () => {
    if (startError) throw startError;
    return history.list();
  };
}

module.exports = { trackConversationErrors };
