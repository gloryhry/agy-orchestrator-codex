// Rebrand user-facing Powertools UI labels to AGY Lab while keeping all compatibility
// identifiers (/powertools route, data-testid, localStorage keys, manifest keys) untouched.
import path from 'node:path';

export async function adaptLabBranding(libDir, { patchFile, replaceOnce }) {
  const replaceAll = (input, expected, replacement, description) => {
    if (!input.includes(expected)) {
      throw new Error(`Agy Powertools adaptation anchor mismatch (${description})`);
    }
    return input.replaceAll(expected, replacement);
  };
  await patchFile(path.join(libDir, 'native-panels.js'), src => {
    src = replaceOnce(
      src,
      "'aria-label':'Powertools'",
      "'aria-label':globalThis.__agyLabManaged?'AGY Lab':'Powertools'",
      'native-panels.js rebrand tabs aria-label',
    );
    src = replaceOnce(
      src,
      "h('h1',null,h('span',{className:'pt-heading-icon','aria-hidden':true},icon('tune',18)),'Powertools')",
      "h('h1',null,h('span',{className:'pt-heading-icon','aria-hidden':true},icon('tune',18)),globalThis.__agyLabManaged?'AGY Lab':'Powertools')",
      'native-panels.js rebrand header title',
    );
    src = replaceOnce(
      src,
      "h('span',{className:'truncate'},'Powertools')",
      "h('span',{className:'truncate'},globalThis.__agyLabManaged?'AGY Lab':'Powertools')",
      'native-panels.js rebrand sidebar link label',
    );
    src = replaceOnce(
      src,
      "text('Powertools 快捷概览','Powertools quick overview')",
      "globalThis.__agyLabManaged?text('AGY Lab 快捷概览','AGY Lab quick overview'):text('Powertools 快捷概览','Powertools quick overview')",
      'native-panels.js rebrand quick trigger label',
    );
    src = replaceOnce(
      src,
      "h('span',{className:'pt-qp-title'},'Powertools')",
      "h('span',{className:'pt-qp-title'},globalThis.__agyLabManaged?'AGY Lab':'Powertools')",
      'native-panels.js rebrand quick popover title',
    );
    src = replaceOnce(
      src,
      "text('Powertools 状态提醒','Powertools status alert')",
      "globalThis.__agyLabManaged?text('AGY Lab 状态提醒','AGY Lab status alert'):text('Powertools 状态提醒','Powertools status alert')",
      'native-panels.js rebrand status alert title',
    );
    const enableLabel = "text('启用 Powertools','Enable Powertools')";
    if (src.includes(enableLabel)) {
      src = replaceAll(
        src,
        enableLabel,
        "globalThis.__agyLabManaged?text('启用 AGY Lab 增强界面','Enable AGY Lab enhancements'):text('启用 Powertools','Enable Powertools')",
        'native-panels.js rebrand master toggle label',
      );
    } else {
      throw new Error('Agy Powertools adaptation anchor mismatch (native-panels.js master toggle label)');
    }
    const quickDesc = "text('在右上角标题栏显示 Powertools 快捷入口，无需离开当前会话即可查看与管理。','Show a Powertools quick-overview button in the top-right titlebar without leaving your chat.')";
    if (src.includes(quickDesc)) {
      src = replaceAll(
        src,
        quickDesc,
        "globalThis.__agyLabManaged?text('在右上角标题栏显示 AGY Lab 快捷入口，无需离开当前会话即可查看与管理。','Show an AGY Lab quick-overview button in the top-right titlebar without leaving your chat.'):" + quickDesc,
        'native-panels.js rebrand titlebar quick overview description',
      );
    }
    const stalledEn = "'No new output or progress for over 90 seconds. The model may still be thinking, or the connection may have dropped. Powertools won’t cancel the request automatically. You can stop it and try again.'";
    if (src.includes(stalledEn)) {
      src = replaceOnce(
        src,
        stalledEn,
        "(globalThis.__agyLabManaged?'No new output or progress for over 90 seconds. The model may still be thinking, or the connection may have dropped. AGY Lab won’t cancel the request automatically. You can stop it and try again.':" + stalledEn + ")",
        'native-panels.js rebrand stalled tip',
      );
    }
    const cssPromptLines = [
      [
        "'Help me customize my Antigravity UI by editing the active Agy Powertools CSS theme file.',",
        "globalThis.__agyLabManaged?'Help me customize my Antigravity UI by editing the active AGY Lab CSS theme file.':'Help me customize my Antigravity UI by editing the active Agy Powertools CSS theme file.',",
      ],
      [
        "'- Powertools dashboard: [data-agy-management-page]',",
        "globalThis.__agyLabManaged?'- AGY Lab dashboard: [data-agy-management-page]':'- Powertools dashboard: [data-agy-management-page]',",
      ],
      [
        "'请帮我通过编辑 Agy Powertools 当前主题的自定义样式文件来调整 Antigravity 界面。',",
        "globalThis.__agyLabManaged?'请帮我通过编辑 AGY Lab 当前主题的自定义样式文件来调整 Antigravity 界面。':'请帮我通过编辑 Agy Powertools 当前主题的自定义样式文件来调整 Antigravity 界面。',",
      ],
      [
        "'- Powertools 管理页：[data-agy-management-page]',",
        "globalThis.__agyLabManaged?'- AGY Lab 管理页：[data-agy-management-page]':' - Powertools 管理页：[data-agy-management-page]',".replace("' -", "'-"),
      ],
    ];
    for (const [anchor, repl] of cssPromptLines) {
      src = replaceOnce(src, anchor, repl, `native-panels.js rebrand custom CSS prompt (${anchor.slice(0, 30)})`);
    }
    const mcpZh = '含第三方 MCP 与 Powertools 子智能体 MCP';
    const mcpDesc = "text('默认关闭。开启后在所有 MCP 工具卡片（含第三方 MCP 与 Powertools 子智能体 MCP）执行完成后自动收起；运行中、等待确认、出错或手动展开的卡片不会收起。','Disabled by default. Automatically collapses all MCP tool cards (including third-party MCP and Powertools subagent MCP) after completion without collapsing running, waiting, errored, or manually expanded cards.')";
    if (src.includes(mcpDesc)) {
      src = replaceAll(
        src,
        mcpDesc,
        "globalThis.__agyLabManaged?text('默认关闭。开启后在所有 MCP 工具卡片（含第三方 MCP 与 AGY Lab 子智能体 MCP）执行完成后自动收起；运行中、等待确认、出错或手动展开的卡片不会收起。','Disabled by default. Automatically collapses all MCP tool cards (including third-party MCP and AGY Lab subagent MCP) after completion without collapsing running, waiting, errored, or manually expanded cards.'):" + mcpDesc,
        'native-panels.js rebrand MCP collapse description',
      );
    }
    const pasteDesc = "text('默认关闭。长纯文本会转为 .txt 附件。超过 1 MiB 的文本保存在 Powertools 本地数据目录，并以文件引用插入（上限 32 MiB）。','Off by default. Powertools converts long blocks of pasted plain text to .txt attachments. For text over 1 MiB and up to 32 MiB, it saves the file in the local Powertools data directory and inserts a reference to it.')";
    if (src.includes(pasteDesc)) {
      src = replaceAll(
        src,
        pasteDesc,
        "globalThis.__agyLabManaged?text('默认关闭。长纯文本会转为 .txt 附件。超过 1 MiB 的文本保存在 AGY Lab 本地数据目录，并以文件引用插入（上限 32 MiB）。','Off by default. AGY Lab converts long blocks of pasted plain text to .txt attachments. For text over 1 MiB and up to 32 MiB, it saves the file in the local AGY Lab data directory and inserts a reference to it.'):" + pasteDesc,
        'native-panels.js rebrand paste collapse description',
      );
    }
    return src;
  });

  await patchFile(path.join(libDir, 'native-ui.js'), src => {
    src = replaceOnce(
      src,
      "uiText('Powertools 需要更新','Powertools needs an update')",
      "globalThis.__agyLabManaged?uiText('AGY Lab 界面需要更新','AGY Lab UI needs an update'):uiText('Powertools 需要更新','Powertools needs an update')",
      'native-ui.js rebrand error boundary label',
    );
    src = replaceOnce(
      src,
      "`${t('回答操作')} (Powertools)`",
      "`${t('回答操作')} (${globalThis.__agyLabManaged?'AGY Lab':'Powertools'})`",
      'native-ui.js rebrand response actions aria-label',
    );
    const fromHere = "`${t('从此处新建会话')} (Powertools)`";
    if (src.includes(fromHere)) {
      src = replaceAll(
        src,
        fromHere,
        "`${t('从此处新建会话')} (${globalThis.__agyLabManaged?'AGY Lab':'Powertools'})`",
        'native-ui.js rebrand response fork item',
      );
    }
    const branchItem = "`${t('分支会话')} (Powertools)`";
    if (!src.includes(branchItem)) throw new Error('Agy Powertools adaptation anchor mismatch (native-ui.js fork menu items)');
    src = replaceAll(
      src,
      branchItem,
      "`${t('分支会话')} (${globalThis.__agyLabManaged?'AGY Lab':'Powertools'})`",
      'native-ui.js rebrand sidebar fork menu items',
    );
    return src;
  });
}
