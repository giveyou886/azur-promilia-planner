/* Copyright (C) 2026 Azur Promilia Planner contributors
SPDX-License-Identifier: GPL-3.0-or-later */
/* Exercise the generated offline planner in an isolated, hidden Chrome profile.
 * Uses only Node built-ins and Chrome DevTools Protocol (Node >= 22).
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const {pathToFileURL} = require('node:url');
const {spawn} = require('node:child_process');

const root = path.resolve(__dirname, '..');
const reportDir = path.join(root, 'test-results', 'browser');
const pageFile = path.join(root, 'index.html');
const pageUrl = process.env.PLANNER_PAGE_URL || pathToFileURL(pageFile).href;
const chromeFile = findChrome();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const checks = [];
const jsErrors = [];
const nativeDialogs = [];
let chrome;
let browser;
let page;
let chromeStderr = '';
let currentProfile;
let previewServer;
const previewRequests = [];

async function startSubpathPreview() {
  const prefix = '/azur-promilia-planner/';
  const types = {'.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.md': 'text/plain; charset=utf-8'};
  previewServer = http.createServer((request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
      previewRequests.push(pathname);
      if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
      if (pathname === prefix.slice(0, -1)) { response.writeHead(308, {Location: prefix}).end(); return; }
      if (!pathname.startsWith(prefix)) { response.writeHead(404).end(); return; }
      const candidate = path.resolve(root, pathname.slice(prefix.length) || 'index.html');
      if (!candidate.startsWith(root + path.sep) || !fs.existsSync(candidate) || !fs.statSync(candidate).isFile() || !fs.realpathSync(candidate).startsWith(fs.realpathSync(root) + path.sep)) {
        response.writeHead(404).end(); return;
      }
      response.writeHead(200, {'Content-Type': types[path.extname(candidate).toLowerCase()] || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'});
      if (request.method === 'HEAD') response.end();
      else fs.createReadStream(candidate).on('error', () => response.destroy()).pipe(response);
    } catch (_) { response.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => {
    previewServer.once('error', reject);
    previewServer.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${previewServer.address().port}${prefix}`;
}

function findChrome() {
  if (process.env.PLANNER_CHROME) return path.resolve(process.env.PLANNER_CHROME);
  const candidates = [];
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)) {
      candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(path.join(base, 'Chromium', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/opt/google/chrome/chrome');
  }
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe', 'chromium.exe'] : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) candidates.push(path.join(directory, name));
  }
  return candidates.find(candidate => {
    try { return fs.statSync(candidate).isFile(); } catch (_) { return false; }
  });
}

function sanitizeDiagnostics(value) {
  if (Array.isArray(value)) return value.map(sanitizeDiagnostics);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeDiagnostics(item)]));
  if (typeof value !== 'string') return value;
  let result = value;
  const prefixes = [[root, '<project>'], [process.cwd(), '<working-directory>'], [os.homedir(), '<home>']]
    .filter(([prefix]) => prefix.length > 3).sort((a, b) => b[0].length - a[0].length);
  for (const [prefix, replacement] of prefixes) {
    for (const spelling of [prefix, prefix.replaceAll('\\', '/')]) result = result.split(spelling).join(replacement);
  }
  return result;
}

class CDP {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.serial = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, {once: true});
      this.socket.addEventListener('error', reject, {once: true});
    });
    this.socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const {resolve, reject, timer} = this.pending.get(message.id);
        clearTimeout(timer);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      } else if (message.method) {
        for (const fn of this.listeners.get(message.method) || []) fn(message.params);
      }
    });
    this.socket.addEventListener('close', () => {
      for (const {reject, timer, method} of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`Chrome DevTools connection closed during ${method}`));
      }
      this.pending.clear();
    });
  }
  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(fn);
  }
  async call(method, params = {}) {
    await this.ready;
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error(`Chrome DevTools connection is not open for ${method}`);
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timed out: ${method}`));
      }, 20000);
      this.pending.set(id, {resolve, reject, timer, method});
      this.socket.send(JSON.stringify({id, method, params}));
    });
  }
  close() { this.socket.close(); }
}

async function evaluate(expression) {
  const result = await page.call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function waitFor(expression, message, timeout = 15000) {
  const until = Date.now() + timeout;
  do {
    if (await evaluate(expression)) return;
    await pause(100);
  } while (Date.now() < until);
  throw new Error(`Timed out: ${message}`);
}

async function click(selector) {
  assert(await evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), `Missing control: ${selector}`);
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

async function mouseClick(selector) {
  const point = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing mouse target');
    el.scrollIntoView({block: 'center', inline: 'center'});
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) throw new Error('Mouse target is hidden');
    return {x: r.x + r.width / 2, y: r.y + r.height / 2};
  })()`);
  await page.call('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
  await page.call('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
  await page.call('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
}

async function typeNumber(selector, value) {
  await mouseClick(selector);
  await page.call('Input.dispatchKeyEvent', {type: 'keyDown', key: 'a', code: 'KeyA', modifiers: process.platform === 'darwin' ? 4 : 2, windowsVirtualKeyCode: 65});
  await page.call('Input.dispatchKeyEvent', {type: 'keyUp', key: 'a', code: 'KeyA', modifiers: process.platform === 'darwin' ? 4 : 2, windowsVirtualKeyCode: 65});
  await page.call('Input.insertText', {text: String(value)});
}

async function pressTab() {
  await page.call('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9});
  await page.call('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9});
}

async function importFile(filename) {
  const {root: documentNode} = await page.call('DOM.getDocument');
  const {nodeId} = await page.call('DOM.querySelector', {nodeId: documentNode.nodeId, selector: '#import-file'});
  await page.call('DOM.setFileInputFiles', {nodeId, files: [filename]});
}

const storedStateExpression = `(() => {
  for (const key of Object.keys(localStorage)) {
    try {
      const state = JSON.parse(localStorage.getItem(key));
      if (state?.version === 1 && Array.isArray(state.roster)) return {key, state};
    } catch (_) {}
  }
  return null;
})()`;
const planExpression = `(() => {
  const stored = ${storedStateExpression};
  return stored ? GoldPlanner.plan(stored.state, JSON.parse(document.getElementById('planner-data').textContent)) : null;
})()`;

async function record(name, test) {
  const detail = await test();
  checks.push({name, passed: true, ...(detail ? {detail} : {})});
  console.log(`PASS ${name}`);
}

async function screenshot(filename) {
  await waitFor("document.getElementById('toast').hidden", 'toast cleared before screenshot');
  await evaluate('window.scrollTo(0, 0)');
  const metrics = await page.call('Page.getLayoutMetrics');
  const size = metrics.cssContentSize || metrics.contentSize;
  const result = await page.call('Page.captureScreenshot', {format: 'png', captureBeyondViewport: true, fromSurface: true,
    clip: {x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1}});
  fs.writeFileSync(path.join(reportDir, filename), Buffer.from(result.data, 'base64'));
}

async function inspectImages() {
  // Eagerly request lazy images too, so the offline asset check covers all cards.
  await evaluate(`document.querySelectorAll('img').forEach(img => { img.loading = 'eager'; })`);
  await waitFor(`Array.from(document.images).every(img => img.complete)`, 'all local images loaded');
  const result = await evaluate(`({count: document.images.length, broken: Array.from(document.images).filter(img => !img.naturalWidth).map(img => img.getAttribute('src'))})`);
  // Text-only distributions intentionally contain no image elements.
  assert.deepEqual(result.broken, [], 'Broken local images');
  return result;
}

async function inspectAllPackagedImages() {
  const result = await evaluate(`(async () => {
    const data = JSON.parse(document.getElementById('planner-data').textContent);
    const references = [...data.characters, ...data.equipment].map(record => record.icon).filter(Boolean);
    const paths = [...new Set(references)];
    const loaded = await Promise.all(paths.map(src => new Promise(resolve => {
      const img = new Image();
      const timer = setTimeout(() => resolve({src, loaded: false, reason: 'timeout'}), 12000);
      img.onload = () => { clearTimeout(timer); resolve({src, loaded: img.naturalWidth > 0 && img.naturalHeight > 0}); };
      img.onerror = () => { clearTimeout(timer); resolve({src, loaded: false, reason: 'load error'}); };
      img.src = src;
    })));
    return {references: references.length, declared: data.meta.imageCount, uniqueImages: paths.length, loaded: loaded.filter(image => image.loaded).length, failed: loaded.filter(image => !image.loaded).map(image => image.src)};
  })()`);
  assert.equal(result.references, result.declared, 'Image metadata must match the packaged references');
  assert.equal(result.loaded, result.uniqueImages, 'Every packaged image must load');
  assert.deepEqual(result.failed, [], 'Broken image outside the current example cards');
  return result;
}

async function main() {
  assert(fs.existsSync(pageFile), 'Build index.html with node scripts/build.js before running browser validation');
  assert(chromeFile && fs.existsSync(chromeFile), 'Chrome or Edge was not found; set PLANNER_CHROME to its executable path.');
  fs.mkdirSync(reportDir, {recursive: true});
  const profile = path.join(reportDir, `profile-${Date.now()}-${process.pid}`);
  currentProfile = profile;
  fs.mkdirSync(profile);
  chrome = spawn(chromeFile, [
    '--headless=new', '--disable-gpu', '--in-process-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], {windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']});
  let stderr = '';
  chrome.stderr.on('data', data => { stderr += data.toString(); chromeStderr = stderr; });
  const debuggerUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${stderr.slice(-2000)}`)), 20000);
    chrome.once('error', error => { clearTimeout(timer); reject(error); });
    chrome.once('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${stderr.slice(-2000)}`)); });
    chrome.stderr.on('data', () => {
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  browser = new CDP(debuggerUrl);
  await browser.ready;
  await browser.call('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath: reportDir, eventsEnabled: true});
  const {targetId} = await browser.call('Target.createTarget', {url: 'about:blank'});
  const debugPort = new URL(debuggerUrl).port;
  const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json());
  page = new CDP(targets.find(target => target.id === targetId).webSocketDebuggerUrl);
  await page.ready;
  page.on('Runtime.exceptionThrown', event => jsErrors.push({kind: 'exception', detail: event.exceptionDetails}));
  page.on('Runtime.consoleAPICalled', event => {
    if (event.type === 'error') jsErrors.push({kind: 'console', detail: event.args.map(a => a.value || a.description)});
  });
  page.on('Page.javascriptDialogOpening', event => {
    nativeDialogs.push({type: event.type, message: event.message});
    // Dismiss unexpected native dialogs through CDP so a regression fails an
    // assertion instead of hanging the pending click. Do not replace confirm.
    page.call('Page.handleJavaScriptDialog', {accept: false}).catch(error => {
      jsErrors.push({kind: 'dialog-dismiss', detail: error.message});
    });
  });
  await page.call('Runtime.enable');
  await page.call('Page.enable');
  await page.call('Emulation.setDeviceMetricsOverride', {width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false});
  await page.call('Page.navigate', {url: pageUrl});
  await waitFor(`document.readyState === 'complete' && !!document.querySelector('#example-button')`, 'offline page ready');

  await record('offline page loads without JavaScript errors', async () => {
    assert.deepEqual(jsErrors, []);
    assert.equal(await evaluate('location.protocol'), new URL(pageUrl).protocol);
    const visibleText = await evaluate('document.body.innerText');
    assert(!visibleText.includes('3403586'), 'The distribution page must not display the internal data version badge');
    assert(!visibleText.includes('2026-12-08'), 'The distribution page must not display the internal data date badge');
    return {title: await evaluate('document.title')};
  });
  await record('example creates two characters and ten equipment demands', async () => {
    await click('#example-button');
    await waitFor(`(${storedStateExpression})?.state.roster.length === 2`, 'two example characters');
    const plan = await evaluate(planExpression);
    assert.equal(plan.characterCount, 2);
    assert.equal(plan.total, 10);
    assert.equal(plan.missing, 10);
    assert.equal(await evaluate("document.querySelectorAll('#roster .character').length"), 2);
    return {characters: plan.characterCount, total: plan.total, missing: plan.missing, routes: plan.routes.length};
  });
  await record('difficulty IV is absent from acquisition settings and equipment details', async () => {
    assert.equal(await evaluate("document.getElementById('difficulty')"), null);
    const data = await evaluate("JSON.parse(document.getElementById('planner-data').textContent)");
    assert.equal(data.sources.length, 34);
    assert(data.sources.every(source => source.difficulty !== 4));
    const normal = data.sources.filter(source => source.kind === 'dungeon');
    assert.equal(normal.length, 10);
    assert(normal.every(source => source.difficulty === 5));
    await mouseClick('#sources-button');
    assert.equal(await evaluate("document.querySelectorAll('[data-source-enabled]').length"), 34);
    assert.equal(await evaluate("/难度\\s*4|Ⅳ/.test(document.querySelector('#picker-content').textContent)"), false);
    await mouseClick('#close-picker');
    await mouseClick('[data-action="gear-info"]');
    assert.equal(await evaluate("/难度\\s*4|Ⅳ/.test(document.querySelector('#picker-content').textContent)"), false);
    await mouseClick('#close-picker');
    return {sources: data.sources.length, normal: normal.length, normalDifficulty: 5};
  });
  await record('desktop images load', inspectImages);
  await record('all packaged character and equipment images load', inspectAllPackagedImages);

  await record('theory preset selection works', async () => {
    await click('[data-action="preset"][data-kind="theory"]:not([disabled])');
    await waitFor(`(${storedStateExpression})?.state.roster.some(r => r.preset.startsWith('theory'))`, 'theory preset applied');
    const state = (await evaluate(storedStateExpression)).state;
    assert(state.roster.some(r => r.preset.startsWith('theory')), 'Theory preset must be persisted');
    assert.equal((await evaluate(planExpression)).total, 10);
  });
  await record('custom equipment mode works', async () => {
    const before = (await evaluate(storedStateExpression)).state;
    await click('[data-action="custom"]');
    await waitFor("document.querySelector('#picker')?.open && !!document.querySelector('[data-action=\"choose-gear\"]:not(.selected)')", 'custom equipment picker');
    await click('[data-action="choose-gear"]:not(.selected)');
    const state = (await evaluate(storedStateExpression)).state;
    assert(state.roster.some(r => r.preset === 'custom'), 'Custom mode must be persisted');
    assert.notDeepEqual(state.roster[0].slots, before.roster[0].slots, 'Choosing different equipment changes the selected slot');
    assert.equal(await evaluate("document.querySelector('#picker').open"), false);
  });
  await record('shared equipment counts two copies and joins both characters in one route', async () => {
    const before = (await evaluate(storedStateExpression)).state;
    const sharedWeapon = before.roster[1].slots[1];
    await click(`[data-action="custom"][data-char="${before.roster[0].charId}"]`);
    await click(`[data-action="choose-gear"][data-gear="${sharedWeapon}"]`);
    const plan = await evaluate(planExpression);
    const shared = plan.needs.find(n => n.gearId === sharedWeapon);
    assert.equal(shared.total, 2);
    assert.equal(shared.missing, 2);
    assert(plan.routes.some(r => r.characterIds.length === 2 && r.targets.some(n => n.gearId === sharedWeapon)));
    return {sharedWeapon, requiredCopies: shared.total};
  });
  await record('inventory reduces the shared equipment deficit', async () => {
    await mouseClick('[data-tab="inventory"]');
    await waitFor("!!document.querySelector('input[data-owned]')", 'inventory editor');
    await typeNumber('input[data-owned]', 1);
    await mouseClick('[data-tab="routes"]');
    assert.equal(await evaluate("document.querySelector('[data-tab=\"routes\"]').getAttribute('aria-selected')"), 'true', 'Native blur must not swallow the following tab click');
    const plan = await evaluate(planExpression);
    assert.equal(plan.acquired, 1);
    assert.equal(plan.missing, 9);
    return {acquired: plan.acquired, missing: plan.missing};
  });
  await record('inventory native Tab preserves focus and commits the count', async () => {
    await mouseClick('[data-tab="inventory"]');
    await typeNumber('input[data-owned]', 1);
    await pressTab();
    assert.equal(await evaluate("document.activeElement?.dataset.action"), 'add-owned', 'Tab focus must reach the next control');
    assert.equal((await evaluate(planExpression)).acquired, 1);
  });
  await record('disabling a character removes its five demands', async () => {
    await evaluate(`(() => { const input = document.querySelector('input[data-enabled]'); if (!input) throw new Error('Missing character checkbox'); input.checked = false; input.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    const plan = await evaluate(planExpression);
    assert.equal(plan.characterCount, 1);
    assert.equal(plan.total, 5);
    return {characters: plan.characterCount, total: plan.total};
  });
  await record('refresh restores saved roster, preset and inventory', async () => {
    const before = await evaluate(storedStateExpression);
    await page.call('Page.reload', {ignoreCache: true});
    await waitFor("document.readyState === 'complete' && document.querySelectorAll('#roster .character').length === 2", 'saved roster restored');
    const after = await evaluate(storedStateExpression);
    assert.deepEqual(after, before);
    assert.equal(await evaluate("document.querySelectorAll('input[data-enabled]:checked').length"), 1);
    assert.equal((await evaluate(planExpression)).total, 5);
  });
  await record('source exclusion is saved and removes the selected route', async () => {
    await click('[data-tab="routes"]');
    const plan = await evaluate(planExpression);
    const sourceId = plan.routes[0].source.id;
    await mouseClick(`[data-action="exclude-source"][data-source="${sourceId}"]`);
    const stored = await evaluate(storedStateExpression);
    assert(stored.state.excludedSources.includes(sourceId));
    assert(!(await evaluate(planExpression)).routes.some(r => r.source.id === sourceId));
    await mouseClick('#sources-button');
    assert.equal(await evaluate(`document.querySelector('input[data-source-enabled="${sourceId}"]').checked`), false);
    await mouseClick('[data-action="reset-sources"]');
    assert.equal((await evaluate(storedStateExpression)).state.excludedSources.length, 0);
    await mouseClick('#close-picker');
  });
  await record('forge queue uses native input and survives the following click', async () => {
    await mouseClick('[data-tab="forge"]');
    const recipeId = await evaluate("document.querySelector('input[data-craft]').dataset.craft");
    await typeNumber('input[data-craft]', 2);
    await mouseClick(`details[data-craft-detail="${recipeId}"] > summary`);
    assert.equal(await evaluate(`document.querySelector('details[data-craft-detail="${recipeId}"]').open`), true, 'The first native click must open recipe details after input');
    assert.equal((await evaluate(storedStateExpression)).state.craftAttempts[recipeId], 2);
    await mouseClick('[data-tab="inventory"]');
    assert.equal(await evaluate("document.querySelector('[data-tab=\"inventory\"]').getAttribute('aria-selected')"), 'true');
    assert.equal((await evaluate(storedStateExpression)).state.craftAttempts[recipeId], 2);
    await mouseClick('[data-tab="forge"]');
    const queue = await evaluate(`GoldPlanner.craftQueue((${storedStateExpression}).state, JSON.parse(document.getElementById('planner-data').textContent))`);
    assert.equal(queue.entries[0].attempts, 2);
    assert(queue.materials.length > 0);
    for (const material of queue.materials) {
      const base = queue.entries[0].recipe.materials.find(m => m.id === material.id && m.type === material.type);
      assert.equal(material.count, base.count * 2);
    }
    await typeNumber(`input[data-craft="${recipeId}"]`, 0);
    await pressTab();
    assert.equal((await evaluate(storedStateExpression)).state.craftAttempts[recipeId], 0);
    return {recipeId, checkedMaterials: queue.materials.length};
  });
  await record('JSON and text export download usable files', async () => {
    const jsonPath = path.join(reportDir, '金装规划方案.json');
    const textPath = path.join(reportDir, '金装获取清单.txt');
    // Remove only the two named outputs created by this validator on earlier runs.
    for (const filename of [jsonPath, textPath]) if (fs.existsSync(filename)) fs.unlinkSync(filename);
    await mouseClick('#export-button');
    await mouseClick('#export-plan');
    const deadline = Date.now() + 10000;
    while ((!fs.existsSync(jsonPath) || !fs.existsSync(textPath)) && Date.now() < deadline) await pause(100);
    assert(fs.existsSync(jsonPath), 'JSON export did not download');
    assert(fs.existsSync(textPath), 'Text export did not download');
    const exported = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const saved = (await evaluate(storedStateExpression)).state;
    const {exportedAt, ...exportedState} = exported;
    assert(exportedAt);
    assert.deepEqual(exportedState, saved);
    assert(fs.readFileSync(textPath, 'utf8').includes('主刷顺序'));
  });
  await record('valid JSON import restores a plan and invalid import preserves it', async () => {
    const before = (await evaluate(storedStateExpression)).state;
    const imported = structuredClone(before);
    imported.objective = before.objective === 'coverage' ? 'priority' : 'coverage';
    const validPath = path.join(reportDir, 'import-valid.json');
    const invalidPath = path.join(reportDir, 'import-invalid.json');
    fs.writeFileSync(validPath, JSON.stringify(imported));
    fs.writeFileSync(invalidPath, '{"version": 999, "roster": []}');
    await importFile(validPath);
    await waitFor(`(${storedStateExpression}).state.objective === ${JSON.stringify(imported.objective)}`, 'valid JSON imported');
    const savedValid = (await evaluate(storedStateExpression)).state;
    await importFile(invalidPath);
    await waitFor("document.getElementById('toast').textContent.startsWith('导入失败')", 'invalid import rejected');
    assert.deepEqual((await evaluate(storedStateExpression)).state, savedValid);
    // Restore the prior plan through the same public file-import path.
    fs.writeFileSync(validPath, JSON.stringify(before));
    await importFile(validPath);
    await waitFor(`(${storedStateExpression}).state.objective === ${JSON.stringify(before.objective)}`, 'original plan reimported');
  });
  await record('legacy difficulty IV plans migrate on refresh and JSON import without losing user data', async () => {
    const before = (await evaluate(storedStateExpression)).state;
    const legacy = structuredClone(before);
    const data = await evaluate("JSON.parse(document.getElementById('planner-data').textContent)");
    const recipeId = data.equipment.flatMap(gear => gear.forge)[0].id;
    const keptSource = data.sources.find(source => source.kind === 'crisis').id;
    legacy.maxDifficulty = 4;
    legacy.excludedSources = [keptSource, 'dungeon:31963:10-3-40'];
    legacy.craftAttempts[recipeId] = 2;
    const expected = structuredClone(legacy);
    delete expected.maxDifficulty;
    expected.excludedSources = [keptSource];
    await evaluate(`localStorage.setItem('azur-promilia-gold-planner-v1', ${JSON.stringify(JSON.stringify(legacy))})`);
    await page.call('Page.reload', {ignoreCache: true});
    await waitFor(`document.readyState === 'complete' && (${storedStateExpression})?.state.roster.length === 2 && !Object.hasOwn((${storedStateExpression}).state, 'maxDifficulty')`, 'legacy local plan migrated');
    assert.deepEqual((await evaluate(storedStateExpression)).state, expected);
    assert((await evaluate(planExpression)).routes.length > 0, 'The retired IV cap must not suppress V routes');
    assert.equal(await evaluate("document.querySelectorAll('.route').length"), (await evaluate(planExpression)).routes.length);
    const importPath = path.join(reportDir, 'import-valid.json');
    fs.writeFileSync(importPath, JSON.stringify(legacy));
    await importFile(importPath);
    await waitFor("document.getElementById('toast').textContent.startsWith('方案导入成功')", 'legacy JSON imported');
    assert.deepEqual((await evaluate(storedStateExpression)).state, expected);
    fs.writeFileSync(importPath, JSON.stringify(before));
    await importFile(importPath);
    await waitFor(`JSON.stringify((${storedStateExpression}).state) === ${JSON.stringify(JSON.stringify(before))}`, 'previous plan restored');
    return {retiredCapRemoved: true, removedSourceCleared: true, rosterInventoryAndForgePreserved: true};
  });
  await record('cleared slots reduce demand, preserve inventory and survive refresh and JSON round trip', async () => {
    let state = (await evaluate(storedStateExpression)).state;
    const characterId = state.roster[0].charId;
    const otherCharacterId = state.roster[1].charId;
    for (const row of state.roster) {
      if (!row.enabled) await mouseClick(`input[data-enabled="${row.charId}"]`);
    }
    state = (await evaluate(storedStateExpression)).state;
    const before = structuredClone(state);
    assert.equal((await evaluate(planExpression)).total, 10);
    assert.equal(Object.keys(before.roster[0].slots).length, 5);

    await mouseClick(`[data-action="clear-slot"][data-char="${characterId}"][data-slot="3"]`);
    state = (await evaluate(storedStateExpression)).state;
    const expectedSlots = {...before.roster[0].slots};
    delete expectedSlots[3];
    assert.deepEqual(state.roster[0].slots, expectedSlots, 'Only the selected slot should be removed');
    assert.equal(Object.keys(state.roster[0].slots).length, 4);
    assert.equal(state.roster[0].preset, 'custom');
    assert.deepEqual(state.roster[1], before.roster[1], 'The other character must be unchanged');
    assert.deepEqual(state.owned, before.owned, 'Clearing a target must preserve inventory');
    assert.equal((await evaluate(planExpression)).total, 9);
    assert.equal(await evaluate("document.querySelectorAll('#stats .stat strong')[1].textContent"), '9');

    await mouseClick(`[data-action="custom"][data-char="${characterId}"]`);
    await waitFor("document.querySelector('#picker').open", 'equipment picker opens for slot clearing');
    await evaluate(`(() => { const select = document.getElementById('picker-slot'); select.value = '5'; select.dispatchEvent(new Event('change', {bubbles: true})); })()`);
    await mouseClick('[data-action="clear-picker-slot"]');
    state = (await evaluate(storedStateExpression)).state;
    delete expectedSlots[5];
    assert.deepEqual(state.roster[0].slots, expectedSlots, 'Picker clearing must follow the changed slot, not its initial slot');
    assert.equal(state.roster[0].slots[1], before.roster[0].slots[1]);
    assert.deepEqual(state.owned, before.owned);
    assert.equal((await evaluate(planExpression)).total, 8);
    if (await evaluate("document.getElementById('picker').open")) await mouseClick('#close-picker');

    for (const slot of [1, 2, 4]) {
      await mouseClick(`[data-action="clear-slot"][data-char="${characterId}"][data-slot="${slot}"]`);
    }
    await mouseClick(`input[data-enabled="${otherCharacterId}"]`);
    state = (await evaluate(storedStateExpression)).state;
    assert.equal(state.roster.length, 2, 'Clearing all slots must retain the character');
    assert.equal(state.roster[0].charId, characterId);
    assert.deepEqual(state.roster[0].slots, {});
    assert.equal(state.roster[0].enabled, true);
    assert.deepEqual(state.roster[1].slots, before.roster[1].slots);
    assert.deepEqual(state.owned, before.owned);
    const emptyPlan = await evaluate(planExpression);
    assert.equal(emptyPlan.characterCount, 1);
    assert.equal(emptyPlan.total, 0);
    assert.equal(emptyPlan.missing, 0, 'Unselected slots must not create a missing-equipment deficit');
    assert.equal(emptyPlan.routes.length, 0);
    assert.equal(await evaluate("document.querySelectorAll('#stats .stat strong')[1].textContent"), '0');

    const emptyState = structuredClone(state);
    await page.call('Page.reload', {ignoreCache: true});
    await waitFor("document.readyState === 'complete' && document.querySelectorAll('#roster .character').length === 2", 'empty-slot roster restored after refresh');
    assert.deepEqual((await evaluate(storedStateExpression)).state, emptyState);
    assert.equal((await evaluate(planExpression)).total, 0);

    const exportedPath = path.join(reportDir, '金装规划方案.json');
    if (fs.existsSync(exportedPath)) fs.unlinkSync(exportedPath);
    await mouseClick('#export-button');
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(exportedPath) && Date.now() < deadline) await pause(100);
    assert(fs.existsSync(exportedPath), 'Empty-slot plan export should download');
    const exported = JSON.parse(fs.readFileSync(exportedPath, 'utf8'));
    assert.deepEqual(exported.roster[0].slots, {});
    assert.deepEqual(exported.owned, before.owned);

    await mouseClick(`[data-action="preset"][data-kind="system"][data-char="${characterId}"]`);
    state = (await evaluate(storedStateExpression)).state;
    assert.equal(Object.keys(state.roster[0].slots).length, 5, 'Applying a system preset must refill all five slots');
    assert(state.roster[0].preset.startsWith('system'));
    assert.equal((await evaluate(planExpression)).total, 5);

    await importFile(exportedPath);
    await waitFor(`Object.keys((${storedStateExpression}).state.roster[0].slots).length === 0`, 'empty slots restored by JSON import');
    assert.deepEqual((await evaluate(storedStateExpression)).state, emptyState);
    assert.equal((await evaluate(planExpression)).total, 0);

    await mouseClick(`[data-action="preset"][data-kind="system"][data-char="${characterId}"]`);
    await mouseClick(`input[data-enabled="${otherCharacterId}"]`);
    state = (await evaluate(storedStateExpression)).state;
    assert.equal(Object.keys(state.roster[0].slots).length, 5);
    assert.deepEqual(state.owned, before.owned);
    assert.equal((await evaluate(planExpression)).total, 10);
    return {singleCharacterDemand: '5 → 4 → 0 → 5', totalAfterOneClear: 9, pickerClearedSlot: 5, inventoryPreserved: true, emptySlotsPersisted: true};
  });
  let resetOriginal;
  let resetPrepared;
  let resetPlanBefore;
  let resetStorageBefore;
  let resetStorageKey;
  const resetForeignKey = 'planner-browser-test-unrelated-storage';
  const resetForeignValue = 'keep this unrelated entry through a planner reset';
  const resetImportPath = path.join(reportDir, 'import-valid.json');
  const resetBackupPath = path.join(reportDir, '金装规划方案.json');
  const storageSnapshotExpression = 'Object.fromEntries(Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key)]))';
  const assertUnrelatedStoragePreserved = async () => {
    const afterStorage = await evaluate(storageSnapshotExpression);
    assert.deepEqual(Object.keys(afterStorage).sort(), Object.keys(resetStorageBefore).sort());
    for (const [key, value] of Object.entries(resetStorageBefore)) {
      if (key !== resetStorageKey) assert.equal(afterStorage[key], value, `Operation changed unrelated storage: ${key}`);
    }
    assert.equal(afterStorage[resetForeignKey], resetForeignValue);
  };

  await record('clear characters directly clears inventory and forge while preserving settings after refresh', async () => {
    const saved = await evaluate(storedStateExpression);
    resetStorageKey = saved.key;
    resetOriginal = await evaluate(`GoldPlanner.normalizeState(${JSON.stringify(saved.state)}, JSON.parse(document.getElementById('planner-data').textContent)).state`);
    const data = await evaluate("JSON.parse(document.getElementById('planner-data').textContent)");
    resetPrepared = structuredClone(resetOriginal);
    resetPrepared.objective = 'priority';
    resetPrepared.includeCrisis = true;
    resetPrepared.excludedSources = [data.sources.find(source => source.kind === 'dungeon').id];
    resetPrepared.owned[resetPrepared.roster[0].slots[1]] = 2;
    resetPrepared.craftAttempts = {[data.equipment.find(gear => gear.forge.length).forge[0].id]: 3};
    fs.writeFileSync(resetImportPath, JSON.stringify(resetPrepared));
    await importFile(resetImportPath);
    await waitFor(`JSON.stringify((${storedStateExpression}).state) === ${JSON.stringify(JSON.stringify(resetPrepared))}`, 'non-default plan prepared for reset');
    await evaluate(`localStorage.setItem(${JSON.stringify(resetForeignKey)}, ${JSON.stringify(resetForeignValue)})`);
    resetPlanBefore = await evaluate(planExpression);
    resetStorageBefore = await evaluate(storageSnapshotExpression);

    // Keep an actual exported backup to prove reset does not prevent recovery.
    if (fs.existsSync(resetBackupPath)) fs.unlinkSync(resetBackupPath);
    await mouseClick('#export-button');
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(resetBackupPath) && Date.now() < deadline) await pause(100);
    assert(fs.existsSync(resetBackupPath), 'Prepared plan backup should download before reset');
    const {exportedAt, ...backup} = JSON.parse(fs.readFileSync(resetBackupPath, 'utf8'));
    assert(exportedAt);
    assert.deepEqual(backup, resetPrepared);

    await waitFor("document.getElementById('toast').hidden", 'previous import notification cleared before clearing characters');
    await mouseClick('#clear-button');
    assert.deepEqual(nativeDialogs, [], 'Clear characters must act directly without a native confirmation');
    assert.equal(await evaluate("document.getElementById('toast').hidden"), true, 'Clear characters must not display a toast');
    const expected = {...resetPrepared, roster: [], owned: {}, craftAttempts: {}};
    assert.deepEqual((await evaluate(storedStateExpression)).state, expected);
    await assertUnrelatedStoragePreserved();
    assert.equal(await evaluate("document.querySelectorAll('#roster .character').length"), 0);
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#stats .stat strong'), el => el.textContent)"), ['0', '0', '0', '0']);
    assert.equal(await evaluate("document.getElementById('objective').value"), 'priority');
    assert.equal(await evaluate("document.getElementById('include-crisis').checked"), true);
    await mouseClick('#sources-button');
    assert.equal(await evaluate(`document.querySelector('input[data-source-enabled="${resetPrepared.excludedSources[0]}"]').checked`), false);
    await mouseClick('#close-picker');
    await mouseClick('[data-tab="forge"]');
    assert.equal(await evaluate("document.querySelectorAll('input[data-craft]').length"), 0, 'Clearing characters must remove saved forge attempts from the UI');
    await page.call('Page.reload', {ignoreCache: true});
    await waitFor("document.readyState === 'complete' && !!document.querySelector('#stats .stat')", 'cleared plan ready after refresh');
    assert.deepEqual((await evaluate(storedStateExpression)).state, expected);
    assert.equal((await evaluate(planExpression)).total, 0);
    await assertUnrelatedStoragePreserved();
    return {directAction: true, charactersInventoryAndForgeCleared: true, settingsPreserved: true, persistedAfterRefresh: true};
  });

  await record('clear characters also removes leftover inventory and forge when the roster is already empty', async () => {
    const withoutCharacters = {...resetPrepared, roster: []};
    fs.writeFileSync(resetImportPath, JSON.stringify(withoutCharacters));
    await importFile(resetImportPath);
    await waitFor(`JSON.stringify((${storedStateExpression}).state) === ${JSON.stringify(JSON.stringify(withoutCharacters))}`, 'empty roster with saved inventory and forge loaded');
    assert.equal(await evaluate("document.querySelectorAll('#roster .character').length"), 0);
    assert(Object.keys(withoutCharacters.owned).length > 0);
    assert(Object.values(withoutCharacters.craftAttempts).some(count => count > 0));
    await waitFor("document.getElementById('toast').hidden", 'previous import notification cleared before empty-roster clear');
    await mouseClick('#clear-button');
    assert.deepEqual(nativeDialogs, [], 'Empty-roster clear must not ask for confirmation');
    assert.equal(await evaluate("document.getElementById('toast').hidden"), true, 'Empty-roster clear must not display a toast');
    const expected = {...withoutCharacters, owned: {}, craftAttempts: {}};
    assert.deepEqual((await evaluate(storedStateExpression)).state, expected, 'An empty roster must not prevent clearing saved inventory and forge attempts');
    await assertUnrelatedStoragePreserved();
    await page.call('Page.reload', {ignoreCache: true});
    await waitFor("document.readyState === 'complete' && !!document.querySelector('#stats .stat')", 'empty-roster clear persisted after refresh');
    assert.deepEqual((await evaluate(storedStateExpression)).state, expected);
    assert.equal(await evaluate("document.getElementById('objective').value"), 'priority');
    assert.equal(await evaluate("document.getElementById('include-crisis').checked"), true);
    await assertUnrelatedStoragePreserved();
    return {emptyRosterHandled: true, inventoryAndForgeCleared: true, settingsPreserved: true};
  });

  await record('restore defaults acts directly without a dialog or toast and only resets this tool storage', async () => {
    await importFile(resetBackupPath);
    await waitFor(`JSON.stringify((${storedStateExpression}).state) === ${JSON.stringify(JSON.stringify(resetPrepared))}`, 'non-default full plan restored before default reset');
    assert.match(await evaluate("document.getElementById('reset-button').textContent"), /恢复默认/);
    await waitFor("document.getElementById('toast').hidden", 'previous import notification cleared before restoring defaults');
    await mouseClick('#reset-button');
    assert.deepEqual(nativeDialogs, [], 'Restore defaults must act directly without confirmation');
    assert.equal(await evaluate("document.getElementById('toast').hidden"), true, 'Restore defaults must not display a toast');
    const defaults = await evaluate('GoldPlanner.emptyState()');
    await waitFor(`JSON.stringify((${storedStateExpression})?.state) === ${JSON.stringify(JSON.stringify(defaults))}`, 'default plan persisted after reset');
    const stored = await evaluate(storedStateExpression);
    assert.equal(stored.key, resetStorageKey, 'Reset must save through the same planner storage key');
    assert.deepEqual(stored.state, defaults);
    assert.deepEqual(stored.state.roster, []);
    assert.deepEqual(stored.state.owned, {});
    assert.deepEqual(stored.state.craftAttempts, {});
    assert.deepEqual(stored.state.excludedSources, []);
    assert.equal(stored.state.objective, 'coverage');
    assert.equal(stored.state.includeCrisis, false);
    await assertUnrelatedStoragePreserved();
    assert.equal(await evaluate("document.querySelectorAll('#roster .character').length"), 0);
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#stats .stat strong'), el => el.textContent)"), ['0', '0', '0', '0']);
    assert.equal(await evaluate("document.getElementById('objective').value"), 'coverage');
    assert.equal(await evaluate("document.getElementById('include-crisis').checked"), false);
    await mouseClick('#sources-button');
    assert.equal(await evaluate("Array.from(document.querySelectorAll('[data-source-enabled]')).every(input => input.checked)"), true);
    await mouseClick('#close-picker');
    await mouseClick('[data-tab="forge"]');
    assert.equal(await evaluate("document.querySelectorAll('input[data-craft]').length"), 0, 'Old forge queue must disappear from the UI');
    return {directAction: true, noToast: true, rosterCleared: true, inventoryCleared: true, settingsReset: true, forgeCleared: true, otherStoragePreserved: true};
  });

  await record('restored defaults survive refresh, allow new characters and restore an exported backup', async () => {
    await page.call('Page.reload', {ignoreCache: true});
    await waitFor("document.readyState === 'complete' && !!document.getElementById('reset-button') && !!document.querySelector('#stats .stat')", 'reset page ready after refresh');
    const defaults = await evaluate('GoldPlanner.emptyState()');
    assert.deepEqual((await evaluate(storedStateExpression)).state, defaults);
    assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify(resetForeignKey)})`), resetForeignValue);
    assert.equal((await evaluate(planExpression)).total, 0);
    assert.equal(await evaluate("document.querySelectorAll('#roster .character').length"), 0);

    const characterId = resetPrepared.roster[0].charId;
    await mouseClick('#add-character');
    await mouseClick(`[data-action="choose-character"][data-char="${characterId}"]`);
    await mouseClick('#close-picker');
    const newPlan = (await evaluate(storedStateExpression)).state;
    assert.equal(newPlan.roster.length, 1);
    assert.equal(newPlan.roster[0].charId, characterId);
    assert(newPlan.roster[0].preset.startsWith('system'));
    assert.deepEqual(newPlan.owned, {});
    assert.deepEqual(newPlan.craftAttempts, {});
    assert.deepEqual(newPlan.excludedSources, []);
    assert.equal(newPlan.objective, 'coverage');
    assert.equal(newPlan.includeCrisis, false);
    assert.equal((await evaluate(planExpression)).total, 5);

    await importFile(resetBackupPath);
    await waitFor(`JSON.stringify((${storedStateExpression}).state) === ${JSON.stringify(JSON.stringify(resetPrepared))}`, 'exported pre-reset backup restored');
    assert.deepEqual((await evaluate(storedStateExpression)).state, resetPrepared);
    assert.deepEqual(await evaluate(planExpression), resetPlanBefore);
    assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify(resetForeignKey)})`), resetForeignValue);

    // Restore the preceding scenario so the existing screenshot checks retain
    // their own setup; remove only the unrelated entry inserted by this test.
    fs.writeFileSync(resetImportPath, JSON.stringify(resetOriginal));
    await importFile(resetImportPath);
    await waitFor(`JSON.stringify((${storedStateExpression}).state) === ${JSON.stringify(JSON.stringify(resetOriginal))}`, 'pre-test plan restored for screenshots');
    await evaluate(`localStorage.removeItem(${JSON.stringify(resetForeignKey)})`);
    return {persistedAfterRefresh: true, newCharacterAdded: true, exportedBackupRestored: true};
  });

  await record('restore both characters to theory presets for screenshots', async () => {
    const characterIds = (await evaluate(storedStateExpression)).state.roster.map(r => r.charId);
    for (const id of characterIds) {
      await click(`[data-action="preset"][data-kind="theory"][data-char="${id}"]`);
      if (!await evaluate(`document.querySelector('input[data-enabled="${id}"]').checked`)) await click(`input[data-enabled="${id}"]`);
    }
    await click('[data-tab="inventory"]');
    const gearIds = Object.keys((await evaluate(storedStateExpression)).state.owned);
    for (const id of gearIds) {
      await evaluate(`(() => { const input = document.querySelector('input[data-owned="${id}"]'); if (input) { input.value = '0'; input.dispatchEvent(new Event('change', {bubbles: true})); } })()`);
    }
    await click('[data-tab="routes"]');
    const plan = await evaluate(planExpression);
    assert.equal(plan.characterCount, 2);
    assert.equal(plan.total, 10);
    assert.equal(plan.missing, 10);
    assert((await evaluate(storedStateExpression)).state.roster.every(r => r.preset.startsWith('theory')));
    await inspectImages();
    await screenshot('desktop.png');
    return {characters: plan.characterCount, demands: plan.total, routes: plan.routes.length};
  });
  await record('mobile page has no horizontal overflow', async () => {
    await page.call('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    await click('[data-tab="routes"]');
    await pause(150);
    const dimensions = await evaluate(`({viewport: innerWidth, documentWidth: document.documentElement.scrollWidth, bodyWidth: document.body.scrollWidth})`);
    assert(dimensions.documentWidth <= dimensions.viewport + 1, JSON.stringify(dimensions));
    assert(dimensions.bodyWidth <= dimensions.viewport + 1, JSON.stringify(dimensions));
    await inspectImages();
    await screenshot('mobile.png');
    return dimensions;
  });
  await record('HTTP project subpath loads all images and supports empty equipment slots', async () => {
    const previewUrl = await startSubpathPreview();
    await page.call('Emulation.setDeviceMetricsOverride', {width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false});
    await page.call('Page.navigate', {url: previewUrl});
    await waitFor("document.readyState === 'complete' && !!document.querySelector('#example-button')", 'HTTP subpath page ready');
    assert.equal(await evaluate('location.pathname'), '/azur-promilia-planner/');
    await mouseClick('#example-button');
    assert.equal((await evaluate(planExpression)).total, 10);
    const rendered = await inspectImages();
    const images = await inspectAllPackagedImages();
    const before = (await evaluate(storedStateExpression)).state;
    const characterId = before.roster[0].charId;
    await mouseClick(`[data-action="clear-slot"][data-char="${characterId}"][data-slot="1"]`);
    const after = (await evaluate(storedStateExpression)).state;
    assert.equal(after.roster[0].slots[1], undefined);
    assert.equal(Object.keys(after.roster[0].slots).length, 4);
    assert.deepEqual(after.owned, before.owned);
    assert.equal((await evaluate(planExpression)).total, 9);
    const imageRequests = previewRequests.filter(request => /\.(?:png|jpe?g|webp|svg)$/i.test(request));
    assert(imageRequests.every(request => request.startsWith('/azur-promilia-planner/')), 'Images must resolve relative to the project subpath');
    assert.equal(new Set(imageRequests).size, images.uniqueImages);
    await screenshot('http-subpath.png');
    return {path: '/azur-promilia-planner/', renderedImages: rendered.count, allImages: images.loaded, demandsAfterClear: 9};
  });
  await record('all exercised interactions remain free of JavaScript errors and native dialogs', async () => {
    assert.deepEqual(jsErrors, []);
    assert.deepEqual(nativeDialogs, []);
  });
}

(async () => {
  let failure;
  try { await main(); }
  catch (error) { failure = error; console.error(sanitizeDiagnostics(error.stack || error)); }
  finally {
    if (browser) {
      try { await browser.call('Browser.close'); } catch (_) {}
    }
    page?.close();
    browser?.close();
    if (chrome && chrome.exitCode === null) chrome.kill();
    if (previewServer) {
      previewServer.closeAllConnections();
      await new Promise(resolve => previewServer.close(resolve));
    }
    await pause(350);
    if (currentProfile && fs.existsSync(currentProfile)) {
      const resolvedRoot = fs.realpathSync(reportDir);
      const resolvedProfile = fs.realpathSync(currentProfile);
      if (!resolvedProfile.startsWith(resolvedRoot + path.sep) || !/^profile-\d+-\d+$/.test(path.basename(resolvedProfile)) || fs.lstatSync(currentProfile).isSymbolicLink()) {
        console.error('Refusing to remove a profile outside the validation directory');
      } else {
        try { fs.rmSync(resolvedProfile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); }
        catch (error) { console.error(sanitizeDiagnostics(`Temporary test profile could not be removed: ${error.message}`)); }
      }
    }
    if (fs.existsSync(reportDir)) {
      fs.writeFileSync(path.join(reportDir, 'result.json'), JSON.stringify(sanitizeDiagnostics({passed: !failure, checks, jsErrors, nativeDialogs, ...(failure ? {error: String(failure.stack || failure)} : {})}), null, 2));
      fs.writeFileSync(path.join(reportDir, 'chrome-stderr.log'), sanitizeDiagnostics(chromeStderr));
      for (const filename of ['import-valid.json', 'import-invalid.json', '金装规划方案.json', '金装获取清单.txt']) {
        const temporaryFile = path.join(reportDir, filename);
        if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
      }
    }
    if (failure) process.exitCode = 1;
    setTimeout(() => process.exit(failure ? 1 : 0), 1000).unref();
  }
})();
