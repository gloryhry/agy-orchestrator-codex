'use strict';

const { generate } = require('./provider.cjs');

async function probeChat(connection, signal, { reasoningEffort, serviceTier } = {}) {
  let text = '';
  const result = await generate({
    connection, signal, reasoningEffort, serviceTier,
    request: { contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }] },
    onChunk(chunk) {
      for (const part of chunk.candidates?.[0]?.content?.parts || []) {
        if (part.text && !part.thought) text += part.text;
      }
    },
  });
  const reply = text.trim().slice(0, 200);
  if (!reply) throw new Error('服务没有返回文本。');
  if (serviceTier !== 'fast') return reply;
  const tier = result?.serviceTier;
  if (!tier) return `${reply} · 已请求 Fast，服务端未报告实际档位。`;
  if (tier === 'fast' || tier === 'priority') return `${reply} · 本次已使用 Fast（${tier}）。`;
  return `${reply} · 已请求 Fast，本次实际档位：${tier === 'default' ? '标准（default）' : tier}。`;
}

module.exports = { probeChat };
