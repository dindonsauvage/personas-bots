'use strict';
/** The post fixtures are synthetic, schema-valid and in sync with their generator. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { PersonStatsSchema, LexiconSchema, CharLmSchema, GifBankSchema } = require('../../src/data/schemas');
const { loadFixtures } = require('../fixtures/post');
const { build } = require('../fixtures/post/generate');

test('post fixtures validate against the §20 schemas', () => {
  const f = loadFixtures();
  for (const [name, schema, value] of /** @type {const} */ ([
    ['stats', PersonStatsSchema, f.stats],
    ['lexicon', LexiconSchema, f.lexicon],
    ['gifs', GifBankSchema, f.gifs],
    ['person LM', CharLmSchema, f.personLm],
    ['server LM', CharLmSchema, f.serverLm],
  ])) {
    const r = schema.safeParse(value);
    assert.ok(r.success, `${name}: ${r.success ? '' : r.error.message}`);
  }
});

test('committed post fixtures match generate.js (run `node test/fixtures/post/generate.js` after a change)', () => {
  const f = loadFixtures();
  const g = build();
  assert.deepEqual(f.stats, g.stats);
  assert.deepEqual(f.lexicon, g.lexicon);
  assert.deepEqual(f.gifs, g.gifs);
  assert.deepEqual(f.personLm, JSON.parse(JSON.stringify(g.personLm)));
  assert.deepEqual(f.serverLm, JSON.parse(JSON.stringify(g.serverLm)));
});
