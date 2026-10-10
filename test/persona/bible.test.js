'use strict';
/** WP12: bible parsing and selection (SPEC §20 format, §10.2 limits). Synthetic bible only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseBible, selectBible, parseFrontmatter, clipTokens } = require('../../src/persona/bible');
const { estimateTokens } = require('../../src/core/render');

const BIBLE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'persona', 'data', 'bibles', 'exemple.md'), 'utf8');

test('parseBible: front matter (validated), free-text sections, lists, relations, lore', () => {
  const b = parseBible(BIBLE);
  assert.deepEqual(b.front, { personaId: 'exemple', personId: 'camille', firstName: 'Camille', pronoun: 'elle', writtenFrom: '2020-01 → 2026-06-30' });
  assert.match(b.noyau, /^Camille joue à tout/);
  assert.match(b.voix, /^Messages très courts/);
  assert.match(b.humour, /^Exagération absurde/);
  assert.equal(b.neFaitJamais, '- de longs pavés\n- de leçons de morale');
  assert.match(b.meta, /son bot/);
  assert.deepEqual(b.opinions[0], { subject: 'jeux de rythme', keywords: ['rythme', 'osu', 'taiko'], position: 'meilleur genre de jeu, point', era: 'depuis 2022' });
  assert.deepEqual(b.opinions[1], { subject: "pizza à l'ananas", keywords: ['pizza', 'ananas'], position: "crime contre l'humanité", era: null });
  assert.deepEqual(b.interets.map((i) => i.subject), ['jeux de rythme', 'cuisine simple']);
  assert.deepEqual(Object.keys(b.relations), ['alex', 'sam', 'lea']);
  assert.match(b.relations.alex, /le professeur/);
  assert.deepEqual(b.lore.map((l) => [l.title, l.keywords, l.persons]), [
    ['La finale du quiz', ['quiz', 'finale'], ['alex']],
    ['Le raid raté', ['raid', 'wipe'], ['sam', 'lea']],
  ]);
  assert.deepEqual(b.aEviter, ['terme-prive-test', 'sujet privé de test']);
});

test('parseBible: BOM, CRLF, heading notes and unknown sections are tolerated', () => {
  const md = '﻿---\r\npersonaId: x\r\npersonId: camille\r\nfirstName: Camille\r\npronoun: elle\r\nwrittenFrom: 2020\r\n---\r\n'
    + '## NOYAU (≤200 mots)\r\nTexte.\r\n## Autre chose\r\nignoré\r\n## a éviter\r\n- secret\r\n';
  const b = parseBible(md);
  assert.equal(b.noyau, 'Texte.');
  assert.deepEqual(b.aEviter, ['secret']);
  assert.equal(b.voix, '');
  assert.deepEqual(b.opinions, []);
});

test('parseBible: a missing or invalid front matter is a ConfigError naming the field, never the text', () => {
  assert.throws(() => parseBible('## Noyau\nx'), { name: 'ConfigError', message: /front matter/ });
  assert.throws(() => parseBible('---\npersonaId: x\npronoun: lui\n---\n'), (/** @type {Error} */ e) => e.name === 'ConfigError' && /pronoun/.test(e.message));
});

test('parseFrontmatter: quotes and trailing comments', () => {
  assert.deepEqual(parseFrontmatter('a: "x # y"  # c\nb: plain # c\n# full comment\nc: \'q\''), { a: 'x # y', b: 'plain', c: 'q' });
});

test('selectBible: opinions by keyword hits (≤ 4), relations of the people present in order (≤ 6), lore with a keyword match, people present first', () => {
  const b = parseBible(BIBLE);
  const sel = selectBible(b, { peopleInWindow: ['alex', 'camille', 'sam', 'inconnu'], windowFolded: 'qui a fait le nouveau osu, et ce raid ? quiz ce soir' });
  assert.deepEqual(sel.opinions.map((o) => o.subject), ['jeux de rythme', 'les mmo']);
  assert.deepEqual(sel.relations.map((r) => r.personId), ['alex', 'sam'], 'the twin herself and unknown people are skipped');
  // both lore entries match a keyword; each has a person present, then by hits, then bible order
  assert.deepEqual(sel.lore.map((l) => l.title), ['La finale du quiz', 'Le raid raté']);

  const none = selectBible(b, { peopleInWindow: [], windowFolded: 'il pleut' });
  assert.deepEqual(none, { opinions: [], relations: [], lore: [] });
  // keywords match whole words, accents folded
  assert.equal(selectBible(b, { peopleInWindow: [], windowFolded: 'RAIDS' }).lore.length, 0);
  assert.equal(selectBible(b, { peopleInWindow: [], windowFolded: 'Le RAID' }).lore.length, 1);
});

test('selectBible: limits (4 opinions, 6 relations, 4 lore, 90 tokens per relation, A9.6)', () => {
  const b = parseBible(BIBLE);
  const many = {
    ...b,
    opinions: Array.from({ length: 7 }, (_, i) => ({ subject: `s${i}`, keywords: ['osu'], position: 'p', era: null })),
    relations: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`p${i}`, 'mot '.repeat(200)])),
    lore: Array.from({ length: 6 }, (_, i) => ({ title: `t${i}`, keywords: ['osu'], persons: [], text: 'x' })),
  };
  const sel = selectBible(many, { peopleInWindow: Array.from({ length: 9 }, (_, i) => `p${i}`), windowFolded: 'osu' });
  assert.equal(sel.opinions.length, 4);
  assert.equal(sel.relations.length, 6);
  assert.equal(sel.lore.length, 4);
  for (const r of sel.relations) assert.ok(estimateTokens(r.text) <= 90, 'relation clipped to 90 tokens');
  assert.ok(sel.relations.every((r) => estimateTokens(r.text) > 50), 'longer than the old 50-token clip');
  assert.ok(sel.relations[0].text.endsWith('…'));
});

test('clipTokens keeps short texts and cuts long ones on a word', () => {
  assert.equal(clipTokens('court', 50), 'court');
  const cut = clipTokens('un deux trois quatre cinq six sept huit neuf dix', 5);
  assert.ok(cut.endsWith('…') && estimateTokens(cut) <= 6, cut);
});

test('the "À éviter" terms are never part of the selection', () => {
  const b = parseBible(BIBLE);
  const sel = selectBible(b, { peopleInWindow: ['alex', 'sam', 'lea'], windowFolded: 'terme-prive-test sujet privé osu quiz raid' });
  assert.doesNotMatch(JSON.stringify(sel), /terme-prive-test|sujet privé/);
});
