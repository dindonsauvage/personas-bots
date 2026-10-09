'use strict';
/**
 * SPEC §1 purity: src/core, src/persona and src/post receive clock, rng, store, llm and transport by
 * injection. They must not import discord.js, the file system or the network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src');
const PURE_DIRS = ['core', 'persona', 'post'];
const FORBIDDEN = ['discord.js', 'fs', 'fs/promises', 'net', 'tls', 'http', 'https', 'http2', 'dgram', 'child_process'];

/** @param {string} dir @returns {string[]} */
function jsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return jsFiles(p);
    return e.name.endsWith('.js') ? [p] : [];
  });
}

/**
 * Module specifiers of require(), import() and import … from, with a literal string argument.
 * @param {string} source
 */
function importedModules(source) {
  const re = /\brequire\s*\(\s*(['"`])([^'"`]+)\1\s*\)|\bimport\s*\(\s*(['"`])([^'"`]+)\3\s*\)|\bfrom\s+(['"])([^'"]+)\5/g;
  return [...source.matchAll(re)].map((m) => m[2] ?? m[4] ?? m[6]);
}

/** @param {string} spec */
function isForbidden(spec) {
  const bare = spec.replace(/^node:/, '');
  return FORBIDDEN.some((f) => bare === f || bare.startsWith(`${f}/`));
}

test('importedModules / isForbidden recognise every import form', () => {
  const src = "const a = require('node:fs');\nconst b = require(\"discord.js\");\nimport('net');\nimport x from 'fs/promises';\nrequire('./clock');";
  assert.deepEqual(importedModules(src), ['node:fs', 'discord.js', 'net', 'fs/promises', './clock']);
  assert.deepEqual(importedModules(src).filter(isForbidden), ['node:fs', 'discord.js', 'net', 'fs/promises']);
  assert.equal(isForbidden('node:path'), false);
  assert.equal(isForbidden('./lexicons/laughs.json'), false);
});

test('src/core, src/persona and src/post import neither discord.js nor fs nor the network', () => {
  const files = PURE_DIRS.flatMap((d) => jsFiles(path.join(SRC, d)));
  assert.ok(files.length > 0, 'no source file found');
  /** @type {string[]} */
  const violations = [];
  for (const file of files) {
    for (const spec of importedModules(fs.readFileSync(file, 'utf8')).filter(isForbidden)) {
      violations.push(`${path.relative(SRC, file)} → ${spec}`);
    }
  }
  assert.deepEqual(violations, []);
});
