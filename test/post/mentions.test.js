'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveMentions } = require('../../src/post/mentions');
const { IDS } = require('../fixtures/synthetic');

/** @typedef {import('../../src/post/mentions').MentionContext} MentionContext */
/** @typedef {import('../../src/post/mentions').MentionTarget} MentionTarget */

const BOT_KIM = '100000000000000102';
const PAUL_EMILE = '100000000000000004';
const PAUL = '100000000000000005';

/** @type {Record<string, MentionTarget>} */
const DIRECTORY = {
  alex: { userId: IDS.alex, kind: 'human', name: 'Alex' },
  sam: { userId: IDS.sam, kind: 'human', name: 'Sam' },
  camille: { userId: IDS.camille, kind: 'human', name: 'Camille' },
  'kim (bot)': { userId: BOT_KIM, kind: 'persona', name: 'Kim' },
  'camille (bot)': { userId: IDS.botCamille, kind: 'persona', name: 'Camille' },
  'paul émile': { userId: PAUL_EMILE, kind: 'human', name: 'Paul Émile' },
  paul: { userId: PAUL, kind: 'human', name: 'Paul' },
};

/** @param {Partial<MentionContext>} [o] @returns {MentionContext} */
const ctx = (o = {}) => ({
  resolve: (name) => DIRECTORY[name.toLowerCase()] ?? null,
  mentionRate: 0.03,
  anchorAuthorId: IDS.alex,
  recentAuthorIds: [IDS.alex, IDS.sam, BOT_KIM, PAUL_EMILE],
  twinUserIds: [IDS.camille],
  twinAddressedBot: false,
  selfUserIds: [IDS.botCamille],
  ...o,
});

test('a ping is written <@id> with no doubled space (the b4d1674 bug) and reported in mentionIds', () => {
  assert.deepEqual(resolveMentions(['@Alex tu viens'], ctx()), { lines: [`<@${IDS.alex}> tu viens`], mentionIds: [IDS.alex] });
  assert.deepEqual(resolveMentions(['@alex, t’es où'], ctx()).lines, [`<@${IDS.alex}>, t’es où`]);
  assert.deepEqual(resolveMentions(['ouais @Alex'], ctx()).lines, [`ouais <@${IDS.alex}>`]);
});

test('only the first mention of the reply pings; later ones are plain names', () => {
  const r = resolveMentions(['@Alex et @Sam', '@Alex'], ctx());
  assert.deepEqual(r, { lines: [`<@${IDS.alex}> et Sam`, 'Alex'], mentionIds: [IDS.alex] });
});

test('a later mention never pings, even when the first one could not (§14.11 "first mention in the reply")', () => {
  // the twin comes first and is refused; Sam is recent but is not the first mention
  const r = resolveMentions(['@Camille et @Sam venez'], ctx({ recentAuthorIds: [IDS.camille, IDS.sam] }));
  assert.deepEqual(r, { lines: ['Camille et Sam venez'], mentionIds: [] });
  // an unknown @name is not a mention: the next real one may still ping
  assert.deepEqual(resolveMentions(['@Bidule et @Sam'], ctx()).mentionIds, [IDS.sam]);
});

test('an @ inside a link is not a mention', () => {
  assert.deepEqual(resolveMentions(['regarde https://x.test/@alex ok'], ctx()), { lines: ['regarde https://x.test/@alex ok'], mentionIds: [] });
});

test('no ping when the mention rate is ≤ 1 %, or the target is neither the anchor author nor recent', () => {
  assert.deepEqual(resolveMentions(['@Alex non'], ctx({ mentionRate: 0.01 })), { lines: ['Alex non'], mentionIds: [] });
  assert.deepEqual(resolveMentions(['@Paul salut'], ctx()).lines, ['Paul salut']);
  assert.deepEqual(resolveMentions(['@Sam salut'], ctx({ anchorAuthorId: null })).mentionIds, [IDS.sam]);
});

test('never the twin’s human account (unless the twin addressed the bot) nor the persona itself', () => {
  assert.deepEqual(resolveMentions(['@Camille t’as raison'], ctx({ recentAuthorIds: [IDS.camille] })).lines, ['Camille t’as raison']);
  assert.deepEqual(resolveMentions(['@Camille t’as raison'], ctx({ recentAuthorIds: [IDS.camille], twinAddressedBot: true })).mentionIds, [IDS.camille]);
  assert.deepEqual(resolveMentions(['@Camille (bot) moi ?'], ctx({ recentAuthorIds: [IDS.botCamille] })).lines, ['Camille moi ?']);
});

test('"@X (bot)" names X’s bot; the longest name wins; unknown @x keeps its text', () => {
  assert.deepEqual(resolveMentions(['@Kim (bot) arrête'], ctx()), { lines: [`<@${BOT_KIM}> arrête`], mentionIds: [BOT_KIM] });
  assert.deepEqual(resolveMentions(['@Paul Émile viens'], ctx()), { lines: [`<@${PAUL_EMILE}> viens`], mentionIds: [PAUL_EMILE] });
  assert.deepEqual(resolveMentions(['@Bidule tu sors'], ctx()).lines, ['Bidule tu sors']);
  assert.deepEqual(resolveMentions(['@ ok'], ctx()).lines, ['@ ok']);
});

test('@everyone, @here, raw ids and role mentions are stripped; e-mails are not mentions', () => {
  assert.deepEqual(resolveMentions(['@everyone venez', 'ping @here'], ctx()).lines, ['venez', 'ping']);
  assert.deepEqual(resolveMentions(['<@123456> <@&42> <@!7> salut'], ctx()), { lines: ['salut'], mentionIds: [] });
  assert.deepEqual(resolveMentions(['écris à a@b.test'], ctx()).lines, ['écris à a@b.test']);
});

test('plain names are lowercased when the person writes in lowercase', () => {
  assert.deepEqual(resolveMentions(['@Sam et @Alex'], ctx({ lowercaseNames: true })).lines, [`<@${IDS.sam}> et alex`]);
});
