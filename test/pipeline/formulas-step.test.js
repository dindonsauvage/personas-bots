'use strict';
/**
 * G7 pipeline step 15 (formula quotas and date rates merged into the lexicons) on the SYNTHETIC export (fictional
 * Camille, Alex, Sam, Léa), and its pure helpers (scripts/pipeline/persona/formulas.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../../scripts/pipeline/persona/formulas');
const step15 = require('../../scripts/pipeline/15-formulas');
const { runStep } = require('../../scripts/pipeline/lib/runner');
const { parseArgs, stepLogger, readManifest } = require('../../scripts/pipeline/lib/common');
const { LexiconSchema } = require('../../src/data/schemas');
const { renderStyleCard } = require('../../src/persona/styleCard');
const { compileTic } = require('../../src/post/repetition');
const { buildData, appendToGeneral, START, U } = require('./wp8-helpers');
const { msg, MIN, DAY } = require('./helpers');

const PEOPLE = { persons: [
  { personId: 'camille', firstName: 'Camille', aliases: [{ a: 'cams' }] },
  { personId: 'lea', firstName: 'Léa' },
  { personId: 'jean-marc', firstName: 'Jean Marc' },
] };

/** @param {string} regex @param {string} s */
const hit = (regex, s) => new RegExp(regex, 'gi').test(s);

test('tolerant: accents and apostrophes, escapes, classes, groups and quantifiers untouched', () => {
  assert.equal(F.tolerant('deja'), 'd[eéèêë]j[aàâä]');
  assert.equal(F.tolerant("t'as"), "t['\\u2019 ]?[aàâä]s");
  assert.equal(F.tolerant('\\s+qu\\b'), '\\s+q[uùûü]\\b');
  assert.equal(F.tolerant('[a-z]x'), '[a-z]x', 'a range bound stays');
  assert.equal(F.tolerant('[ae]'), '[aàâäeéèêë]');
  assert.equal(F.tolerant('(?:oui|non){2,}'), '(?:[oôö][uùûü][iîï]|n[oôö]n){2,}');
  assert.equal(F.tolerant('(?<!x)(?-i:AH)'), '(?<!x)(?-i:AH)');
  assert.equal(F.tolerant('\\u2019a'), '\\u2019[aàâä]');
  for (const [src, yes, no] of /** @type {[string, string, string][]} */ ([
    ['deja', 'Déjà vu', 'dejeuner? non'],
    ["t'as", 'T’as vu', 'tu as vu'],
    ['ecout(?:e|ez)', 'Écoutez', 'ecouter'],
  ])) {
    const re = new RegExp(`^(?:${F.tolerant(src)})(?![A-Za-z\\u00C0-\\u024F])`, 'i');
    assert.ok(re.test(yes), `${src} ~ ${yes}`);
    assert.ok(!re.test(no), `${src} !~ ${no}`);
  }
});

test('namesSource and formulaRegex: {NAME}, kinds (opener, word, laugh, formula)', () => {
  const names = F.namesSource(PEOPLE);
  const legend = F.formulaRegex({ id: 'legende', kind: 'opener', pattern: '@?{NAME}\\s+qui' }, names);
  assert.ok(hit(legend, 'Camille qui découvre'));
  assert.ok(hit(legend, '@Léa qui dort'));
  assert.ok(hit(legend, 'cams qui rage'), 'aliases');
  assert.ok(hit(legend, 'jean-marc qui part') && hit(legend, 'Jean Marc qui part'), 'spaces and hyphens');
  assert.ok(!hit(legend, 'ok Camille qui part'), 'an opener is at the start');
  assert.ok(!hit(legend, 'Camille quinze'), 'then a word end');
  const word = F.formulaRegex({ id: 'deja', kind: 'word', pattern: 'deja' }, names);
  assert.ok(hit(word, "c'est déjà fait") && !hit(word, 'dejaaa'));
  const laugh = F.formulaRegex({ id: 'hihi', kind: 'laugh', pattern: 'h+i+(?:h+i+)+' }, names);
  assert.ok(hit(laugh, 'HIHIHI') && !hit(laugh, 'chihi'));
  const caps = F.formulaRegex({ id: 'caps', kind: 'formula', pattern: '(?-i:(?<![A-Za-z])A+H+(?![A-Za-z]))' }, names);
  assert.ok(hit(caps, 'AHH ok') && !hit(caps, 'ahh ok'), 'a case-sensitive part');
  const emoji = F.formulaRegex({ id: 'pleure', kind: 'word', pattern: '(?:😭)+' }, names);
  assert.ok(hit(emoji, 'non 😭😭') && compileTic(emoji) !== null);
  // compiled like post/repetition.js: never matches the empty string
  for (const r of [legend, word, laugh, caps, emoji]) assert.ok(compileTic(r) !== null);
});

test('mergeFormulas: mined tics kept (minus covered ones), remove formulas first, idempotent, dates', () => {
  const lexicon = { personId: 'camille', terms: [], tics: [
    { id: 'frr', regex: 'frr', ratePerMsg: 0.1 }, { id: 'zinzin', regex: 'zinzin', ratePerMsg: 0.05 },
    { id: 'old', regex: 'old', ratePerMsg: 0.01, mode: /** @type {const} */ ('reject') },
  ] };
  /** @type {import('../../src/types').LexiconTic[]} */
  const formulas = [
    { id: 'legende', regex: 'x', ratePerMsg: 0.003, mode: 'reject', kind: 'opener', label: 'L' },
    { id: 'hihi', regex: 'h', ratePerMsg: 0.02, mode: 'remove', kind: 'laugh' },
    { id: 'Zinzin', regex: 'z', ratePerMsg: 0.05, mode: 'reject', kind: 'word' },
  ];
  const out = F.mergeFormulas(lexicon, formulas, { year: 0.002, clock: 0.01 }, ['frr']);
  assert.deepEqual(out.tics.map((t) => `${t.id}:${t.mode ?? '-'}`), ['hihi:remove', 'legende:reject', 'Zinzin:reject']);
  assert.deepEqual(out.dates, { year: 0.002, clock: 0.01 });
  const again = F.mergeFormulas(out, formulas, { year: 0.002, clock: 0.01 }, ['frr']);
  assert.deepEqual(again, out, 'a second merge changes nothing');
  assert.deepEqual(F.mergeFormulas(out, [], null).tics, [], 'no formula: the old ones go, the covered mined ones are not back');
  assert.ok(LexiconSchema.safeParse(out).success);
});

test('formulas file schema: kinds, modes and person ids are checked', () => {
  assert.ok(F.FormulasFileSchema.safeParse({ version: 1, formulas: { camille: [{ id: 'a', kind: 'word', pattern: 'a', mode: 'remove' }] } }).success);
  assert.ok(!F.FormulasFileSchema.safeParse({ version: 1, formulas: { camille: [{ id: 'a', kind: 'mot', pattern: 'a' }] } }).success);
  assert.ok(!F.FormulasFileSchema.safeParse({ version: 1, formulas: { Camille: [] } }).success);
  assert.ok(!F.FormulasFileSchema.safeParse({ version: 2, formulas: {} }).success);
});

test('step 15 on the synthetic export: train rates, dates, merge into the lexicon, style card unchanged', async () => {
  // Camille: a legend "Alex qui …" in 1 message of her train messages, a year and a clock time once each
  const augment = (/** @type {string} */ jsonDir) => {
    const t = START + 3 * DAY + 20 * 3_600_000;
    appendToGeneral(jsonDir, [
      msg(U.camille, t, 'Alex qui rate son combo'),
      msg(U.alex, t + MIN, 'hé'),
      msg(U.camille, t + 2 * MIN, 'en 2019 on jouait déjà'),
      msg(U.alex, t + 3 * MIN, 'ah oui'),
      msg(U.camille, t + 4 * MIN, 'rdv à 21h30 alors'),
    ]);
  };
  const D = await buildData('pb-g7-formulas-', { upTo: '06', augment });
  try {
    const statsFile = path.join(D.dataDir, 'stats', 'camille.lexicon.json');
    const before = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
    const cardBefore = renderStyleCard(JSON.parse(fs.readFileSync(path.join(D.dataDir, 'stats', 'camille.json'), 'utf8')), LexiconSchema.parse(before));
    const minedId = before.tics[0]?.id ?? null;
    fs.mkdirSync(path.join(D.dataDir, 'lexicon'), { recursive: true });
    fs.writeFileSync(path.join(D.dataDir, 'lexicon', 'formulas.json'), JSON.stringify({ version: 1, formulas: {
      camille: [
        { id: 'legende', kind: 'opener', pattern: '@?{NAME}\\s+qui', label: '« Prénom qui… »' },
        { id: 'hihi', kind: 'laugh', pattern: 'h+i+(?:h+i+)+', mode: 'remove' },
        // G8 B: a class of openers ({INF}), and a formula with a form to add and its condition
        { id: 'infinitif', kind: 'opener', pattern: '{INF}', label: 'un infinitif en tête' },
        { id: 'prenom', kind: 'opener', pattern: '@?{NAME}', insert: '{NAME}', when: '^t' },
        ...(minedId ? [{ id: 'couvre', kind: 'word', pattern: 'zzzz', replaces: [minedId] }] : []),
      ],
      personne: [{ id: 'x', kind: 'word', pattern: 'x' }],
    } }));
    /** @type {string[]} */
    const lines = [];
    const args = parseArgs(['--data', D.dataDir]);
    await runStep(step15, { args, log: stepLogger('15', { sink: (l) => lines.push(l) }), force: true });
    const after = LexiconSchema.parse(JSON.parse(fs.readFileSync(statsFile, 'utf8')));
    const raw = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
    // G9 B: the schema keeps step 06's raw variant shares (persona/persona.js ownVariants); the other extras stay in the file
    assert.deepEqual(Object.keys(raw).filter((k) => !(k in after)).sort(), Object.keys(before).filter((k) => !['personId', 'terms', 'tics', 'variants', 'variantN', 'dates', 'casing'].includes(k)).sort(),
      'step 06 extras (messages…) are kept');
    assert.deepEqual(after.variants, before.variants, 'step 06 raw variant shares kept');
    assert.deepEqual(after.variantN, before.variantN);
    const legend = after.tics.find((t) => t.id === 'legende');
    assert.ok(legend && legend.mode === 'reject' && legend.kind === 'opener' && legend.label === '« Prénom qui… »');
    assert.ok(/** @type {any} */ (legend).ratePerMsg > 0, 'the legend is measured on her train messages');
    assert.equal(after.tics.find((t) => t.id === 'hihi')?.mode, 'remove');
    // G8 B: {INF} expanded, `insert` / `when` copied, the session casing table written (P in [0, 1], every "k/m" key)
    const inf = /** @type {import('../../src/types').LexiconTic} */ (after.tics.find((t) => t.id === 'infinitif'));
    assert.ok(hit(inf.regex, 'Manger des pâtes') && !hit(inf.regex, 'hier soir'));
    assert.deepEqual([after.tics.find((t) => t.id === 'prenom')?.insert, after.tics.find((t) => t.id === 'prenom')?.when], ['{NAME}', '^t']);
    assert.ok(after.casing && after.casing.start >= 0 && after.casing.start <= 1);
    assert.deepEqual(Object.keys(/** @type {any} */ (after.casing).seq).sort(), ['0/1', '0/2', '0/3', '1/1', '1/2', '1/3', '2/2', '2/3', '3/3']);
    if (minedId) assert.ok(!after.tics.some((t) => t.id === minedId), 'a replaced mined tic is dropped');
    assert.ok(after.dates && after.dates.year > 0 && after.dates.clock > 0);
    // the style card still lists only mined tics
    const card = renderStyleCard(JSON.parse(fs.readFileSync(path.join(D.dataDir, 'stats', 'camille.json'), 'utf8')), after);
    assert.doesNotMatch(card, /legende|hihi|couvre/);
    if (!minedId) assert.equal(card, cardBefore);
    // Alex: no formula, but the date rates
    const alex = LexiconSchema.parse(JSON.parse(fs.readFileSync(path.join(D.dataDir, 'stats', 'alex.lexicon.json'), 'utf8')));
    assert.ok(alex.tics.every((t) => !t.mode) && alex.dates !== undefined);
    // logs and manifest: ids and counts only, the unknown person warned about
    assert.ok(lines.some((l) => /personne/.test(l) && /ignorées/.test(l)));
    const all = lines.join('\n') + JSON.stringify(readManifest(D.dataDir, '15'));
    for (const w of ['rate son combo', 'qui', '2019', '21h30']) assert.ok(!all.includes(w), `no text nor pattern in logs: ${w}`);
    // idempotent: a second run writes the same file
    const first = fs.readFileSync(statsFile, 'utf8');
    await runStep(step15, { args, log: stepLogger('15', { quiet: true }), force: true });
    assert.equal(fs.readFileSync(statsFile, 'utf8'), first);
    // an invalid pattern names the formula, never the pattern
    fs.writeFileSync(path.join(D.dataDir, 'lexicon', 'formulas.json'), JSON.stringify({ version: 1, formulas: { camille: [{ id: 'casse', kind: 'formula', pattern: '(?:' }] } }));
    await assert.rejects(runStep(step15, { args, log: stepLogger('15', { quiet: true }), force: true }), /camille\/casse : motif invalide/);
  } finally {
    fs.rmSync(D.root, { recursive: true, force: true });
  }
});

test('G8 B: {INF} — French infinitives at the start of a message, not the usual nouns, adjectives and English words', () => {
  const re = F.formulaRegex({ id: 'inf', kind: 'opener', pattern: '{INF}' }, F.namesSource(PEOPLE));
  for (const s of ['Manger des pâtes', 'écouter ça', 'Être ou pas', 'Prendre le train', 'voir ça', 'dormir un peu', 'Croire en lui', 'jouer']) {
    assert.ok(hit(re, s), `infinitive: ${s}`);
  }
  for (const s of ['hier soir', 'super', 'Histoire de fou', 'désir', 'je mange', 'premier', 'Never', 'Joueur', 'parlé', 'ok manger']) {
    assert.ok(!hit(re, s), `not one: ${s}`);
  }
  assert.ok(compileTic(re) !== null);
  // the schema: insert / when (a valid regex)
  assert.ok(F.FormulaSchema.safeParse({ id: 'a', kind: 'opener', pattern: 'a', insert: 'bah', when: '^je(?![a-z])' }).success);
  assert.ok(!F.FormulaSchema.safeParse({ id: 'a', kind: 'opener', pattern: 'a', when: '(' }).success);
});
