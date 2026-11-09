'use strict';
/**
 * G15 (live tests 2026-10-18 / 2026-10-20, paraphrased): a shortcode glued to a word went out as written (post/emojis.js
 * SHORTCODE_RE wanted no letter before its colon), and the bots called each other « bot » / « les bots » (the A16
 * character rule extended, post/character.js callsBot). SYNTHETIC lines, names and emotes only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const { resolveEmojis, unglueShortcodes } = require('../../src/post/emojis');
const { repairEmotes } = require('../../src/post/emoteRepair');
const { callsBot } = require('../../src/post/character');
const { fixtures, makeCtx } = require('../fixtures/post');

/** Stats whose idiolect is the identity apart from lowercasing the first letter. */
function flatStats() {
  const s = structuredClone(fixtures().stats);
  s.casing.lowerStart = 1;
  s.punct = { ...s.punct, endPeriod: 0, endQuestionGivenQ: 1, spaceBeforeQ: 0, curlyApostrophe: 0 };
  s.negationNeKeep = 1;
  s.variants = {};
  return s;
}

/** @param {Partial<import('../../src/post/pipeline').PostContext>} [o] */
const flatCtx = (o = {}) => makeCtx({ stats: flatStats(), ...o });

// ───────────────────────────── glued shortcodes ─────────────────────────────

const GUILD = new Map([['RireFort', { id: '424242', animated: false }]]);
const REP = [':RireFort:'];

test('G15 step 10: a known shortcode glued to a word is converted with a space, never sent as written', () => {
  /** @type {[string, string][]} */
  const cases = [
    ['ouais:thinking:', 'ouais 🤔'], // the live case (paraphrased: a word and a standard shortcode, no space)
    ['ok:RireFort:', 'ok <:RireFort:424242>'], // a guild emote of the persona
    ['trop bien:joy: mdr', 'trop bien 😂 mdr'],
    ['ah:thinking:et après', 'ah 🤔 et après'], // glued on both sides
    ['mdr:inconnu:', 'mdr'], // unknown, glued before: dropped like any unknown shortcode
    [':inconnu: ok', 'ok'], // unknown, standalone: dropped (as before G15)
    ['a:bc:d', 'a:bc:d'], // glued after and unknown: no emote (left as is)
    ['à 21:30:', 'à 21:30:'], // a time
    ['non :thinking:', 'non 🤔'], // already spaced (as before)
    ['x<:RireFort:424242>', 'x <:RireFort:424242>'],
  ];
  for (const [line, out] of cases) assert.deepEqual(resolveEmojis([line], GUILD, REP), [out], line);
  assert.deepEqual(resolveEmojis(['https://exemple.test/a:bcd:'], GUILD, REP), ['https://exemple.test/a:bcd:'], 'a URL line');
});

test('G15 emote repair (after step 2): a glued shortcode gets its space first, so the later rules read the emote', () => {
  const std = { ':thinking:': '🤔', ':joy:': '😂' };
  const r = repairEmotes(['ouais:thinking:', 'ok:RireFort:', 'ah:joy:et', 'a:bc:d', 'mdr:inconnu:'], { known: ['RireFort'], standard: std });
  assert.deepEqual(r.lines, ['ouais :thinking:', 'ok :RireFort:', 'ah :joy: et', 'a:bc:d', 'mdr :inconnu:']);
  assert.equal(r.unglued, 4);
  // unglueShortcodes alone: only known shortcodes glued after a word are split there
  assert.deepEqual(unglueShortcodes('x:bc:d'), { line: 'x:bc:d', n: 0 });
  assert.deepEqual(unglueShortcodes('x:bc:d', () => true), { line: 'x :bc: d', n: 1 });
});

test('G15 pipeline: the glued shortcode is flagged, and the reply never carries it as written', async () => {
  const stats = flatStats();
  stats.emoji = { ...stats.emoji, rate: 0.3, p95PerMsg: 1, repertoire: [{ key: ':RireFort:', p: 0.4 }, { key: '😂', p: 0.4 }] };
  const ctx = makeCtx({ stats, guildEmojis: GUILD, threshold: 0 });
  const c = P.runCandidate('ah non:RireFort:', ctx);
  assert.equal(c.reject, null);
  assert.ok(c.flags.includes('shortcode-glued'));
  assert.ok(c.lines.every((l) => !/[\p{L}\p{N}]:RireFort:/u.test(l)), c.lines.join(' / '));
  const r = await P.postProcess(['ah non:RireFort:'], ctx);
  assert.equal(r.kind, 'speak');
  if (r.kind !== 'speak') return;
  assert.ok(r.parts.every((p) => !/[\p{L}\p{N}]:[A-Za-z_]{2,}:/u.test(p.text)), r.parts.map((p) => p.text).join(' / '));
});

// ───────────────────────────── calling someone a bot (A16 extended) ─────────────────────────────

test('G15 callsBot: the others called « bots », a bot of the chat, someone called a bot — and what it is not', () => {
  for (const line of [
    'ces bots sont à la ramasse', 'vous les bots vous suivez rien', 'les bots ce soir mdr', 'et voilà le bot qui se moque de moi', 'ce bot est nul',
    'ton bot répond à côté', "t'es un bot", "t'es qu'un bot", 'tu es un bot ou quoi', 'sale bot', 'quel bot ce mec', 'bande de bots',
    'Voilà le bot qui se moque (paraphrase du cas réel)',
  ]) assert.equal(callsBot([line]), true, line);
  for (const line of [
    'on joue contre des bots ?', 'en partie contre 5 bots', 'le bot musique est mort', 'le bot du serveur rame', 'je suis nul',
    'un bot à ce jeu', 'robot', "les ia c'est nul", 'Léa (bot) a raison', 'je suis pas un bot', 'bottes de pluie',
  ]) assert.equal(callsBot([line]), false, line);
});

test('G15 pipeline calls-bot: rejected while the humans do not talk about bots; the humans talking about them lift it', () => {
  const calm = ['on se retrouve où ce soir ?', 'à la gare', 'il pleut', 'bon au café alors', 'ok'];
  const botsTalk = ['les bots répondent à côté ce soir', 'ouais grave'];
  // the live cases, paraphrased
  for (const line of ['ces bots sont à la ramasse', 'et voilà le bot qui se moque de moi']) {
    assert.equal(P.runCandidate(line, flatCtx({ humanTexts: calm, channelTexts: calm })).reject, 'calls-bot', line);
    assert.equal(P.runCandidate(line, flatCtx({ humanTexts: botsTalk, channelTexts: botsTalk })).reject, null, line);
  }
  // only the humans count: another bot saying « les bots » does not open the topic
  const byBots = ['les bots ce soir mdr', 'ouais'];
  assert.equal(P.runCandidate('ces bots sont à la ramasse', flatCtx({ humanTexts: calm, channelTexts: byBots })).reject, 'calls-bot');
  // the « (bot) » label of a mention is no talk about bots
  assert.equal(P.runCandidate('ce bot est nul', flatCtx({ humanTexts: ['@Léa (bot) tu viens ?'] })).reject, 'calls-bot');
  assert.equal(P.buildRegenCue(['calls-bot']), ' Réagis plutôt à chaud, sans parler de bot ni d’IA.');
});
