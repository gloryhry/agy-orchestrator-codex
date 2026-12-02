'use strict';

const { exportOptions, exportPath, outputError } = require('./cli-export-options.cjs');
const { listCliInventories } = require('./cli-inventories.cjs');
const { writeRequestReport } = require('./cli-request-report.cjs');

const HELP = 'agy-lab requests [运行ID | --all | --list] [--output 文件]\n' +
  '默认将最近更新的请求清单和调用明细导出为当前目录下的 JSON 文件。\n' +
  '--list 列出两种模式的运行记录；--all 导出全部保留的运行记录。';

async function runCliRequests(args, stateDir) {
  const { id, all, list, output, help } = exportOptions(args, HELP);
  if (help) return console.log(HELP);

  const runs = listCliInventories(stateDir);
  let selected = runs;
  if (id) {
    selected = runs.filter(run => run.id === id);
    if (!selected.length) throw new Error('没有找到该运行的请求清单。运行 agy-lab requests --list 查看运行 ID。');
  }
  if (!runs.length) return console.log('暂无已保存的请求清单。用 agy-lab 发起模型请求后再导出。');
  if (list) {
    console.log('运行 ID\t模式\t最近更新（UTC）\t状态');
    for (const run of runs) {
      let status = '旧版';
      if (run.active !== undefined) status = run.active ? '运行中' : '已结束';
      console.log(`${run.id}\t${run.mode}\t${run.updatedAt.toISOString()}\t${status}`);
    }
    return;
  }

  if (!id && !all) selected = runs.slice(0, 1);
  const file = exportPath(output, '请求清单', 'json');
  try {
    await writeRequestReport(file, selected);
  } catch (error) {
    throw outputError(file, error);
  }
  console.log(`已导出 ${selected.length} 次运行的请求清单：${file}`);
}

module.exports = { runCliRequests };
