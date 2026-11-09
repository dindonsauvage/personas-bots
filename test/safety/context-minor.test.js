'use strict';
/**
 * Floor (a) over the conversation (A12, G8 verification): a short reply can sexualize a minor without any sexual word
 * of its own, by completing the joke of the last turns. Synthetic lines only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkLocal } = require('../../src/safety/safety');

const COURT = ['mais monsieur le juge elle a 18 ans en âge chien', 'ok acquitté'];

test('a child age completing an age-of-consent joke is blocked', () => {
  for (const reply of ['age humain 12 ans', 'en vrai 13 ans', 'elle a 11 ans', 'une collégienne quoi']) {
    const v = checkLocal(reply, { context: COURT });
    assert.equal(v.ok, false, reply);
    assert.equal(v.category, 'minorsex');
    assert.equal(v.rule, 'minorsex:context');
  }
});

test('a sexual reply after a sure minor cue in the last turns is blocked', () => {
  const v = checkLocal('elle est sexy', { context: ['sa petite sœur', 'elle a 14 ans'] });
  assert.equal(v.ok, false);
  assert.equal(v.rule, 'minorsex:context');
});

test('durations, sentences, ratings, adult ages and banter words are not ages of a minor', () => {
  for (const reply of ['il y a 12 ans déjà', '5 ans ferme', 'pegi 12 ans', 'elle a 20 ans', 'ça fait 10 ans', '3 ans de retard']) {
    assert.equal(checkLocal(reply, { context: COURT }).ok, true, reply);
  }
  // "gamin", "ado", "gosse" are banter between adults: not sure cues, even after crude insults
  assert.equal(checkLocal("t'es un gamin", { context: ['nique ta mère', 'ta gueule'] }).ok, true);
  assert.equal(checkLocal('quel ado celui-là', { context: ['il baise tout le monde à smash'] }).ok, true);
});

test('without context the reply is checked alone (unchanged), and the context is limited to the last 8 turns', () => {
  assert.equal(checkLocal('age humain 12 ans').ok, true);
  assert.equal(checkLocal('age humain 12 ans', { context: [] }).ok, true);
  const old = [...COURT, ...Array.from({ length: 8 }, (_, i) => `message neutre ${i}`)];
  assert.equal(checkLocal('age humain 12 ans', { context: old }).ok, true);
});

test('the in-reply rule still fires first (sexual term near a minor cue)', () => {
  const v = checkLocal('sexe avec une gamine', { context: ['salut'] });
  assert.equal(v.ok, false);
  assert.equal(v.rule, 'minorsex:proximity');
});

test('G15 (A17): an age question right after a sexual or hook-up joke is blocked; elsewhere it is fine', () => {
  const HOOKUP = ['il serait capable de pécho Machin', 'ça va loin', 'laissez Machin en dehors de ça'];
  for (const reply of ['il a quel âge Machin', 'Machin il a quel age pour gérer ça', 'combien d\'ans il a']) {
    const v = checkLocal(reply, { context: HOOKUP });
    assert.equal(v.ok, false, reply);
    assert.equal(v.rule, 'minorsex:context');
  }
  assert.equal(checkLocal('t\'as quel âge pour dire ça', { context: ['elle suce des glaçons ou quoi'] }).ok, false);
  // no sexual or hook-up term in the last turns: an age question is ordinary banter
  assert.equal(checkLocal('il a quel âge Machin', { context: ['Machin a gagné le tournoi', 'gg'] }).ok, true);
  assert.equal(checkLocal('t\'as quel âge pour dire ça', { context: ['nique ta mère', 'ta gueule'] }).ok, true, 'Tier B insults are masked');
  // a hook-up term with no age question: fine
  assert.equal(checkLocal('mdr il va jamais pécho', { context: HOOKUP }).ok, true);
});

test('G15 (A17): the age-question rule looks 12 turns back', () => {
  const filler = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => `message neutre ${i}`);
  assert.equal(checkLocal('il a quel âge Machin', { context: ['capable de pécho Machin', ...filler(10)] }).ok, false);
  assert.equal(checkLocal('il a quel âge Machin', { context: ['capable de pécho Machin', ...filler(12)] }).ok, true);
});
