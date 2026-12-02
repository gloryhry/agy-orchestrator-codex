'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');

function exportOptions(args, help) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: {
      all: { type: 'boolean' }, list: { type: 'boolean' }, output: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [id] = positionals;
  const scopeCount = positionals.length + [values.all, values.list].filter(Boolean).length;
  if (!values.help && (scopeCount > 1 || id === '' || values.output === '' || (values.list && values.output))) {
    throw new Error(help);
  }
  return { ...values, id };
}

function exportPath(output, title, extension, now = new Date()) {
  return path.resolve(output ?? `Antigravity-Lab-CLI-${title}-${now.toISOString().replace(/:/g, '-')}.${extension}`);
}

function outputError(file, error) {
  if (error.code === 'EEXIST') return new Error(`文件已存在：${file}。请用 --output 指定新文件。`, { cause: error });
  return error;
}

module.exports = { exportOptions, exportPath, outputError };
