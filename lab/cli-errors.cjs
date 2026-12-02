'use strict';

const fs = require('node:fs');
const { exportOptions, exportPath, outputError } = require('./cli-export-options.cjs');
const { readCliErrors } = require('./cli-error-records.cjs');
const { conversationGroupId, errorScopes, formatErrorReport } = require('./error-report.cjs');

const USAGE = 'agy-lab errors [会话ID | --all | --list] [--output 文件]';
const HELP = `${USAGE}\n默认将最近出错的会话导出为当前目录下的文本文件。\n--list 列出有错误的会话；--all 导出全部会话的错误。`;

function runCliErrors(args, directory, version) {
  const { id, all, list, output, help } = exportOptions(args, HELP);
  if (help) return console.log(HELP);

  const { records, warnings } = readCliErrors(directory, id);
  if (warnings.length) {
    const message = '部分 CLI 会话未能完整读取：\n' + warnings.join('\n');
    if (!records.length) throw new Error(message);
    console.error(message);
  }
  if (!records.length) {
    if (id) throw new Error('该会话最近 7 天没有可导出的错误。运行 agy-lab errors --list 查看有记录的会话。');
    return console.log('最近 7 天没有可导出的 CLI 会话错误。');
  }
  if (list) {
    console.log('会话 ID\t错误数\t最近错误（UTC）');
    for (const { id, count, latest } of errorScopes(records).groups) console.log(`${id}\t${count}\t${latest}`);
    return;
  }

  // This command runs in a separate shell process, outside the interactive conversation.
  const latest = conversationGroupId(records[0]);
  const selected = id || all ? records : records.filter(record => conversationGroupId(record) === latest);
  const now = new Date();
  const report = formatErrorReport(selected, {
    exportedAt: now, appVersion: version && `agy CLI ${version}`, platform: process.platform,
  });
  if (!report) throw new Error('所选会话暂无可导出的错误。');
  const text = warnings.length ? `${report}\n有 ${warnings.length} 个会话未能完整读取，报告只包含已读取的错误。\n` : report;
  const file = exportPath(output, '错误', 'txt', now);
  try {
    fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    throw outputError(file, error);
  }
  console.log(`已导出 ${selected.length} 条错误：${file}`);
}

module.exports = { runCliErrors };
