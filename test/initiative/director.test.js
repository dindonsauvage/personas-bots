'use strict';
/**
 * WP17 scenarios: the initiative wired in the Director's 60 s loop, end to end on the real Director (VirtualClock,
 * seeded rng, in-memory store, stub LLM, fake transport). SYNTHETIC world of test/director/helpers.js (Camille, Alex,
 * Sam, Léa; personas "exemple", "autre", "tiers"; fake ids).
 *
 * The openers fire with P = 1 per minute (opener rate 200/h × 0.3 / 60 > 1) so that every gate, not the draw, decides.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, stubComposer, T0, S, MIN, CH, CH2, U, PERSONAS } = require('../director/helpers');
const { expiryOf, summarySourceId, Memory } = require('../../src/persona/memory');

const HOUR = 60 * MIN;

/**
 * @typedef {{ claimId: string, personaId: string, kind: string, ctxType: string, reason: string, anchorId: string|null,
 *   initiative: import('../../src/core/initiative').InitiativeExtras|null, at: number }} Seen
 */

/**
 * A world where every persona shows `online` and opens with P = 1 once the gates allow it.
 * @param {Parameters<typeof makeWorld>[0] & { seen?: Seen[], rate?: number, delayMs?: number }} [o]
 */
function initiativeWorld(o = {}) {
  /** @type {Seen[]} */
  const seen = o.seen ?? [];
  const composer = stubComposer({
    delayMs: o.delayMs,
    partsFor: (claim, ctx) => {
      seen.push({
        claimId: claim.id, personaId: claim.personaId, kind: claim.kind, ctxType: claim.plan.ctxType, reason: claim.plan.reasonText,
        anchorId: claim.anchorId, initiative: ctx.initiative ?? null, at: ctx.now,
      });
      return [{ text: 'qqn est chaud pour une partie' }];
    },
  });
  const rate = o.rate ?? 200;
  const { seen: _s, rate: _r, delayMs: _d, ...rest } = o;
  const w = makeWorld({
    composer,
    ...rest,
    allStats: (s) => {
      s.activity.onlineProb = Array(168).fill(1);
      s.initiative = { openerRatePerHour: Array(168).fill(rate), quietGapMinMedian: 45, pingRate: 0 };
      o.allStats?.(s);
    },
  });
  return { ...w, seen };
}

/** @param {ReturnType<typeof initiativeWorld>} w */
const initiativeClaims = (w) => w.claims().filter((c) => c.kind === 'initiative');

/**
 * A human posts in a channel the engine does not process (presence only: "a human posted on the server").
 * @param {ReturnType<typeof initiativeWorld>} w @param {keyof typeof U} [who]
 */
function humanElsewhere(w, who = 'lea') {
  w.director.onActivity({ channelId: '900000000000000999', userId: U[who], ts: w.clock.now() });
}

test('§16 in the Director: an opener only once the channel is quiet ≥ 45 min, with a human active; prompt = opener', async () => {
  const w = initiativeWorld();
  await w.director.start();
  await w.say('lea', 'bon je vais manger');
  await w.advance(44 * MIN);
  assert.equal(initiativeClaims(w).length, 0, 'nothing before 45 min of quiet');
  assert.equal(w.traces('initiative').length, 0);

  await w.advance(3 * MIN);
  const claims = initiativeClaims(w);
  assert.ok(claims.length >= 1, 'an opener once both gates hold');
  assert.ok(claims.length <= 2, 'at most one per channel');
  assert.equal(new Set(claims.map((c) => c.channelId)).size, claims.length);
  for (const c of claims) {
    assert.ok(c.createdAt >= T0 + 45 * MIN);
    assert.equal(c.anchorId, null);
    assert.equal(c.plan.ctxType, 'opener');
    assert.match(c.plan.reasonText, /^le salon est calme depuis \d+ min ; tu lances un truc si t'en as envie$/);
  }
  await w.until(() => w.seen.length >= claims.length, 2 * MIN);
  for (const s of w.seen) {
    assert.equal(s.kind, 'initiative');
    assert.ok(s.initiative, 'the composer gets the opener material');
    assert.equal(s.initiative?.pingUserId, null, 'pingRate 0: no ping');
  }
  await w.until(() => w.sent.length >= claims.length, 2 * MIN);
  assert.ok(w.sent.every((m) => m.m.mentionUserIds.length === 0 && !m.m.replyTo), 'an opener replies to nobody and pings nobody');
  const tr = w.traces('initiative');
  assert.equal(tr.length, claims.length);
  assert.ok(tr.every((t) => /^initiative (exemple|autre|tiers)$/.test(t.data.reason) && t.data.cands));
  for (const t of tr) {
    const c = Object.values(t.data.cands)[0];
    assert.equal(c.fired, true);
    assert.equal(c.h, 1);
  }
  await w.director.stop();
});

test('§16 no human on the server for > 120 min → no opener; a human posting anywhere (even elsewhere) re-opens it', async () => {
  const w = initiativeWorld({ config: { initiative: { quietMin: 130 } } });
  await w.director.start();
  await w.say('lea', 'à plus');
  await w.advance(200 * MIN);
  assert.equal(initiativeClaims(w).length, 0, 'quiet ≥ 130 min only once the last human is > 120 min old');
  humanElsewhere(w);
  await w.advance(2 * MIN);
  assert.ok(initiativeClaims(w).length >= 1, 'a human active elsewhere on the server is enough');
  await w.director.stop();
});

test('§16 / §17: never in a muted (kill phrase) or distressed channel; persona mutes hold too', async () => {
  const w = initiativeWorld({
    config: { safety: { killMuteMin: 120, distressSilenceMin: 120 } },
    stub: { moderationRules: [{ pattern: /envie de mourir/i, category: 'selfharm', score: 0.95 }] },
  });
  await w.director.start();
  await w.say('alex', 'bots chut');
  await w.say('sam', "j'ai envie de mourir", { channelId: CH2 });
  for (const step of [30, 30, 30, 28]) {
    await w.advance(step * MIN);
    humanElsewhere(w);
  }
  assert.ok(w.store.mutes.until(`distress|channel:${CH2}`, w.clock.now()) !== null, 'CH2 distressed');
  assert.ok(w.store.mutes.isMuted({ channelId: CH }, w.clock.now()) !== null, 'CH muted by the kill phrase');
  assert.equal(initiativeClaims(w).length, 0, 'nothing while both channels are silenced (118 min, quiet since 0)');
  await w.advance(10 * MIN);
  const after = initiativeClaims(w);
  assert.ok(after.length >= 1, 'openers come back when the silences end');
  assert.ok(after.every((c) => c.createdAt >= T0 + 120 * MIN));

  // one persona muted in one channel (its message deleted by a human): the others may still open there
  const v = initiativeWorld({ config: { initiative: { personaPerDay: 1 } } });
  await v.director.start();
  v.director.mutePersona('autre', CH, v.clock.now(), 'test');
  v.director.mutePersona('autre', CH2, v.clock.now(), 'test');
  humanElsewhere(v);
  await v.advance(47 * MIN);
  const opened = initiativeClaims(v);
  assert.ok(opened.length >= 1);
  assert.ok(opened.every((c) => c.personaId !== 'autre'), 'a muted persona never opens');
  await w.director.stop();
  await v.director.stop();
});

test('§16 typing: no opener while a human typed in the channel ≤ 2 min ago', async () => {
  const w = initiativeWorld();
  await w.director.start();
  humanElsewhere(w);
  await w.advance(44 * MIN);
  await w.director.onEvent({ type: 'typing', channelId: CH, userId: U.lea, ts: w.clock.now() });
  await w.advance(2 * MIN);
  const early = initiativeClaims(w);
  assert.ok(early.some((c) => c.channelId === CH2), 'the other channel opens at 45 min');
  assert.ok(early.every((c) => c.channelId !== CH), 'not the channel where a human is typing');
  await w.advance(2 * MIN);
  assert.ok(initiativeClaims(w).some((c) => c.channelId === CH && c.createdAt > T0 + 46 * MIN), 'once the typing is 2 min old');
  await w.director.stop();
});

test('§16 caps over 26 h: ≤ 2 per persona and ≤ 6 on the server per rolling 24 h, ≥ 180 min between openers of a channel', async () => {
  const w = initiativeWorld();
  await w.director.start();
  for (let h = 0; h < 26; h++) {
    humanElsewhere(w);
    await w.advance(HOUR);
  }
  const sent = initiativeClaims(w).filter((c) => c.sentIds.length > 0).sort((a, b) => a.createdAt - b.createdAt);
  assert.equal(initiativeClaims(w).filter((c) => c.createdAt < T0 + 24 * HOUR).length, 6, 'the server cap binds (P = 1)');
  for (const c of sent) {
    const win = sent.filter((x) => x.createdAt > c.createdAt - 24 * HOUR && x.createdAt <= c.createdAt);
    assert.ok(win.length <= 6, 'server ≤ 6 per 24 h');
    assert.ok(win.filter((x) => x.personaId === c.personaId).length <= 2, 'persona ≤ 2 per 24 h');
  }
  for (const ch of [CH, CH2]) {
    const ts = sent.filter((c) => c.channelId === ch).map((c) => c.createdAt);
    for (let i = 1; i < ts.length; i++) assert.ok(ts[i] - ts[i - 1] >= 180 * MIN, 'channel cooldown 180 min');
  }
  assert.ok(sent.some((c) => c.createdAt >= T0 + 24 * HOUR), 'the rolling window frees the caps after 24 h');
  // hourly caps of §8.6 still reserved through submit
  assert.ok(w.store.counters.count('server', HOUR, w.clock.now()) <= w.global.turnTaking.caps.serverPerHour);
  await w.director.stop();
});

test('§16 restart: the daily caps and the channel cooldown survive (store counters); an unwatched channel waits from the start', async () => {
  const a = initiativeWorld();
  await a.director.start();
  humanElsewhere(a);
  await a.advance(50 * MIN);
  const first = initiativeClaims(a).filter((c) => c.sentIds.length > 0);
  assert.equal(first.length, 2, 'one opener per channel before the restart');
  await a.director.stop();

  const b = initiativeWorld({ store: a.store, start: a.clock.now() + 10 * MIN, idBase: 1 });
  await b.director.start();
  for (let i = 0; i < 6; i++) {
    humanElsewhere(b);
    await b.advance(30 * MIN);
  }
  const after = initiativeClaims(b).filter((c) => !first.some((f) => f.id === c.id));
  assert.equal(after.filter((c) => c.createdAt < first[0].createdAt + 180 * MIN).length, 0, 'cooldown kept across the restart');
  assert.ok(after.length >= 1, 'then the channels open again');
  assert.ok(after.every((c) => !first.some((f) => f.personaId === c.personaId && f.channelId === c.channelId) || c.createdAt >= first[0].createdAt + 180 * MIN));
  await b.director.stop();
});

test('§16 opener material: a plan due today (never the twin’s), then a seed in its window; a ping only to an active human', async () => {
  const w = initiativeWorld({
    personaCfg: { initiative: { seeds: [{ between: ['20:00', '23:30'], seed: 'propose une partie' }] } },
    allStats: (s) => {
      s.initiative.pingRate = 1;
    },
  });
  w.store.facts.insert({
    subject: 'sam', origin: 'chat', category: 'plans', text: 'joue au tournoi', sourceIds: [], conf: 1, createdAt: T0,
    expiresAt: /** @type {number} */ (expiryOf('plans', '2026-10-05', T0, 60)),
  });
  await w.director.start();
  await w.say('lea', 'je repasse plus tard');
  await w.advance(47 * MIN);
  await w.until(() => w.seen.length >= 2, 2 * MIN);
  assert.ok(w.seen.length >= 2);
  for (const s of w.seen) {
    assert.ok(s.initiative);
    if (!s.initiative) continue;
    assert.equal(s.initiative.pingUserId, U.lea, 'the only human active in the last 24 h (Léa has no persona: nobody’s twin)');
    assert.equal(s.initiative.pingRate, 1);
    if (s.personaId === 'tiers') {
      assert.equal(s.initiative.hook, 'seed', 'Sam’s plan is never his own bot’s hook');
      assert.equal(s.initiative.cue, ' Piste si ça te dit : propose une partie. Tu peux interpeller @Léa.');
    } else {
      assert.equal(s.initiative.hook, 'plan');
      assert.equal(s.initiative.cue, ' Piste si ça te dit : Sam joue au tournoi (c’est prévu pour aujourd’hui ; aucun engagement de ta part). Tu peux interpeller @Léa.');
    }
  }
  const traces = JSON.stringify(w.traces('initiative').map((t) => t.data));
  assert.ok(!traces.includes('tournoi') && !traces.includes('partie'), 'traces carry no hint text');
  assert.match(traces, /initiative (autre|exemple) plan ping/);

  // tiers' twin is Sam: his plan is never tiers' hook, the seed is
  const v = initiativeWorld({
    personaCfg: { initiative: { seeds: [{ between: ['20:00', '23:30'], seed: 'propose une partie' }] } },
    stats: { autre: (s) => { s.initiative.openerRatePerHour = Array(168).fill(0); }, exemple: (s) => { s.initiative.openerRatePerHour = Array(168).fill(0); } },
  });
  v.store.facts.insert({
    subject: 'sam', origin: 'chat', category: 'plans', text: 'joue au tournoi', sourceIds: [], conf: 1, createdAt: T0,
    expiresAt: /** @type {number} */ (expiryOf('plans', '2026-10-05', T0, 60)),
  });
  await v.director.start();
  humanElsewhere(v);
  await v.advance(47 * MIN);
  await v.until(() => v.seen.length >= 1, 2 * MIN);
  assert.ok(v.seen.length >= 1);
  for (const s of v.seen) assert.deepEqual([s.personaId, s.initiative?.hook, s.initiative?.cue], ['tiers', 'seed', ' Piste si ça te dit : propose une partie.']);
  await w.director.stop();
  await v.director.stop();
});

test('§16 offline personas never open; the initiative switch (global, persona) turns it off', async () => {
  const off = initiativeWorld({ allStats: (s) => { s.activity.onlineProb = Array(168).fill(0); } });
  await off.director.start();
  humanElsewhere(off);
  await off.advance(60 * MIN);
  assert.equal(initiativeClaims(off).length, 0, 'status idle/invisible: no opener');

  const global = initiativeWorld({ config: { initiative: { enabled: false } } });
  await global.director.start();
  humanElsewhere(global);
  await global.advance(60 * MIN);
  assert.equal(initiativeClaims(global).length, 0);

  const persona = initiativeWorld({ personaCfg: { initiative: { enabled: false } } });
  await persona.director.start();
  humanElsewhere(persona);
  await persona.advance(60 * MIN);
  assert.equal(initiativeClaims(persona).length, 0);
  for (const w of [off, global, persona]) await w.director.stop();
});

test('§16 an opener starts a new episode: a channel left at the C6 cap without a human still hears it, then counts again', async () => {
  const w = initiativeWorld({ config: { initiative: { personaPerDay: 1, serverPerDay: 1 } } });
  await w.director.start();
  humanElsewhere(w);
  for (let i = 0; i < 6; i++) {
    const persona = i % 2 ? 'autre' : 'tiers';
    await w.director.onEvent({
      type: 'message',
      turn: {
        id: w.nextId(), channelId: CH, parentId: null, guildId: '900000000000000001', seq: 0, ts: w.clock.now(), editedTs: null,
        deleted: false, author: { id: persona === 'autre' ? U.botAutre : U.botTiers, kind: 'persona', personId: persona === 'autre' ? 'alex' : 'sam', personaId: persona },
        textRaw: 'bla', text: 'bla', replyTo: null, mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [],
        isCommand: false, nonce: null,
      },
    });
    await w.advance(5 * S);
  }
  assert.equal(w.director.ch(CH).botMsgs, 6, 'the channel sits at maxBotMsgsWithoutHuman');
  w.director.mutePersona('autre', CH2, w.clock.now(), 'test');
  w.director.mutePersona('exemple', CH2, w.clock.now(), 'test');
  w.director.mutePersona('tiers', CH2, w.clock.now(), 'test');
  await w.advance(47 * MIN);
  const [opener] = initiativeClaims(w);
  assert.ok(opener, 'planned in the capped channel');
  await w.until(() => w.claims().some((c) => c.id === opener.id && c.state === 'sent'), 2 * MIN);
  const c = w.claims().find((x) => x.id === opener.id);
  assert.equal(c?.state, 'sent', 'S0 rule 0b does not hold an opener to the previous episode');
  await w.advance(5 * S);
  assert.equal(w.director.ch(CH).botMsgs, 1, 'the episode counts from the opener');
  await w.director.stop();
});

test('§16 replies to an opener follow turn-taking: it is ticked as a bot burst, the human-idle stop lifted (§8.4)', async () => {
  // no human posted in the channel for 45+ min: without initiativeActive, a bot burst would stop at "human-idle"
  const w = initiativeWorld({ config: { initiative: { personaPerDay: 1, serverPerDay: 1 } } });
  await w.director.start();
  humanElsewhere(w);
  await w.advance(47 * MIN);
  const [opener] = initiativeClaims(w);
  assert.ok(opener);
  await w.until(() => w.sent.length >= 1, 2 * MIN);
  await w.advance(30 * S);
  const tick = w.traces('tick').find((t) => t.data.burst.includes(w.sent[0].id));
  assert.ok(tick, 'the opener is ticked like any bot burst');
  assert.notEqual(tick.data.reason, 'human-idle', 'initiativeActive lifts the human-idle stop (§8.4)');
  await w.director.stop();
});

/**
 * Review (WP17): the single opener of a world (server cap 1), once it is composing (the stub composer takes 20 s).
 * @param {ReturnType<typeof initiativeWorld>} w
 */
async function composingOpener(w) {
  await w.director.start();
  humanElsewhere(w);
  await w.until(() => initiativeClaims(w).some((c) => c.state === 'composing'), 50 * MIN);
  const [opener] = initiativeClaims(w);
  assert.ok(opener && opener.state === 'composing');
  return opener;
}

test('review §16: an opener is dropped before its first part once someone else spoke in the channel (not quiet any more)', async () => {
  const w = initiativeWorld({ delayMs: 20 * S, config: { initiative: { personaPerDay: 1, serverPerDay: 1 } } });
  const opener = await composingOpener(w);
  await w.advance(5 * S);
  await w.say('lea', 'je suis rentrée', { channelId: opener.channelId });
  await w.until(() => w.claims().some((c) => c.id === opener.id && (c.state === 'cancelled' || c.state === 'sent')), 2 * MIN);
  const c = w.claims().find((x) => x.id === opener.id);
  assert.equal(c?.state, 'cancelled', 'composed for a quiet channel: never posted after a human spoke');
  assert.equal(c?.reason, 'not-quiet');
  assert.equal(c?.sentIds.length, 0);
  assert.ok(!w.claims().some((x) => x.kind === 'initiative' && x.sentIds.length > 0), 'nothing of the opener was sent');
  await w.director.stop();
});

test('review §16: a turn addressing the opener’s persona, decided while it was busy, gets it a fresh tick (no regenerated opener)', async () => {
  const w = initiativeWorld({ delayMs: 20 * S, config: { initiative: { personaPerDay: 1, serverPerDay: 1 } } });
  const opener = await composingOpener(w);
  const bot = PERSONAS[/** @type {keyof typeof PERSONAS} */ (opener.personaId)][1];
  await w.advance(2 * S);
  const ping = await w.say('lea', 'tu fais quoi ce soir', { channelId: opener.channelId, mentions: [bot] });
  // its settle tick runs while the persona is still busy composing the opener
  await w.until(() => w.traces('tick').some((t) => t.data.burst.includes(ping.id)), 15 * S);
  await w.until(() => w.claims().some((c) => c.kind === 'reply' && c.personaId === opener.personaId && c.anchorId === ping.id), 2 * MIN);
  const c = w.claims().find((x) => x.id === opener.id);
  assert.equal(c?.state, 'cancelled');
  assert.equal(c?.reason, 'readdressed');
  assert.equal(c?.sentIds.length, 0, 'the opener is not re-anchored and sent as if the channel were still quiet');
  assert.ok(w.claims().some((x) => x.kind === 'reply' && x.personaId === opener.personaId && x.anchorId === ping.id),
    'the persona answers the turn that addressed it');
  await w.director.stop();
});

test('review §16 privacy: the hint reads facts through the memory block’s own read-time gate (stale source, privacy gate)', async () => {
  const dueToday = /** @type {number} */ (expiryOf('plans', '2026-10-05', T0, 60));
  // with a Memory: a plan derived from a summary gone stale (A7.9) is never a hook; a clean one is
  const w = initiativeWorld({ config: { initiative: { personaPerDay: 1, serverPerDay: 1 } } });
  w.store.summaries.add({ channelId: CH2, uptoSeq: 5, ts: T0 - MIN, data: { resume: 'synthétique' } });
  w.store.summaries.markStale(CH2, null);
  w.store.facts.insert({
    subject: 'lea', origin: 'chat', category: 'plans', text: 'joue au tournoi', sourceIds: [summarySourceId(CH2, 5)], conf: 1,
    createdAt: T0, expiresAt: dueToday,
  });
  w.store.facts.insert({
    subject: 'lea', origin: 'chat', category: 'plans', text: 'va au cinéma', sourceIds: ['900000000000000555'], conf: 0.6,
    createdAt: T0, expiresAt: dueToday,
  });
  // only its read-time gate is used here (no summary call)
  const mem = new Memory({ store: w.store, llm: /** @type {any} */ (null), people: w.people, clock: w.clock, cfg: w.global });
  w.director.memory = { _usable: mem._usable.bind(mem), _staleCache: mem._staleCache.bind(mem) };
  await w.director.start();
  humanElsewhere(w);
  await w.advance(46 * MIN);
  await w.until(() => w.seen.length >= 1, 2 * MIN);
  assert.equal(w.seen.length, 1);
  assert.equal(w.seen[0].initiative?.hook, 'plan');
  assert.match(w.seen[0].initiative?.cue ?? '', /Léa va au cinéma/);
  assert.ok(!(w.seen[0].initiative?.cue ?? '').includes('tournoi'), 'the stale-sourced plan never reaches the prompt');
  await w.director.stop();

  // without a Memory: the privacy gate alone (a phone number in a fact never reaches the prompt)
  const v = initiativeWorld({ config: { initiative: { personaPerDay: 1, serverPerDay: 1 } } });
  v.store.facts.insert({
    subject: 'lea', origin: 'chat', category: 'plans', text: 'attend un appel au 06 12 34 56 78', sourceIds: [], conf: 1,
    createdAt: T0, expiresAt: dueToday,
  });
  await v.director.start();
  humanElsewhere(v);
  await v.advance(46 * MIN);
  await v.until(() => v.seen.length >= 1, 2 * MIN);
  assert.equal(v.seen.length, 1);
  assert.notEqual(v.seen[0].initiative?.hook, 'plan');
  assert.ok(!(v.seen[0].initiative?.cue ?? '').includes('06 12'));
  await v.director.stop();
});
