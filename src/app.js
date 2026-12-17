/* Copyright (C) 2026 Azur Promilia Planner contributors
SPDX-License-Identifier: GPL-3.0-or-later */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const data = JSON.parse($('planner-data').textContent);
  const core = window.GoldPlanner;
  const characterMap = new Map(data.characters.map(c => [c.id, c]));
  const gearMap = new Map(data.equipment.map(e => [e.id, e]));
  const sourceGroups = core.groupSources(data.sources);
  const orderedSources = sourceGroups.flatMap(group => group.sources);
  const gearSources = new Map(data.equipment.map(g => [g.id, orderedSources.filter(s => g.sourceIds.includes(s.id))]));
  const slotNames = {1:'武器',2:'上装',3:'下装',4:'头饰',5:'手饰'};
  const STORAGE_KEY = 'azur-promilia-gold-planner-v1';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const materialText = materials => materials.map(m => `${m.name} × ${m.count}`).join('、') || '无记录';
  const costText = source => source.stamina !== null ? `${source.stamina} 体力` : materialText(source.costs || []);
  const sourceTag = key => `<span class="source-tag" data-category="${key}">${core.SOURCE_CATEGORIES[key]}</span>`;
  function sourceTitle(source) {
    const tier = ({5:'Ⅴ',6:'Ⅵ'})[source.difficulty] || source.difficulty;
    const key = core.sourceCategory(source);
    return source.dungeonName.trim() + (core.SOURCE_CATEGORIES[key].endsWith(tier) ? '' : ' ' + tier);
  }
  const sourceText = source => core.SOURCE_CATEGORIES[core.sourceCategory(source)] + '：' + sourceTitle(source);
  function equipmentSources(gear, search) {
    const sources = gearSources.get(gear.id);
    const daily = sources.filter(s => s.kind === 'dungeon');
    const others = sources.filter(s => s.kind !== 'dungeon');
    const tags = [...new Set(others.map(core.sourceCategory))].map(sourceTag).join('');
    const matched = search && others.filter(s => s.dungeonName.trim().includes(search));
    return `<span class="gear-sources">
      ${daily.length ? `<span>${sourceTag('daily')}${esc(daily.map(sourceTitle).join('、'))}</span>` : ''}
      ${tags ? `<span>${tags}</span>` : ''}
      ${matched.length ? `<span>${esc(matched.map(sourceText).join('、'))}</span>` : ''}
    </span>`;
  }
  const displayName = char => data.characters.filter(c => c.name === char.name).length > 1 ? `${char.name} · ${char.id}` : char.name;
  function picture(item, className) {
    return item?.icon ? `<img class="${className}" src="${esc(item.icon)}" alt="${esc(item.name)}" loading="lazy">` : `<span class="${className} fallback" aria-hidden="true">${esc(item?.name?.slice(0,1) || '＋')}</span>`;
  }
  let state = core.emptyState(), activeTab = 'routes', currentPlan, pickerMode, pickerChar, pickerSlot = 1, toastTimer;
  let inventorySearch = '';
  const expanded = new Set();
  function toast(message) {
    $('toast').textContent = message; $('toast').hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4200);
  }
  let initialMessage = '', migrateSavedPlan = false;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const raw = JSON.parse(saved);
      const normalized = core.normalizeState(raw, data);
      state = normalized.state;
      migrateSavedPlan = Object.hasOwn(raw, 'maxDifficulty') || Object.hasOwn(raw, 'includeCrisis');
      initialMessage = normalized.warnings.join(' ');
    }
  } catch (error) {
    initialMessage = '无法读取上次方案，可从导出的 JSON 恢复。' + error.message;
    $('save-status').textContent = '本地存储不可用或数据损坏，请导出备份';
  }
  state.roster.forEach(r => expanded.add(r.charId));
  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      $('save-status').textContent = '已自动保存 · ' + new Date().toLocaleTimeString('zh-CN', {hour:'2-digit',minute:'2-digit'});
    } catch {
      $('save-status').textContent = '浏览器未能保存，请导出方案备份';
      toast('浏览器未能保存方案，请使用“导出方案”备份。');
    }
  }
  function mutate(team = true) { save(); render(team); }
  function renderCategories() {
    for (const input of $('source-categories').querySelectorAll('input')) {
      input.checked = state.enabledCategories.includes(input.dataset.sourceCategory);
    }
    const excluded = state.excludedSources.length;
    const available = currentPlan.availableCount;
    const matched = currentPlan.routes.length;
    $('excluded-count').textContent = !state.enabledCategories.length ? '未选类别，已暂停刷取规划' :
      `已启用 ${available} 个入口${currentPlan.missing ? ' · 匹配 ' + matched + ' 个' : ''}${excluded ? ' · 已排除 ' + excluded + ' 个' : ''}`;
  }
  function clearPlanView() {
    expanded.clear();activeTab='routes';inventorySearch='';
    pickerMode=undefined;pickerChar=undefined;pickerSlot=1;
    if($('picker').open)$('picker').close();
    $('import-file').value='';
    clearTimeout(toastTimer);$('toast').hidden=true;
  }
  function renderStats() {
    const p = currentPlan;
    const stats = [
      ['规划角色',p.characterCount,'可同时安排多个角色',''],
      ['目标装备',p.total,`${p.needs.length} 种金装 · 每人独立计数`,''],
      ['尚缺份数',p.missing,`已满足 ${p.acquired} / ${p.total} 份`,'accent'],
      ['可刷副本',p.routes.length,`${p.unresolved.length} 种暂无可用刷取路线`,'']
    ];
    $('stats').innerHTML = stats.map(([label,value,note,cls])=>`<div class="stat ${cls}"><div><span class="stat-label">${label}</span><small>${note}</small></div><strong>${value}</strong></div>`).join('');
    $('route-count').textContent = p.routes.length;
    $('need-count').textContent = p.needs.length;
  }
  function rosterStatus(row) {
    const c = characterMap.get(row.charId);
    const theory = c.presets.theory.find(p => p.id === row.preset);
    const label = theory ? (c.presets.theory.length > 1 ? theory.name : '理论配装') : row.preset === 'custom' ? '自定义' : '系统推荐';
    const acquired = currentPlan.needs.flatMap(n=>n.consumers).filter(n=>n.charId === c.id && n.acquired).length;
    const chosen = Object.values(row.slots).filter(Boolean).length;
    return `${c.element} · ${label} · ${row.enabled ? `${acquired}/${chosen} 已满足` : '暂不规划'}`;
  }
  function renderRoster() {
    if (!state.roster.length) {
      $('roster').innerHTML = `<div class="empty empty-mini"><span class="empty-symbol">✧</span><h3>为你的队伍选好目标</h3><p>${data.characters.length} 条可用角色记录<br>系统推荐 · 已有理论 · 自定义</p><button class="primary" data-action="add">选择第一个角色</button></div>`;
      return;
    }
    $('roster').innerHTML = state.roster.map((r, index) => {
      const c = characterMap.get(r.charId);
      const preset = [...c.presets.system,...c.presets.theory].find(p => p.id === r.preset);
      return `<details class="character${r.enabled?'':' disabled'}" data-character="${c.id}" ${expanded.has(c.id)?'open':''}>
        <summary><input type="checkbox" data-enabled="${c.id}" aria-label="将${esc(displayName(c))}纳入规划" ${r.enabled?'checked':''}>${picture(c,'portrait')}<div class="character-title"><h3>${esc(displayName(c))}</h3><small>${esc(rosterStatus(r))}</small></div><span class="chevron">⌄</span></summary>
        <div class="character-body"><div class="character-options"><button class="preset-button${r.preset.startsWith('system')?' selected':''}" data-action="preset" data-char="${c.id}" data-kind="system">系统推荐</button><button class="preset-button${r.preset.startsWith('theory')?' selected':''}" data-action="preset" data-char="${c.id}" data-kind="theory" ${c.presets.theory.length > 1 ? 'aria-haspopup="dialog"' : c.presets.theory.length ? '' : 'disabled title="该角色暂无理论配装，可使用系统推荐或自定义"'}>${c.presets.theory.length > 1 ? '理论配装 ▾' : c.presets.theory.length ? '理论配装' : '理论暂缺'}</button><button class="preset-button${r.preset === 'custom'?' selected':''}" data-action="custom" data-char="${c.id}">自定义</button></div>
        ${core.SLOTS.map(slot => { const g = gearMap.get(r.slots[slot]); return `<div class="gear-slot"><button class="gear-row" data-action="edit-slot" data-char="${c.id}" data-slot="${slot}" aria-label="为${esc(displayName(c))}选择${slotNames[slot]}"><span class="slot-tag">${slotNames[slot]}</span>${picture(g,'gear-icon')}<span><strong>${esc(g?.name || '留空')}</strong><small>${esc(g?.setName || (g ? '无套装' : '不参与本次规划'))}</small></span><span class="edit-hint">${g?'更换':'选择'} ›</span></button><button class="clear-slot" data-action="clear-slot" data-char="${c.id}" data-slot="${slot}" aria-label="清空${esc(displayName(c))}的${slotNames[slot]}" ${g?'':'disabled'}>清空</button></div>`; }).join('')}
        <div class="preset-note">${preset ? `${esc(preset.name)}<details><summary>适用范围</summary>${esc(preset.note)}</details>` : '自定义方案，可只选需要的装备；留空槽位不参与规划。更换或清空后自动更新。'}</div>
        <div class="character-actions"><button class="text-button" data-action="move" data-char="${c.id}" data-direction="-1" ${index===0?'disabled':''}>↑ 提前</button><button class="text-button" data-action="move" data-char="${c.id}" data-direction="1" ${index===state.roster.length-1?'disabled':''}>↓ 后移</button><button class="text-button remove" data-action="remove" data-char="${c.id}">移除角色</button></div></div></details>`;
    }).join('');
    $('roster').querySelectorAll('details[data-character]').forEach(d => d.addEventListener('toggle',()=>{
      if (d.open) expanded.add(Number(d.dataset.character)); else expanded.delete(Number(d.dataset.character));
    }));
  }
  function welcome() {
    return `<div class="empty"><span class="empty-symbol">✦</span><h3>${state.roster.length?'勾选角色后开始规划':'你的金装路线，从这里开始'}</h3><p>选好角色和目标装备后，这里会合并全队缺口，优先安排能同时满足多名角色的副本。</p><div class="welcome-steps"><span>01 选配装</span><span>→</span><span>02 填库存</span><span>→</span><span>03 一起刷</span></div>${!state.roster.length?'<button class="primary" data-action="example">看看小玉与末音的示例</button>':''}</div>`;
  }
  function renderRoutes() {
    const p = currentPlan;
    if (!p.characterCount) return welcome();
    let html = '';
    if (p.emptySlots) html += `<p class="result-note">已留空 ${p.emptySlots} 个槽位，仅统计已选装备，无需补齐五件。</p>`;
    if (!p.total) return html + '<div class="empty"><h3>当前没有装备获取目标</h3><p>所有槽位均可留空；选择任意一件装备即可开始规划，也可以一键应用推荐。</p></div>';
    if (!p.missing) return html + '<div class="empty"><span class="empty-symbol">✓</span><h3>当前目标已全部满足</h3><p>已持有的份数足够覆盖这些角色已选装备的需求。</p></div>';
    if (p.unresolved.length) {
      const nextStep = state.enabledCategories.length ? '可调整上方类别或“可刷副本设置”，也可查看锻造参考。' : '勾选上方任一类别即可恢复刷取规划。';
      html += `<div class="notice">${p.unresolved.length} 种装备暂无可用刷取路线<p>${p.unresolved.map(n=>`<button class="text-button" data-action="gear-info" data-gear="${n.gearId}">${esc(gearMap.get(n.gearId).name)}</button> × ${n.missing}`).join('、')}。${nextStep}</p></div>`;
    }
    if (!p.routes.length) return html;
    html += '<p class="result-note">每个副本列出可掉落的所缺装备。相同装备可任选一个来源，缺口只计一次。数量表示全队尚缺份数。</p>';
    html += '<div class="route-list">' + p.routes.map((route,index) => {
      const s = route.source;
      const key = core.sourceCategory(s);
      return `<article class="route${route.targets.length > 2 ? ' wide' : ''}" data-category="${key}" data-source="${esc(s.id)}">
        <div class="route-head"><span class="route-number">${String(index+1).padStart(2,'0')}</span>
          <div class="route-title"><h3>${sourceTag(key)}<span>${esc(sourceTitle(s))}</span></h3><small>推荐等级 ${esc(s.level || '未记录')}</small></div>
          <div class="cost">${esc(costText(s))}<small>每次领取宝箱</small></div>
        </div>
      <div class="route-targets">${route.targets.map(n => { const g = gearMap.get(n.gearId); return `<div class="target">${picture(g,'gear-icon')}<div class="target-info"><button class="text-button" data-action="gear-info" data-gear="${g.id}"><strong>${esc(g.name)}</strong></button><small>${esc(n.consumers.filter(c=>!c.acquired).map(c=>displayName(characterMap.get(c.charId))).join('、'))} · ${slotNames[g.slot]}</small></div><span class="amount">× ${n.missing}</span></div>`; }).join('')}</div>
      <div class="route-foot"><span>${route.targets.length} 种装备 · 覆盖 ${route.characterIds.length} 名角色</span><button data-action="exclude-source" data-source="${esc(s.id)}">暂时不刷此副本</button></div></article>`;
    }).join('') + '</div>';
    return html;
  }
  function inventorySource(need) {
    if (!need.missing) return '';
    const sources = gearSources.get(need.gearId).filter(s => core.sourceEnabled(state, s));
    if (!sources.length) return '暂无可刷副本';
    return core.groupSources(sources).filter(group => group.sources.length).map(group =>
      `<span>${sourceTag(group.key)}${esc(group.sources.map(sourceTitle).join('、'))}</span>`).join('');
  }
  function renderInventory() {
    if (!currentPlan.characterCount) return welcome();
    const needs = currentPlan.needs.filter(n => {
      const g = gearMap.get(n.gearId);
      return `${g.name} ${g.setName} ${n.consumers.map(c=>c.name).join(' ')}`.toLowerCase().includes(inventorySearch.toLowerCase());
    });
    return `<p class="result-note">填写已有总份数（包含角色正在穿戴的装备）。同一件装备被多名角色选择时，按人数累加需求；有限库存优先分配给左侧靠前的角色。已有库存会保留，移除角色不会删除库存。</p><div class="panel inventory"><div class="inventory-filters"><input id="inventory-search" type="search" value="${esc(inventorySearch)}" placeholder="查找装备、套装或角色" aria-label="搜索需求与库存"></div><table class="inventory-table"><thead><tr><th>金装 / 需求角色 / 可刷副本</th><th>需求</th><th>已有总数</th><th>尚缺</th><th>记录掉落</th></tr></thead><tbody>${needs.map(n=>{const g=gearMap.get(n.gearId);return `<tr><td><div class="item-name">${picture(g,'gear-icon')}<span><button class="text-button" data-action="gear-info" data-gear="${g.id}">${esc(g.name)}</button><small>${esc(n.consumers.map(c=>displayName(characterMap.get(c.charId))).join('、'))}</small><span class="inventory-source" data-inventory-source="${g.id}">${inventorySource(n)}</span></span></div></td><td>${n.total}</td><td><input type="number" min="0" max="9999" step="1" data-owned="${g.id}" aria-label="${esc(g.name)}已有总数" value="${n.owned}"></td><td data-missing="${g.id}" class="${n.missing?'missing':'done'}">${n.missing || '✓'}</td><td><button class="add-one" data-action="add-owned" data-gear="${g.id}">获得 +1</button></td></tr>`;}).join('')}</tbody></table>${needs.length?'':'<p class="hint">没有匹配的装备。</p>'}</div>`;
  }
  function forgeSummary() {
    const queue = core.craftQueue(state,data);
    return queue.entries.length ? `<div class="panel forge-card"><h3>锻造队列 · 共 ${queue.entries.reduce((s,e)=>s+e.attempts,0)} 次尝试</h3><div class="material-list">${queue.materials.map(m=>`<span>${esc(m.name)} × ${m.count}</span>`).join('')}</div><p>仅合计固定基础材料。下方可选材料与定向费用尚未计入；队列独立保存，角色变更后请调整尝试次数。</p></div>` : '';
  }
  function forgeDetail(f, attempts) {
    return `<summary>可选材料、定向费用与配方说明</summary><p>定向额外费用：${esc(materialText(f.directedCosts || []))}${attempts?'；按当前次数合计 '+esc(materialText((f.directedCosts||[]).map(m=>({...m,count:m.count*attempts})))):''}。</p>${(f.optionalMaterialGroups||[]).map((group,index)=>`<p>可选材料 ${index+1}（每次从以下方案选一）：${group.options.map(option=>esc(materialText(option))).join(' / ')}${attempts?'。当前 '+attempts+' 次尝试，每种方案的数量需乘 '+attempts+'。':''}</p>`).join('')}<p>${esc(f.note)}</p>`;
  }
  function updateCraftInput(el, finalize = false) {
    const attempts=core.count(el.value), previous=core.count(state.craftAttempts[el.dataset.craft]);state.craftAttempts[el.dataset.craft]=attempts;
    if(finalize)el.value=attempts;
    save();
    if(previous===attempts)return;
    $('forge-summary').innerHTML=forgeSummary();
    const recipe=data.equipment.flatMap(g=>g.forge||[]).find(f=>String(f.id)===el.dataset.craft);
    document.querySelector(`[data-craft-detail="${el.dataset.craft}"]`).innerHTML=forgeDetail(recipe,attempts);
  }
  function renderForge() {
    const recipes = new Map();
    const missingIds = new Set(currentPlan.needs.filter(n=>n.missing).map(n=>n.gearId));
    for (const gear of data.equipment) for (const recipe of gear.forge || []) {
      if (!missingIds.has(gear.id) && !state.craftAttempts[recipe.id]) continue;
      if (!recipes.has(recipe.id)) recipes.set(recipe.id,{recipe,targets:[]});
      if (missingIds.has(gear.id)) recipes.get(recipe.id).targets.push(gear.name);
    }
    let html = '<p class="result-note">以下配方可产出目标金装。填写“尝试次数”可汇总基础材料；这不是目标装备的保证产出次数。可选材料每组选一，定向费用另计。</p>';
    html += `<div id="forge-summary">${forgeSummary()}</div>`;
    if (!recipes.size) return html + '<div class="empty"><span class="empty-symbol">◇</span><h3>暂无待锻造的目标</h3><p>添加角色并选择未获得的装备后，将显示关联配方。</p></div>';
    html += [...recipes.values()].sort((a,b)=>a.recipe.id-b.recipe.id).map(({recipe:f,targets})=>{
      const attempts = core.count(state.craftAttempts[f.id]);
      return `<article class="panel forge-card"><div class="forge-title"><div><h3>${esc(f.name)}</h3><p>${targets.length?'可产出目标：'+esc(targets.join('、')):'已保存的锻造队列'}</p></div><label>尝试次数 <input type="number" min="0" max="9999" step="1" data-craft="${f.id}" value="${attempts}" aria-label="${esc(f.name)}锻造尝试次数"></label></div><div class="material-list">${f.materials.map(m=>`<span>${esc(m.name)} × ${m.count} / 次</span>`).join('')}</div><details data-craft-detail="${f.id}">${forgeDetail(f,attempts)}</details></article>`;
    }).join('');
    return html;
  }
  function render(team = true) {
    currentPlan = core.plan(state,data);
    renderStats();
    if (team) renderRoster();
    $('objective').value = state.objective;
    renderCategories();
    $('result-content').innerHTML = activeTab === 'inventory' ? renderInventory() : activeTab === 'forge' ? renderForge() : renderRoutes();
    document.querySelectorAll('[data-tab]').forEach(el=>{ el.classList.toggle('active',el.dataset.tab === activeTab); el.setAttribute('aria-selected',String(el.dataset.tab === activeTab)); });
  }
  function openPicker(mode, charId, slot=1) {
    pickerMode = mode; pickerChar = charId; pickerSlot = slot;
    const c = characterMap.get(charId);
    const headings = {
      characters: ['BUILD YOUR ROSTER', '添加规划角色'],
      equipment: ['CHOOSE YOUR EQUIPMENT', '自定义金装'],
      theory: ['EQUIPMENT PRESETS', '理论配装'],
      sources: ['AVAILABLE SOURCES', '可刷副本设置'],
    };
    const [kicker, title] = headings[mode];
    $('picker-kicker').textContent = kicker;
    $('picker-title').textContent = c ? displayName(c) + ' · ' + title : title;
    if (mode === 'characters') $('picker-tools').innerHTML = '<div class="picker-controls"><input id="picker-search" type="search" placeholder="搜索角色名称或元素" aria-label="搜索角色"></div>';
    else if (mode === 'equipment') $('picker-tools').innerHTML = `<div class="picker-controls"><input id="picker-search" type="search" placeholder="搜索装备、套装或获取途径" aria-label="搜索金装"><select id="picker-slot" aria-label="选择装备槽位">${core.SLOTS.map(s=>`<option value="${s}" ${s===slot?'selected':''}>${slotNames[s]}</option>`).join('')}</select></div><p class="result-note">选择金装或将当前槽位设为空，立即更新规划；无需选五件。</p>`;
    else if (mode === 'theory') {
      $('picker-tools').innerHTML = '<p class="result-note">按队伍和技能阶段选择。应用后将替换该角色的五个槽位，保留已有库存。</p>';
    } else {
      const filters = [{key:'all',label:'全部',sources:orderedSources}, ...sourceGroups];
      $('picker-tools').innerHTML = `<div class="source-filters" role="group" aria-label="按类别查看副本">
        ${filters.map(({key,label,sources}) => `<button data-action="filter-sources" data-source-filter="${key}" data-category="${key}" aria-pressed="${key === 'all'}">${label} <span>${sources.length}</span></button>`).join('')}
        </div><div class="source-toolbar"><p>分类仅筛选列表。勾选已解锁的入口，规划时只使用主页开启的类别。</p>
        <button class="text-button" data-action="reset-sources">恢复全部入口</button></div>`;
    }
    $('picker').dataset.mode = mode;
    renderPicker();
    if (!$('picker').open) $('picker').showModal();
    $('picker').scrollTop = 0;
    $('picker-search')?.focus();
  }
  function renderSourceList() {
    const filter = $('picker-tools').querySelector('[data-source-filter][aria-pressed="true"]').dataset.sourceFilter;
    $('picker-content').innerHTML = sourceGroups.filter(g => filter === 'all' || filter === g.key).map(({key,sources}) =>
      `<section class="source-group" data-category="${key}" aria-labelledby="group-${key}">
        <h3 id="group-${key}">${sourceTag(key)}<small>${state.enabledCategories.includes(key) ? '已开启' : '主页未开启'}</small></h3>
        <div class="source-list">${sources.map(s =>
          `<label class="source-choice">
            <input type="checkbox" data-source-enabled="${esc(s.id)}" ${state.excludedSources.includes(s.id) ? '' : 'checked'}>
            <span><strong>${esc(sourceTitle(s))}</strong><small>${esc(costText(s))} / 次 · 推荐等级 ${esc(s.level || '未记录')}</small></span>
          </label>`).join('')}</div>
      </section>`).join('');
    $('picker-content').scrollTop = 0;
  }
  function renderPicker() {
    const search = ($('picker-search')?.value || '').trim().toLowerCase();
    if (pickerMode === 'characters') {
      const matches = data.characters.filter(c=>`${c.name} ${c.id} ${c.element}`.toLowerCase().includes(search));
      $('picker-content').innerHTML = `<div class="character-grid">${matches.map(c=>{const added=state.roster.some(r=>r.charId === c.id);return `<button class="character-choice" data-action="choose-character" data-char="${c.id}" ${added?'disabled':''}>${picture(c,'portrait')}<strong>${esc(displayName(c))}</strong><small>${added?'已添加':esc(c.element)+' · '+(c.presets.theory.length?'有理论配装':'系统推荐可用')}</small></button>`;}).join('')}</div>${matches.length?'':'<div class="empty">没有匹配的角色。</div>'}`;
    } else if (pickerMode === 'equipment') {
      const row = state.roster.find(r=>r.charId === pickerChar);
      const matches = data.equipment.filter(g => g.slot === pickerSlot &&
        [g.name, g.setName, g.id, ...g.ways, ...gearSources.get(g.id).map(sourceText)].join(' ').toLowerCase().includes(search));
      $('picker-content').innerHTML = `<div class="picker-clear"><span>当前${slotNames[pickerSlot]}：${esc(gearMap.get(row.slots[pickerSlot])?.name || '留空，不参与规划')}</span><button class="quiet" data-action="clear-picker-slot" ${row.slots[pickerSlot]?'':'disabled'}>将${slotNames[pickerSlot]}设为空</button></div><div class="equipment-grid">${matches.map(g=>`<button class="equipment-choice${row.slots[pickerSlot]===g.id?' selected':''}" data-action="choose-gear" data-gear="${g.id}">${picture(g,'gear-icon')}<strong>${esc(g.name)}</strong><small>${esc(g.setName)} · ${slotNames[g.slot]}</small>${equipmentSources(g,search)}</button>`).join('')}</div>${matches.length?'':'<div class="empty">没有匹配的金装。</div>'}`;
    } else if (pickerMode === 'sources') {
      renderSourceList();
    } else if (pickerMode === 'theory') {
      const char = characterMap.get(pickerChar);
      const selected = state.roster.find(r => r.charId === pickerChar).preset;
      $('picker-content').innerHTML = `<div class="theory-list">${char.presets.theory.map(preset =>
        `<section class="theory-choice"><div class="panel-heading">
          <h3>${esc(preset.name)}</h3>
          <button class="${preset.id === selected ? 'quiet' : 'primary'}" data-action="apply-theory" data-char="${char.id}" data-preset="${esc(preset.id)}" ${preset.id === selected ? 'disabled' : ''}>${preset.id === selected ? '已应用' : '应用此套'}</button>
        </div>
        <div class="theory-gear">${core.SLOTS.map(slot => {
          const g = gearMap.get(preset.slots[slot]);
          return `<span>${picture(g,'gear-icon')}${esc(g.name)}</span>`;
        }).join('')}</div>
        <p>${esc(preset.note)}</p></section>`).join('')}</div>`;
    }
  }
  function gearInfo(id) {
    const g = gearMap.get(id); if (!g) return;
    pickerMode = 'info';
    $('picker').dataset.mode = pickerMode;
    $('picker-kicker').textContent = 'EQUIPMENT & ACQUISITION';
    $('picker-title').textContent = g.name;
    $('picker-tools').innerHTML = `<div class="target">${picture(g,'gear-icon')}<p class="hint">${esc(g.setName || '无套装')} · ${slotNames[g.slot]}</p></div>`;
    const otherWays = g.ways.filter(way => !way.startsWith('委托-'));
    $('picker-content').innerHTML = `<h3>可重复刷取来源</h3>
      <div class="source-list gear-source-list">${gearSources.get(g.id).map(s => {
        const key = core.sourceCategory(s);
        const status = state.excludedSources.includes(s.id) ? '已排除' :
          !state.enabledCategories.includes(key) ? '类别未开启' : '已纳入';
        return `<div class="source-choice" data-category="${key}"><div>
          <div class="source-line">${sourceTag(key)}<strong>${esc(sourceTitle(s))}</strong></div>
          <small>${esc(costText(s))} / 次 · ${status}</small></div></div>`;
      }).join('')}</div>
      <details class="method"><summary>其他获取途径</summary><p>${otherWays.map(esc).join('、')}</p>${g.extras.map(text=>`<p class="hint">${esc(text)}</p>`).join('')}</details>`;
    if (!$('picker').open) $('picker').showModal();
    $('picker').scrollTop = 0;
  }
  function clearSlot(charId, slot) {
    const row = state.roster.find(r=>r.charId===charId);
    if (!row || !core.SLOTS.includes(slot)) return;
    delete row.slots[slot];
    row.preset = 'custom';
    mutate();
    toast(`已清空${displayName(characterMap.get(charId))}的${slotNames[slot]}，该槽位不参与规划。`);
  }
  function example() {
    for (const id of [101010,109001]) {core.addCharacter(state,characterMap.get(id));expanded.add(id);}
    mutate(); toast('已添加小玉与末音，默认采用系统推荐。可切换理论配装。');
  }
  function download(filename, content, type) {
    const blob = new Blob([content],{type}), url = URL.createObjectURL(blob);
    const link = document.createElement('a'); link.href=url; link.download=filename; document.body.appendChild(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function exportPlan() {
    const p = currentPlan;
    const lines = ['蓝色星原 · 金装获取规划', `角色 ${p.characterCount} / 目标 ${p.total} 份 / 尚缺 ${p.missing} 份`, '', '角色与目标'];
    state.roster.filter(r=>r.enabled).forEach(r=>{
      const c = characterMap.get(r.charId);
      const preset = c.presets.theory.find(p => p.id === r.preset);
      lines.push(displayName(c) + (preset ? '（' + preset.name + '）' : '') + '：' + core.SLOTS.map(s=>slotNames[s]+'='+ (gearMap.get(r.slots[s])?.name||'留空（不参与规划）')).join('；'));
    });
    lines.push('', '纳入规划：' + (state.enabledCategories.map(key => core.SOURCE_CATEGORIES[key]).join('、') || '未选类别'));
    lines.push('', `可刷副本（${state.objective==='priority'?'角色顺序优先':'覆盖优先'}，同一件装备的缺口只计一次）`);
    p.routes.forEach((r,i)=>lines.push(`${i+1}. ${sourceText(r.source)} / ${costText(r.source)}每次 / 覆盖${r.characterIds.length}人`,...r.targets.map(n=>`   ${gearMap.get(n.gearId).name} × ${n.missing}：${n.consumers.filter(c=>!c.acquired).map(c=>displayName(characterMap.get(c.charId))).join('、')}`)));
    if(p.unresolved.length) lines.push('', '暂无可用刷取路线：'+p.unresolved.map(n=>`${gearMap.get(n.gearId).name} × ${n.missing}`).join('；'));
    lines.push('', '库存清单',...p.needs.map(n=>`${gearMap.get(n.gearId).name}：需求${n.total} / 已有${n.owned} / 缺${n.missing}`));
    const queue=core.craftQueue(state,data);
    if(queue.entries.length) lines.push('', '锻造队列（尝试次数，不保证产出）',...queue.entries.map(e=>`${e.recipe.name}：${e.attempts}次；定向额外费用/次：${materialText(e.recipe.directedCosts||[])}；可选材料/次：${(e.recipe.optionalMaterialGroups||[]).map(g=>g.options.map(materialText).join(' 或 ')).join('；')}`),'基础材料合计：'+materialText(queue.materials));
    lines.push('',`留空槽位：${p.emptySlots}（不参与规划，无需补齐五件）。数据版本${data.meta.resourceVersion}。掉率未知，不估算毕业次数。历史理论配装未按当前版本重算，适用范围可在角色卡片内查看。`);
    download('金装获取清单.txt','\uFEFF'+lines.join('\r\n'),'text/plain;charset=utf-8');
  }
  document.addEventListener('click', event => {
    const tab = event.target.closest('[data-tab]');
    if (tab) {activeTab=tab.dataset.tab;render(false);return;}
    const button = event.target.closest('button[data-action]'); if (!button) return;
    const action=button.dataset.action, id=Number(button.dataset.char), gearId=Number(button.dataset.gear);
    const r=state.roster.find(r=>r.charId===id);
    if(action==='add')openPicker('characters');
    if(action==='example')example();
    if(action==='choose-character'){core.addCharacter(state,characterMap.get(id));expanded.add(id);mutate();renderPicker();toast(`已添加${displayName(characterMap.get(id))}，可以继续添加其他角色。`);}
    if(action==='preset'||action==='apply-theory'){
      const presets = characterMap.get(id).presets[button.dataset.kind || 'theory'];
      if (button.dataset.kind === 'theory' && presets.length > 1) return openPicker('theory',id);
      const preset = action === 'apply-theory' ? presets.find(p => p.id === button.dataset.preset) : presets[0];
      if(preset){
        r.slots={...preset.slots};r.preset=preset.id;
        if (action === 'apply-theory') $('picker').close();
        mutate();toast(`已应用${preset.name}`);
      }
    }
    if(action==='custom'||action==='edit-slot')openPicker('equipment',id,Number(button.dataset.slot)||1);
    if(action==='clear-slot')clearSlot(id,Number(button.dataset.slot));
    if(action==='clear-picker-slot'){clearSlot(pickerChar,pickerSlot);$('picker').close();}
    if(action==='choose-gear'){
      const row=state.roster.find(r=>r.charId===pickerChar), g=gearMap.get(gearId);
      if(g.slot===pickerSlot){row.slots[pickerSlot]=g.id;row.preset='custom';mutate();$('picker').close();toast(`已选择${g.name}，获取计划已更新。`);}
    }
    if(action==='remove'){state.roster=state.roster.filter(r=>r.charId!==id);expanded.delete(id);mutate();}
    if(action==='move'){const index=state.roster.findIndex(r=>r.charId===id),next=index+Number(button.dataset.direction);if(next>=0&&next<state.roster.length){[state.roster[index],state.roster[next]]=[state.roster[next],state.roster[index]];mutate();}}
    if(action==='gear-info')gearInfo(gearId);
    if(action==='add-owned'){state.owned[gearId]=core.count(core.count(state.owned[gearId])+1);mutate();}
    if(action==='exclude-source'){state.excludedSources.push(button.dataset.source);mutate(false);toast('已排除此副本入口，可在“可刷副本设置”中恢复。');}
    if(action==='filter-sources'){
      $('picker-tools').querySelectorAll('[data-source-filter]').forEach(el=>el.setAttribute('aria-pressed',String(el === button)));
      renderSourceList();
    }
    if(action==='reset-sources'){
      state.excludedSources=[];
      $('picker-content').querySelectorAll('[data-source-enabled]').forEach(input=>{input.checked=true;});
      mutate(false);
    }
  });
  document.addEventListener('change', event => {
    const el=event.target;
    if(el.matches('[data-enabled]')){state.roster.find(r=>r.charId===Number(el.dataset.enabled)).enabled=el.checked;mutate();}
    if(el.matches('[data-owned]')){
      state.owned[Number(el.dataset.owned)]=core.count(el.value);el.value=state.owned[Number(el.dataset.owned)];save();
      currentPlan=core.plan(state,data);renderStats();renderCategories();
      // Keep the input and the next click/Tab target alive during native blur.
      for(const n of currentPlan.needs) {
        const cell = document.querySelector(`[data-missing="${n.gearId}"]`);
        if (!cell) continue;
        cell.textContent = n.missing || '✓';
        cell.className = n.missing ? 'missing' : 'done';
        document.querySelector(`[data-inventory-source="${n.gearId}"]`).innerHTML = inventorySource(n);
      }
      // Only update the roster's status text; rebuilding it on blur could also swallow a preset click.
      document.querySelectorAll('[data-character]').forEach(card => {
        const row = state.roster.find(r => r.charId === Number(card.dataset.character));
        card.querySelector('.character-title small').textContent = rosterStatus(row);
      });
    }
    if(el.matches('[data-craft]'))updateCraftInput(el,true);
    if(el.matches('[data-source-enabled]')){state.excludedSources=state.excludedSources.filter(id=>id!==el.dataset.sourceEnabled);if(!el.checked)state.excludedSources.push(el.dataset.sourceEnabled);mutate(false);}
    if(el.id==='picker-slot'){pickerSlot=Number(el.value);renderPicker();}
  });
  document.addEventListener('input', event => {
    if(event.target.matches('[data-craft]'))updateCraftInput(event.target);
    if(event.target.id==='picker-search')renderPicker();
    if(event.target.id==='inventory-search'){
      const start=event.target.selectionStart; inventorySearch=event.target.value;
      $('result-content').innerHTML=renderInventory();
      $('inventory-search').focus();$('inventory-search').setSelectionRange(start,start);
    }
  });
  $('add-character').addEventListener('click',()=>openPicker('characters'));
  $('example-button').addEventListener('click',example);
  $('clear-button').addEventListener('click',()=>{
    state.roster=[];state.owned={};state.craftAttempts={};
    clearPlanView();mutate();
  });
  $('plan-button').addEventListener('click',()=>{activeTab='routes';render();toast('已按当前配装和库存重新规划。');});
  $('objective').addEventListener('change',e=>{state.objective=e.target.value;mutate(false);});
  $('source-categories').innerHTML = sourceGroups.map(({key,label,sources}) =>
    `<label class="source-toggle" data-category="${key}">
      <input type="checkbox" data-source-category="${key}" aria-label="${label}">
      <span>${label}<small>${esc([...new Set(sources.map(costText))].join(' / '))}</small></span>
    </label>`).join('');
  $('source-categories').addEventListener('change',()=>{
    state.enabledCategories = [...$('source-categories').querySelectorAll('input:checked')].map(el => el.dataset.sourceCategory);
    mutate(false);
  });
  $('sources-button').addEventListener('click',()=>openPicker('sources'));
  $('close-picker').addEventListener('click',()=>$('picker').close());
  $('picker').addEventListener('click',e=>{if(e.target===$('picker')){const r=$('picker').getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)$('picker').close();}});
  $('export-button').addEventListener('click',()=>download('金装规划方案.json',JSON.stringify({...state,exportedAt:new Date().toISOString()},null,2),'application/json;charset=utf-8'));
  $('reset-button').addEventListener('click',()=>{
    state=core.emptyState();clearPlanView();mutate();
  });
  $('export-plan').addEventListener('click',exportPlan);
  $('import-button').addEventListener('click',()=>$('import-file').click());
  $('import-file').addEventListener('change',async event=>{
    const file=event.target.files[0];if(!file)return;
    try {
      if(file.size>5*1024*1024)throw new Error('方案文件过大，请选择本程序导出的 JSON。');
      const normalized=core.normalizeState(JSON.parse((await file.text()).replace(/^\uFEFF/,'')),data);
      state=normalized.state;expanded.clear();state.roster.forEach(r=>expanded.add(r.charId));mutate();
      toast('方案导入成功。'+normalized.warnings.join(' '));
    } catch(error){toast('导入失败，当前方案未改变：'+error.message);}
    event.target.value='';
  });
  $('asset-count').textContent=`v${data.meta.appVersion} · ${data.characters.length} 条角色 · ${data.equipment.length} 件金装${data.meta.imageCount?' · '+data.meta.imageCount+' 张图片':''}`;
  render();
  if(migrateSavedPlan)save();
  if(initialMessage)toast(initialMessage);
})();
