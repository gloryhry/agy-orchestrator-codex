'use strict';

// The app menu, tray and Linux launcher present these actions in the same order.
module.exports = [
  { actionId: 'Connections', menuId: 'agy-lab-connections', label: '账号与模型连接…', flag: '--agy-lab-open-connections' },
  { actionId: 'CloudInventory', menuId: 'agy-lab-cloud-inventory', label: '显示云端请求清单', flag: '--agy-lab-show-cloud-inventory' },
  { actionId: 'ExportErrors', menuId: 'agy-lab-error-export', label: '导出错误信息…', flag: '--agy-lab-export-errors' },
  { actionId: 'CheckForUpdates', menuId: 'agy-lab-check-for-updates', label: '检查更新…', flag: '--agy-lab-check-for-updates' },
];
