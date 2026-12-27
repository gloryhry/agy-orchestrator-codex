// Fuse AGY Lab's native account management, model connections, environment settings, and tools
// directly into Powertools' native UI surfaces:
// - Accounts & Models tab: Google and ChatGPT accounts, quotas, and model connections
// - Settings tab -> "AGY Lab" category: Proxy, History sync, Global MCP sync/import, Diagnostics & Updates
// - Menu bar / tray shortcut routing via window.__agyLabBridge.on('open-panel', ...)
import path from 'node:path';

function patchUi(src, replaceOnce) {
  const consumeRequestedTab = "    const consumeRequestedTab=()=>{const next=requestedTab;requestedTab='';return next;};";
  src = replaceOnce(
    src,
    consumeRequestedTab,
    `    const offLabOpenPanel=globalThis.__agyLabManaged&&typeof globalThis.__agyLabBridge?.on==='function'
      ?globalThis.__agyLabBridge.on('open-panel',payload=>{
        if(disposed)return;
        const tab=(payload?.tab==='settings'||payload?.tab==='env')?'settings':'quota';
        openManagementTab(tab);
      }):null;
${consumeRequestedTab}`,
    'native-ui.js Lab open-panel listener',
  );
  return replaceOnce(
    src,
    '        disposed = true;',
    '        disposed = true; try { offLabOpenPanel?.(); } catch {}',
    'native-ui.js Lab open-panel cleanup',
  );
}

function patchPanels(src, replaceOnce) {
  src = replaceOnce(
    src,
    '    function Quotas({dashboard:quotaDashboard=null}={}){',
    `    function useLabUiReady(fnName){
      const [ready,setReady]=R.useState(()=>Boolean(globalThis.__agyLabUi?.[fnName]));
      R.useEffect(()=>{
        if(ready)return;
        const sync=()=>{if(globalThis.__agyLabUi?.[fnName])setReady(true);};
        sync();
        window.addEventListener('agy-lab-ui-ready',sync);
        return()=>window.removeEventListener('agy-lab-ui-ready',sync);
      },[ready,fnName]);
      return ready;
    }
    function LabGoogleAccountsHost({overlay,lang,onChanged,fallback}){
      const hostRef=R.useRef(null),handleRef=R.useRef(null),overlayRef=R.useRef(overlay),changedRef=R.useRef(onChanged);
      overlayRef.current=overlay;
      changedRef.current=onChanged;
      const hasUi=useLabUiReady('mountGoogleAccounts');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(!node||!hasUi||!globalThis.__agyLabUi?.mountGoogleAccounts)return;
        const handle=globalThis.__agyLabUi.mountGoogleAccounts(node,{
          lang,
          quotaOverlay:overlayRef.current,
          onChanged:()=>changedRef.current?.()
        });
        handleRef.current=handle;
        return()=>{handleRef.current=null;handle?.destroy?.();};
      },[lang,hasUi]);
      R.useEffect(()=>{handleRef.current?.updateQuota?.(overlay);},[overlay]);
      if(!hasUi)return fallback?fallback():null;
      return h('div',{ref:hostRef});
    }
    function LabChatgptAccountsHost({lang,onChanged,fallback}){
      const hostRef=R.useRef(null),changedRef=R.useRef(onChanged);
      changedRef.current=onChanged;
      const hasUi=useLabUiReady('mountChatgptAccounts');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(!node||!hasUi||!globalThis.__agyLabUi?.mountChatgptAccounts)return;
        const handle=globalThis.__agyLabUi.mountChatgptAccounts(node,{
          lang,
          onChanged:()=>changedRef.current?.()
        });
        return()=>{handle?.destroy?.();};
      },[lang,hasUi]);
      if(!hasUi)return fallback?fallback():null;
      return h('div',{ref:hostRef});
    }
    function LabModelsHost({lang,scope='api'}){
      const hostRef=R.useRef(null);
      const hasUi=useLabUiReady('mountModelsPanel');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(!node||!hasUi||!globalThis.__agyLabUi?.mountModelsPanel)return;
        const handle=globalThis.__agyLabUi.mountModelsPanel(node,{lang,scope});
        return()=>{handle?.destroy?.();};
      },[lang,hasUi,scope]);
      if(!hasUi)return h('div',{className:'pt-card p-6 text-center pt-muted'},text('正在加载 AGY Lab 模型管理…','Loading AGY Lab models…'));
      return h('div',{ref:hostRef});
    }
    function LabEnvHost({lang}){
      const hostRef=R.useRef(null);
      const hasUi=useLabUiReady('mountEnvPanel');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(!node||!hasUi||!globalThis.__agyLabUi?.mountEnvPanel)return;
        const handle=globalThis.__agyLabUi.mountEnvPanel(node,{lang,showTools:true});
        return()=>{handle?.destroy?.();};
      },[lang,hasUi]);
      if(!hasUi)return h('div',{className:'pt-card p-6 text-center pt-muted'},text('正在加载 AGY Lab 设置…','Loading AGY Lab settings…'));
      return h('div',{ref:hostRef});
    }
    function LabSubagentModelsHost({lang}){
      const hostRef=R.useRef(null);
      const hasUi=useLabUiReady('mountSubagentModelsPanel');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(!node||!hasUi||!globalThis.__agyLabUi?.mountSubagentModelsPanel)return;
        const handle=globalThis.__agyLabUi.mountSubagentModelsPanel(node,{lang});
        return()=>{handle?.destroy?.();};
      },[lang,hasUi]);
      if(!hasUi)return h('div',{className:'pt-card p-6 text-center pt-muted'},text('正在加载 AGY Lab 设置…','Loading AGY Lab settings…'));
      return h('div',{ref:hostRef});
    }
    function Quotas({dashboard:quotaDashboard=null}={}){`,
    'native-panels.js Lab React host wrappers',
  );

  src = replaceOnce(
    src,
    '      const labSectionTitle=',
    `      const liveFetchedAt=env.accountFetchedAt?.();
      const labGoogleOverlay=useMemo(()=>({
        byEmail:new Map(labGoogleAccounts.map(a=>[String(a.email||'').trim().toLowerCase(),a])),
        liveGroups,
        liveFetchedAt,
        capEmail,
        capPlan:cap.plan||'',
        usageByEmail:labUsageByGoogleEmail,
        formatMoney:money
      }),[labQuota,groups,liveFetchedAt,capEmail,cap.plan,quotaDashboard]);
      const labSectionTitle=`,
    'native-panels.js Quotas memoize labGoogleOverlay unconditionally',
  );
  src = replaceOnce(
    src,
    '        renderLabGoogleAccounts(),\n        renderLabChatgptCards(),',
    `        globalThis.__agyLabManaged&&!isRemoteSsh&&h(LabGoogleAccountsHost,{
          lang,
          overlay:labGoogleOverlay,
          onChanged:()=>{void env.refreshLabQuota?.(true);},
          fallback:renderLabGoogleAccounts
        }),
        globalThis.__agyLabManaged&&!isRemoteSsh&&h(LabChatgptAccountsHost,{
          lang,
          onChanged:()=>{void env.refreshLabQuota?.(true);env.refreshCodexQuota?.(true);},
          fallback:renderLabChatgptCards
        }),
        globalThis.__agyLabManaged&&h(LabModelsHost,{lang,scope:isRemoteSsh?'all':'api'}),`,
    'native-panels.js Quotas unified Lab accounts & quota hosts',
  );

  // Add AGY Lab environment & tools category inside Powertools Settings.
  src = replaceOnce(
    src,
    `      const sections=[
        {
          id:'general-main',`,
    `      const sections=[
        ...(globalThis.__agyLabManaged?[{
          id:'lab-subagent-models',
          category:'lab',
          custom:true,
          search:['AGY Lab','Lab',text('子代理模型限制','Subagent Model Policy'),text('子代理','Subagent'),text('子智能体','Subagents'),text('模型限制','Model Policy'),'subagent','inherit','model policy'],
          render:()=>h(LabSubagentModelsHost,{key:'lab-subagent-models',lang:options.language})
        },{
          id:'lab-environment',
          category:'lab',
          custom:true,
          search:[
            'AGY Lab','Lab','Orchestrator',text('定时复核','Scheduled Review'),text('回交','Handback'),'cadence','review',
            text('网络代理','Network Proxy'),'proxy','代理',
            text('对话记录与项目','Conversations & Projects'),'history','sync','同步','对话',
            text('MCP 与插件','MCP & Plugins'),'MCP','全局 MCP','导入 MCP','配置目录',
            text('诊断与更新','Diagnostics & Updates'),text('云端请求清单','Cloud request inventory'),
            text('导出错误信息','Export errors'),text('检查更新','Check for updates'),'inventory','errors','update','updates'
          ],
          render:()=>h(LabEnvHost,{key:'lab-environment',lang:options.language})
        }]:[]),
        {
          id:'general-main',`,
    'native-panels.js Settings AGY Lab section',
  );

  // Keep the native quota tab ID and redirect older model-tab links and saved selections.
  src = replaceOnce(
    src,
    `      const [tab,setTab]=R.useState(()=>{
        const req=env.consumeRequestedTab?.()||'';
        if(req==='subagents'){initReqSubagents=true;return readSavedUiKey('agy_powertools_page_tab',QUICK_TABS,'overview');}
        return QUICK_TABS.includes(req)?req:readSavedUiKey('agy_powertools_page_tab',QUICK_TABS,'overview');
      })`,
    `      const [tab,setTab]=R.useState(()=>{
        const req=env.consumeRequestedTab?.()||'';
        if(req==='subagents')initReqSubagents=true;
        if(globalThis.__agyLabManaged&&req==='models')return 'quota';
        if(QUICK_TABS.includes(req))return req;
        const saved=readSavedUiKey('agy_powertools_page_tab',globalThis.__agyLabManaged?[...QUICK_TABS,'models']:QUICK_TABS,'overview');
        return saved==='models'?'quota':saved;
      })`,
    'native-panels.js Page restore legacy model tab',
  );
  src = replaceOnce(
    src,
    "        const resolved=QUICK_TABS.includes(next)?next:'overview';",
    "        const resolved=globalThis.__agyLabManaged&&next==='models'?'quota':(QUICK_TABS.includes(next)?next:'overview');",
    'native-panels.js Page redirect legacy model tab',
  );
  src = replaceOnce(
    src,
    "        ['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):'额度'],",
    "        ['quota',globalThis.__agyLabManaged?text('账号与模型','Accounts & Models'):(opts.multiAccount?text('账号与额度','Accounts & Quota'):'额度')],",
    'native-panels.js Page Accounts & Models label',
  );
  return replaceOnce(
    src,
    "        ['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):text('额度','Quota')],",
    "        ['quota',globalThis.__agyLabManaged?text('账号与模型','Accounts & Models'):(opts.multiAccount?text('账号与额度','Accounts & Quota'):text('额度','Quota'))],",
    'native-panels.js QuickPopover Accounts & Models label',
  );
}

export async function adaptLabIntegration(libDir, { patchFile, replaceOnce }) {
  await patchFile(path.join(libDir, 'native-ui.js'), source => patchUi(source, replaceOnce));
  await patchFile(path.join(libDir, 'native-panels.js'), source => patchPanels(source, replaceOnce));
}
