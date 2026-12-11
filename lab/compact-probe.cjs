'use strict';

const provider = require('./provider.cjs');

// A short tool-less summary exercises the same output contract as a checkpoint.
async function probeCompactModel({ connection, reasoningEffort, generate = provider.generate }, signal) {
  const request = {
    systemInstruction: { parts: [{ text: 'You summarize conversations accurately and concisely. Do not call any tools.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Please update the project documentation to explain the new Compact settings.' }] },
      { role: 'model', parts: [{ text: 'I found the settings documentation and will add model selection and automatic compaction instructions.' }] },
      { role: 'user', parts: [{ text: 'Write a one- or two-sentence continuation summary of the task and current progress. Do not call any tools.' }] },
    ],
  };
  const parts = [];
  let finishReason;
  await generate({
    connection, request, reasoningEffort, signal,
    onChunk(chunk) {
      const candidate = chunk.candidates?.[0];
      parts.push(...(candidate?.content?.parts || []));
      if (candidate?.finishReason) finishReason = candidate.finishReason;
    },
  });
  if (parts.some(part => part.functionCall)) {
    return { ok: false, message: 'Compact 模型测试未通过：模型调用了工具，未直接输出摘要。' };
  }
  const summary = parts.filter(part => !part.thought && typeof part.text === 'string').map(part => part.text).join('').trim();
  if (finishReason !== 'STOP' || !summary) {
    return { ok: false, message: 'Compact 模型测试未通过：未收到完整的非空摘要。' };
  }
  return { ok: true, summary, message: 'Compact 模型测试通过。' };
}

module.exports = { probeCompactModel };
