/* Copyright (C) 2026 Azur Promilia Planner contributors
SPDX-License-Identifier: GPL-3.0-or-later */
'use strict';

// Run with: node --test tests/core.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const planner = require('../src/core.js');

const sharedSlots = {1: 101, 2: 102, 3: 103, 4: 104, 5: 105};
function character(id) {
  return {
    id, name: `角色 ${id}`,
    presets: {system: [{id: `system-${id}`, slots: {...sharedSlots}}], theory: []},
  };
}
function source(id, equipmentIds, overrides = {}) {
  return {
    id, name: id, kind: 'dungeon', groupId: id, difficulty: 5,
    equipmentIds, stamina: 40,
    costs: [{type: 10, id: 3, name: '体力', count: 40}],
    ...overrides,
  };
}
function fixture() {
  return {
    characters: [1, 2, 3].map(character),
    equipment: [101, 102, 103, 104, 105, 201, 202, 203, 204, 205].map(id => ({
      id, name: `金装 ${id}`, slot: id % 100, forge: [],
    })),
    sources: [source('shared', [101, 102, 103, 104, 105])],
  };
}
function roster(charId, slots = sharedSlots, enabled = true) {
  return {charId, slots: {...slots}, enabled, preset: 'custom'};
}
function stateWith(...entries) {
  return {...planner.emptyState(), roster: entries};
}
function needsById(result) {
  return new Map(result.needs.map(n => [n.gearId, n]));
}

test('相同装备按多人分别需求，已有数量按角色顺序分配', () => {
  const data = fixture();
  const state = stateWith(roster(1), roster(2), roster(3));
  state.owned = {101: 2, 102: 10};
  const result = planner.plan(state, data);
  const needs = needsById(result);
  assert.equal(result.total, 15);
  assert.equal(result.acquired, 5); // Two weapons and three usable upper garments.
  assert.equal(result.missing, 10);
  assert.equal(result.emptySlots, 0);
  assert.equal(needs.get(101).total, 3);
  assert.equal(needs.get(101).missing, 1);
  assert.deepEqual(needs.get(101).consumers.map(c => [c.charId, c.acquired]), [[1, true], [2, true], [3, false]]);
  assert.equal(needs.get(102).allocated, 3); // Surplus stock cannot cover another item.
  assert.equal(result.routes[0].units, 10);
});

test('调整角色顺序会重新分配有限库存，取消角色释放其占用', () => {
  const data = fixture();
  const state = stateWith(roster(2, {1: 101}), roster(1, {1: 101}), roster(3, {1: 101}, false));
  state.owned = {101: 1};
  let result = planner.plan(state, data);
  assert.deepEqual(result.needs[0].consumers.map(c => [c.charId, c.acquired]), [[2, true], [1, false]]);
  state.roster[0].enabled = false;
  result = planner.plan(state, data);
  assert.equal(result.characterCount, 1);
  assert.equal(result.total, 1);
  assert.equal(result.acquired, 1);
  assert.equal(result.missing, 0);
  assert.equal(result.routes.length, 0);
  assert.equal(result.needs[0].consumers[0].charId, 1);
  state.roster = state.roster.filter(r => r.charId !== 1);
  assert.equal(planner.plan(state, data).total, 0);
});

test('没有可用来源的缺口仍保留在未覆盖清单', () => {
  const data = fixture();
  const result = planner.plan(stateWith(roster(1, {1: 201, 2: 102})), data);
  assert.equal(result.missing, 2);
  assert.deepEqual(result.routes.map(r => r.targets.map(n => n.gearId)), [[102]]);
  assert.deepEqual(result.unresolved.map(n => [n.gearId, n.missing]), [[201, 1]]);
  assert.equal(result.emptySlots, 3);
});

test('非法导入结构被拒绝；未知角色、重复角色和错槽装备被清除', () => {
  const data = fixture();
  for (const raw of [null, [], 'text', {}, {version: 2, roster: []}, {version: 1, roster: {}}]) {
    assert.throws(() => planner.normalizeState(raw, data));
  }
  const raw = stateWith(
    roster(999), roster(1, {1: 102, 2: 102, 3: 999, 4: 104, 5: 105}),
    roster(1), null,
  );
  raw.roster[1].preset = 'system-1';
  const {state, warnings} = planner.normalizeState(raw, data);
  assert.equal(state.roster.length, 1);
  assert.deepEqual(state.roster[0].slots, {2: 102, 4: 104, 5: 105});
  assert.equal(state.roster[0].preset, 'custom');
  assert.ok(warnings.length >= 2);
  assert.equal(planner.plan(state, data).emptySlots, 2);
});

test('导入数值设限且忽略未知库存、来源与锻造配方', () => {
  const data = fixture();
  data.equipment[0].forge = [{id: 7, materials: []}];
  const raw = stateWith(roster(1));
  Object.assign(raw, {
    owned: {101: '2.9', 102: -8, 103: 'not a number', 104: 999999, 999: 9},
    maxDifficulty: 9, includeCrisis: 'true', excludedSources: ['shared', 'shared', 'unknown'],
    craftAttempts: {7: '3.8', 999: 10}, objective: 'unsupported',
  });
  const {state} = planner.normalizeState(raw, data);
  assert.deepEqual(state.owned, {101: 2, 104: 9999});
  assert.deepEqual(state.craftAttempts, {7: 3});
  assert.deepEqual(state.excludedSources, ['shared']);
  assert.equal(Object.hasOwn(state, 'maxDifficulty'), false);
  assert.deepEqual(state.enabledCategories, ['daily']);
  assert(!Object.hasOwn(state, 'includeCrisis'));
  assert.equal(state.objective, 'coverage');
});

test('一键加入复制预设，编辑目标不会污染预设且不会重复加入角色', () => {
  const data = fixture();
  const state = planner.emptyState();
  assert.equal(planner.addCharacter(state, data.characters[0]), true);
  assert.equal(planner.addCharacter(state, data.characters[0]), false);
  state.roster[0].slots[1] = 201;
  assert.equal(data.characters[0].presets.system[0].slots[1], 101);
  assert.equal(state.roster.length, 1);
});

test('覆盖目标优先惠及更多角色，然后比较需求份数', () => {
  const data = fixture();
  data.sources = [source('many-items-one-person', [101, 102, 103]), source('two-people', [201])];
  const state = stateWith(roster(1, {1: 101, 2: 102, 3: 103}), roster(2, {1: 201}), roster(3, {1: 201}));
  let result = planner.plan(state, data);
  assert.deepEqual(result.routes.map(r => r.source.id), ['two-people', 'many-items-one-person']);
  assert.deepEqual(result.routes[0].characterIds, [2, 3]);
  assert.equal(result.routes[0].units, 2);
  state.objective = 'priority';
  result = planner.plan(state, data);
  assert.equal(result.routes[0].source.id, 'many-items-one-person');
});

test('已获得装备对应的角色不虚增来源的覆盖人数', () => {
  const data = fixture();
  data.sources = [source('old-shared', [101]), source('still-needed', [202, 203])];
  const state = stateWith(roster(1, {1: 101, 2: 202}), roster(2, {1: 101, 3: 203}), roster(3, {1: 101}));
  state.owned = {101: 2};
  const result = planner.plan(state, data);
  assert.equal(result.routes[0].source.id, 'still-needed');
  assert.deepEqual(result.routes[0].characterIds, [1, 2]);
  assert.deepEqual(result.routes[1].characterIds, [3]);
});

test('同一副本系列掉落相同时仍列出不同难度，忽略旧方案的难度上限', () => {
  const data = fixture();
  data.sources = [
    source('d5', [101, 102], {groupId: 301, difficulty: 5}),
    source('d6', [102, 101], {groupId: 301, difficulty: 6}),
  ];
  const original = structuredClone(data);
  const state = planner.emptyState();
  assert.equal(Object.hasOwn(state, 'maxDifficulty'), false);
  assert.deepEqual(planner.eligibleSources(state, data).map(s => s.id), ['d5', 'd6']);
  state.maxDifficulty = 4;
  assert.deepEqual(planner.eligibleSources(state, data).map(s => s.id), ['d5', 'd6']);
  state.excludedSources = ['d6'];
  assert.deepEqual(planner.eligibleSources(state, data).map(s => s.id), ['d5']);
  assert.deepEqual(data, original); // Sorting pools must not mutate shared data.
});

test('不同掉落池、消耗或副本家族保持独立', () => {
  const data = fixture();
  data.sources = [
    source('low-full', [101, 102], {groupId: 301, difficulty: 5}),
    source('high-small', [101], {groupId: 301, difficulty: 6}),
    source('other-family', [101, 102], {groupId: 302, difficulty: 5}),
    source('costlier', [101, 102], {groupId: 301, difficulty: 5, stamina: 60, costs: [{type: 10, id: 3, name: '体力', count: 60}]}),
  ];
  const state = stateWith(roster(1, {2: 102}));
  assert.equal(planner.eligibleSources(state, data).length, 4);
  state.excludedSources = ['other-family', 'costlier'];
  const result = planner.plan(state, data);
  assert.equal(result.routes[0].source.id, 'low-full');
  assert.equal(result.unresolved.length, 0);
});

test('排除Ⅴ入口后留下缺口，不退回同掉落池的Ⅳ入口', () => {
  const data = fixture();
  data.sources = [source('d4', [101], {groupId: 301, difficulty: 4}), source('d5', [101], {groupId: 301, difficulty: 5})];
  const state = stateWith(roster(1, {1: 101}));
  assert.equal(planner.plan(state, data).routes[0].source.id, 'd5');
  state.excludedSources = ['d5'];
  const result = planner.plan(state, data);
  assert.equal(result.routes.length, 0);
  assert.equal(result.unresolved[0].gearId, 101);
  assert.equal(result.unresolved[0].missing, 1);
  assert.deepEqual(planner.eligibleSources(state, data), []);
});

test('难度4来源即使能覆盖更多缺口也不参与，危机开关不能重新启用它', () => {
  const data = fixture();
  data.sources = [
    source('d4-wide', [101, 102], {difficulty: 4}),
    source('d5', [101]),
    source('crisis4', [102], {kind: 'crisis', difficulty: 4, stamina: null, costs: [{type: 10, id: 411, name: '凭证', count: 1}]}),
  ];
  const state = stateWith(roster(1, {1: 101, 2: 102}));
  for (const categories of [['daily'], Object.keys(planner.SOURCE_CATEGORIES)]) {
    state.enabledCategories = categories;
    assert.deepEqual(planner.eligibleSources(state, data).map(s => s.id), ['d5']);
    const result = planner.plan(state, data);
    assert.deepEqual(result.routes.map(r => r.source.id), ['d5']);
    assert.deepEqual(result.unresolved.map(n => [n.gearId, n.missing]), [[102, 1]]);
  }
});

test('旧maxDifficulty=4方案迁移保留角色、空槽、库存和队列，并清理失效来源', () => {
  const data = fixture();
  data.equipment[0].forge = [{id: 7, materials: [{type: 3, id: 10, name: '矿石', count: 2}]}];
  data.sources = [source('d5-current', [101, 102, 103, 104, 105]), source('d5-excluded', [201, 202])];
  const legacy = {
    version: 1,
    roster: [
      {...roster(2), preset: 'system-2'},
      roster(1, {1: 101, 2: 202}),
      roster(3, {1: 201}, false),
    ],
    owned: {101: 1, 202: 2, 205: 4},
    maxDifficulty: 4,
    includeCrisis: true,
    excludedSources: ['removed-d4', 'd5-excluded', 'd5-excluded', 'unknown'],
    objective: 'priority',
    craftAttempts: {7: 3},
  };
  const original = structuredClone(legacy);
  const {state} = planner.normalizeState(JSON.parse(JSON.stringify(legacy)), data);
  assert.equal(Object.hasOwn(state, 'maxDifficulty'), false);
  assert.deepEqual(state.roster, legacy.roster);
  assert.deepEqual(state.owned, legacy.owned); // Includes stock that no active role currently needs.
  assert.deepEqual(state.craftAttempts, legacy.craftAttempts);
  assert.deepEqual(state.excludedSources, ['d5-excluded']);
  assert.deepEqual(state.enabledCategories, ['daily', 'emergency', 'crisis5', 'crisis6']);
  assert.equal(state.objective, 'priority');
  const result = planner.plan(state, data);
  assert.equal(result.characterCount, 2);
  assert.equal(result.total, 7);
  assert.equal(result.acquired, 2);
  assert.equal(result.missing, 5);
  assert.deepEqual(needsById(result).get(101).consumers.map(c => [c.charId, c.acquired]), [[2, true], [1, false]]);
  assert.deepEqual(result.routes.map(r => r.source.id), ['d5-current']);
  assert.equal(result.unresolved.length, 0);
  assert.deepEqual(planner.craftQueue(state, data).materials.map(m => m.count), [6]);
  assert.deepEqual(planner.normalizeState(JSON.parse(JSON.stringify(state)), data).state, state);
  assert.deepEqual(legacy, original);
});

test('独立分类选择覆盖旧开关，保留全关状态、去重并忽略未知项', () => {
  const data = fixture();
  const legacy = {version:1, roster:[], includeCrisis:true};
  for (const [keys, expected] of [
    [[], []],
    [['crisis6','daily','crisis6','unknown'], ['daily','crisis6']],
  ]) {
    const {state} = planner.normalizeState({...legacy, enabledCategories:keys}, data);
    assert.deepEqual(state.enabledCategories, expected);
    assert(!Object.hasOwn(state, 'includeCrisis'));
    assert.deepEqual(planner.normalizeState(JSON.parse(JSON.stringify(state)), data).state, state);
  }
  for (const includeCrisis of [false, undefined, 'true']) {
    assert.deepEqual(planner.normalizeState({...legacy, includeCrisis}, data).state.enabledCategories, ['daily']);
  }
});

test('凭证入口按类别独立启用，不会合并成免费体力来源', () => {
  const data = fixture();
  data.sources = [
    source('normal', [101], {groupId: 301}),
    source('ticket-411', [101], {kind: 'crisis', groupId: 301, stamina: null, costs: [{type: 10, id: 411, name: '凭证甲', count: 1}]}),
    source('ticket-412', [101], {kind: 'crisis', groupId: 301, stamina: null, costs: [{type: 10, id: 412, name: '凭证乙', count: 1}]}),
  ];
  const state = stateWith(roster(1, {1: 101}));
  assert.deepEqual(planner.eligibleSources(state, data).map(s => s.id), ['normal']);
  state.enabledCategories = Object.keys(planner.SOURCE_CATEGORIES);
  assert.equal(planner.eligibleSources(state, data).length, 3);
  assert.equal(planner.plan(state, data).routes[0].source.id, 'normal');
  state.excludedSources = ['normal', 'ticket-412'];
  let result = planner.plan(state, data);
  assert.equal(result.routes[0].source.stamina, null);
  assert.deepEqual(result.routes[0].source.costs.map(c => [c.id, c.count]), [[411, 1]]);
  state.enabledCategories = ['daily'];
  result = planner.plan(state, data);
  assert.equal(result.routes.length, 0);
  assert.equal(result.unresolved.length, 1);
});

test('同池不同难度各显示一张卡，装备多人共用时仍按实际需求扣减库存', () => {
  const data = fixture();
  const crisis = {kind:'crisis', groupId:301, stamina:null, costs:[{type:10,id:411,name:'晶钥石',count:1}]};
  data.sources = [source('v', [101], crisis), source('vi', [101], {...crisis, difficulty:6})];
  const state = stateWith(roster(1, {1:101}), roster(2, {1:101}));
  state.enabledCategories = ['crisis5', 'crisis6'];
  for (const owned of [0, 1, 2]) {
    state.owned[101] = owned;
    const p = planner.plan(state, data);
    assert.equal(p.missing, 2 - owned);
    assert.equal(p.total, 2);
    assert.equal(p.acquired, owned);
    assert.deepEqual(p.routes.map(r => r.source.id).sort(), owned < 2 ? ['v','vi'] : []);
    for (const route of p.routes) {
      assert.equal(route.units, p.missing);
      assert.deepEqual(route.targets.map(t => t.gearId), [101]);
      assert.equal(route.characterIds.length, 2 - owned);
    }
  }
});

test('重叠掉落的副本都列出完整目标，切换排序只改变顺序', () => {
  const data = fixture();
  data.sources = [source('left', [101, 102]), source('right', [102, 103])];
  const state = stateWith(roster(1, {1:101}), roster(2, {2:102}), roster(3, {3:103}), roster(4, {3:103}));
  data.characters.push(character(4));
  const plan = planner.plan(state, data);
  assert.deepEqual(plan.routes.map(r => r.targets.map(n => n.gearId)), [[102,103],[101,102]]);
  assert.equal(plan.missing, 4);
  state.objective = 'priority';
  const reordered = planner.plan(state, data);
  assert.deepEqual(reordered.routes, [...plan.routes].reverse());
  assert.equal(reordered.missing, 4);
  state.excludedSources = ['right'];
  const excluded = planner.plan(state, data);
  assert.deepEqual(excluded.routes.map(r => r.source.id), ['left']);
  assert.deepEqual(excluded.unresolved.map(t => t.gearId), [103]);
});

test('锻造队列按尝试次数累计固定基础材料，可选材料和定向消耗独立保留', () => {
  const data = fixture();
  const recipe = {
    id: 7, name: '配方甲', materials: [{type: 2, id: 10, name: '矿石', count: 3}, {type: 10, id: 1, name: '金币', count: 100}],
    directedCosts: [{type: 2, id: 90, name: '定向材料', count: 1}],
    optionalMaterialGroups: [{id: 5, options: [[{type: 2, id: 80, name: '木材甲', count: 12}], [{type: 2, id: 81, name: '木材乙', count: 24}]]}],
  };
  data.equipment[0].forge = [recipe];
  data.equipment[1].forge = [structuredClone(recipe)]; // One recipe produces multiple target types.
  data.equipment[2].forge = [{id: 8, materials: [{type: 2, id: 10, name: '矿石', count: 5}, {type: 3, id: 10, name: '同ID异类材料', count: 2}]}];
  const state = planner.emptyState();
  state.craftAttempts = {7: 2, 8: 3, 999: 10};
  const original = structuredClone(data);
  const queue = planner.craftQueue(state, data);
  const materialCounts = Object.fromEntries(queue.materials.map(m => [`${m.type}:${m.id}`, m.count]));
  assert.equal(queue.entries.length, 2);
  assert.deepEqual(materialCounts, {'2:10': 21, '10:1': 200, '3:10': 6});
  assert.deepEqual(queue.entries[0].recipe.directedCosts, recipe.directedCosts);
  assert.deepEqual(queue.entries[0].recipe.optionalMaterialGroups, recipe.optionalMaterialGroups);
  assert.deepEqual(data, original);
});

const realPath = path.join(__dirname, '..', 'data', 'planner.json');
test('真实数据：所有可用角色的系统金装可共同规划，稀缺库存按份数处理', () => {
  const data = JSON.parse(fs.readFileSync(realPath, 'utf8'));
  assert.equal(data.characters.length, 24);
  assert.equal(data.equipment.length, 96);
  const state = planner.emptyState();
  for (const c of data.characters) assert.equal(planner.addCharacter(state, c), true);
  const result = planner.plan(state, data);
  assert.equal(result.total, data.characters.length * planner.SLOTS.length);
  assert.equal(result.missing, data.characters.length * planner.SLOTS.length);
  assert.equal(result.emptySlots, 0);
  assert.equal(result.unresolved.length, 0);
  assert.ok(result.routes.length > 0);
  assert.ok(result.routes.every(r => r.source.kind === 'dungeon' && r.source.difficulty === 5 && r.source.stamina === 40));
  const shared = result.needs.find(n => n.total > 1);
  assert.ok(shared);
  state.owned[shared.gearId] = 1;
  const after = planner.plan(state, data);
  assert.equal(after.acquired, 1);
  assert.equal(after.missing, result.total - 1);
  assert.equal(needsById(after).get(shared.gearId).missing, shared.total - 1);
  const restored = planner.normalizeState(JSON.parse(JSON.stringify(state)), data);
  assert.deepEqual(restored.warnings, []);
  assert.deepEqual(planner.plan(restored.state, data), after);
});
