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
  const count = n => Number.isFinite(Number(n)) ? Math.max(0, Math.min(9999, Math.floor(Number(n)))) : 0;
  const emptyState = () => ({version: VERSION, roster: [], owned: {}, includeCrisis: false, excludedSources: [], objective: 'coverage', craftAttempts: {}});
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
    // Ignore the retired maxDifficulty setting when restoring older plans.
    state.includeCrisis = raw.includeCrisis === true;
    state.excludedSources = [...new Set((Array.isArray(raw.excludedSources) ? raw.excludedSources : []).filter(id => data.sources.some(s => s.id === id && Number(s.difficulty) !== 4)))];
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
    // Difficulty IV is outside the supported acquisition routes.
    // Collapse only identical pools/costs inside a family; preserve differing pools.
    const candidates = data.sources.filter(s => Number(s.difficulty) !== 4 && !state.excludedSources.includes(s.id) &&
      (s.kind === 'dungeon' || state.includeCrisis));
    const groups = new Map();
    for (const s of candidates) {
      const signature = [s.kind, s.groupId, [...s.equipmentIds].sort((a,b)=>a-b).join(','), JSON.stringify(s.costs || []), s.stamina].join('|');
      const existing = groups.get(signature);
      if (!existing || s.difficulty > existing.difficulty || (s.difficulty === existing.difficulty && s.id < existing.id)) groups.set(signature, s);
    }
    return [...groups.values()];
  }
  function plan(state, data) {
    const {needs, emptySlots} = buildNeeds(state, data);
    const remaining = new Map(needs.filter(n => n.missing).map(n => [n.gearId, n]));
    const candidates = eligibleSources(state, data);
    const routes = [];
    while (remaining.size) {
      const scores = candidates.map(source => {
        const targets = source.equipmentIds.map(id => remaining.get(id)).filter(Boolean);
        const consumers = targets.flatMap(n => n.consumers.filter(c => !c.acquired));
        const characterIds = [...new Set(consumers.map(c => c.charId))];
        return {source, targets, characterIds, units: targets.reduce((s,n) => s+n.missing,0), priority: Math.min(...consumers.map(c => c.priority))};
      }).filter(s => s.targets.length);
      scores.sort((a,b) => (state.objective === 'priority' ? a.priority-b.priority : 0) ||
        b.characterIds.length-a.characterIds.length || b.units-a.units || b.targets.length-a.targets.length ||
        (a.source.kind === 'dungeon' ? 0 : 1)-(b.source.kind === 'dungeon' ? 0 : 1) ||
        b.source.difficulty-a.source.difficulty || a.source.id.localeCompare(b.source.id));
      if (!scores.length) break;
      const best = scores[0];
      routes.push(best);
      best.targets.forEach(n => remaining.delete(n.gearId));
    }
    return {needs, routes, unresolved: [...remaining.values()], emptySlots,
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
  return {VERSION, SLOTS, count, emptyState, normalizeState, addCharacter, buildNeeds, eligibleSources, plan, craftQueue};
});
