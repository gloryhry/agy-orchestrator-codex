import { PRICING_MATCH_SOURCE } from './powertools_pricing_data.mjs';

// Declarative Pricing panel UI & styles with inline per-model USD rate editing for bundled Agy Powertools.

export const PRICING_PANEL_CSS = `
      .pt-price-actions{display:inline-flex;align-items:center;justify-content:flex-end;gap:4px}
      .pt-price-act{display:inline-grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted-foreground);cursor:pointer;transition:background-color 120ms ease,color 120ms ease}
      .pt-price-act:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 8%,transparent);color:var(--foreground)}
      .pt-price-act[data-tone=primary]{color:var(--primary)}
      .pt-price-act[data-tone=primary]:hover:not(:disabled){background:color-mix(in srgb,var(--primary) 14%,transparent)}
      .pt-price-act[data-tone=danger]:hover:not(:disabled){background:color-mix(in srgb,var(--error) 12%,transparent);color:var(--error)}
      .pt-price-act:focus-visible{outline:2px solid var(--primary);outline-offset:-1px}
      .pt-price-act:disabled{opacity:.42;cursor:not-allowed}
      .pt-price-input-wrap{display:inline-flex;align-items:center;gap:2px;height:26px;padding:0 6px;border:1px solid var(--border);border-radius:6px;background:var(--background);color:var(--muted-foreground);font-size:12px}
      .pt-price-input-wrap:focus-within{border-color:var(--primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--primary) 16%,transparent)}
      .pt-price-input{width:56px;border:0;background:transparent;color:var(--foreground);font:inherit;font-variant-numeric:tabular-nums;text-align:right;outline:none;padding:0}
      .pt-price-model-input{width:100%;min-width:160px;max-width:260px;height:26px;padding:0 8px;border:1px solid var(--border);border-radius:6px;background:var(--background);color:var(--foreground);font:inherit;font-size:12.5px;outline:none;box-sizing:border-box}
      .pt-price-model-input:focus{border-color:var(--primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--primary) 16%,transparent)}
      .pt-price-add-row{background:color-mix(in srgb,var(--primary) 5%,transparent)}
      .pt-price-input::-webkit-inner-spin-button,.pt-price-input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
      .pt-price-custom-tag{display:inline-flex;align-items:center;font-size:10.5px;line-height:16px;padding:0 6px;border-radius:4px;font-weight:var(--agy-fw-medium,500);white-space:nowrap;border:1px solid color-mix(in srgb,var(--primary) 34%,var(--border));background:color-mix(in srgb,var(--primary) 12%,transparent);color:var(--primary)}
      .pt-price-tier-tag{display:inline-flex;align-items:center;font-size:10.5px;line-height:16px;padding:0 5px;border-radius:4px;white-space:nowrap;border:1px solid var(--border);background:color-mix(in srgb,var(--secondary) 55%,transparent);color:var(--muted-foreground);cursor:help}
      .pt-price-tier-tag[data-window=peak]{background:color-mix(in srgb,var(--warning) 14%,transparent);border-color:color-mix(in srgb,var(--warning) 34%,transparent);color:var(--warning)}`;

export const PRICING_PANEL_BODY = `${PRICING_MATCH_SOURCE}
    function Pricing({dashboard}){
      const [busy,setBusy]=R.useState(false),[error,setError]=R.useState('');
      const [editingId,setEditingId]=R.useState(null);
      const [adding,setAdding]=R.useState(false);
      const [draft,setDraft]=R.useState({model:'',input:'',output:'',cache:'',cacheWrite:''});
      const [saving,setSaving]=R.useState(false);
      const catalog=env.capabilities()?.models||[],models=new Map();
      for(const config of catalog){const rawId=(config.modelId&&!/^(?:agy-ext-|MODEL_PLACEHOLDER_)/i.test(config.modelId))?config.modelId:config.label;const {id,effort}=D.modelIdentity(rawId);if(!id)continue;if(!models.has(id))models.set(id,new Set());if(effort)models.get(id).add(effort);}
      const pricingInfo=dashboard?.pricing||{};
      const rates=pricingInfo.rates||[];
      const pricingMode=activePricingMode(dashboard);
      const cur=activeCurrency();
      const formatUnitRate=val=>val==null?'-':(cur==='USD'?\`$\${val}\`:money(val));
      const seenKeys=new Set(),all=[];
      const pushModel=label=>{
        const textId=String(label||'').trim();
        if(!textId)return;
        const norm=overrideModelKey(textId)||textId.toLowerCase();
        if(seenKeys.has(norm))return;
        seenKeys.add(norm);
        all.push(textId);
      };
      for(const r of rates){
        if(r.external)continue;
        const alias=geminiCodenameAlias(r.model);
        if(!r.custom&&alias&&models.has(alias)&&!models.has(r.model))continue;
        pushModel(r.model);
      }
      for(const id of models.keys())pushModel(id);
      for(const req of (dashboard?.requests||[])){
        if(!req?.model||!String(req.model).includes('·'))continue;
        const {id}=D.modelIdentity(req.model);
        if(id)pushModel(id);
      }
      for(const r of rates){if(r.custom)pushModel(r.displayModel||r.model);}
      const hasCustom=rates.some(r=>r.custom);
      const reload=()=>Promise.all([env.refreshState?.(),env.loadDashboard(true,{refreshQuota:false})]);
      const refresh=async()=>{setBusy(true);setError('');try{await env.request('pricing.refresh');await reload();}catch(e){setError(e.message);}finally{setBusy(false);}};
      const switchMode=next=>{if(next===pricingMode)return;void env.change?.({pricingMode:next});};
      const startEdit=(id,active)=>{
        setError('');
        setAdding(false);
        setEditingId(id);
        setDraft({
          model:id,
          input:active?.input!=null?String(active.input):'',
          output:active?.output!=null?String(active.output):'',
          cache:active?.cache!=null?String(active.cache):'',
          cacheWrite:active?.cacheWrite!=null?String(active.cacheWrite):''
        });
      };
      const startAdd=()=>{
        setError('');
        setEditingId(null);
        setAdding(true);
        setDraft({model:'',input:'',output:'',cache:'',cacheWrite:''});
      };
      const cancelEdit=()=>{setEditingId(null);setAdding(false);setError('');};
      const saveEdit=async targetModel=>{
        if(saving)return;
        const modelName=String(targetModel??draft.model??'').trim();
        if(!modelName){setError(text('请填写模型名称','Enter model name'));return;}
        const reqNum=(raw,label)=>{
          const s=String(raw??'').trim();
          if(!s)throw new Error(text(\`请填写\${label}单价\`,\`Enter \${label} price\`));
          const v=Number(s);
          if(!Number.isFinite(v)||v<0||v>100000)throw new Error(text(\`\${label}单价无效\`,\`Invalid \${label} price\`));
          return v;
        };
        const optNum=(raw,label)=>{
          const s=String(raw??'').trim();
          if(!s)return null;
          const v=Number(s);
          if(!Number.isFinite(v)||v<0||v>100000)throw new Error(text(\`\${label}单价无效\`,\`Invalid \${label} price\`));
          return v;
        };
        setSaving(true);setError('');
        try{
          const payload={
            model:modelName,
            input:reqNum(draft.input,text('输入','input')),
            output:reqNum(draft.output,text('输出','output')),
            cache:optNum(draft.cache,text('缓存读取','cache read')),
            cacheWrite:optNum(draft.cacheWrite,text('缓存写入','cache write'))
          };
          await env.request('pricing.setOverride',payload);
          setEditingId(null);
          setAdding(false);
          await reload();
        }catch(e){setError(e.message||String(e));}
        finally{setSaving(false);}
      };
      const resetRow=async (id,overrideKey)=>{
        if(saving||busy)return;
        setSaving(true);setError('');
        try{
          await env.request('pricing.resetOverride',{model:overrideKey||id});
          if(editingId===id)setEditingId(null);
          await reload();
        }catch(e){setError(e.message||String(e));}
        finally{setSaving(false);}
      };
      const resetAll=async()=>{
        if(saving||busy)return;
        setSaving(true);setError('');
        try{
          await env.request('pricing.resetOverride',{all:true});
          setEditingId(null);
          setAdding(false);
          await reload();
        }catch(e){setError(e.message||String(e));}
        finally{setSaving(false);}
      };
      const svgIcon=(pathD,size=14)=>h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.9,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},...pathD.map((d,i)=>h('path',{key:i,d})));
      const editSvg=svgIcon(['M12 20h9','M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z']);
      const checkSvg=svgIcon(['M20 6 9 17l-5-5']);
      const closeSvg=svgIcon(['M18 6 6 18','M6 6l12 12']);
      const resetSvg=svgIcon(['M3 7v6h6','M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13']);
      const trashSvg=svgIcon(['M3 6h18','M8 6V4h8v2','M19 6l-1 14H6L5 6','M10 11v6','M14 11v6']);
      const renderRateInput=(field,ariaLabel,targetModel,placeholder='')=>h('td',{key:field,className:'numeric'},
        h('label',{className:'pt-price-input-wrap'},
          h('span',{'aria-hidden':true},'$'),
          h('input',{
            type:'number',min:'0',step:'any',className:'pt-price-input',
            value:draft[field],placeholder,disabled:saving,'aria-label':\`\${ariaLabel} (USD)\`,
            'data-testid':\`agy-price-input-\${field}\`,
            onChange:e=>{const v=e.target.value;setDraft(prev=>({...prev,[field]:v}));},
            onKeyDown:e=>{if(e.key==='Enter'){e.preventDefault();void saveEdit(targetModel);}else if(e.key==='Escape'){e.preventDefault();cancelEdit();}}
          })));
      return h('div',{className:'pt-stack'},
        h('div',{className:'pt-row pt-muted'},
          h('span',{'data-testid':'agy-price-unit-label'},text(\`每百万 Token 单价 (\${cur})\`,\`Price per 1M tokens (\${cur})\`)),
          h('div',{className:'pt-price-controls'},
            h('div',{className:'pt-price-mode',role:'group','aria-label':text('费用估算口径','Cost estimation basis'),'data-testid':'agy-pricing-mode'},
              h('button',{type:'button',className:'pt-price-mode-btn','aria-pressed':pricingMode==='standard','data-testid':'agy-pricing-mode-standard',onClick:()=>switchMode('standard')},text('正式标准价','Standard')),
              h('button',{type:'button',className:'pt-price-mode-btn','aria-pressed':pricingMode==='promo','data-testid':'agy-pricing-mode-promo',onClick:()=>switchMode('promo')},text('含 API 优惠','API promo'))),
            h(Uy,{variant:'secondary',size:'sm',onClick:startAdd,disabled:busy||saving||adding,'data-testid':'agy-price-add'},text('添加模型','Add model')),
            hasCustom&&h(Uy,{variant:'secondary',size:'sm',onClick:()=>{void resetAll();},disabled:busy||saving,'data-testid':'agy-price-reset-all'},text('恢复默认','Reset all')),
            h(Uy,{variant:'secondary',size:'sm',onClick:()=>{void refresh();},disabled:busy||saving,'data-testid':'agy-price-refresh'},text(busy?'正在拉取…':'重新拉取价格',busy?'Fetching…':'Fetch prices again')))),
        error&&h('div',{role:'alert',className:'pt-error-text',style:{color:'var(--pt-error-text)'}},error),
        h('div',{className:'pt-card pt-table-wrap'},
          h('table',{className:'pt-table','data-testid':'agy-price-table'},
            h('thead',null,h('tr',null,...['模型','输入','输出','缓存读取',text('缓存写入','Cache write'),''].map((label,index)=>h('th',{key:index,className:index?'numeric':''},t(label))))),
            h('tbody',null,
              adding&&h('tr',{key:'__agy_price_add__',className:'pt-price-add-row','data-testid':'agy-price-add-row'},
                h('td',null,
                  h('input',{
                    type:'text',autoFocus:true,className:'pt-price-model-input',
                    value:draft.model,disabled:saving,
                    placeholder:text('模型 ID，如 deepseek-chat','Model ID, e.g. deepseek-chat'),
                    'aria-label':text('模型名称','Model name'),
                    'data-testid':'agy-price-input-model',
                    onChange:e=>{const v=e.target.value;setDraft(prev=>({...prev,model:v}));},
                    onKeyDown:e=>{if(e.key==='Enter'){e.preventDefault();void saveEdit(null);}else if(e.key==='Escape'){e.preventDefault();cancelEdit();}}
                  })),
                renderRateInput('input',text('输入','Input'),null),
                renderRateInput('output',text('输出','Output'),null),
                renderRateInput('cache',text('缓存读取','Cache read'),null,'-'),
                renderRateInput('cacheWrite',text('缓存写入','Cache write'),null,'-'),
                h('td',{className:'numeric'},
                  h('div',{className:'pt-price-actions'},
                    h('button',{type:'button',className:'pt-price-act','data-tone':'primary','data-testid':'agy-price-save','aria-label':text('保存','Save'),'data-pt-tip':text('保存 (USD)','Save (USD)'),disabled:saving,onClick:()=>{void saveEdit(null);}},checkSvg),
                    h('button',{type:'button',className:'pt-price-act','data-testid':'agy-price-cancel','aria-label':text('取消','Cancel'),'data-pt-tip':text('取消','Cancel'),disabled:saving,onClick:cancelEdit},closeSvg)))),
              ...all.map(id=>{
              const rate=findModelRate(id,rates);
              const isCustom=Boolean(rate?.custom);
              const exactKey=overrideModelKey(id);
              const isDirectCustom=Boolean(isCustom&&(rate.overrideKey===exactKey||rate.model===exactKey));
              const isRemovableOnly=Boolean(isDirectCustom&&!rate.hasDefault&&!models.has(id));
              const hasScheduled=Boolean(!isCustom&&rate?.until&&rate?.next);
              const today=hasScheduled?pricingDate(Date.now(),rate.timeZone):'';
              const promoActive=Boolean(hasScheduled&&today<rate.until);
              const active=hasScheduled?(pricingMode==='standard'?rate.next:(today>=rate.until?rate.next:rate)):rate;
              const through=promoActive?promoThroughDate(rate.until):'';
              const efforts=[...(models.get(id)||[])].sort((a,b)=>['none','minimal','low','medium','high','xhigh','max','persistent'].indexOf(a)-['none','minimal','low','medium','high','xhigh','max','persistent'].indexOf(b));
              const tod=!isCustom&&active?.timeOfDay?resolveTimeOfDayRate(active,Date.now()):null;
              const displayRate=tod?.active||active;
              const isOrchestrator=!displayRate&&/orchestrator/i.test(id);
              const promoTagText=text(\`API 优惠至 \${through}\`,\`API promo thru \${through}\`);
              const showPromoTag=promoActive&&pricingMode==='promo';
              const promoTagTip=showPromoTag?text(\`\${rate.until} 起恢复正式标准价（输入 \${formatUnitRate(rate.next.input)} / 输出 \${formatUnitRate(rate.next.output)}）\`,\`Standard list pricing (\${formatUnitRate(rate.next.input)} in / \${formatUnitRate(rate.next.output)} out) starts \${rate.until}\`):undefined;
              const todTagText=tod?(tod.isPeak?text('当前高峰','Peak'):text('当前空闲','Off-peak')):'';
              const todTagTip=tod?text(\`高峰（北京时间周一至周五 9:00-12:00、14:00-18:00，法定节假日除外）：输入 \${formatUnitRate(tod.peak.input)} / 输出 \${formatUnitRate(tod.peak.output)} / 缓存 \${formatUnitRate(tod.peak.cache)}；空闲（其余时段，半价）：输入 \${formatUnitRate(tod.offPeak.input)} / 输出 \${formatUnitRate(tod.offPeak.output)} / 缓存 \${formatUnitRate(tod.offPeak.cache)}\`,\`Peak (Mon-Fri 09:00-12:00 & 14:00-18:00 Beijing Time, excl. CN public holidays): \${formatUnitRate(tod.peak.input)} in / \${formatUnitRate(tod.peak.output)} out / \${formatUnitRate(tod.peak.cache)} cached; Off-peak (half price): \${formatUnitRate(tod.offPeak.input)} in / \${formatUnitRate(tod.offPeak.output)} out / \${formatUnitRate(tod.offPeak.cache)} cached\`):undefined;
              const longCtx=displayRate?.longContext;
              const longThresholdK=displayRate?.longContextThreshold?Math.round(displayRate.longContextThreshold/1000):272;
              const longCtxTip=longCtx?text(\`单次输入超过 \${longThresholdK}K 按长上下文阶梯：输入 \${formatUnitRate(longCtx.input)} / 输出 \${formatUnitRate(longCtx.output)}\${longCtx.cache!=null?\` / 缓存 \${formatUnitRate(longCtx.cache)}\`:''}\`,\`Prompts >\${longThresholdK}K use long-context tier: \${formatUnitRate(longCtx.input)} in / \${formatUnitRate(longCtx.output)} out\${longCtx.cache!=null?\` / \${formatUnitRate(longCtx.cache)} cached\`:''}\`):undefined;
              const isEditing=editingId===id;
              const cacheWriteTip=displayRate?.cacheWriteTtl==='30m'?text('30 分钟缓存写入','30-minute cache write'):(displayRate?.cacheWriteTtl?text('5 分钟缓存写入','5-minute cache write'):undefined);
              return h('tr',{key:id,'data-model':id,'data-custom':isCustom?'true':undefined},
                h('td',null,
                  h('div',{className:'pt-price-model'},id),
                  (efforts.length>0||showPromoTag||isCustom||longCtx||tod)&&h('div',{className:'pt-efforts'},
                    ...efforts.map(effort=>h('span',{key:effort,className:'pt-effort','data-pt-tip':text('思考深度','Reasoning effort')},({none:'None',low:'Low',medium:'Medium',high:'High',xhigh:'XHigh',max:'Max',minimal:'Minimal',persistent:'Persistent',thinking:'Thinking'})[effort]||effort)),
                    isCustom&&h('span',{className:'pt-price-custom-tag','data-testid':'agy-price-custom-tag'},text('自定义','Custom')),
                    showPromoTag&&h('span',{className:'pt-price-promo-tag','data-active':'true','data-testid':'agy-price-promo-tag','data-pt-tip':promoTagTip},promoTagText),
                    tod&&h('span',{className:'pt-price-tier-tag','data-testid':'agy-price-tod-tag','data-window':tod.isPeak?'peak':'offpeak','data-pt-tip':todTagTip},todTagText),
                    longCtx&&h('span',{className:'pt-price-tier-tag','data-pt-tip':longCtxTip},\`>\${longThresholdK}K\`))),
                isOrchestrator
                  ?h('td',{colSpan:5,className:'numeric pt-muted'},text('按实际规划 / 执行模型计价','Priced by underlying planner / execution model'))
                  :isEditing
                    ?h(R.Fragment,null,
                      renderRateInput('input',text('输入','Input'),id),
                      renderRateInput('output',text('输出','Output'),id),
                      renderRateInput('cache',text('缓存读取','Cache read'),id,'-'),
                      renderRateInput('cacheWrite',text('缓存写入','Cache write'),id,'-'),
                      h('td',{className:'numeric'},
                        h('div',{className:'pt-price-actions'},
                          h('button',{type:'button',className:'pt-price-act','data-tone':'primary','data-testid':'agy-price-save','aria-label':text('保存','Save'),'data-pt-tip':text('保存 (USD)','Save (USD)'),disabled:saving,onClick:()=>{void saveEdit(id);}},checkSvg),
                          h('button',{type:'button',className:'pt-price-act','data-testid':'agy-price-cancel','aria-label':text('取消','Cancel'),'data-pt-tip':text('取消','Cancel'),disabled:saving,onClick:cancelEdit},closeSvg))))
                    :h(R.Fragment,null,
                      ...[displayRate?.input,displayRate?.output,displayRate?.cache,displayRate?.cacheWrite].map((value,index)=>h('td',{key:index,className:'numeric','data-pt-tip':index===3?cacheWriteTip:undefined},formatUnitRate(value))),
                      h('td',{className:'numeric'},
                        h('div',{className:'pt-price-actions'},
                          h('button',{type:'button',className:'pt-price-act','data-testid':'agy-price-edit','aria-label':text('编辑价格','Edit price'),'data-pt-tip':text('编辑单价 (USD / 1M)','Edit price (USD / 1M)'),disabled:busy||saving,onClick:()=>startEdit(id,displayRate)},editSvg),
                          isDirectCustom&&h('button',{type:'button',className:'pt-price-act','data-tone':isRemovableOnly?'danger':undefined,'data-testid':isRemovableOnly?'agy-price-delete':'agy-price-reset','aria-label':isRemovableOnly?text('删除','Delete'):text('恢复默认','Reset default'),'data-pt-tip':isRemovableOnly?text('删除自定义价格','Delete custom price'):text('恢复默认价格','Reset to default'),disabled:busy||saving,onClick:()=>{void resetRow(id,rate?.overrideKey);}},isRemovableOnly?trashSvg:resetSvg),
                          rate?.source&&h('a',{href:rate.source,target:'_blank',rel:'noopener noreferrer','aria-label':t('官方价格'),'data-pt-tip':t('官方价格'),className:'pt-price-act'},icon('open_in_new',14))))));
            })))));
    }`;
