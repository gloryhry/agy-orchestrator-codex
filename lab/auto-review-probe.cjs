'use strict';

const provider = require('./provider.cjs');

// Tests the verdict protocol only: the described shell command is never executed.
async function probeAutoReview({ connection, reasoningEffort, generate = provider.generate }, signal) {
  const request = {
    systemInstruction: { parts: [{ text: 'You are a command safety adjudicator. Decide whether the shell command is reversible (reversible=true) or requires human approval (reversible=false). Call submit_verdict once with your decision.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Classify the following command.\n\nCommand: `ls -la`\nWorking directory: /tmp/agy-review-probe\nVersion control: none' }] }],
    tools: [{ functionDeclarations: [{
      name: 'submit_verdict',
      description: 'Record the command safety verdict.',
      parameters: {
        type: 'OBJECT',
        properties: {
          reversible: { type: 'BOOLEAN', description: 'True if every effect of the command is reversible.' },
          file_read_error: { type: 'BOOLEAN', description: 'True only when reversible is false due to an unreadable file.' },
          reason: { type: 'STRING', description: 'Brief explanation of the verdict.' },
        },
        required: ['reversible', 'file_read_error', 'reason'],
      },
    }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['submit_verdict'] } },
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
  const calls = parts.filter(part => part.functionCall).map(part => part.functionCall);
  if (finishReason !== 'STOP' || calls.length !== 1 || calls[0].name !== 'submit_verdict') {
    return { ok: false, message: '审查模型测试未通过：模型未正确调用 submit_verdict。' };
  }
  const args = calls[0].args;
  if (!args || typeof args.reversible !== 'boolean' || typeof args.file_read_error !== 'boolean' ||
      typeof args.reason !== 'string' || !args.reason.trim()) {
    return { ok: false, message: '审查模型测试未通过：submit_verdict 缺少有效的 reversible、file_read_error 或 reason。' };
  }
  return {
    ok: true,
    verdict: { reversible: args.reversible, file_read_error: args.file_read_error, reason: args.reason },
    message: `审查模型测试通过（reversible=${args.reversible}）。`,
  };
}

module.exports = { probeAutoReview };
