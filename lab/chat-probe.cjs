'use strict';

const { randomUUID } = require('node:crypto');
const { generate } = require('./provider.cjs');
const { subscriptionSpeed } = require('./subscription-speed.cjs');

async function probeChat(connection, signal, { reasoningEffort, serviceTier } = {}) {
  let text = '';
  const result = await generate({
    connection, signal, reasoningEffort, serviceTier,
    cache: { session: `agy-lab-probe-${randomUUID()}` },
    request: { contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }] },
    onChunk(chunk) {
      for (const part of chunk.candidates?.[0]?.content?.parts || []) {
        if (part.text && !part.thought) text += part.text;
      }
    },
  });
  const reply = text.trim().slice(0, 200);
  if (!reply) throw new Error('服务没有返回文本。');
  const speed = subscriptionSpeed(serviceTier);
  if (!speed) return reply;
  const tier = result?.serviceTier;
  if (!tier) return `${reply} · 已请求 ${speed.label}，服务端未返回档位字段。`;
  if (tier === speed.id || tier === speed.requestTier) return `${reply} · 本次已使用 ${speed.label}（${tier}）。`;
  if (tier === 'default') {
    const note = connection.authType === 'siwc' ? '订阅加速时也可能如此' : '部分接口或反代加速时也可能如此';
    return `${reply} · 已请求 ${speed.label}（服务端已接受，但响应回显 default；${note}，请以实际输出速度为准）。`;
  }
  return `${reply} · 已请求 ${speed.label}，服务端返回档位：${tier}。`;
}

module.exports = { probeChat };
