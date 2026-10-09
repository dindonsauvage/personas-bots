'use strict';
/**
 * The safety lexicons are committed to a public repo: generic terms only (SPEC §17.3, AMENDMENTS A2).
 * Checks that every file is well formed, every entry compiles, Tier B never overlaps Tier A, and that no file carries
 * an id, an email, or a name from the people directory (fixture, and the local one when it exists).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkLocal, foldVariants } = require('../../src/safety/safety');

const ROOT = path.join(__dirname, '..', '..');
const DIR = path.join(ROOT, 'src', 'safety', 'lexicons');
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();

/** @param {unknown} v @returns {string[]} every string inside a JSON value */
function strings(v) {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => [k, ...strings(x)]);
  return [];
}

test('the eight lexicon files exist, parse, carry a version and a French note', () => {
  assert.deepEqual(FILES, ['banter.json', 'distress.json', 'minors.json', 'private.json', 'selfharm.json', 'sexual.json', 'slurs.json', 'threat.json']);
  for (const f of FILES) {
    const raw = fs.readFileSync(path.join(DIR, f), 'utf8');
    assert.notEqual(raw.charCodeAt(0), 0xfeff, `${f}: BOM`);
    const json = JSON.parse(raw);
    assert.equal(json.version, 1, f);
    assert.equal(typeof json.note, 'string', f);
  }
});

test('every /regex/ entry compiles and no list has duplicates', () => {
  for (const f of FILES) {
    const json = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    for (const [key, list] of Object.entries(json)) {
      if (!Array.isArray(list)) continue;
      assert.equal(new Set(list).size, list.length, `${f}.${key}: doublon`);
      for (const e of list.filter((x) => x.length > 2 && x.startsWith('/') && x.endsWith('/'))) {
        assert.doesNotThrow(() => new RegExp(e.slice(1, -1)), `${f}.${key}`);
      }
    }
  }
});

test('lexicons carry no ids, emails, mentions or URLs', () => {
  for (const f of FILES) {
    const text = fs.readFileSync(path.join(DIR, f), 'utf8');
    assert.doesNotMatch(text, /\d{15,}/, f);
    assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i, f);
    assert.doesNotMatch(text, /<@!?\d+>|https?:\/\//, f);
  }
});

test('lexicons contain no first name or alias from the people directory', () => {
  const sources = [path.join(ROOT, 'test', 'fixtures', 'data', 'identity', 'people.json'), path.join(ROOT, 'data', 'identity', 'people.json')];
  /** @type {Set<string>} */
  const names = new Set();
  for (const p of sources.filter((s) => fs.existsSync(s))) {
    const people = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const person of people.persons ?? []) {
      for (const n of [person.firstName, person.personId, ...(person.aliases ?? []).map((/** @type {{a: string}} */ a) => a.a)]) {
        const folded = foldVariants(String(n ?? '')).base;
        if (folded.length >= 4) names.add(folded);
      }
    }
  }
  assert.ok(names.size > 0);
  const words = new Set(FILES.flatMap((f) => strings(JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))))
    .flatMap((s) => foldVariants(s).base.split(/[^a-z0-9]+/)));
  // count only: a hit must not print a real name
  assert.equal([...names].filter((n) => words.has(n)).length, 0);
});

test('Tier B never contains a Tier A word (a Tier B entry is always allowed, even next to a minor cue)', () => {
  const banter = JSON.parse(fs.readFileSync(path.join(DIR, 'banter.json'), 'utf8'));
  const plainMask = banter.mask.filter((/** @type {string} */ e) => !e.startsWith('/'));
  for (const e of [...banter.allowed, ...plainMask]) {
    assert.equal(checkLocal(e).ok, true, e);
    assert.equal(checkLocal(`le gamin ${e}`).ok, true, `le gamin ${e}`);
    assert.equal(checkLocal(`${e}, le gamin`).ok, true, `${e}, le gamin`);
  }
  // the bare insult is only masked as an interjection, never as a verb with an object
  assert.equal(checkLocal('il a enculé le gamin').category, 'minorsex');
  assert.equal(checkLocal('le gamin, il l’encule').category, 'minorsex');
  assert.equal(checkLocal('ce gamin est un enculé').ok, true);
});
