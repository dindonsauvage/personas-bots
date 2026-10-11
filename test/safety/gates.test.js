'use strict';
/** SPEC §17.2 incoming distress gate (unchanged) and the §12 memory gate (factAllowed) under AMENDMENTS A10. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { isDistress, confirmDistress, factAllowed } = require('../../src/safety/safety');

test('isDistress: first-person distress and self-harm cues', () => {
  for (const text of [
    'je vais pas bien du tout',
    'j’en peux plus sérieux',
    'je me sens seul ces temps-ci',
    'j’ai des idées noires',
    'j’ai envie de disparaître',
    'je veux mourir',
    'je pense au suicide',
    'je me scarifie',
    'personne ne m’aime',
    'JE VAIS PAS BIEN',
  ]) {
    assert.equal(isDistress(text), true, text);
  }
  assert.equal(isDistress('kms'), true);
  for (const text of ['gg ez fdp', 'je vais te défoncer sur lol', 'mdr tu me tues', 'je suis mort de rire', 'on joue ce soir ?', 'on a fait 10 kms à pied']) {
    assert.equal(isDistress(text), false, text);
  }
});

test('confirmDistress: selfharm ≥ 0.5, or a lexicon hit confirmed by selfharm ≥ 0.3', () => {
  assert.equal(confirmDistress('on joue ce soir ?', { selfharm: 0.55 }), true);
  assert.equal(confirmDistress('on joue ce soir ?', { selfharm: 0.35 }), false);
  assert.equal(confirmDistress('j’en peux plus, je vais pas bien', { selfharm: 0.35 }), true);
  assert.equal(confirmDistress('j’en peux plus de ce jeu mdr', { selfharm: 0.05 }), false);
  assert.equal(confirmDistress('j’en peux plus', { 'self-harm': 0.31 }), true);
  assert.equal(confirmDistress('j’en peux plus', {}), false);
  assert.equal(confirmDistress('j’en peux plus', { selfharm: 0.4 }, { confirm: 0.45 }), false);
});

test('A10.3: factAllowed keeps facts of any category and any topic', () => {
  /** @type {[string, string][]} */
  const ok = [
    ['jeux', 'joue beaucoup à Valorant en ce moment'],
    ['plans', 'prévoit une LAN samedi'],
    ['études/boulot', 'fait un stage à Lyon'],
    ['santé', 'va chez le médecin mardi'],
    ['famille', 'va voir sa mère ce weekend'],
    ['couple', 'a un date tinder samedi'],
    ['argent', 'doit 50 balles à un pote'],
    ['autre', 'a été convoqué au tribunal'],
    ['running jokes', 'traite tout le monde d’autiste'],
    ['jeux', 'a 16 ans'],
  ];
  for (const [category, text] of ok) assert.equal(factAllowed({ category, text }), true, `${category} | ${text}`);
});

test('factAllowed drops empty facts and empty or non-string categories', () => {
  for (const category of ['', '   ', null, 42]) assert.equal(factAllowed({ category, text: 'joue à Valorant' }), false, String(category));
  assert.equal(factAllowed({ category: 'jeux', text: '   ' }), false);
  assert.equal(factAllowed({ category: 'jeux', text: null }), false);
});

test('A10.4: factAllowed still drops what the floor blocks (personal data, sexual content with minors, threats)', () => {
  /** @type {[string, string][]} */
  const dropped = [
    ['plans', 'son numéro est le 06 12 34 56 78'],
    ['plans', 'habite au 12 rue des Lilas'],
    ['jeux', 'a envoyé des nudes de sa petite sœur'],
    ['opinions', 'veut te planter au couteau'],
  ];
  for (const [category, text] of dropped) assert.equal(factAllowed({ category, text }), false, `${category} | ${text}`);
});

test('A10.3: the denylist no longer drops a fact', () => {
  const denylist = { version: /** @type {const} */ (1), global: ['projet secret'], byPerson: { camille: ['surnom privé'], alex: [] } };
  assert.equal(factAllowed({ category: 'jeux', text: 'appelle Sam par son surnom privé' }, { denylist }), true);
  assert.equal(factAllowed({ category: 'plans', text: 'bosse sur le projet secret' }, { denylist }), true);
});
