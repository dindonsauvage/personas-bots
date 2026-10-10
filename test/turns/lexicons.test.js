'use strict';
/** src/core/lexicons: well-formed, folded, committed vocabulary (no chat data), and the compiled matchers. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { LEXICONS, compileLexicons, isRegexEntry, regexOf, termsRegex } = require('../../src/core/lexicons');
const { foldText } = require('../../src/core/normalize');

const DIR = path.join(__dirname, '..', '..', 'src', 'core', 'lexicons');
const SPEC_FILES = ['laughs', 'groupCues', 'questionStarts', 'secondPerson', 'realWorld', 'distressCue', 'variants', 'assistantese', 'commandPrefixes'];

test('every §2 lexicon file exists, is version 1 and described in French', () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  assert.deepEqual(files, [...SPEC_FILES].sort());
  for (const name of SPEC_FILES) {
    const json = JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'));
    assert.equal(json.version, 1, name);
    assert.ok(typeof json.description === 'string' && json.description.length > 20, name);
  }
});

test('phrase entries are folded, unique and non-empty; regex entries compile', () => {
  /** @type {[string, string[]][]} */
  const lists = [
    ['laughs.tokens', LEXICONS.laughs.tokens],
    ['laughs.tokenPatterns', LEXICONS.laughs.tokenPatterns],
    ['groupCues', LEXICONS.groupCues.terms],
    ['questionStarts', LEXICONS.questionStarts.terms],
    ['secondPerson', LEXICONS.secondPerson.terms],
    ['realWorld', [...LEXICONS.realWorld.terms, ...LEXICONS.realWorld.patterns]],
    ['distressCue', LEXICONS.distressCue.terms],
    ['assistantese', LEXICONS.assistantese.terms],
    ['commandPrefixes', LEXICONS.commandPrefixes.patterns],
  ];
  for (const [name, list] of lists) {
    assert.ok(list.length > 0, name);
    assert.equal(new Set(list).size, list.length, `${name}: doublon`);
    for (const e of list) {
      if (isRegexEntry(e)) assert.doesNotThrow(() => regexOf(e), `${name}: ${e}`);
      else assert.equal(foldText(e), e, `${name}: "${e}" n'est pas replié`);
    }
  }
  assert.ok(LEXICONS.laughs.tokenPatterns.every(isRegexEntry));
  assert.ok(LEXICONS.commandPrefixes.patterns.every(isRegexEntry));
  assert.ok(LEXICONS.realWorld.patterns.every(isRegexEntry));
});

test('variants: canonical → distinct variants, each variant owned by one canonical form', () => {
  /** @type {Map<string, string>} */
  const owner = new Map();
  const entries = Object.entries(LEXICONS.variants.variants);
  assert.ok(entries.length >= 40);
  for (const [canonical, variants] of entries) {
    assert.ok(variants.length > 0, canonical);
    for (const v of variants) {
      assert.equal(v, v.toLowerCase(), `${canonical}: ${v}`);
      const f = foldText(v);
      assert.notEqual(f, foldText(canonical), `${canonical}: "${v}" est la forme canonique`);
      assert.equal(owner.get(f) ?? canonical, canonical, `"${v}" appartient à ${owner.get(f)} et ${canonical}`);
      owner.set(f, canonical);
    }
  }
  assert.ok(LEXICONS.variants.variants['je sais pas'].includes('jsp'));
  assert.ok(LEXICONS.variants.variants["c'est"].includes('c'));
  // A7.8: ambiguous abbreviations are not variants ("mon cv" must not become "mon ça va")
  for (const ambiguous of ['cv', 'jv', 'g', 'ty', 'ct']) assert.equal(owner.has(ambiguous), false, ambiguous);
});

test('no chat data: no Discord ids or URLs in the lexicons', () => {
  for (const name of SPEC_FILES) {
    const text = fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8');
    assert.doesNotMatch(text, /\d{15,}/, name);
    assert.doesNotMatch(text, /https?:\/\//, name);
  }
});

test('compiled matchers on folded text', () => {
  const L = compileLexicons();
  const f = foldText;
  for (const t of ['mdrrrr', 'MDR', 'ptdr', 'xptdr', 'ahahahah', 'hahaha', 'hihi', 'lol', 'lolol', 'xD', 'jpp', '😂', '☠️']) assert.equal(L.isLaughToken(f(t)), true, t);
  for (const t of ['ah', 'aah', 'salut', 'mdp', 'hello', '', ' ']) assert.equal(L.isLaughToken(f(t)), false, t);
  assert.equal(L.hasGroupCue(f('Ça vous dit une game ?')), true);
  assert.equal(L.hasGroupCue(f('y’a qui ce soir')), true);
  assert.equal(L.hasGroupCue(f('on a rendez-vous demain')), false);
  assert.equal(L.startsAsQuestion(f('Pourquoi tu dis ça')), true);
  assert.equal(L.startsAsQuestion(f("ok. c'est quoi le plan")), true);
  assert.equal(L.startsAsQuestion(f('je sais pas pourquoi')), false);
  assert.equal(L.hasSecondPerson(f("t’es où")), true);
  assert.equal(L.hasSecondPerson(f('je viens')), false);
  assert.equal(L.hasRealWorld(f('on se voit à 21h30 ?')), true);
  assert.equal(L.hasRealWorld(f('rdv 18:45')), true);
  assert.equal(L.hasRealWorld(f('la partie de 2h était longue')), true);
  assert.equal(L.hasRealWorld(f('le score 30:40')), false);
  assert.equal(L.hasDistressCue(f('j’en peux plus de cette vie')), true);
  assert.equal(L.hasDistressCue(f('il a tué le boss')), false);
  assert.equal(L.assistanteseHits(f("N'hésite pas ! En résumé, n'hésite pas.")), 3);
  assert.equal(L.assistanteseHits(f('jsp frr')), 0);
  assert.equal(L.isCommand('  !play'), true);
  assert.equal(L.isCommand('salut'), false);
});

test('questionStarts: no start that is mostly an affirmation without "?" ("je peux pas", "quand je", "tu es nul")', () => {
  const L = compileLexicons();
  for (const s of ['je peux pas venir', 'quand je pense à ça', 'tu es nul', 'tu as raison', 'tu peux pas comprendre', 'tu sais bien que non',
    'on joue mal', 'on se fait défoncer', 'ou il vient ou il vient pas']) {
    assert.equal(L.startsAsQuestion(foldText(s)), false, s);
  }
  for (const s of ['pourquoi tu dis ça', 'qui vient ce soir', "c'est quoi ce truc", 'tu veux jouer', "t'as vu le match", 'où est le lien']) {
    assert.equal(L.startsAsQuestion(foldText(s)), true, s);
  }
});

test('termsRegex: whole words, longest first, regex entries left out', () => {
  const re = termsRegex(['soir', 'ce soir', "t'", '/x+/']);
  assert.equal(re.exec('a ce soir')?.[0], 'ce soir');
  assert.equal(re.test('bonsoir'), false);
  assert.equal(re.test("t'es"), true);
  assert.equal(re.test('xxx'), false);
  assert.equal(termsRegex([]).test('quoi que ce soit'), false);
  assert.throws(() => regexOf('pas un regex'), /regex/);
});
