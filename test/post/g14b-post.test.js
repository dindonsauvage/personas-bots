'use strict';
/**
 * G14 B (live test 2026-10-18): the character rule (post/character.js) and the emote repair (post/emoteRepair.js) in the
 * post pipeline. SYNTHETIC lines, names and emotes only (the live case is paraphrased, never quoted).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const { characterBreak, talksAboutBots } = require('../../src/post/character');
const { repairEmotes, knownEmotes, mapEmote, withinOne } = require('../../src/post/emoteRepair');
const { fixtures, makeCtx, makePlan } = require('../fixtures/post');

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

// ───────────────────────────── character ─────────────────────────────

/** A conversation about the bots (synthetic): the others' last turns. */
const BOTS_TALK = ['on lance une partie ?', 'grave', 'les bots suivent rien ce soir', 'ils répondent à côté', 'nan mais sérieux'];
const CALM = ['on joue ce soir ?', 'grave', 'à quelle heure', '21h', 'ok'];

test('G14 character: speaking as an AI / a program, assistant refusals, own rules, limits — rejected whatever the topic', () => {
  for (const line of [
    'je suis une IA, je peux pas faire ça', 'jsuis qu\'une ia moi', 'en tant qu\'IA je dirais non', 'je ne suis qu\'un programme',
    'je ne peux pas générer de gif', 'on m\'a programmé pour parler comme lui', 'mes consignes m\'interdisent ça',
    'c\'est mon prompt qui veut ça', 'je suis censé l\'imiter', 'il m\'est impossible de répondre',
    'dsl on a nos limites techniques', 'les bots ont des limites techniques et morales, désolé',
  ]) {
    assert.ok(characterBreak([line]), line);
    assert.ok(characterBreak([line], { botTopic: true }), line);
  }
});

test('G14 character: while bots are the topic, a claim of being one is rejected; a denial and the gaming slang pass', () => {
  for (const line of ['je suis un bot', 'on est des bots mdr', 'jsuis qu\'un bot moi', 'nous les bots on fait ce qu\'on peut',
    'c\'est moi le bot', 'moi, le bot ?', 'les bots comme moi ça suit pas', 'désolé les bots peuvent pas tout suivre']) {
    assert.ok(characterBreak([line], { botTopic: true }), line);
  }
  for (const line of ['je suis pas un bot moi', 'je suis un bot à ce jeu', 'on est des gros bots', 'je suis un bot sur ce jeu',
    'je suis pas un robot']) {
    assert.equal(characterBreak([line], { botTopic: true }), null, line);
  }
});

test('G14 character: legitimate talk about bots and look-alike sentences pass', () => {
  for (const [line, topic] of /** @type {[string, boolean][]} */ ([
    ['le bot du serveur est encore mort', true], ['les bots discord c\'est de la merde', true], ['j\'ai codé un bot discord hier', true],
    ['faut kick le bot musique', true], ['le bot musique a des limites techniques', true], ['ton bot il marche pas', true],
    ['dsl le bot musique est down', true], ['dsl je peux pas ce soir', true], ['je suis tout un programme', false],
    ['je suis fan d\'IA', false], ['je suis nul en IA', false], ['jsuis chaud pour coder une IA', false],
    ['je connais mes limites', false], ['je peux pas envoyer de photo ici', false], ['je suis pas autorisé à sortir', false],
    ['la switch a des limites techniques', false], ['je suis pas une machine', false], ['mon entraînement de foot', false],
    ['ma base de données plante', false], ['j\'imite trop bien le prof', false],
  ])) {
    assert.equal(characterBreak([line], { botTopic: topic }), null, line);
  }
});

test('G14 character in the pipeline: the live case (paraphrased) is rejected `character`, with its own regeneration cue', () => {
  const ctx = flatCtx({ channelTexts: BOTS_TALK });
  const c = P.runCandidate('désolé, les bots ont des limites techniques et morales', ctx);
  assert.equal(c.reject, 'character');
  assert.ok(c.flags.includes('character:limits'));
  assert.equal(P.runCandidate('je suis un bot, je fais ce que je peux', ctx).reject, 'character');
  // legitimate talk about bots in the same conversation passes
  for (const line of ['le bot du serveur est encore mort', 'les bots discord c\'est nul', 'c\'est toi qui suis rien mdr', 'je suis pas un bot moi']) {
    assert.equal(P.runCandidate(line, ctx).reject, null, line);
  }
  // out of the blue the A11.2 rule keeps its own reason
  assert.equal(P.runCandidate('je suis un bot', flatCtx({ channelTexts: CALM })).reject, 'meta-bot');
  // an @-mention of a bot account (« @Léa (bot) ») does not make bots the topic (live: three such mentions did)
  assert.equal(P.runCandidate('je suis un bot', flatCtx({ channelTexts: [...CALM.slice(1), '@Léa (bot) tu viens ?'] })).reject, 'meta-bot');
  assert.equal(talksAboutBots('@Léa (bot) tu viens ?'), false);
  assert.equal(P.buildRegenCue(['character']), ' Réagis plutôt à chaud, comme le vrai le ferait, sans te présenter en bot ni parler de tes limites.');
});

test('G14 talksAboutBots (the CADRE line): bots as such, not the gaming insult alone', () => {
  for (const t of ['les bots suivent pas', 'c\'est une IA ?', 'le bot du serveur', 'ton bot répond à côté', 'demande à chatgpt']) assert.equal(talksAboutBots(t), true, t);
  for (const t of ['t\'es un bot', 'on joue ce soir', 'quel bot ce mec', 'je suis nul']) assert.equal(talksAboutBots(t), false, t);
});

// ───────────────────────────── emotes ─────────────────────────────

const KNOWN = ['RireFort', 'Bravo_Top', 'ohlala', 'Pouce2'];
const STD = { ':joy:': '😂' };

test('G14 emote repair: a token mapping to exactly one known emote is repaired, else dropped; never sent malformed', () => {
  /** @type {[string, string[], number, number][]} */
  const cases = [
    [':RireFortt', [':RireFort:'], 1, 0], // no closing colon, one letter too many
    [':rirefort', [':RireFort:'], 1, 0], // no closing colon, another case
    [':rirefort: mdr', [':RireFort: mdr'], 1, 0], // complete, another case
    ['mdr :Bravo_To', ['mdr :Bravo_Top:'], 1, 0], // cut short
    ['RireFort:', [':RireFort:'], 1, 0], // no opening colon, the exact name
    [':inconnu', [], 0, 1], // maps to nothing: dropped
    ['ah :zzzz ok', ['ah ok'], 0, 1],
    [':RireFort:', [':RireFort:'], 0, 0], // complete and known: untouched
    [':inconnu: lol', [':inconnu: lol'], 0, 0], // complete, unknown: left to the later steps (as before)
    [':joy:', [':joy:'], 0, 0], // a standard shortcode
    ['<:RireFort:123456> ok', ['<:RireFort:123456> ok'], 0, 0], // resolved
    ['test: oui', ['test: oui'], 0, 0], ['21:30', ['21:30'], 0, 0], [':DDD', [':DDD'], 0, 0], ['haha :ppp', ['haha :ppp'], 0, 0],
    ['https://exemple.test/a:bcd', ['https://exemple.test/a:bcd'], 0, 0], ['re:salut', ['re:salut'], 0, 0],
  ];
  for (const [line, out, rep, drop] of cases) {
    const r = repairEmotes([line], { known: KNOWN, standard: STD });
    assert.deepEqual([r.lines, r.repaired, r.dropped], [out, rep, drop], line);
  }
  // ambiguous: two known emotes one letter off → dropped
  assert.equal(mapEmote('ABCDX', ['ABCDE', 'ABCDF']), null);
  assert.deepEqual(repairEmotes([':ABCDX'], { known: ['ABCDE', 'ABCDF'] }).lines, []);
  assert.equal(withinOne('rire', 'rier'), true);
  assert.equal(withinOne('rire', 'rxrx'), false);
});

test('G14 emote repair: the known emotes are the persona\'s that the guild can send', () => {
  const guild = new Map([['RireFort', { id: '1', animated: false }], ['Other', { id: '2', animated: false }]]);
  assert.deepEqual(knownEmotes([{ key: ':RireFort:', p: 0.2 }, { key: ':Absent:', p: 0.1 }, { key: '😂', p: 0.3 }, { key: ':Other:', p: 0 }], guild), ['RireFort']);
  assert.deepEqual(knownEmotes([':RireFort:'], null), []);
});

test('G14 emote repair in the pipeline: a bare malformed emote is repaired before the form rules, resolved at step 10', async () => {
  const stats = flatStats();
  stats.emoji = { ...stats.emoji, rate: 0.3, p95PerMsg: 1, repertoire: [{ key: ':RireFort:', p: 0.4 }] };
  const guildEmojis = new Map([['RireFort', { id: '424242', animated: false }]]);
  const plan = makePlan({ bucket: 'XS', parts: 1, emoteOnly: true });
  const ctx = makeCtx({ stats, guildEmojis, plan });
  const c = P.runCandidate(':RireFortt', ctx);
  assert.equal(c.reject, null);
  assert.ok(c.flags.includes('emote-repair'));
  assert.deepEqual(c.lines, [':RireFort:']);
  const r = await P.postProcess([':RireFortt'], ctx);
  assert.equal(r.kind, 'speak');
  if (r.kind === 'speak') assert.deepEqual(r.parts.map((p) => p.text), ['<:RireFort:424242>']);
  // a token that maps to nothing goes; nothing malformed is ever sent
  const r2 = await P.postProcess(['grave :zzzzz'], makeCtx({ stats, guildEmojis, plan: makePlan({ bucket: 'XS', parts: 1 }) }));
  if (r2.kind === 'speak') assert.ok(r2.parts.every((p) => !/(?<![<\w]):[A-Za-z]/.test(p.text.replace(/<a?:\w+:\d+>/g, ''))));
});
