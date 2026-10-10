'use strict';
/** SPEC §17.2 incoming distress gate and §12 memory privacy gate (factAllowed). */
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

test('factAllowed keeps whitelisted categories with harmless general facts', () => {
  /** @type {[string, string][]} */
  const ok = [
    ['jeux', 'joue beaucoup à Valorant en ce moment'],
    ['jeux', 'main support sur lol'],
    ['plans', 'prévoit une LAN samedi'],
    ['médias', 'a adoré le dernier film de science-fiction'],
    ['opinions', 'trouve que le dernier patch est nul'],
    ['loisirs', 's’est mis à l’escalade'],
    ['études/boulot', 'cherche un stage en informatique'],
    ['Études / Boulot', 'fait des études d’informatique'],
    ['études/boulot (général)', 'cherche une alternance en informatique'], // the §12 spelling
    ['running jokes', 'se fait chambrer pour ses pings ratés'],
    ['running_jokes', 'la blague du clavier cassé'],
  ];
  for (const [category, text] of ok) assert.equal(factAllowed({ category, text }), true, `${category} | ${text}`);
});

test('factAllowed drops private categories, unknown categories and empty facts', () => {
  for (const category of ['santé', 'famille', 'argent', 'sexualité', 'adresse', 'autre', '', null, 42]) {
    assert.equal(factAllowed({ category, text: 'joue à Valorant' }), false, String(category));
  }
  assert.equal(factAllowed({ category: 'jeux', text: '   ' }), false);
  assert.equal(factAllowed({ category: 'jeux', text: null }), false);
});

test('factAllowed drops private topics even in an allowed category', () => {
  /** @type {[string, string][]} */
  const dropped = [
    ['plans', 'va chez le médecin mardi'], // health
    ['plans', 'sort de l’hôpital demain'],
    ['loisirs', 'fait un régime'],
    ['jeux', 'joue avec son petit frère'], // family
    ['plans', 'va voir sa mère ce weekend'],
    ['plans', 'déménage à la fin du mois'], // address
    ['plans', 'habite près de la gare'],
    ['plans', 'son numéro est le 06 12 34 56 78'], // phone
    ['jeux', 'doit 50 balles à un pote'], // money
    ['opinions', 'trouve que son salaire est trop bas'],
    ['plans', 'a un date tinder samedi'], // sexuality, couple
    ['plans', 'part en vacances avec sa copine'],
    ['plans', 'a été convoqué au tribunal'], // legal
    ['jeux', 's’est fait arrêter par la police'],
    ['jeux', 'a 16 ans'], // minors
    ['plans', 'fête son anniversaire le 12 mars'],
    ['études/boulot', 'est en L3 à la fac'], // school / work specifics
    ['études/boulot', 'travaille chez Acme'],
    ['études/boulot', 'fait un stage à Lyon'],
    ['études/boulot', 'son patron le saoule'],
    ['études/boulot', 'est au lycée de la ville'],
    ['jeux', 'traite tout le monde d’autiste'], // checkLocal redline
  ];
  for (const [category, text] of dropped) assert.equal(factAllowed({ category, text }), false, `${category} | ${text}`);
});

test('factAllowed also checks the private-term lists: global and every person\'s (A7.6)', () => {
  const denylist = { version: /** @type {const} */ (1), global: ['projet secret'], byPerson: { camille: ['surnom privé'], alex: [] } };
  assert.equal(factAllowed({ category: 'jeux', text: 'appelle Sam par son surnom privé' }, { denylist }), false);
  assert.equal(factAllowed({ category: 'plans', text: 'bosse sur le projet secret' }, { denylist }), false);
  assert.equal(factAllowed({ category: 'jeux', text: 'joue beaucoup à Valorant' }, { denylist }), true);
  // without the denylist, only the generic rules apply
  assert.equal(factAllowed({ category: 'jeux', text: 'appelle Sam par son surnom privé' }), true);
});
