'use strict';

let googleAccounts = [];
let googleImportAvailable = false;
function renderGoogleAccounts(result) {
  $('googleSection').hidden = !result.supported;
  if (!result.supported) return;
  if (typeof result.importAvailable === 'boolean') googleImportAvailable = result.importAvailable;
  $('googleImportOpen').hidden = !googleImportAvailable;
  if (!googleImportAvailable) {
    $('googleImport').hidden = true;
    $('googleImportOpen').setAttribute('aria-expanded', 'false');
  }
  googleAccounts = result.accounts;
  $('googleAccounts').replaceChildren(...googleAccounts.map(account => {
    const row = document.createElement('li');
    const title = document.createElement('div');
    const name = document.createElement('div');
    title.className = 'grow';
    name.className = 'name';
    if (account.current || account.needsRefresh) {
      const status = document.createElement('span');
      status.className = 'current';
      status.textContent = account.current ? '当前' : '需续期';
      name.append(status);
    }
    name.append(document.createTextNode(account.email));
    title.append(name);
    row.append(title);
    if (!account.current) row.append(button('切换', () => runBusy('正在切换…', async () => {
      const result = await api.googleSwitch(account.email);
      renderGoogleAccounts(result);
      const selected = result.accounts.find(row => row.current);
      $('status').textContent = selected ? `已选择 ${selected.email}，主窗口会重新加载。` : '请在主窗口查看登录状态。';
    })));
    row.append(button('移除', () => runBusy('正在移除…', async () => {
      renderGoogleAccounts(await api.googleRemove(account.email));
      $('status').textContent = account.current
        ? `已移除 ${account.email}，主窗口已退出登录。` : `已移除 ${account.email}。`;
    }), 'quiet danger'));
    return row;
  }));
  $('googleEmpty').hidden = googleAccounts.length > 0;
  updateControls();
}
async function refreshGoogleAccounts() {
  try { renderGoogleAccounts(await api.googleAccounts()); } catch (error) { reportError(error); }
}
$('googleAdd').onclick = () => runBusy('正在准备登录…', async () => {
  const hadCurrent = googleAccounts.some(account => account.current);
  renderGoogleAccounts(await api.googleAdd());
  $('status').textContent = hadCurrent
    ? '已保留当前账号。请在主窗口登录另一个 Google 账号，回到这里就能看到它。'
    : '请在主窗口登录 Google 账号。';
});

const backupInput = $('googleBackupText');
const backupRows = $('googleBackupRows');
const backupStatus = $('googleBackupStatus');
const cleanError = error => error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
let fileContents = '';
let backupPreview = [];
let previewText = '';
let previewTimer;
let previewVersion = 0;

function resetBackup() {
  previewVersion++;
  clearTimeout(previewTimer);
  fileContents = '';
  backupInput.value = '';
  backupInput.placeholder = '粘贴 Refresh Token、Cockpit 导出的账号 JSON，或选择文件';
  $('googleBackupFile').value = '';
  backupRows.replaceChildren();
  backupPreview = [];
  previewText = '';
  backupStatus.textContent = '';
}
function showBackup(open) {
  resetBackup();
  $('googleImport').hidden = !open;
  $('googleImportOpen').setAttribute('aria-expanded', String(open));
  (open ? backupInput : $('googleImportOpen')).focus();
}
function renderBackupRows(rows) {
  backupPreview = rows;
  backupRows.replaceChildren(...rows.map((row, index) => {
    const label = document.createElement('label');
    label.className = 'check import-row' + (row.error ? ' error' : '');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = String(index);
    box.checked = !row.error;
    box.disabled = Boolean(row.error);
    const name = document.createElement('span');
    name.className = 'grow';
    name.textContent = row.label || `第 ${index + 1} 项`;
    const state = document.createElement('span');
    state.className = 'state';
    state.textContent = row.error || '待验证';
    label.append(box, name, state);
    return label;
  }));
  backupStatus.textContent = rows.length && rows.every(row => row.error)
    ? rows[0].error
    : rows.length > 1 ? '选择要导入的账号，再点「验证并导入」。' : '';
}
async function previewBackup() {
  const text = fileContents || backupInput.value;
  const version = ++previewVersion;
  if (!text.trim()) {
    backupRows.replaceChildren();
    backupPreview = [];
    previewText = '';
    backupStatus.textContent = '';
    return;
  }
  let rows;
  try { rows = await api.googleBackupPreview(text); }
  catch (error) { rows = [{ error: cleanError(error) }]; }
  if (version !== previewVersion) return;
  previewText = text;
  renderBackupRows(rows);
}
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => { if (!busy) void previewBackup(); }, 250);
}
$('googleImportOpen').onclick = () => showBackup($('googleImport').hidden);
$('googleBackupCancel').onclick = () => showBackup(false);
backupInput.oninput = () => {
  fileContents = '';
  $('googleBackupFile').value = '';
  backupInput.placeholder = '粘贴 Refresh Token、Cockpit 导出的账号 JSON，或选择文件';
  schedulePreview();
};
$('googleBackupChoose').onclick = () => $('googleBackupFile').click();
$('googleBackupFile').onchange = () => runBusy('正在读取文件…', async () => {
  const file = $('googleBackupFile').files[0];
  if (!file) return;
  resetBackup();
  if (file.size > 1024 * 1024) {
    backupStatus.textContent = '请选择 1 MB 以内的账号资料。';
  } else {
    fileContents = await file.text();
    backupInput.placeholder = file.name;
    await previewBackup();
  }
  $('status').textContent = '';
});
$('googleBackupSubmit').onclick = () => runBusy('正在向 Google 验证账号…', async () => {
  const text = fileContents || backupInput.value;
  if (!text.trim()) {
    backupStatus.textContent = '请粘贴 Refresh Token、账号 JSON 或选择文件。';
    return;
  }
  if (!backupPreview.length || previewText !== text) await previewBackup();
  if (backupPreview.every(row => row.error)) {
    backupStatus.textContent = backupPreview[0].error;
    return;
  }
  const selectedBoxes = [...backupRows.querySelectorAll('input[type="checkbox"]:checked:enabled')];
  if (!selectedBoxes.length) {
    backupStatus.textContent = '请选择要导入的账号。';
    return;
  }
  const indexes = selectedBoxes.map(box => Number(box.value));
  const result = await api.googleBackupImport(text, indexes);
  renderGoogleAccounts({ supported: true, accounts: result.accounts, importAvailable: result.importAvailable });
  const results = new Map(result.results.map(item => [item.index, item]));
  let imported = 0;
  let failed = 0;
  for (const box of selectedBoxes) {
    const item = results.get(Number(box.value));
    const row = box.closest('.import-row');
    const state = row.querySelector('.state');
    if (!item) { failed++; state.textContent = '未导入'; continue; }
    if (item.error) {
      failed++;
      row.classList.add('error');
      state.textContent = item.error;
      continue;
    }
    imported++;
    row.classList.remove('error');
    row.classList.add('imported');
    box.checked = false;
    box.disabled = true;
    row.querySelector('.grow').textContent = item.email;
    state.textContent = item.current ? '当前账号' : '已导入';
  }
  if (result.results.length === 1) {
    const item = result.results[0];
    if (item.error) {
      backupStatus.textContent = item.error;
      $('status').textContent = item.error;
      return;
    }
    const current = result.accounts.find(account => account.current)?.email;
    const message = item.current
      ? `${item.email} 已是当前账号。`
      : current ? `已导入 ${item.email}，当前仍在使用 ${current}。` : `已导入 ${item.email}，点账号旁的「切换」即可使用。`;
    if (backupPreview.length === 1) showBackup(false);
    else backupStatus.textContent = message;
    $('status').textContent = message;
    return;
  }
  const message = failed
    ? `已导入 ${imported} 个账号，${failed} 个未导入。修正后可重试失败项。`
    : `已导入 ${imported} 个账号。`;
  backupStatus.textContent = message;
  $('status').textContent = message;
});
window.addEventListener('focus', () => { if (!busy) void refreshGoogleAccounts(); });
void refreshGoogleAccounts();
