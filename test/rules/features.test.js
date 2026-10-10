'use strict';
/** Turn-taking features (SPEC §8.1): definitions, live vs offline subject, determinism. Synthetic data only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { FEATURE_NAMES, FEATURE_PARAMS, compute, featureRecord, hourOfWeek } = require('../../src/core/features');
const { analyze } = require('../../src/core/addressing');
const { buildScene } = require('../../src/core/scene');
const { makeRng } = require('../../src/core/rng');
const { makePersonStats } = require('../fixtures/synthetic');
const { FakePeople, makePeopleFile, makePersonas, scenario, twins, CHANNEL, T0, S, MIN } = require('./helpers');

/** @typedef {import('../../src/types').TwinState} TwinState */
/** @typedef {import('../../src/types').ActivityView} ActivityView */
/** @typedef {import('../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../src/types').Lexicon} Lexicon */
/** @typedef {import('../../src/core/features').FeatureInput} FeatureInput */
/** @typedef {Parameters<typeof scenario>[0]} Lines */

/**
 * ActivityView over a list of posts, answering as of `asOf`.
 * @param {{ key: string, ch?: string, ts: number }[]} posts
 * @param {number} [asOf]
 * @returns {ActivityView}
 */
function activityOf(posts, asOf = Infinity) {
  const seen = posts.filter((p) => p.ts <= asOf);
  /** @param {{ ts: number }[]} ps */
  const last = (ps) => (ps.length ? Math.max(...ps.map((p) => p.ts)) : null);
  return {
    lastPostAnywhere: (id) => last(seen.filter((p) => p.key === id)),
    lastPostInChannel: (id, ch) => last(seen.filter((p) => p.key === id && (p.ch ?? CHANNEL) === ch)),
    countInChannel: (id, ch, since) => seen.filter((p) => p.key === id && (p.ch ?? CHANNEL) === ch && p.ts >= since).length,
  };
}

/**
 * @param {{ history?: Lines, burst: Lines, twin?: TwinState, posts?: { key: string, ch?: string, ts: number }[],
 *   stats?: PersonStats|null, lexicon?: Lexicon|null, now?: number, rawActivity?: ActivityView }} o
 */
function setup(o) {
  const sc = scenario(o.history ?? [], o.burst);
  const scene = buildScene(sc.burst, sc.transcript);
  const addressing = analyze(sc.burst, sc.transcript, new FakePeople(makePeopleFile(), makePersonas()), twins(o.twin), scene);
  const now = o.now ?? T0 + 5 * S;
  /** @type {FeatureInput} */
  const base = {
    burst: sc.burst, transcript: sc.transcript, addressing, scene, now,
    activity: o.rawActivity ?? activityOf(o.posts ?? [], now),
    personStats: o.stats ?? null, lexicon: o.lexicon ?? null,
  };
  /** @param {{ personId?: string|null, personaId?: string|null }} who */
  const x = (who) => featureRecord(compute({ ...base, ...who }));
  return { x, base, scene, addressing };
}

const ALEX = { personId: 'alex' };
const ALEX_BOT = { personId: 'alex', personaId: 'alexbot' };
const CAM_BOT = { personId: 'camille', personaId: 'cambot' };
const CAMILLE = { personId: 'camille' };

test('FEATURE_NAMES: the 18 features of §8.1 in table order', () => {
  assert.deepEqual([...FEATURE_NAMES], [
    'addr', 'addrOther', 'group', 'question', 'dyadIn', 'dyadOut', 'engaged', 'recentChan', 'selfLast', 'aff', 'topic',
    'heat', 'fatigue', 'hourw', 'laughOnly', 'mediaOnly', 'linkOnly', 'burstLen',
  ]);
  assert.ok(Object.isFrozen(FEATURE_NAMES));
  const v = compute(setup({ burst: [{ by: 'lea', text: 'salut' }] }).base);
  assert.ok(v instanceof Float64Array);
  assert.equal(v.length, 18);
});

test('addr / addrOther: live reads the bot, offline the human; bot and twin are one candidate', () => {
  const away = setup({ burst: [{ by: 'lea', text: "alex t'en penses quoi" }], twin: 'AWAY' });
  assert.deepEqual([away.x(ALEX_BOT).addr, away.x(ALEX_BOT).addrOther], [0.7, 0]);
  assert.deepEqual([away.x(CAM_BOT).addr, away.x(CAM_BOT).addrOther], [0, 1]);
  const here = setup({ burst: [{ by: 'lea', text: "alex t'en penses quoi" }], twin: 'HERE' });
  assert.deepEqual([here.x(ALEX).addr, here.x(ALEX).addrOther], [0.7, 0], 'offline (twinState HERE): humans[P]');
  assert.deepEqual([here.x(ALEX_BOT).addr, here.x(ALEX_BOT).addrOther], [0, 1], 'twin HERE: the human is addressed, not the bot');
  const ref = setup({ burst: [{ by: 'lea', text: "j'ai vu alex hier" }] });
  assert.deepEqual([ref.x(ALEX).addr, ref.x(CAMILLE).addrOther], [0.3, 0]);
});

test('scene features: group, question, laughOnly, mediaOnly, linkOnly, burstLen', () => {
  const g = setup({ burst: [{ by: 'lea', text: 'qqn chaud pour une game' }] }).x(CAMILLE);
  assert.deepEqual([g.group, g.question, g.laughOnly, g.burstLen], [1, 1, 0, Math.log1p(5)]);
  assert.equal(setup({ burst: [{ by: 'lea', text: 'mdrrr' }, { by: 'lea', text: '😂' }] }).x(CAMILLE).laughOnly, 1);
  const img = setup({ burst: [{ by: 'lea', text: '[image]', media: [{ kind: 'image', label: '[image]' }] }] }).x(CAMILLE);
  assert.deepEqual([img.mediaOnly, img.linkOnly, img.burstLen], [1, 0, 0]);
  const link = setup({ burst: [{ by: 'lea', text: '[lien]', media: [{ kind: 'link', label: '[lien]' }] }] }).x(CAMILLE);
  assert.deepEqual([link.mediaOnly, link.linkOnly], [0, 1]);
});

test('dyadIn / dyadOut: the last 4 runs of non-trivial turns within 5 min alternate between two speakers', () => {
  const history = /** @type {Lines} */ ([
    { by: 'lea', text: 'tu as vu le dernier épisode' },
    { by: 'alex', text: 'ouais il était vraiment fou' },
    { by: 'lea', text: "la fin m'a choqué grave" },
    { by: 'alex', text: 'mdr' },
    { by: 'alex', text: "moi aussi franchement je m'y attendais pas" },
  ]);
  const dyad = setup({ history, burst: [{ by: 'lea', text: 'et la scène du début alors' }] });
  assert.deepEqual([dyad.x(ALEX).dyadIn, dyad.x(ALEX).dyadOut], [1, 0]);
  assert.deepEqual([dyad.x(CAMILLE).dyadIn, dyad.x(CAMILLE).dyadOut], [0, 1]);
  assert.deepEqual([dyad.x(CAM_BOT).dyadIn, dyad.x(CAM_BOT).dyadOut], [0, 1]);
  assert.equal(dyad.x(ALEX_BOT).dyadIn, 0, "live, P is the bot: the human's dyad is not the bot's");

  const earlier = setup({ history: [{ by: 'noemie', text: 'bon je vous laisse discuter' }, ...history],
    burst: [{ by: 'lea', text: 'et la scène du début alors' }] });
  assert.deepEqual([earlier.x(ALEX).dyadIn, earlier.x(ALEX).dyadOut], [1, 0], 'only the last 4 runs count');
  const third = setup({ history: [...history.slice(0, 3), { by: 'noemie', text: 'vous parlez de quoi là' }, ...history.slice(3)],
    burst: [{ by: 'lea', text: 'et la scène du début alors' }] });
  assert.deepEqual([third.x(ALEX).dyadIn, third.x(ALEX).dyadOut], [0, 0], 'a third speaker in the last 4 runs');

  const old = setup({ history: history.map((l, i) => ({ ...l, ts: T0 - (10 - i) * MIN })), burst: [{ by: 'lea', text: 'et la scène du début alors' }] });
  assert.deepEqual([old.x(ALEX).dyadIn, old.x(ALEX).dyadOut], [0, 0], 'older than 5 min');

  const live = setup({
    history: [{ by: 'lea', text: 'tu joues à quoi en ce moment' }, { by: 'cambot', text: 'toujours au même jeu de cartes' },
      { by: 'lea', text: 'encore celui de la dernière fois' }, { by: 'cambot', text: "ouais j'arrive pas à décrocher" }],
    burst: [{ by: 'lea', text: "t'es accro c'est grave" }],
  });
  assert.equal(live.x(CAM_BOT).dyadIn, 1);
});

test('engaged / recentChan / fatigue from the ActivityView, as of now', () => {
  const now = T0 + 5 * S;
  const posts = [
    { key: 'alex', ts: now - 30 * MIN, ch: '900000000000000999' },
    { key: 'alex', ts: now - 300 * S },
    { key: 'alex', ts: now - 2 * MIN },
    { key: 'alex', ts: now - 9 * MIN },
    { key: 'alex', ts: now - 11 * MIN },
    { key: 'alexbot', ts: now - 50 * MIN },
  ];
  const s = setup({ burst: [{ by: 'lea', text: 'salut tout le monde' }], posts, now });
  const off = s.x(ALEX);
  assert.equal(off.engaged, 1);
  assert.equal(off.recentChan, Math.exp(-(2 * MIN) / 300_000), 'the last post in this channel');
  assert.equal(off.fatigue, 3 / FEATURE_PARAMS.fatigueRefDefault, '3 posts in 10 min, default p90');
  const live = s.x(ALEX_BOT);
  assert.deepEqual([live.engaged, live.recentChan, live.fatigue], [0, Math.exp(-(50 * MIN) / 300_000), 0], "live: the bot's own posts");

  const withRef = setup({ burst: [{ by: 'lea', text: 'salut' }], posts, now, stats: /** @type {any} */ ({ ...makePersonStats('alex'), fatigue: { p90Per10Min: 6 } }) });
  assert.equal(withRef.x(ALEX).fatigue, 0.5);

  const future = setup({
    burst: [{ by: 'lea', text: 'salut' }], now,
    rawActivity: { lastPostAnywhere: () => now + MIN, lastPostInChannel: () => now + MIN, countInChannel: () => 0 },
  });
  assert.deepEqual([future.x(ALEX).engaged, future.x(ALEX).recentChan], [0, 0], 'a later post is ignored');
  const stale = setup({ burst: [{ by: 'lea', text: 'salut' }], now, posts: [{ key: 'alex', ts: now - 25 * 3_600_000 }] });
  assert.deepEqual([stale.x(ALEX).engaged, stale.x(ALEX).recentChan], [0, 0], 'older than 24 h');
});

test('selfLast: P authored the turn just before the burst', () => {
  const human = setup({ history: [{ by: 'camille', text: 'bon' }, { by: 'alex', text: "je vais manger je reviens" }], burst: [{ by: 'lea', text: 'bon appétit' }] });
  assert.deepEqual([human.x(ALEX).selfLast, human.x(CAMILLE).selfLast, human.x(ALEX_BOT).selfLast], [1, 0, 0]);
  const bot = setup({ history: [{ by: 'alexbot', text: 'je vais manger' }], burst: [{ by: 'lea', text: 'bon appétit' }] });
  assert.deepEqual([bot.x(ALEX_BOT).selfLast, bot.x(ALEX).selfLast], [1, 0]);
});

test('aff: log of the affinity toward the burst author', () => {
  const stats = makePersonStats('alex');
  stats.affinity = { lea: Math.exp(0.5), camille: 0 };
  assert.equal(setup({ burst: [{ by: 'lea', text: 'salut' }], stats }).x(ALEX).aff, 0.5);
  assert.equal(setup({ burst: [{ by: 'camille', text: 'salut' }], stats }).x(ALEX).aff, 0, 'zero affinity → 0');
  assert.equal(setup({ burst: [{ by: 'noemie', text: 'salut' }], stats }).x(ALEX).aff, 0, 'unknown → 0');
  assert.equal(setup({ burst: [{ by: 'stranger', text: 'salut' }], stats }).x(ALEX).aff, 0, 'author without personId');
  assert.equal(setup({ burst: [{ by: 'lea', text: 'salut' }] }).x(ALEX).aff, 0, 'no stats');
});

test('aff (A7.5): the persona affinityOverrides multiply the data affinity; absent, invalid or 1 change nothing', () => {
  const stats = makePersonStats('alex');
  stats.affinity = { lea: Math.exp(0.5) };
  const { base } = setup({ burst: [{ by: 'lea', text: 'salut' }], stats });
  /** @param {Record<string, number>|null|undefined} affinityOverrides */
  const aff = (affinityOverrides) => featureRecord(compute({ ...base, ...ALEX_BOT, affinityOverrides })).aff;
  assert.equal(aff(undefined), 0.5);
  assert.equal(aff(null), 0.5);
  assert.ok(Math.abs(aff({ lea: Math.exp(1) }) - 1.5) < 1e-12);
  assert.ok(Math.abs(aff({ lea: 0.5 }) - (0.5 + Math.log(0.5))) < 1e-12);
  assert.equal(aff({ alex: 3 }), 0.5, 'an override for someone else');
  assert.equal(aff({ lea: 1 }), 0.5);
  assert.equal(aff({ lea: 0 }), 0.5, 'invalid → ignored');
  // an unknown data affinity counts as the mean (1): the override alone sets it
  const unknown = setup({ burst: [{ by: 'noemie', text: 'salut' }], stats }).base;
  assert.ok(Math.abs(featureRecord(compute({ ...unknown, ...ALEX_BOT, affinityOverrides: { noemie: 2 } })).aff - Math.log(2)) < 1e-12);
  // the author is never P himself
  const self = setup({ burst: [{ by: 'alex', text: 'salut' }], stats }).base;
  assert.equal(featureRecord(compute({ ...self, ...ALEX_BOT, affinityOverrides: { alex: 5 } })).aff, 0);
});

test("topic: P's distinctive terms in the burst, Σ max(z, 0) / √words, capped at 3", () => {
  /** @type {Lexicon} */
  const lexicon = { personId: 'alex', terms: [{ t: 'zinzin', z: 4 }, { t: 'grave', z: 2 }, { t: 'trop bien', z: 3 }, { t: 'nope', z: -2 }], tics: [] };
  const topic = (/** @type {string} */ text, /** @type {Lexicon|null} */ lex = lexicon) => setup({ burst: [{ by: 'lea', text }], lexicon: lex }).x(ALEX).topic;
  assert.equal(topic("c'est grave cool"), 2 / Math.sqrt(3));
  assert.equal(topic('ZINZIN de chez zinzin'), 4 / Math.sqrt(4), 'folded, each term once');
  assert.equal(topic("c'est zinzin trop bien"), 3, 'capped');
  assert.equal(topic('nope nope'), 0, 'negative z ignored');
  assert.equal(topic("c'est grave cool", null), 0, 'no lexicon');
});

test('heat: log1p of the turns of the last 5 min, burst included', () => {
  const now = T0 + 5 * S;
  const s = setup({
    now,
    history: [{ by: 'alex', text: 'vieux', ts: now - 6 * MIN }, { by: 'alex', text: 'un', ts: now - 4 * MIN },
      { by: 'camille', text: 'deux', ts: now - 3 * MIN }, { by: 'extbot', text: 'trois', ts: now - 2 * MIN }],
    burst: [{ by: 'lea', text: 'quatre', ts: now - 5 * S }],
  });
  assert.equal(s.x(ALEX).heat, Math.log1p(4));

  // a burst made of Léa's turns only: Alex's turn posted between them is still channel activity
  const mid = setup({ burst: [{ by: 'lea', text: 'un' }, { by: 'alex', text: 'entre' }, { by: 'lea', text: 'deux' }], now });
  const own = { ...mid.base, burst: { ...mid.base.burst, turns: [mid.base.burst.turns[0], mid.base.burst.turns[2]] } };
  assert.equal(featureRecord(compute({ ...own, ...CAMILLE })).heat, Math.log1p(3));
});

test("aff: in a burst that mixes authors, the burst's declared author", () => {
  const stats = makePersonStats('camille');
  stats.affinity = { lea: Math.exp(1), alex: Math.exp(0.5) };
  const s = setup({ burst: [{ by: 'lea', text: 'qqn chaud ?' }, { by: 'alex', text: 'moi' }], stats });
  assert.equal(s.x(CAMILLE).aff, 1, 'authorId = the first turn author by default');
  const byAlex = { ...s.base, burst: { ...s.base.burst, authorId: s.base.burst.turns[1].author.id } };
  assert.equal(featureRecord(compute({ ...byAlex, ...CAMILLE })).aff, 0.5);
});

test("hourw: log(activity[how] / mean), floored at -4, in Paris time", () => {
  assert.equal(hourOfWeek(T0), 21, 'Monday 21:00 in Paris (CEST)');
  assert.equal(hourOfWeek(Date.UTC(2026, 9, 26, 20, 0)), 21, 'Monday 21:00 in Paris (CET, after the DST change)');
  assert.equal(hourOfWeek(Date.UTC(2026, 9, 11, 22, 30)), 0, 'Sunday 22:30 UTC is Monday 00:30 in Paris');
  assert.equal(hourOfWeek(Date.UTC(2026, 9, 11, 21, 30)), 167, 'Sunday 23:30 in Paris');
  assert.equal(hourOfWeek(T0, 'UTC'), 19);

  const stats = makePersonStats('alex');
  const how = stats.activity.how;
  const mean = how.reduce((a, b) => a + b, 0) / how.length;
  const hourw = (/** @type {PersonStats|null} */ st) => setup({ burst: [{ by: 'lea', text: 'salut' }], stats: st, now: T0 }).x(ALEX).hourw;
  assert.equal(hourw(stats), Math.log(how[21] / mean));
  const dead = makePersonStats('alex');
  dead.activity.how = how.map((v, i) => (i === 21 ? 0 : v));
  assert.equal(hourw(dead), -4);
  assert.equal(hourw(null), 0);
});

test('deterministic: same inputs, same vector, whatever the call order, caches or clones', () => {
  const lines = /** @type {const} */ ({
    history: [{ by: 'lea', text: 'tu as vu le dernier épisode' }, { by: 'alex', text: 'ouais il était vraiment fou' }],
    burst: [{ by: 'lea', text: "alex t'en penses quoi de la fin ?" }],
  });
  const stats = makePersonStats('alex');
  const posts = [{ key: 'alex', ts: T0 - 3 * MIN }, { key: 'cambot', ts: T0 - 20 * MIN }];
  const make = () => setup({ history: [...lines.history], burst: [...lines.burst], twin: 'AWAY', stats, posts });

  const a = make();
  const first = [compute({ ...a.base, ...ALEX_BOT }), compute({ ...a.base, ...CAM_BOT })];
  const b = make();
  const second = [compute({ ...b.base, ...CAM_BOT }), compute({ ...b.base, ...ALEX_BOT })].reverse();
  assert.deepEqual(first, second);
  assert.deepEqual(compute({ ...a.base, ...ALEX_BOT }), first[0], 'cached second call');

  const random = Math.random;
  const dateNow = Date.now;
  Math.random = () => { throw new Error('Math.random'); };
  Date.now = () => { throw new Error('Date.now'); };
  try {
    assert.deepEqual(compute({ ...make().base, ...ALEX_BOT }), first[0], 'no randomness, no clock');
  } finally {
    Math.random = random;
    Date.now = dateNow;
  }
  assert.throws(() => compute({ ...a.base, now: NaN }), /now/);
});

test('every feature stays finite and in range on random synthetic bursts', () => {
  const rng = makeRng('features-fuzz');
  const words = ['mdr', 'alex', 'camille', 'JO', 'tu', 'viens', '?', 'qqn', 'ce soir', 'grave', '😂', 'le bot', 'vous', 'il', 'est', 'nul'];
  const who = /** @type {const} */ (['lea', 'alex', 'camille', 'cambot', 'alexbot', 'noemie']);
  /** @type {Lexicon} */
  const lexicon = { personId: 'alex', terms: [{ t: 'grave', z: 5 }, { t: 'mdr', z: 3 }], tics: [] };
  for (let i = 0; i < 150; i++) {
    const r = rng.fork(i);
    const line = () => ({ by: r.pick(who), text: Array.from({ length: 1 + Math.floor(r.u() * 6) }, () => r.pick(words)).join(' ') });
    const history = Array.from({ length: Math.floor(r.u() * 8) }, line);
    const posts = Array.from({ length: Math.floor(r.u() * 5) }, () => ({ key: r.pick(['alex', 'alexbot']), ts: T0 - Math.floor(r.u() * 3_600_000) }));
    const s = setup({ history, burst: [{ ...line(), by: 'lea' }], twin: r.pick(['HERE', 'ELSEWHERE', 'AWAY']), posts, stats: makePersonStats('alex'), lexicon });
    for (const subject of [ALEX, ALEX_BOT]) {
      const f = s.x(subject);
      for (const [k, v] of Object.entries(f)) assert.ok(Number.isFinite(v), `${i} ${k}=${v}`);
      for (const k of ['addrOther', 'group', 'question', 'dyadIn', 'dyadOut', 'engaged', 'selfLast', 'laughOnly', 'mediaOnly', 'linkOnly']) {
        assert.ok(f[k] === 0 || f[k] === 1, `${i} ${k}`);
      }
      assert.ok(f.addr >= 0 && f.addr <= 1 && f.recentChan >= 0 && f.recentChan <= 1 && f.topic >= 0 && f.topic <= 3 && f.hourw >= -4, `${i}`);
      assert.ok(!(f.dyadIn && f.dyadOut));
    }
  }
});
