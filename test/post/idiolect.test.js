'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const I = require('../../src/post/idiolect');
const { makeRng } = require('../../src/core/rng');
const { fixtures } = require('../fixtures/post');

/** @typedef {import('../../src/types').PersonStats} PersonStats */

const rng = makeRng('idiolect');
/** @param {(stats: PersonStats) => void} edit */
function statsWith(edit) {
  const s = structuredClone(fixtures().stats);
  edit(s);
  return s;
}

test('negation: ne / n’ dropped with elision when keep = 0, untouched when keep = 1', () => {
  /** @param {string} s @param {number} keep */
  const ne = (s, keep) => I.dropNegation(s, keep, rng);
  assert.equal(ne('je ne sais pas', 0), 'je sais pas');
  assert.equal(ne('je n’ai pas compris', 0), "j'ai pas compris");
  assert.equal(ne("ce n'est pas grave", 0), "c'est pas grave");
  assert.equal(ne("il n'y a rien", 0), 'il y a rien');
  assert.equal(ne("Je n'ai jamais dit ça", 0), "J'ai jamais dit ça");
  assert.equal(ne('on ne le voit plus', 0), 'on le voit plus');
  assert.equal(ne('ne pas toucher', 0), 'pas toucher');
  assert.equal(ne("n'importe quoi", 0), "n'importe quoi");
  assert.equal(ne('je ne sais pas', 1), 'je ne sais pas');
});

test('variants: every occurrence is redrawn from the person’s forms with p ≥ 0.03', () => {
  const variants = { 'je sais pas': { jsp: 0.8, 'je sais pas': 0.18, 'chais pas': 0.02 } };
  const m = I.variantMatcher(variants);
  assert.ok(m);
  /** @type {Record<string, number>} */
  const seen = {};
  for (let i = 0; i < 2000; i++) {
    const out = I.applyVariants('chais pas', m, variants, makeRng(i));
    seen[out] = (seen[out] ?? 0) + 1;
  }
  assert.equal(seen['chais pas'], undefined, 'a form under 3 % never survives');
  const pJsp = (seen.jsp ?? 0) / 2000;
  assert.ok(Math.abs(pJsp - 0.8 / 0.98) < 0.03, `jsp ${pJsp}`);
  // case of the original is kept; "c" inside "c'est" is not a separate word
  const caps = I.variantMatcher({ 'je sais pas': { jsp: 1 }, "c'est": { "c'est": 1 } });
  assert.ok(caps);
  assert.equal(I.applyVariants('Je sais pas, JE SAIS PAS', caps, { 'je sais pas': { jsp: 1 } }, rng), 'Jsp, JSP');
  const c = I.variantMatcher({ "c'est": { c: 1 } });
  assert.ok(c);
  assert.equal(I.applyVariants("c’est le plan C", c, { "c'est": { c: 1 } }, rng), 'c le plan C');
  // a one-letter form only counts in lowercase before a word
  const never = { "c'est": { "c'est": 1, c: 0 } };
  const back = I.variantMatcher(never);
  assert.ok(back);
  assert.equal(I.applyVariants('c trop bien, touche C, le c.', back, never, rng), "c'est trop bien, touche C, le c.");
});

test('accents are dropped only when accentOmission ≥ 0.4, on the high-frequency words', () => {
  assert.equal(I.omitAccents('ça va déjà mieux là', 1, rng), 'ca va deja mieux la');
  assert.equal(I.omitAccents('ça va déjà mieux là', 0, rng), 'ça va déjà mieux là');
  assert.equal(I.omitAccents('le café', 1, rng), 'le café');
  const low = statsWith((s) => { s.accentOmission = 0.2; });
  assert.equal(I.idiolect(['ça'], low, null, rng)[0].toLowerCase(), 'ça');
  const high = statsWith((s) => { s.accentOmission = 1; s.casing.lowerStart = 1; });
  assert.equal(I.idiolect(['ça'], high, null, rng)[0], 'ca');
});

test('laughs are resampled from the person’s forms; loud forms only in banter', () => {
  const forms = { mdr: 0.55, ptdr: 0.35, MDRRR: 0.1 };
  const calm = new Set();
  const loud = new Set();
  for (let i = 0; i < 300; i++) {
    calm.add(I.resampleLaughs('haha trop bien', forms, false, makeRng(i)));
    loud.add(I.resampleLaughs('haha trop bien', forms, true, makeRng(i)));
  }
  assert.deepEqual([...calm].sort(), ['mdr trop bien', 'ptdr trop bien']);
  assert.ok(loud.has('MDRRR trop bien'));
  // G8 B: a loud form that is a habit (≥ 20 % of the laughs) is calm too
  const habit = new Set();
  for (let i = 0; i < 300; i++) habit.add(I.resampleLaughs('haha trop bien', { XD: 0.55, ptdr: 0.4, PTDRRR: 0.05 }, false, makeRng(i)));
  assert.deepEqual([...habit].sort(), ['XD trop bien', 'ptdr trop bien']);
  // lol, xd, ahahah, ptdr are laughs; "lolita" is not
  assert.match(I.resampleLaughs('lol', { mdr: 1 }, false, rng), /^mdr$/);
  assert.equal(I.resampleLaughs('XD ahahah', { mdr: 1 }, false, rng), 'mdr mdr');
  assert.equal(I.resampleLaughs('lolita', { mdr: 1 }, false, rng), 'lolita');
  // 😂 is a laugh only for a person whose forms include an emoji
  assert.equal(I.resampleLaughs('trop drôle😂', { mdr: 1 }, false, rng), 'trop drôle😂');
  assert.equal(I.resampleLaughs('trop drôle😂😂', { mdr: 0.5, '😂': 0.5 }, false, makeRng(3)).split(' ').length, 3);
  assert.equal(I.resampleLaughs('haha', {}, false, rng), 'haha');
});

test('emojis: unused ones dropped, close ones mapped, count capped', () => {
  const { stats } = fixtures(); // repertoire 😂 .6, 💀 .3, :pepe_triste: .1 ; p95PerMsg 1
  assert.equal(I.resampleEmojis('trop drôle 😆', stats.emoji, {}), 'trop drôle 😂');
  assert.equal(I.resampleEmojis('licorne 🦄', stats.emoji, {}), 'licorne ');
  assert.equal(I.resampleEmojis('😂 💀 😂', stats.emoji, {}), '😂  ');
  assert.equal(I.resampleEmojis('bof :pepe_triste:', stats.emoji, {}), 'bof :pepe_triste:');
  assert.equal(I.resampleEmojis('bof :inconnu:', stats.emoji, {}), 'bof ');
  assert.equal(I.resampleEmojis('mdr :joy:', stats.emoji, { ':joy:': '😂' }), 'mdr 😂');
  assert.equal(I.resampleEmojis('à 21:30: on y va', stats.emoji, {}), 'à 21:30: on y va');
  const none = { rate: 0, p95PerMsg: 0, repertoire: [] };
  assert.equal(I.resampleEmojis('ok 😂', none, {}), 'ok ');
  const two = { rate: 0.3, p95PerMsg: 2, repertoire: [{ key: '❤️', p: 0.5 }] };
  assert.equal(I.resampleEmojis('😍 😍 😍', two, {}), '❤️ ❤️ ');
});

test('first-letter casing follows lowerStart; ALLCAPS, emoji and URL starts are left alone', () => {
  assert.equal(I.resampleCasing('Ouais grave', 1, 0.5), 'ouais grave');
  assert.equal(I.resampleCasing('ouais grave', 0, 0.5), 'Ouais grave');
  assert.equal(I.resampleCasing('MDR non', 1, 0.5), 'MDR non');
  assert.equal(I.resampleCasing('😂 Ouais', 1, 0.5), '😂 Ouais');
  assert.equal(I.resampleCasing('https://exemple.test/a', 0, 0.5), 'https://exemple.test/a');
  assert.equal(I.resampleCasing('Évidemment', 1, 0.5), 'évidemment');
  const s = fixtures().stats;
  let lower = 0;
  for (let i = 0; i < 2000; i++) if (/^o/.test(I.idiolect(['Ouais grave'], s, null, makeRng(i))[0])) lower++;
  assert.ok(Math.abs(lower / 2000 - s.casing.lowerStart) < 0.03, `lower ${lower / 2000}`);
});

test('final period and question mark follow endPeriod / endQuestionGivenQ / spaceBeforeQ', () => {
  /** @param {Partial<PersonStats['punct']>} p */
  const punct = (p) => ({ endPeriod: 0, endQuestionGivenQ: 1, spaceBeforeQ: 0, multiExcl: 0, ellipsis: 0, curlyApostrophe: 0, ...p });
  assert.equal(I.resampleEndPunct('ok.', punct({ endPeriod: 0 }), rng), 'ok');
  assert.equal(I.resampleEndPunct('bon...', punct({ endPeriod: 0 }), rng), 'bon...');
  assert.equal(I.resampleEndPunct('ok', punct({ endPeriod: 1 }), rng), 'ok.');
  assert.equal(I.resampleEndPunct('trop drôle mdr', punct({ endPeriod: 1 }), rng), 'trop drôle mdr');
  // a period would break a trailing link
  assert.equal(I.resampleEndPunct('regarde https://exemple.test/abc', punct({ endPeriod: 1 }), rng), 'regarde https://exemple.test/abc');
  assert.equal(I.resampleEndPunct('www.exemple.test', punct({ endPeriod: 1 }), rng), 'www.exemple.test');
  assert.equal(I.resampleEndPunct('tu viens?', punct({ spaceBeforeQ: 1 }), rng), 'tu viens ?');
  assert.equal(I.resampleEndPunct('tu viens ??', punct({ spaceBeforeQ: 0 }), rng), 'tu viens??');
  // G8 B: a final "!" takes the same space
  assert.equal(I.resampleEndPunct('trop bien!', punct({ spaceBeforeQ: 1 }), rng), 'trop bien !');
  assert.equal(I.resampleEndPunct('trop bien !!', punct({ spaceBeforeQ: 0 }), rng), 'trop bien!!');
  assert.equal(I.resampleEndPunct('!', punct({ spaceBeforeQ: 1 }), rng), '!');
  assert.equal(I.resampleEndPunct('tu viens ?', punct({ endQuestionGivenQ: 0 }), rng), 'tu viens');
  assert.equal(I.resampleEndPunct('?', punct({ endQuestionGivenQ: 0 }), rng), '?');
});

test('apostrophes are made straight or curly, URLs untouched', () => {
  assert.equal(I.setApostrophes("c'est l’heure", true), 'c’est l’heure');
  assert.equal(I.setApostrophes("c’est https://x.test/l'a", false), "c'est https://x.test/l'a");
});

test('idiolect is deterministic for a given rng, skips GIF slots and drops lines emptied of emojis', () => {
  const { stats } = fixtures();
  const lines = ['Je ne sais pas, c’est vraiment bizarre.', '[gif: chat]', '🦄', 'Haha'];
  const a = I.idiolect(lines, stats, null, makeRng('x'));
  const b = I.idiolect(lines, stats, null, makeRng('x'));
  assert.deepEqual(a, b);
  assert.equal(a.length, 3);
  assert.equal(a[1], '[gif: chat]');
  assert.doesNotMatch(a[0], /\bne\b/);
  assert.match(a[2], /^(?:mdr|ptdr)$/i);
});
