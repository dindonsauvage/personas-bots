'use strict';
/**
 * WP12 fixtures stay in sync with their generator and stay synthetic; src/persona keeps its imports clean
 * (no LlmClient: it pulls `fs` through the cache; errors and isTruncated come from src/llm/errors and providers/common).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DATA, jsonFiles, GZ_FILES } = require('../fixtures/persona/generate');
const { UNITS } = require('../fixtures/persona/units');
const { PersonStatsSchema, LexiconSchema, GifBankSchema, DenylistSchema, PeopleFileSchema, GlobalStatsSchema } = require('../../src/data/schemas');

test('committed fixture files equal what generate.js writes (parsed) and are schema-valid', () => {
  for (const [rel, value] of Object.entries(jsonFiles())) {
    const committed = JSON.parse(fs.readFileSync(path.join(DATA, rel), 'utf8'));
    assert.deepEqual(committed, JSON.parse(JSON.stringify(value)), rel);
  }
  for (const [rel, src] of Object.entries(GZ_FILES)) {
    const a = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA, rel))).toString('utf8'));
    const b = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'post', src))).toString('utf8'));
    assert.deepEqual(a, b, rel);
  }
  const read = (/** @type {string} */ rel) => JSON.parse(fs.readFileSync(path.join(DATA, rel), 'utf8'));
  PersonStatsSchema.parse(read('stats/camille.json'));
  LexiconSchema.parse(read('stats/camille.lexicon.json'));
  GifBankSchema.parse(read('gifs/exemple.json'));
  DenylistSchema.parse(read('safety/denylist.json'));
  PeopleFileSchema.parse(read('identity/people.json'));
  GlobalStatsSchema.parse(read('stats/_global.json'));
});

test('units are synthetic: fictional speakers only, unique ids, valid kinds', () => {
  const speakers = new Set(UNITS.flatMap((u) => u.ctx.map(([who]) => who)));
  assert.deepEqual([...speakers].sort(), ['alex', 'lea', 'sam']);
  assert.equal(new Set(UNITS.map((u) => u.id)).size, UNITS.length);
  assert.ok(UNITS.every((u) => u.target.length >= 1 && u.target.length <= 4 && u.ctx.length >= 1 && u.ctx.length <= 4));
  assert.ok(UNITS.some((u) => u.kind === 'opener') && UNITS.some((u) => u.anchor));
  // every snowflake-shaped number of the fixture sources follows the fake 1000…/9000… scheme
  for (const f of ['units.js', 'generate.js', 'data/bibles/exemple.md', 'data/identity/people.json']) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'persona', f), 'utf8');
    const odd = (text.match(/\d{15,}/g) ?? []).filter((id) => !/^(1000|9000)0{5,}\d+$/.test(id));
    assert.deepEqual(odd, [], f);
  }
});

test('src/persona imports: no LlmClient, no store/db, no fs', () => {
  const dir = path.join(__dirname, '..', '..', 'src', 'persona');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const reqs = [...src.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
    assert.ok(!reqs.some((r) => /llm\/client|store\/db|^node:fs|^fs$/.test(r)), `${f}: ${reqs.join(', ')}`);
  }
});
