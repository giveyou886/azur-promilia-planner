#!/usr/bin/env node
/* Copyright (C) 2026 Azur Promilia Planner contributors
SPDX-License-Identifier: GPL-3.0-or-later */
'use strict';

// No game installation, extraction tools, third-party modules or network needed.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

function buildHTML() {
  const data = JSON.parse(read('data/planner.json'));
  let html = read('src/template.html');
  const replacements = {
    '/*__STYLE__*/': read('src/styles.css'),
    '/*__DATA__*/': JSON.stringify(data).replace(/</g, '\\u003c'),
    '/*__CORE__*/': read('src/core.js'),
    '/*__APP__*/': read('src/app.js'),
  };
  for (const [marker, content] of Object.entries(replacements)) {
    if (html.split(marker).length !== 2) throw new Error(`Expected exactly one template marker: ${marker}`);
    html = html.replace(marker, () => content);
  }
  return html.replace(/\r\n/g, '\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--check')) throw new Error('Usage: node scripts/build.js [--check]');
  const html = buildHTML();
  if (args.includes('--check')) {
    if (!fs.existsSync(path.join(root, 'index.html')) || read('index.html').replace(/\r\n/g, '\n') !== html) {
      console.error('index.html is missing or stale. Run npm run build, then commit index.html.');
      process.exitCode = 1;
    } else console.log('index.html matches the source and conclusion data.');
  } else {
    fs.writeFileSync(path.join(root, 'index.html'), html, 'utf8');
    console.log(`Built index.html (${Buffer.byteLength(html)} bytes). Open it directly or publish it with GitHub Pages.`);
  }
}

module.exports = {buildHTML};
