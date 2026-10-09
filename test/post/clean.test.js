'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { clean } = require('../../src/post/clean');

/** @param {string[]} lines @param {Set<string>} [flags] */
const run = (lines, flags) => clean(lines, { firstName: 'Camille', labels: ['Alex', 'Sam', 'PE'], flags });

test('strips the persona’s own label and a leading [HH:MM] (CI scenario 16)', () => {
  const flags = new Set();
  assert.deepEqual(run(['Camille : ouais'], flags), ['ouais']);
  assert.ok(flags.has('label'));
  assert.deepEqual(run(['Camille: ouais']), ['ouais']);
  assert.deepEqual(run(['[21:42] Camille (toi) : grave']), ['grave']);
  assert.deepEqual(run(['camille (bot) : jsp']), ['jsp']);
  assert.deepEqual(run(['[21:42] jsp']), ['jsp']);
});

test('cuts at the first line written as another participant', () => {
  const flags = new Set();
  assert.deepEqual(run(['ouais', 'Alex : non', 'mdr'], flags), ['ouais']);
  assert.ok(flags.has('cut'));
  assert.deepEqual(run(['ok', 'PE ↪ Alex « truc » : bof']), ['ok']);
  assert.deepEqual(run(['ok', 'Kim (bot) : salut']), ['ok']);
  assert.deepEqual(run(['ok', '[21:43] Zoé : salut']), ['ok']);
  assert.deepEqual(run(['ok', 'Camille (le vrai) : je suis là']), ['ok']);
  assert.deepEqual(run(['Alex : salut', 'Camille : yo']), []);
  // a label word inside a sentence is not a label
  assert.deepEqual(run(['alex il a dit non']), ['alex il a dit non']);
});

test('removes wrapping quotes on a line or across lines, not inner ones', () => {
  const flags = new Set();
  assert.deepEqual(run(['"ouais grave"'], flags), ['ouais grave']);
  assert.ok(flags.has('quotes'));
  assert.deepEqual(run(['« jsp »']), ['jsp']);
  assert.deepEqual(run(['“mdr”']), ['mdr']);
  assert.deepEqual(run(['il a dit "non" mdr']), ['il a dit "non" mdr']);
  assert.deepEqual(run(['"ouais', 'grave"']), ['ouais', 'grave']);
});

test('removes markdown and stage directions; inner *italics* are unwrapped', () => {
  const flags = new Set();
  assert.deepEqual(run(['**ouais** grave', '- un truc', '# titre', '> cité', '`code`'], flags), ['ouais grave', 'un truc', 'titre', 'cité', 'code']);
  assert.ok(flags.has('markdown'));
  assert.deepEqual(run(['*rit*', '*soupire* bon ok', 'trop nul *se lève*', 'c’est *vraiment* nul', 'mdr (rires)']), [
    'bon ok', 'trop nul', 'c’est vraiment nul', 'mdr',
  ]);
  // a lone self-correction with no typo before it
  assert.deepEqual(run(['ouais', '*ouai']), ['ouais']);
});

test('(toi) / (le vrai) are removed; X (bot) → X unless written @X (bot)', () => {
  assert.deepEqual(run(['Camille (toi) a raison']), ['Camille a raison']);
  assert.deepEqual(run(['Alex (bot) est nul']), ['Alex est nul']);
  assert.deepEqual(run(['@Alex (bot) t’es nul']), ['@Alex (bot) t’es nul']);
  assert.deepEqual(run(['Camille (le vrai) dort']), ['Camille dort']);
});

test('drops echoes of the prompt scaffolding and empty lines', () => {
  const flags = new Set();
  const out = run([
    '[maintenant — #spam · jeudi 9 octobre 2026 · 21:42]',
    'Le vrai Camille est là et lit.',
    '— 25 min plus tard —',
    'ouais',
    '',
    '   ',
    '— à toi (Camille). Alex te parle. Longueur : court (4–8 mots), 1 message(s).',
  ], flags);
  assert.deepEqual(out, ['ouais']);
  assert.ok(flags.has('scaffold'));
});

test('only the exact twin lines are scaffolding; a message about "le vrai X" is kept', () => {
  assert.deepEqual(run(['Le vrai Camille est connecté ailleurs sur le serveur.', 'ouais']), ['ouais']);
  assert.deepEqual(run(['Le vrai Camille n’a rien écrit depuis 3 jours.', 'ouais']), ['ouais']);
  assert.deepEqual(run(['le vrai alex est un génie']), ['le vrai alex est un génie']);
  assert.deepEqual(run(['le vrai Camille n’a jamais dit ça']), ['le vrai Camille n’a jamais dit ça']);
});

test('the persona’s own labels passed among the window labels are not "another participant"', () => {
  const labels = ['Alex', 'Camille (toi)', 'Camille (bot)', 'Camille (le vrai)', 'Kim (bot)'];
  /** @param {string[]} lines */
  const go = (lines) => clean(lines, { firstName: 'Camille', labels });
  assert.deepEqual(go(['Camille (toi) : ouais']), ['ouais']);
  assert.deepEqual(go(['[21:42] Camille (bot) : grave']), ['grave']);
  assert.deepEqual(go(['ok', 'Camille (le vrai) : je suis là']), ['ok'], 'the twin is still cut');
  assert.deepEqual(go(['ok', 'Kim (bot) : salut']), ['ok']);
});

test('transcript placeholders copied by the model are removed', () => {
  const flags = new Set();
  assert.deepEqual(run(['regarde [image]', '[lien youtube : « Un trailer »]', 'mdr (réactions : 💀×2)', 'ok (plus haut)', '[vidéo]'], flags), [
    'regarde', 'mdr', 'ok',
  ]);
  assert.ok(flags.has('scaffold'));
  assert.deepEqual(run(['[fichier : notes.pdf] tiens', 'le [sticker : chat] mdr']), ['tiens', 'le mdr']);
});

test('GIF slots pass through untouched', () => {
  assert.deepEqual(run(['[gif: chat qui danse]', '"mdr"']), ['[gif: chat qui danse]', 'mdr']);
});
