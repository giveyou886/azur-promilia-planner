/* Copyright (C) 2026 Azur Promilia Planner contributors
SPDX-License-Identifier: GPL-3.0-or-later */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {createHash} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const planner = require('../src/core.js');

const root = path.resolve(__dirname, '..');
const dataPath = path.join(root, 'data', 'planner.json');
const htmlPath = path.join(root, 'index.html');
// A missing release snapshot is an error, not a skipped integration test.
const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));

function localFile(relative) {
  assert.equal(typeof relative, 'string');
  assert(relative.length > 0, 'Expected a local asset path');
  assert(!path.isAbsolute(relative) && !path.win32.isAbsolute(relative), `Asset path must be relative: ${relative}`);
  assert(!/^[a-z][a-z0-9+.-]*:|^[/\\]/i.test(relative), `Asset must not use a URL or root path: ${relative}`);
  const resolved = path.resolve(root, relative);
  assert(resolved.startsWith(root + path.sep), `Asset escapes project: ${relative}`);
  assert(fs.existsSync(resolved) && fs.statSync(resolved).isFile(), `Missing packaged file: ${relative}`);
  assert(fs.realpathSync(resolved).startsWith(fs.realpathSync(root) + path.sep), `Asset symlink escapes project: ${relative}`);
  return resolved;
}

function idsFor(records, label) {
  const ids = records.map(record => record.id);
  assert.equal(new Set(ids).size, ids.length, `${label} IDs must be unique`);
  return new Map(records.map(record => [record.id, record]));
}

function visit(value, callback, location = '$') {
  callback(value, location);
  if (Array.isArray(value)) value.forEach((item, index) => visit(item, callback, `${location}[${index}]`));
  else if (value && typeof value === 'object') Object.entries(value).forEach(([key, item]) => visit(item, callback, `${location}.${key}`));
}

test('发布数据的角色、金装、来源和配方引用完整', () => {
  const characters = idsFor(data.characters, 'Character');
  const equipment = idsFor(data.equipment, 'Equipment');
  const sources = idsFor(data.sources, 'Source');
  assert.equal(characters.size, 24);
  assert.equal(equipment.size, 96);
  assert.equal(sources.size, 34);
  const chiyo = characters.get(104001);
  assert.equal(chiyo.name, '源千代');
  if (data.meta.imageCount) assert.equal(chiyo.icon, 'assets/character_104001.png');
  assert.deepEqual(chiyo.presets.system[0].slots, {1: 1468011, 2: 1461711, 3: 1461811, 4: 1462011, 5: 1462311});
  assert.equal(require('../package.json').version, data.meta.appVersion);
  const recipes = new Map();
  const materials = new Map();
  for (const character of characters.values()) {
    assert(character.presets.system.length > 0, `Missing system preset for ${character.id}`);
    for (const preset of [...character.presets.system, ...character.presets.theory]) {
      assert.equal(Object.keys(preset.slots).length, 5);
      for (const slot of [1, 2, 3, 4, 5]) assert.equal(equipment.get(preset.slots[slot])?.slot, slot, `Wrong preset slot: ${preset.id}/${slot}`);
    }
  }
  for (const gear of equipment.values()) {
    assert([1, 2, 3, 4, 5].includes(gear.slot));
    assert(gear.sourceIds.length > 0, `Missing acquisition route for ${gear.id}`);
    for (const id of gear.sourceIds) assert(sources.get(id)?.equipmentIds.includes(gear.id), `Missing reciprocal equipment route: ${gear.id}/${id}`);
    assert(gear.forge.length > 0, `Missing forge recipe for ${gear.id}`);
    for (const recipe of gear.forge) {
      if (recipes.has(recipe.id)) assert.deepEqual(recipe, recipes.get(recipe.id), `Conflicting recipe ${recipe.id}`);
      recipes.set(recipe.id, recipe);
      for (const material of [...recipe.materials, ...recipe.directedCosts, ...recipe.optionalMaterialGroups.flatMap(group => group.options.flat())]) {
        assert(Number.isFinite(material.count) && material.count > 0, `Invalid recipe material amount: ${recipe.id}`);
        assert(Number.isInteger(material.id) && Number.isInteger(material.type) && typeof material.name === 'string' && material.name.length > 0, `Incomplete inline material: ${recipe.id}`);
        const key = `${material.type}:${material.id}`;
        if (materials.has(key)) assert.equal(material.name, materials.get(key), `Conflicting material name: ${key}`);
        materials.set(key, material.name);
      }
      for (const group of recipe.optionalMaterialGroups) assert(group.options.length > 0 && group.options.every(option => option.length > 0));
    }
  }
  for (const source of sources.values()) {
    assert.notEqual(source.difficulty, 4, `Removed difficulty 4 source remains: ${source.id}`);
    assert.equal(source.equipmentIds.length, new Set(source.equipmentIds).size);
    for (const id of source.equipmentIds) assert(equipment.get(id)?.sourceIds.includes(source.id), `Missing reciprocal source route: ${source.id}/${id}`);
    assert(source.costs.length > 0);
    assert(source.costs.every(cost => Number.isFinite(cost.count) && cost.count > 0));
  }
  const normal = data.sources.filter(source => source.kind === 'dungeon');
  const crisis = data.sources.filter(source => source.kind === 'crisis');
  assert.equal(normal.length, 10);
  assert.equal(crisis.length, 24);
  assert(normal.every(source => source.difficulty === 5 && source.stamina === 40));
  assert(crisis.every(source => source.stamina === null && source.costs.some(cost => cost.type === 10 && [411, 412].includes(cost.id) && cost.count === 1)));
  assert.deepEqual(new Set(normal.flatMap(source => source.equipmentIds)), new Set(equipment.keys()));
});

test('源千代默认系统推荐，三个理论场景独立保存并可恢复', () => {
  const chiyo = data.characters.find(c => c.id === 104001);
  const state = planner.emptyState();
  planner.addCharacter(state, chiyo);
  const row = state.roster[0];
  assert.equal(row.preset, chiyo.presets.system[0].id);
  assert.deepEqual(row.slots, chiyo.presets.system[0].slots);
  assert.deepEqual(chiyo.presets.theory.map(p => [p.id, ...Object.values(p.slots)]), [
    ['theory-104001-full', 1468011, 1461711, 1461811, 1462011, 1462311],
    ['theory-104001-first', 1468011, 1462511, 1462611, 1462011, 1464011],
    ['theory-104001-no-lulu', 1468011, 1462511, 1462611, 1462011, 1462311],
  ]);
  for (const preset of chiyo.presets.theory) {
    row.preset = preset.id;
    row.slots = {...preset.slots};
    assert.deepEqual(planner.normalizeState(JSON.parse(JSON.stringify(state)), data).state, state);
    assert.equal(planner.plan(state, data).total, 5);
  }
});

test('四类入口互斥且覆盖所有来源，16 种开关组合都尊重单独排除', () => {
  const keys = ['daily','emergency','crisis5','crisis6'];
  const groups = keys.map(key => data.sources.filter(s => planner.sourceCategory(s) === key));
  assert.deepEqual(groups.map(g => g.length), [10,4,10,10]);
  assert.equal(new Set(groups.flat()).size, data.sources.length);
  assert.deepEqual(groups.map(g => new Set(g.flatMap(s=>s.equipmentIds)).size), [96,76,76,76]);
  assert.deepEqual(groups[1].map(s => s.dungeonName).sort(), ['其实是我先惹的','拿它们热身','锤子啊！！！','已确认目标'].sort());
  assert.deepEqual(groups[1].map(s => s.difficulty).sort(), [5,5,6,6]);
  assert(groups[2].every(s => s.difficulty === 5 && s.costs[0].id === 411));
  assert(groups[3].every(s => s.difficulty === 6 && s.costs[0].id === 411));
  for (let mask = 0; mask < 16; mask++) {
    const state = planner.emptyState();
    data.characters.forEach(c => planner.addCharacter(state, c));
    state.enabledCategories = keys.filter((key, i) => mask & (1 << i));
    state.excludedSources = groups.map(g => g[0].id);
    const expected = new Set(groups.flatMap((group,i) => mask & (1 << i) ? group.slice(1) : []));
    assert.deepEqual(new Set(planner.eligibleSources(state,data)), expected);
    const result = planner.plan(state, data);
    const missing = new Set(result.needs.filter(n => n.missing).map(n => n.gearId));
    const matches = [...expected].filter(source => source.equipmentIds.some(id => missing.has(id)));
    assert.equal(result.availableCount, expected.size);
    assert.equal(result.routes.length, matches.length);
    assert.deepEqual(new Set(result.routes.map(r => r.source)), new Set(matches));
    for (const {source, targets} of result.routes) {
      assert.deepEqual(targets.map(n => n.gearId), source.equipmentIds.filter(id => missing.has(id)));
    }
    const covered = new Set([...expected].flatMap(s => s.equipmentIds));
    assert.deepEqual(result.unresolved, result.needs.filter(n => !covered.has(n.gearId)));
  }
});

test('小玉和末音同时勾选日常与危机Ⅵ时列出 12 个副本，总缺口仍为 10 份', () => {
  const state = planner.emptyState();
  for (const id of [101010, 109001]) planner.addCharacter(state, data.characters.find(c => c.id === id));
  state.enabledCategories = ['daily', 'crisis6'];
  const plan = planner.plan(state, data);
  assert.equal(plan.total, 10);
  assert.equal(plan.missing, 10);
  assert.equal(plan.unresolved.length, 0);
  assert.equal(plan.routes.length, 12);
  const byCategory = (p, key) => p.routes.filter(r => planner.sourceCategory(r.source) === key);
  const distinctGear = routes => new Set(routes.flatMap(r => r.targets.map(n => n.gearId)));
  const daily = byCategory(plan, 'daily'), crisis = byCategory(plan, 'crisis6');
  assert.equal(daily.length, 6);
  assert.equal(crisis.length, 6);
  assert.equal(distinctGear(daily).size, 10);
  assert.equal(distinctGear(crisis).size, 6);
  const weapon = 1468611;
  const weaponSources = plan.routes.filter(r => r.targets.some(t => t.gearId === weapon));
  assert.deepEqual(weaponSources.map(r => r.source.dungeonName), ['长风之护', '拿蝶练手']);
  state.owned[weapon] = 1;
  const after = planner.plan(state, data);
  assert.equal(after.missing, 9);
  assert.equal(after.routes.length, 10);
  assert(!distinctGear(after.routes).has(weapon));
  state.excludedSources = crisis.map(r => r.source.id);
  const excluded = planner.plan(state, data);
  assert.equal(byCategory(excluded, 'crisis6').length, 0);
  assert.equal(excluded.routes.length, 5);
  assert.equal(excluded.missing, 9);
});

test('旧难度4方案可在发布数据恢复，剔除已删除入口后仍保留全部个人进度', () => {
  const legacy = planner.emptyState();
  for (const id of [101010, 109001]) planner.addCharacter(legacy, data.characters.find(c => c.id === id));
  delete legacy.roster[1].slots[5];
  legacy.roster[1].preset = 'custom';
  legacy.owned[legacy.roster[0].slots[1]] = 1;
  legacy.owned[data.equipment[0].id] = 3;
  legacy.craftAttempts[data.equipment[0].forge[0].id] = 2;
  legacy.maxDifficulty = 4;
  legacy.objective = 'priority';
  legacy.includeCrisis = true;
  delete legacy.enabledCategories;
  const validSource = data.sources.find(source => source.kind === 'dungeon' && source.difficulty === 5);
  const removedSource = 'dungeon:32053:10-3-40';
  assert(!data.sources.some(source => source.id === removedSource), 'The legacy difficulty 4 entry must not ship');
  legacy.excludedSources = [removedSource, validSource.id];
  const {state} = planner.normalizeState(JSON.parse(JSON.stringify(legacy)), data);
  assert.equal(Object.hasOwn(state, 'maxDifficulty'), false);
  assert.deepEqual(state.roster, legacy.roster);
  assert.deepEqual(state.owned, legacy.owned);
  assert.deepEqual(state.craftAttempts, legacy.craftAttempts);
  assert.equal(state.objective, legacy.objective);
  assert.deepEqual(state.enabledCategories, Object.keys(planner.SOURCE_CATEGORIES));
  assert.deepEqual(state.excludedSources, [validSource.id]);
  const result = planner.plan(state, data);
  assert.equal(result.total, 9);
  assert.equal(result.characterCount, 2);
  assert(result.routes.length > 0);
  assert(result.routes.every(route => route.source.difficulty !== 4 && route.source.id !== validSource.id));
  assert.deepEqual(planner.normalizeState(JSON.parse(JSON.stringify(state)), data).state, state);
});

test('图片可选；所有声明的图片均在独立项目内', () => {
  const records = [...data.characters, ...data.equipment];
  const imageRecords = records.filter(record => record.icon);
  imageRecords.forEach(record => localFile(record.icon));
  assert.equal(data.meta.imageCount, imageRecords.length);
});

test('逐文件素材清单与实际截图一致，游戏素材不被标为原创或GPL授权', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'ASSET_SOURCES.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  const assets = new Map(manifest.assets.map(item => [item.file, item]));
  assert.equal(assets.size, manifest.assets.length);
  const records = [...data.characters, ...data.equipment].filter(item => item.icon);
  assert.deepEqual(new Set(assets.keys()), new Set(records.map(item => item.icon)));
  assert.deepEqual(data.meta.imageResourceVersions,
    [...new Set(manifest.assets.map(asset => asset.source.resourceVersion))].sort());
  for (const item of records) {
    const asset = assets.get(item.icon);
    assert.equal(asset.recordId, item.id);
    assert.equal(asset.name, item.name);
    assert.equal(asset.projectOriginal, false);
    assert.equal(asset.projectCodeLicenseApplies, false);
    assert.equal(asset.category, 'game-derived-image');
    assert.match(asset.source.resourceVersion, /^\d+$/);
    assert(data.meta.imageResourceVersions.includes(asset.source.resourceVersion));
    assert(asset.modifications.length > 0 && asset.rightsHolder && asset.permissionStatus);
    const bytes = fs.readFileSync(localFile(asset.file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256);
    assert.equal(bytes.readUInt32BE(16), asset.width);
    assert.equal(bytes.readUInt32BE(20), asset.height);
  }
});

test('发布数据和运行时代码不包含原始资料引用、私有路径或网络依赖', () => {
  const forbiddenKeys = new Set(['source', 'source_refs', 'sourceRefs', 'evidence', 'iconPath', 'raw', 'resolved', 'drop_chains', 'drop_records', 'source_record']);
  visit(data, (value, location) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const key of Object.keys(value)) assert(!forbiddenKeys.has(key), `Provenance field should not be packaged: ${location}.${key}`);
  });
  const runtimeFiles = ['data/planner.json', 'src/app.js', 'src/core.js', 'src/styles.css', 'src/template.html', 'index.html'];
  const oldReferences = /(?:tables[/\\]|damage_analysis[/\\]|morwyn_analysis[/\\]|UI[/\\](?:Icon|Texture)[/\\]|characters\.json|equipment\.json|planner_data\.json|游戏资料总览\.html|装备获取途径\.html|stamina_chest_drop|accessory_recommend|accessory_product)/;
  const privatePaths = /(?:[A-Za-z]:[/\\]+(?:Users|Documents and Settings)[/\\]|[/\\](?:Users|home)[/\\][^\s"'<>]+|PycharmProjects[/\\]|\.codex[/\\]|\.agents[/\\])/i;
  for (const relative of runtimeFiles) {
    const content = fs.readFileSync(localFile(relative), 'utf8');
    assert(!oldReferences.test(content), `Original-source reference in ${relative}`);
    assert(!privatePaths.test(content), `Private absolute path in ${relative}`);
    assert(!/(?:https?|wss?):\/\//i.test(content), `Remote URL in ${relative}`);
    if (/\.(?:js|html)$/.test(relative)) assert(!/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|importScripts)\s*\(/.test(content), `Runtime network dependency in ${relative}`);
    if (/\.(?:css|html)$/.test(relative)) assert(!/@import\b/i.test(content), `External stylesheet import in ${relative}`);
  }
});

test('生成页面内联数据一致、脚本语法有效、资源链接完整', () => {
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert(!/\/\*__(?:STYLE|DATA|CORE|APP)__\*\//.test(html), 'Unreplaced build marker');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const embedded = scripts.find(match => /id=["']planner-data["']/.test(match[1]));
  assert(embedded, 'Missing embedded data');
  assert.deepEqual(JSON.parse(embedded[2]), data);
  assert(!/<script\b[^>]*\bsrc\s*=/i.test(html), 'Runtime scripts must be inline for offline use');
  for (const script of scripts.filter(match => !/type=["']application\/json["']/.test(match[1]))) new vm.Script(script[2], {filename: 'inline-runtime.js'});
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
  for (const match of markup.matchAll(/\b(?:src|href)=["']([^"']+)["']/gi)) {
    const reference = match[1].split('#')[0];
    if (reference) localFile(decodeURIComponent(reference));
  }
});

test('提交的页面通过独立Node构建一致性检查', () => {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'build.js'), '--check'], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
});

test('空槽在独立数据上保留，库存不丢失，重新推荐可以恢复', () => {
  const character = data.characters[0];
  const state = planner.emptyState();
  planner.addCharacter(state, character);
  const originalSlots = {...state.roster[0].slots};
  state.owned[originalSlots[1]] = 2;
  delete state.roster[0].slots[1];
  delete state.roster[0].slots[5];
  state.roster[0].preset = 'custom';
  let restored = planner.normalizeState(JSON.parse(JSON.stringify(state)), data).state;
  assert.deepEqual(restored.roster[0].slots, state.roster[0].slots);
  assert.deepEqual(restored.owned, state.owned);
  assert.equal(planner.plan(restored, data).total, 3);
  restored.roster[0].slots = {};
  restored = planner.normalizeState(JSON.parse(JSON.stringify(restored)), data).state;
  const result = planner.plan(restored, data);
  assert.equal(result.characterCount, 1);
  assert.equal(result.total, 0);
  assert.equal(result.missing, 0);
  assert.equal(result.routes.length, 0);
  assert.deepEqual(restored.owned, state.owned);
  assert.deepEqual(character.presets.system[0].slots, originalSlots, 'Clearing targets must not mutate presets');
  restored.roster[0].slots = {...character.presets.system[0].slots};
  restored.roster[0].preset = character.presets.system[0].id;
  assert.equal(planner.plan(restored, data).total, 5);
});
