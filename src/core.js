/* Copyright (C) 2026 Azur Promilia Planner contributors
SPDX-License-Identifier: GPL-3.0-or-later */
/* Pure planning rules, shared by the offline page and Node validation. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GoldPlanner = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const VERSION = 1;
  const SLOTS = [1, 2, 3, 4, 5];
  const SOURCE_CATEGORIES = Object.freeze({
    daily: '日常委托', emergency: '突发危机讨伐', crisis5: '危机讨伐Ⅴ', crisis6: '危机讨伐Ⅵ',
  });
  function sourceCategory(source) {
    const difficulty = Number(source.difficulty);
    if (difficulty === 4) return null;
    if (source.kind === 'dungeon') return 'daily';
    if (source.kind !== 'crisis') return null;
    // Both tiers of 突发 use 异辉晶钥石. Only regular 晶钥石 routes split by tier.
    const key = source.costs?.find(cost => cost.type === 10 && [411, 412].includes(cost.id));
    if (key?.id === 412) return 'emergency';
    if (key?.id === 411 && [5, 6].includes(difficulty)) return 'crisis' + difficulty;
    return null;
  }
  function sourceEnabled(state, source) {
    return state.enabledCategories.includes(sourceCategory(source)) && !state.excludedSources.includes(source.id);
  }
  function groupSources(sources) {
    return Object.entries(SOURCE_CATEGORIES).map(([key, label]) => ({
      key, label,
      sources: sources.filter(s => sourceCategory(s) === key).sort((a, b) =>
        a.difficulty - b.difficulty ||
        (key === 'daily' ? a.groupId - b.groupId : 0) ||
        (a.dungeonName || a.name).trim().localeCompare((b.dungeonName || b.name).trim(), 'zh-CN')),
    }));
  }
  const count = n => Number.isFinite(Number(n)) ? Math.max(0, Math.min(9999, Math.floor(Number(n)))) : 0;
  const emptyState = () => ({version: VERSION, roster: [], owned: {}, enabledCategories: ['daily'], excludedSources: [], objective: 'coverage', craftAttempts: {}});
  function normalizeState(raw, data) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== VERSION || !Array.isArray(raw.roster)) throw new Error('这不是受支持的金装规划方案（需要 version: 1 和角色列表）。');
    const state = emptyState(), warnings = [];
    const characters = new Map(data.characters.map(c => [c.id, c]));
    const equipment = new Map(data.equipment.map(e => [e.id, e]));
    const seen = new Set();
    for (const r of raw.roster) {
      const id = Number(r?.charId);
      if (!characters.has(id) || seen.has(id)) { warnings.push('已跳过不存在或重复的角色。'); continue; }
      seen.add(id);
      const slots = {};
      for (const slot of SLOTS) {
        const gear = equipment.get(Number(r.slots?.[slot]));
        if (gear?.slot === slot) slots[slot] = gear.id;
        else if (r.slots?.[slot]) warnings.push('已清除无效或槽位不匹配的装备。');
      }
      let preset = String(r.preset || 'custom');
      const presets = [...characters.get(id).presets.system, ...characters.get(id).presets.theory];
      const match = presets.find(p => p.id === preset);
      if (!match || SLOTS.some(slot => Number(match.slots[slot]) !== slots[slot])) preset = 'custom';
      state.roster.push({charId: id, enabled: r.enabled !== false, slots, preset});
    }
    for (const gear of data.equipment) if (count(raw.owned?.[gear.id])) state.owned[gear.id] = count(raw.owned[gear.id]);
    // A saved empty selection is deliberate. Legacy plans always included daily runs.
    const categories = Object.keys(SOURCE_CATEGORIES);
    if (Array.isArray(raw.enabledCategories)) {
      state.enabledCategories = categories.filter(key => raw.enabledCategories.includes(key));
    } else if (raw.includeCrisis === true) {
      state.enabledCategories = categories;
    }
    const sourceIds = new Set(data.sources.filter(sourceCategory).map(s => s.id));
    state.excludedSources = [...new Set((Array.isArray(raw.excludedSources) ? raw.excludedSources : []).filter(id => sourceIds.has(id)))];
    state.objective = raw.objective === 'priority' ? 'priority' : 'coverage';
    const recipeIds = new Set(data.equipment.flatMap(e => (e.forge || []).map(f => String(f.id))));
    for (const id of recipeIds) if (count(raw.craftAttempts?.[id])) state.craftAttempts[id] = count(raw.craftAttempts[id]);
    return {state, warnings: [...new Set(warnings)]};
  }
  function addCharacter(state, char) {
    if (state.roster.some(r => r.charId === char.id)) return false;
    const preset = char.presets.system[0];
    state.roster.push({charId: char.id, enabled: true, preset: preset?.id || 'custom', slots: {...preset?.slots}});
    return true;
  }
  function buildNeeds(state, data) {
    const characters = new Map(data.characters.map(c => [c.id, c]));
    const equipment = new Map(data.equipment.map(e => [e.id, e]));
    const needs = new Map();
    let emptySlots = 0;
    state.roster.filter(r => r.enabled).forEach((r, priority) => {
      for (const slot of SLOTS) {
        const gear = equipment.get(Number(r.slots[slot]));
        if (!gear || gear.slot !== slot) { emptySlots++; continue; }
        if (!needs.has(gear.id)) needs.set(gear.id, {gearId: gear.id, total: 0, owned: count(state.owned[gear.id]), allocated: 0, missing: 0, consumers: []});
        const n = needs.get(gear.id);
        n.total++;
        const acquired = n.allocated < n.owned;
        if (acquired) n.allocated++; else n.missing++;
        n.consumers.push({charId: r.charId, name: characters.get(r.charId).name, priority, acquired});
      }
    });
    return {needs: [...needs.values()], emptySlots};
  }
  function eligibleSources(state, data) {
    return data.sources.filter(source => sourceEnabled(state, source));
  }
  function plan(state, data) {
    const {needs, emptySlots} = buildNeeds(state, data);
    const missing = new Map(needs.filter(n => n.missing).map(n => [n.gearId, n]));
    const available = eligibleSources(state, data);
    const covered = new Set();
    const routes = [];
    // Each dungeon sees the same outstanding needs. Ranking changes only the
    // display order. Totals come from needs, never from adding overlapping drops.
    for (const source of available) {
      const targets = source.equipmentIds.map(id => missing.get(id)).filter(Boolean);
      if (!targets.length) continue;
      targets.forEach(n => covered.add(n.gearId));
      const consumers = targets.flatMap(n => n.consumers.filter(c => !c.acquired));
      routes.push({
        source, targets,
        characterIds: [...new Set(consumers.map(c => c.charId))],
        units: targets.reduce((sum, n) => sum + n.missing, 0),
        priority: Math.min(...consumers.map(c => c.priority)),
      });
    }
    routes.sort((a,b) => (state.objective === 'priority' ? a.priority-b.priority : 0) ||
      b.characterIds.length-a.characterIds.length || b.units-a.units || b.targets.length-a.targets.length ||
      (a.source.kind === 'dungeon' ? 0 : 1)-(b.source.kind === 'dungeon' ? 0 : 1) ||
      b.source.difficulty-a.source.difficulty || a.source.id.localeCompare(b.source.id));
    const unresolved = needs.filter(n => n.missing && !covered.has(n.gearId));
    return {needs, routes, availableCount: available.length, unresolved, emptySlots,
      characterCount: state.roster.filter(r => r.enabled).length,
      total: needs.reduce((s,n) => s+n.total, 0), acquired: needs.reduce((s,n) => s+n.allocated,0),
      missing: needs.reduce((s,n) => s+n.missing,0)};
  }
  function craftQueue(state, data) {
    const recipes = new Map();
    for (const e of data.equipment) for (const f of e.forge || []) if (!recipes.has(String(f.id))) recipes.set(String(f.id), f);
    const materials = new Map(), entries = [];
    for (const [id, rawCount] of Object.entries(state.craftAttempts)) {
      const attempts = count(rawCount), recipe = recipes.get(id);
      if (!attempts || !recipe) continue;
      entries.push({recipe, attempts});
      // Only fixed base materials are unconditional. Directed/optional costs remain separate.
      for (const m of recipe.materials || []) {
        const key = `${m.type}:${m.id}`;
        if (!materials.has(key)) materials.set(key, {...m, count: 0});
        materials.get(key).count += Number(m.count) * attempts;
      }
    }
    return {entries, materials: [...materials.values()]};
  }
  return {VERSION, SLOTS, SOURCE_CATEGORIES, sourceCategory, sourceEnabled, groupSources, count, emptyState, normalizeState, addCharacter, buildNeeds, eligibleSources, plan, craftQueue};
});
