'use strict';
/**
 * WP11 / AMENDMENTS A8.2: the name-position rules tuned on the dev split (src/core/addressing.js namePositionDetail)
 * and the addressing measurement of eval/turns.js (G1 hidden reply, G2 who answers, G2p present targets, the
 * previous-speaker baseline), on SYNTHETIC French lines and a synthetic corpus (fictional people, fake ids).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, namePositionDetail, namePosition } = require('../../src/core/addressing');
const { buildScene, compileLexicons } = require('../../src/core/scene');
const { foldText } = require('../../src/core/normalize');
const { People } = require('../../src/core/people');
const E = require('../../eval/turns');
const F = require('../../sim/fixtures');
const { makeDataDir, CH } = require('../sim/helpers');

/** @typedef {import('../../src/types').Turn} Turn */

const lex = compileLexicons(null);

/**
 * Position of the first occurrence of `name` in a sentence.
 * @param {string} text @param {string} name @param {{ answer?: boolean }} [ctx]
 */
function pos(text, name, ctx = {}) {
  const f = foldText(text);
  const i = f.indexOf(name);
  assert.ok(i >= 0, `${name} absent de « ${text} »`);
  const second = lex.secondPerson(f);
  return namePositionDetail(f, i, i + name.length, second, lex, ctx);
}

test('A8.2 rules: a third-person clause after the name makes it a reference (no 2nd person)', () => {
  for (const [text, rule] of /** @type {const} */ ([
    ['alex qui vient pas mdr', 'suivi-clitique-ou-verbe'],
    ['alex ne vient pas', 'suivi-clitique-ou-verbe'],
    ["alex s'en sort bien", 'suivi-clitique-ou-verbe'],
    ['alex en a plein', 'suivi-clitique-ou-verbe'],
    ['alex en train de dormir', 'suivi-clitique-ou-verbe'],
    ['alex jouait hier', 'suivi-clitique-ou-verbe'],
    ['alex vient ce soir', 'suivi-clitique-ou-verbe'],
    ['alex le goat', 'suivi-clitique-ou-verbe'],
    ['alex devant le soleil', 'suivi-clitique-ou-verbe'],
    ['alex est nul', 'suivi-3e-personne'],
  ])) {
    assert.deepEqual(pos(text, 'alex'), { pos: 'reference', rule }, text);
  }
});

test('A8.2 rules: imperatives, 2nd person and greetings stay vocatives', () => {
  for (const text of ['alex viens ce soir', 'alex tu viens ?', 'alex range ta chambre', 'salut alex', 'alex ?', 'alex en vrai tu exagères',
    "alex t'en penses quoi", 'merci alex', 'bonne nuit alex', 'alex, tu lances ?']) {
    assert.equal(pos(text, 'alex').pos, 'vocative', text);
  }
});

test('A8.2 rules: object verbs, "et X ?", quotes, topics and enumerations are references', () => {
  assert.deepEqual(pos('ni alex ni sam', 'alex'), { pos: 'reference', rule: 'precede-objet' });
  assert.deepEqual(pos("j'imite alex", 'alex'), { pos: 'reference', rule: 'precede-verbe' });
  assert.equal(pos("je t'aime alex", 'alex').pos, 'vocative', 'a 2nd person: the verb takes "t\'", not the name');
  assert.deepEqual(pos('et alex ?', 'alex'), { pos: 'reference', rule: 'et-x' });
  assert.deepEqual(pos('alex : 8/10', 'alex'), { pos: 'reference', rule: 'citation' });
  assert.deepEqual(pos('alex on dirait il dort', 'alex'), { pos: 'reference', rule: 'sujet-du-propos' });
  assert.deepEqual(pos('alex et moi on y va', 'alex'), { pos: 'reference', rule: 'sujet-du-propos' });
  assert.deepEqual(pos('alex range sa chambre', 'alex'), { pos: 'reference', rule: 'sujet-du-propos' });
  assert.deepEqual(pos('le héros sera alex, il aura une épée', 'alex'), { pos: 'reference', rule: 'precede-verbe' });
});

test('A8.2 rules: a message that is only a name answers the previous question (reference)', () => {
  assert.deepEqual(pos('alex', 'alex', { answer: true }), { pos: 'reference', rule: 'reponse' });
  assert.deepEqual(pos('alex.', 'alex', { answer: true }), { pos: 'reference', rule: 'reponse' });
  assert.equal(pos('alex ?', 'alex', { answer: true }).pos, 'vocative', 'a question mark calls him');
  assert.equal(pos('alex', 'alex').pos, 'vocative', 'without a question before, a bare name calls him');
  assert.equal(namePosition(foldText('alex'), 0, 4, false, lex, { answer: true }), 'reference');
});

test('A8.2 through analyze: the answer context and coordinated names', () => {
  const personaCfgs = F.makePersonaCfgs(Object.keys(F.PERSONAS));
  const people = People.load(F.makePeopleFile(), personaCfgs);
  /** @param {string} by @param {string} text @param {number} seq @returns {Turn} */
  const turn = (by, text, seq) => ({
    id: `m${seq}`, channelId: 'c', parentId: null, guildId: 'g', seq, ts: F.T0 + seq * 10_000, editedTs: null, deleted: false,
    author: { id: F.U[/** @type {keyof typeof F.U} */ (by)], kind: 'human', personId: by, personaId: null }, textRaw: text, text,
    replyTo: null, mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  });
  /** @param {Turn[]} all */
  const view = (all) => ({ since: (/** @type {number} */ s) => all.filter((t) => t.seq > s), get: (/** @type {string} */ id) => all.find((t) => t.id === id) ?? null, version: all.length });
  const q = turn('lea', "c'est qui le meilleur ?", 1);
  const a = turn('sam', 'alex', 2);
  const burst = { channelId: 'c', authorId: a.author.id, turns: [a], startTs: a.ts, endTs: a.ts };
  const A = analyze(burst, view([q, a]), people, () => 'HERE', buildScene(burst, view([q, a])));
  assert.deepEqual(A.humans, { alex: { w: 0.3, why: 'name' } }, 'an answer names him, it does not call him');
  const enumeration = turn('lea', 'y avait alex, sam et moi', 3);
  const b2 = { channelId: 'c', authorId: enumeration.author.id, turns: [enumeration], startTs: enumeration.ts, endTs: enumeration.ts };
  const A2 = analyze(b2, view([enumeration]), people, () => 'HERE', null);
  assert.deepEqual(Object.values(A2.humans).map((e) => e.w), [0.3, 0.3]);
});

test('measurement helpers: bursts, reply gold, responders, previous speaker, presence', () => {
  /** @param {string} by @param {number} seq @param {number} ts @param {Partial<Turn>} [o] @returns {Turn} */
  const t = (by, seq, ts, o = {}) => ({
    id: `x${seq}`, channelId: 'c', parentId: null, guildId: 'g', seq, ts, editedTs: null, deleted: false,
    author: { id: `u-${by}`, kind: 'human', personId: by, personaId: null }, textRaw: 'bla', text: 'bla', replyTo: null,
    mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null, ...o,
  });
  const turns = [t('lea', 1, 0), t('lea', 2, 10_000), t('alex', 3, 90_000), t('sam', 4, 100_000, { replyTo: { id: 'x2', authorId: 'u-lea', excerpt: '' } }),
    t('lea', 5, 200_000), t('camille', 6, 600_000)];
  const bursts = E.burstsOf(turns);
  assert.deepEqual(bursts.map((b) => b.map((x) => x.id)), [['x1', 'x2'], ['x3'], ['x4'], ['x5'], ['x6']]);
  const people = /** @type {any} */ ({ classify: () => ({ kind: 'unknown', personId: null }) });
  assert.equal(E.replyGold(turns[3], E.listView(turns), people), 'lea');
  assert.equal(E.replyGold(turns[0], E.listView(turns), people), null);
  assert.deepEqual([...E.responders(turns, bursts[0])].sort(), ['alex', 'sam'], 'the first two other speakers within H');
  assert.deepEqual([...E.responders(turns, bursts[3])], [], 'nobody within H (camille 400 s later)');
  assert.equal(E.previousSpeaker(turns, 5, turns[4].author), 'sam');
  assert.deepEqual([...E.presentBefore(turns, turns[5])].sort(), ['alex', 'lea', 'sam']);
});

test('addressing measurement on a synthetic corpus: G1, G2, G2p, baseline, gate', () => {
  const dir = makeDataDir();
  const items = { g1: 0, g2: 0 };
  const r = E.addressingEval({ dataDir: dir, split: 'dev', onItem: (ev) => { items[ev.gold]++; } });
  assert.equal(r.split, 'dev');
  assert.equal(r.conversations, 2);
  assert.equal(r.g1.items, items.g1);
  assert.equal(r.g2.items, items.g2);
  assert.equal(r.g1.items, 2, 'the two explicit replies to another person');
  // "alex tu viens ce soir ?" → alex answers: a vocative hit; "@Sam t'as le jeu ?" → sam answers: a mention hit
  assert.equal(r.g2.signals.name.n >= 1, true);
  assert.equal(r.g2.signals.mention.n, 1);
  assert.equal(r.g2.signals.mention.precision, 1);
  for (const g of [r.g1, r.g2, r.g2p]) {
    for (const c of [g.gate, g.any06, g.previousSpeaker, ...Object.values(g.signals)]) {
      if (c.precision !== null) assert.ok(c.precision >= 0 && c.precision <= 1);
      if (c.ci95) assert.ok(c.ci95[0] <= (c.precision ?? 0) && (c.precision ?? 1) <= c.ci95[1]);
    }
  }
  const text = E.formatAddressing(r);
  assert.match(text, /porte A8\.2/);
  for (const line of ['alex tu viens', 'je finis un truc', 'camille qui vient']) assert.ok(!text.includes(line), 'no message text in the report');
  void CH;
});

test('wilson interval and the signal list', () => {
  assert.deepEqual(E.wilson(0, 0), null);
  const [lo, hi] = /** @type {[number, number]} */ (E.wilson(5, 10));
  assert.ok(lo > 0.23 && lo < 0.24 && hi > 0.76 && hi < 0.77);
  assert.deepEqual([...E.SIGNALS], ['mention', 'reply', 'botAlias', 'name', 'bareName', 'reference', 'continuity', 'followUp']);
  assert.deepEqual({ ...E.ADDRESSING_GATE_A95 }, { gold: 'g2p', inferredMinW: 0.6, margin: 0.05 });
  assert.deepEqual({ ...E.ADDRESSING_GATE }, { minW: 0.7, precision: 0.75 });
});

test('A9.5 addressing gate: inferred signals on G2p ≥ previous speaker + 5 points; explicit signals and A8.2 reported', () => {
  const p = (/** @type {number|null} */ precision, n = 100) => ({ n, precision, ci95: null });
  /** @param {number|null} inferred @param {number|null} baseline */
  const summary = (inferred, baseline) => /** @type {any} */ ({
    gate: { ...p(0.4, 15), minW: 0.7, coverage: 0.01 },
    inferred: { ...p(inferred), minW: 0.6, coverage: 0.2 },
    explicit: p(0.68),
    previousSpeaker: { ...p(baseline), coverage: 0.9 },
    signals: { mention: p(0.66), reply: p(0.68) },
    botAliasHits: 0,
  });
  const r = (/** @type {number|null} */ inferred, /** @type {number|null} */ baseline) => E.addressingGateA95({ g1: summary(0.5, 0.5), g2: summary(0.5, 0.5), g2p: summary(inferred, baseline) });
  assert.equal(r(0.69, 0.63).ok, true);
  assert.equal(r(0.67, 0.63).ok, false);
  assert.equal(r(0.69, 0.63).threshold, 0.68);
  assert.equal(r(null, 0.63).ok, null);
  const a = r(0.69, 0.63);
  assert.equal(a.gold, 'g2p');
  assert.equal(a.explicit.mention.precision, 0.66);
  assert.deepEqual(a.a82, { gold: 'g1', precision: 0.4, n: 15, ok: false });
});
