// Fuse AGY Lab's native account management, model connections, environment settings, and tools
// directly into Powertools' native UI surfaces:
// - Quotas tab ("账号与额度"): unified multi-Google quota + account switching/import + ChatGPT management
// - Models tab ("模型"): third-party & ChatGPT subscription model connections
// - Settings tab -> "AGY Lab" category: Proxy, History sync, Global MCP sync/import, Diagnostics & Updates
// - Menu bar / tray shortcut routing via window.__agyLabBridge.on('open-panel', ...)
import path from 'node:path';

function patchUi(src, replaceOnce) {
  src = replaceOnce(
    src,
    '    const openManagementTab=tabName=>{requestedTab=tabName;emit();void adapter.router?.()?.navigate?.({to:\'/powertools\'});};',
    `    const openManagementTab=tabName=>{requestedTab=tabName;emit();void adapter.router?.()?.navigate?.({to:'/powertools'});};
    const offLabOpenPanel=globalThis.__agyLabManaged&&typeof globalThis.__agyLabBridge?.on==='function'
      ?globalThis.__agyLabBridge.on('open-panel',payload=>{
        if(disposed)return;
        const tab=payload?.tab==='models'?'models':(payload?.tab==='settings'||payload?.tab==='env'?'settings':'quota');
        openManagementTab(tab);
      }):null;`,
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
    function LabChatgptAccountsHost({lang,onFetchModels,onChanged,fallback}){
      const hostRef=R.useRef(null),fetchRef=R.useRef(onFetchModels),changedRef=R.useRef(onChanged);
      fetchRef.current=onFetchModels;
      changedRef.current=onChanged;
      const hasUi=useLabUiReady('mountChatgptAccounts');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(!node||!hasUi||!globalThis.__agyLabUi?.mountChatgptAccounts)return;
        const handle=globalThis.__agyLabUi.mountChatgptAccounts(node,{
          lang,
          onFetchModels:()=>fetchRef.current?.(),
          onChanged:()=>changedRef.current?.()
        });
        return()=>{handle?.destroy?.();};
      },[lang,hasUi]);
      if(!hasUi)return fallback?fallback():null;
      return h('div',{ref:hostRef});
    }
    function LabModelsHost({lang}){
      const hostRef=R.useRef(null);
      const hasUi=useLabUiReady('mountModelsPanel');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(!node||!hasUi||!globalThis.__agyLabUi?.mountModelsPanel)return;
        const autoFetchSiwc=Boolean(globalThis.__agyLabAutoFetchSiwc);
        globalThis.__agyLabAutoFetchSiwc=false;
        const handle=globalThis.__agyLabUi.mountModelsPanel(node,{lang,autoFetchSiwc});
        return()=>{handle?.destroy?.();};
      },[lang,hasUi]);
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
    function Quotas({dashboard:quotaDashboard=null,onOpenLabModels=null}={}){`,
    'native-panels.js Lab React host wrappers',
  );

  src = replaceOnce(
    src,
    '      return h(\'div\',{className:\'pt-stack\'},\n        section(labSectionTitle,h(TP,null,h(UP,{label:labPlanLabel,\'data-testid\':\'agy-setting-row-current-plan\',rightElement:h(PlanBadge)}))),',
    `      const labGoogleOverlay=R.useMemo(()=>({
        byEmail:new Map(labGoogleAccounts.map(a=>[String(a.email||'').trim().toLowerCase(),a])),
        liveGroups,
        capEmail,
        capPlan:cap.plan||'',
        usageByEmail:labUsageByGoogleEmail,
        formatMoney:money
      }),[labQuota,groups,capEmail,cap.plan,quotaDashboard]);
      return h('div',{className:'pt-stack'},
        section(labSectionTitle,h(TP,null,h(UP,{label:labPlanLabel,'data-testid':'agy-setting-row-current-plan',rightElement:h(PlanBadge)}))),`,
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
          onFetchModels:()=>{
            if(typeof onOpenLabModels==='function')onOpenLabModels();
            else{globalThis.__agyLabAutoFetchSiwc=true;env.openManagementTab?.('models');}
          },
          onChanged:()=>{void env.refreshLabQuota?.(true);env.refreshCodexQuota?.(true);},
          fallback:renderLabChatgptCards
        }),`,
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
          id:'lab-environment',
          category:'lab',
          custom:true,
          search:[
            'AGY Lab','Lab',text('网络代理','Network Proxy'),'proxy','代理',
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

  // Add dedicated "模型" (Models) tab to Powertools Page and rename "额度" to "账号与额度" in Lab mode.
  src = replaceOnce(
    src,
    '      const [tab,setTab]=R.useState(()=>{\n        const req=env.consumeRequestedTab?.()||\'\';\n        if(req===\'subagents\'){initReqSubagents=true;return readSavedUiKey(\'agy_powertools_page_tab\',QUICK_TABS,\'overview\');}\n        return QUICK_TABS.includes(req)?req:readSavedUiKey(\'agy_powertools_page_tab\',QUICK_TABS,\'overview\');\n      })',
    `      const pageAllowedTabs=globalThis.__agyLabManaged?['overview','requests','errors','quota','models','pricing','settings']:QUICK_TABS;
      const [tab,setTab]=R.useState(()=>{
        const req=env.consumeRequestedTab?.()||'';
        if(req==='subagents'){initReqSubagents=true;return readSavedUiKey('agy_powertools_page_tab',pageAllowedTabs,'overview');}
        return pageAllowedTabs.includes(req)?req:readSavedUiKey('agy_powertools_page_tab',pageAllowedTabs,'overview');
      })`,
    'native-panels.js Page allowed tabs with models',
  );
  src = replaceOnce(
    src,
    '        const resolved=QUICK_TABS.includes(next)?next:\'overview\';',
    '        const resolved=pageAllowedTabs.includes(next)?next:\'overview\';',
    'native-panels.js Page applyTab allowed tabs',
  );
  src = replaceOnce(
    src,
    `      const pageTabs=[
        ['overview','概览'],
        ['requests','请求事件'],
        ['errors','错误事件'],
        ['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):'额度'],
        ['pricing','价格'],
        ['settings','设置']
      ];`,
    `      const pageTabs=[
        ['overview','概览'],
        ['requests','请求事件'],
        ['errors','错误事件'],
        ['quota',(globalThis.__agyLabManaged||opts.multiAccount)?text('账号与额度','Accounts & Quota'):'额度'],
        ...(globalThis.__agyLabManaged?[['models',text('模型','Models')]]:[]),
        ['pricing','价格'],
        ['settings','设置']
      ];`,
    'native-panels.js Page tabs include models and Accounts & Quota',
  );
  return replaceOnce(
    src,
    `              :tab==='quota'?h(Quotas,{dashboard})
              :tab==='pricing'?h(Pricing,{dashboard})`,
    `              :tab==='quota'?h(Quotas,{dashboard,onOpenLabModels:()=>{globalThis.__agyLabAutoFetchSiwc=true;handleTabChange('models');}})
              :tab==='models'?h(LabModelsHost,{lang:opts.language})
              :tab==='pricing'?h(Pricing,{dashboard})`,
    'native-panels.js Page render LabModelsHost on models tab',
  );
}

export async function adaptLabIntegration(libDir, { patchFile, replaceOnce }) {
  await patchFile(path.join(libDir, 'native-ui.js'), source => patchUi(source, replaceOnce));
  await patchFile(path.join(libDir, 'native-panels.js'), source => patchPanels(source, replaceOnce));
}
