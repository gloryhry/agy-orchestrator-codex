'use strict';

// Master Bot console: chat with model, slash-command fallback, proactive alerts,
// and remote IM channel configuration drawer (Telegram & Feishu).
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText } = ui;

  function formatEventLine(event, txt) {
    if (event.type === 'task_completed') {
      return `✅ ${txt('任务完成', 'Task completed')} · ${event.cloneName || event.cloneId} · ${event.title || event.conversationId}`;
    }
    if (event.type === 'quota_alert') {
      return `⚠️ ${txt('额度提醒', 'Quota alert')} · ${event.email} (${event.remainingPercent}%) · ${event.cloneLabel || event.cloneId}`;
    }
    return '';
  }

  function mountBotPanel(container, { api = ui.createLabApi(), lang = 'zh-CN' } = {}) {
    if (!api || typeof api.botState !== 'function') {
      return { destroy() {}, refresh() {} };
    }
    const txt = makeText(lang);
    let destroyed = false;
    let sending = false;
    let drawerOpen = false;
    let state = { config: { connectionId: null }, connections: [], messages: [], events: [] };
    let channels = { channels: { telegram: {}, feishu: {} }, audit: [] };

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack', dataset: { testid: 'agy-lab-bot-section' } });
    const titleEl = el('h2', { className: 'agy-lab-section-title' }, txt('主控 Bot', 'Master Bot'));
    const modelSelect = el('select', {
      className: 'agy-lab-select agy-lab-bot-model',
      onChange: () => {
        const value = modelSelect.value || null;
        void api.botConfig({ connectionId: value }).then(next => {
          state = { ...state, ...next };
        }).catch(error => { statusEl.textContent = cleanError(error); });
      },
    });
    const channelsToggle = btn(txt('远程通道', 'Remote channels'), () => {
      drawerOpen = !drawerOpen;
      drawerEl.hidden = !drawerOpen;
      if (drawerOpen) void refreshChannels();
    }, 'ghost');
    const clearBtn = btn(txt('清空', 'Clear'), () => {
      void api.botClear().then(next => { state = next; renderFeed(); }).catch(error => { statusEl.textContent = cleanError(error); });
    }, 'ghost danger');
    const header = el('div', { className: 'agy-lab-section-head' },
      titleEl,
      el('div', { className: 'agy-lab-toolbar' }, modelSelect, channelsToggle, clearBtn));

    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });
    const feedEl = el('div', { className: 'agy-lab-bot-feed', dataset: { testid: 'agy-lab-bot-feed' } });

    const drawerEl = el('div', { className: 'agy-lab-bot-drawer', hidden: true, dataset: { testid: 'agy-lab-bot-drawer' } });
    const auditEl = el('div', { className: 'agy-lab-bot-audit' });
    const drawerStatus = el('div', { className: 'agy-lab-status', role: 'status' });
    drawerEl.append(auditEl, drawerStatus);

    const inputEl = el('input', {
      type: 'text',
      className: 'agy-lab-input agy-lab-bot-input',
      placeholder: txt('输入指令（如：用额度最满的空闲分身跑测试），或 /help', 'Ask Bot to dispatch tasks, or /help'),
      onKeydown: event => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          void handleSend();
        }
      },
    });
    const sendBtn = btn(txt('发送', 'Send'), () => void handleSend(), 'primary');
    const composer = el('div', { className: 'agy-lab-bot-composer' }, inputEl, sendBtn);

    root.append(header, statusEl, drawerEl, feedEl, composer);
    container.replaceChildren(root);

    function buildChannelCard(type, title, fields) {
      const ch = (channels.channels && channels.channels[type]) || {};
      const inputs = {};
      const rows = fields.map(def => {
        const value = Array.isArray(ch[def.key])
          ? (ch[def.key] || []).join(', ')
          : (def.secret ? '' : String(ch[def.key] ?? ''));
        const input = el('input', {
          type: def.secret ? 'password' : 'text',
          className: 'agy-lab-input',
          value,
          placeholder: def.secret
            ? (ch[def.placeholderKey] ? txt('已保存（留空保持不变）', 'Saved (leave blank to keep)') : def.placeholder)
            : def.placeholder,
        });
        inputs[def.key] = input;
        return el('div', { className: 'agy-lab-bot-field' },
          el('span', { className: 'agy-lab-muted' }, def.label),
          input);
      });
      const dot = el('span', { className: 'agy-lab-clone-dot', style: { background: ch.connected ? 'var(--lab-success)' : 'var(--lab-muted)' } });
      const enabledBox = el('input', {
        type: 'checkbox',
        checked: Boolean(ch.enabled),
        onChange: () => {
          void api.botChannelToggle(type, enabledBox.checked)
            .then(() => refreshChannels())
            .catch(error => { drawerStatus.textContent = cleanError(error); });
        },
      });
      const saveBtn = btn(txt('保存', 'Save'), () => {
        const patch = {};
        for (const def of fields) {
          const raw = inputs[def.key].value.trim();
          if (def.secret) {
            if (raw) patch[def.key] = raw;
          } else if (Array.isArray(ch[def.key])) {
            patch[def.key] = raw ? raw.split(/[,\s]+/).filter(Boolean) : [];
          } else if (raw) {
            patch[def.key] = raw;
          }
        }
        void api.botChannelSave(type, patch)
          .then(() => { drawerStatus.textContent = txt(`${title} 已保存。`, `${title} saved.`); return refreshChannels(); })
          .catch(error => { drawerStatus.textContent = cleanError(error); });
      }, 'ghost');
      const testBtn = btn(txt('测试', 'Test'), () => {
        drawerStatus.textContent = txt(`正在测试 ${title}…`, `Testing ${title}…`);
        void api.botChannelTest(type)
          .then(res => {
            drawerStatus.textContent = txt(`${title} 连通正常。`, `${title} connected.`) +
              (res?.botUsername ? ` (@${res.botUsername})` : '');
          })
          .catch(error => { drawerStatus.textContent = cleanError(error); });
      }, 'ghost');
      const head = el('div', { className: 'agy-lab-clone-card-head' },
        el('div', { className: 'agy-lab-clone-identity' }, dot, el('span', { className: 'agy-lab-clone-name' }, title),
          el('label', { className: 'agy-lab-bot-toggle' }, enabledBox, el('span', null, txt('启用', 'Enabled')))),
        el('div', { className: 'agy-lab-toolbar' }, testBtn, saveBtn));
      return el('div', { className: 'agy-lab-clone-card' }, head, ...rows);
    }

    function renderDrawer() {
      const tgCard = buildChannelCard('telegram', 'Telegram', [
        { key: 'token', label: 'Bot Token', secret: true, placeholderKey: 'hasToken', placeholder: '123456:ABC…' },
        { key: 'allowedSenders', label: txt('允许的发送者 ID（逗号分隔）', 'Allowed sender IDs'), placeholder: '123456789' },
        { key: 'notifyChatIds', label: txt('推送通知 Chat ID', 'Notify chat IDs'), placeholder: '123456789' },
      ]);
      const fsCard = buildChannelCard('feishu', txt('飞书 / Lark', 'Feishu / Lark'), [
        { key: 'mode', label: txt('模式（webhook / open-app）', 'Mode (webhook / open-app)'), placeholder: 'webhook' },
        { key: 'webhookUrl', label: txt('Webhook 地址（HTTPS）', 'Webhook URL (HTTPS)'), placeholder: 'https://open.feishu.cn/...' },
        { key: 'secret', label: txt('Webhook 签名密钥', 'Webhook secret'), secret: true, placeholderKey: 'hasSecret', placeholder: txt('可选', 'Optional') },
        { key: 'appId', label: 'App ID', placeholder: txt('App 模式填写', 'For open-app mode') },
        { key: 'appSecret', label: 'App Secret', secret: true, placeholderKey: 'hasAppSecret', placeholder: txt('App 模式填写', 'For open-app mode') },
        { key: 'verificationToken', label: 'Verification Token', secret: true, placeholderKey: 'hasVerificationToken', placeholder: txt('事件回调校验', 'Event verification') },
        { key: 'listenPort', label: txt('本地监听端口（0 关闭）', 'Local listen port (0 off)'), placeholder: '0' },
        { key: 'allowedSenders', label: txt('允许的 open_id（逗号分隔）', 'Allowed open_ids'), placeholder: 'ou_xxx' },
        { key: 'notifyChatIds', label: txt('推送通知 Chat ID', 'Notify chat IDs'), placeholder: 'oc_xxx' },
      ]);
      const auditLines = (channels.audit || []).slice(-8).map(item =>
        el('div', { className: 'agy-lab-sub' }, `${item.timestamp || ''} · ${item.channel} · ${item.senderId} · ${item.decision}`));
      auditEl.replaceChildren(...(auditLines.length ? auditLines : [el('div', { className: 'agy-lab-sub' }, txt('暂无远程审计记录', 'No remote audit entries'))]));
      drawerEl.replaceChildren(
        el('div', { className: 'agy-lab-stack' }, tgCard, fsCard),
        auditEl,
        drawerStatus,
      );
    }

    async function refreshChannels() {
      if (destroyed) return;
      try {
        channels = await api.botChannelsState();
        renderDrawer();
      } catch (error) {
        drawerStatus.textContent = cleanError(error);
      }
    }

    function renderModelSelect() {
      const options = [el('option', { value: '' }, txt('仅命令模式', 'Commands only'))];
      for (const conn of (state.connections || [])) {
        options.push(el('option', {
          value: conn.id,
          selected: state.config?.connectionId === conn.id,
        }, conn.name || conn.model || conn.id));
      }
      modelSelect.replaceChildren(...options);
    }

    function renderFeed() {
      const nodes = [];
      for (const msg of (state.messages || [])) {
        const cls = msg.role === 'user' ? 'agy-lab-bot-msg user' : 'agy-lab-bot-msg assistant';
        nodes.push(el('div', { className: cls }, msg.text));
      }
      for (const ev of (state.events || [])) {
        const line = formatEventLine(ev, txt);
        if (line) nodes.push(el('div', { className: 'agy-lab-bot-event' }, line));
      }
      if (!nodes.length) {
        nodes.push(el('div', { className: 'agy-lab-empty' }, txt(
          '输入 /help 查看快捷命令，或让 Bot 自动挑选额度最充裕的空闲分身派发任务。',
          'Type /help for commands or ask Bot to dispatch tasks across clones.')));
      }
      feedEl.replaceChildren(...nodes);
      feedEl.scrollTop = feedEl.scrollHeight;
    }

    async function handleSend() {
      if (sending || destroyed) return;
      const text = inputEl.value.trim();
      if (!text) return;
      sending = true;
      sendBtn.disabled = true;
      statusEl.textContent = txt('处理中…', 'Working…');
      inputEl.value = '';
      try {
        const result = await api.botSend(text);
        state.messages = [...(state.messages || []),
          { role: 'user', text, timestamp: new Date().toISOString() },
          { role: 'assistant', text: result?.reply || '', timestamp: new Date().toISOString() }];
        statusEl.textContent = '';
        renderFeed();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      } finally {
        sending = false;
        sendBtn.disabled = false;
      }
    }

    async function refresh() {
      if (destroyed) return;
      try {
        state = await api.botState();
        renderModelSelect();
        renderFeed();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      }
    }

    const offEvent = api.onBotEvent?.(event => {
      if (!event || destroyed) return;
      if (event.type === 'task_completed' || event.type === 'quota_alert') {
        state.events = [...(state.events || []), event];
      }
      renderFeed();
    }) || null;
    const offChannels = api.onBotChannelsChange?.(() => { if (drawerOpen) void refreshChannels(); }) || null;
    void refresh();

    return {
      destroy() {
        destroyed = true;
        try { offEvent?.(); } catch { /* ignore */ }
        try { offChannels?.(); } catch { /* ignore */ }
        root.remove();
      },
      refresh,
    };
  }

  Object.assign(ui, { mountBotPanel });
})();
