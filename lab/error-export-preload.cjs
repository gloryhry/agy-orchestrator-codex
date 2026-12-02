'use strict';

const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  const select = document.getElementById('scope');
  const summary = document.getElementById('summary');
  const save = document.getElementById('save');
  let groups = [];
  let total = 0;
  let saving = false;
  let timer;

  function showCount() {
    const group = groups.find(item => item.id === select.value);
    const count = select.value === '*' ? total : group?.count ?? 0;
    save.disabled = saving || !count;
    if (!total) summary.textContent = '最近 7 天还没有记录到模型错误。';
    else if (!select.value) summary.textContent = '请选择要导出的会话。';
    else if (!count) summary.textContent = '这个会话暂无错误记录。';
    else {
      const latest = group?.latest ? ' · 最近一次：' + new Date(group.latest).toLocaleString() : '';
      summary.textContent = count + ' 条错误' + latest;
    }
  }

  async function refresh() {
    try {
      const result = await ipcRenderer.invoke('agy-lab:error-scopes');
      groups = result.groups;
      total = groups.reduce((sum, group) => sum + group.count, 0);
      const previous = select.value;
      const options = [];
      if (result.current) options.push(new Option('当前会话 · ' + result.current, result.current));
      else options.push(new Option('选择会话…', ''));
      for (const group of groups) {
        if (group.id !== result.current) options.push(new Option(group.id + '（' + group.count + ' 条）', group.id));
      }
      if (total) options.push(new Option('全部会话（' + total + ' 条）', '*'));
      select.replaceChildren(...options);
      if (previous && options.some(option => option.value === previous)) select.value = previous;
      showCount();
    } catch (error) {
      save.disabled = true;
      summary.textContent = error.message;
    }
  }
  select.onchange = showCount;
  document.getElementById('cancel').onclick = () => window.close();
  save.onclick = async () => {
    saving = true;
    showCount();
    let failure;
    try {
      if (await ipcRenderer.invoke('agy-lab:save-errors', select.value)) window.close();
    } catch (error) {
      failure = error.message;
    } finally {
      saving = false;
      showCount();
      if (failure) summary.textContent = failure;
    }
  };
  ipcRenderer.on('agy-lab:errors-changed', () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 100);
  });
  refresh();
});
