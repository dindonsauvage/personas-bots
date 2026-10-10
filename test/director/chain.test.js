'use strict';
/**
 * Bot-chain bounds (SPEC §8.4, C6): property tests.
 * - 10⁴ decide() ticks over random channels where every bot is eager to answer: no chain of bot bursts ever exceeds
 *   maxChain, no claim is planned once 6 bot messages followed the last human one, and with the default ρ = 0.6,
 *   γ = 0.5 the share of bot bursts that get an answer stays under c_k = ρ·γ^(k−1).
 * - The same bound end to end on the Director (VirtualClock, fake transport).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { decide, loadModel } = require('../../src/core/turnTaking');
const { ChannelTranscript } = require('../../src/core/transcript');
const { People } = require('../../src/core/people');
const { makeRng } = require('../../src/core/rng');
const { GlobalConfigSchema, PersonaConfigSchema } = require('../../src/data/schemas');
const realistic = require('../../src/modes/realistic');
const { makeWorld, makeStats, makeModel, makePeopleFile, stubComposer, U, PERSONAS, GUILD, CH, T0, MIN } = require('./helpers');

/** @typedef {import('../../src/types').Turn} Turn */

const BOT_IDS = /** @type {Record<string, string>} */ ({ exemple: U.botExemple, autre: U.botAutre, tiers: U.botTiers });
const HUMANS = /** @type {const} */ (['camille', 'alex', 'sam', 'lea']);

/**
 * Runs `ticks` decide() calls over random episodes. Each episode: a human burst, then every claim posts (1–4 parts),
 * all posts of a tick form the next bot burst, until no claim is planned.
 * @param {{ ticks: number, seed: string, rho?: number, gamma?: number }} o
 */
function simulate({ ticks, seed, rho, gamma }) {
  const global = GlobalConfigSchema.parse({ version: 2, turnTaking: { botChain: { ...(rho !== undefined ? { rho } : {}), ...(gamma !== undefined ? { gamma } : {}) } } });
  const tt = global.turnTaking;
  const personaCfgs = Object.entries(PERSONAS).map(([id, [personId, botUserId]]) => PersonaConfigSchema.parse({
    version: 2, id, enabled: true, personId, discord: { botUserId },
  }));
  const people = People.load(makePeopleFile(), personaCfgs);
  const rng = makeRng(seed);
  // eager bots: high base rate, very high when addressed
  const model = loadModel(makeModel({ addr: 6 }, 1.5));
  const personas = personaCfgs.map((c) => ({
    id: c.id, personId: c.personId, stats: makeStats(/** @type {string} */ (c.personId), (s) => { s.overlapRate = 0.6; }), lexicon: null,
    scales: c.scales,
  }));
  const tr = new ChannelTranscript({ channelId: CH });
  let now = T0;
  let n = 0;
  let idSeq = 0;
  /**
   * @param {{ kind: 'human', who: typeof HUMANS[number] } | { kind: 'persona', personaId: string }} a
   * @param {string[]} mentions
   */
  const post = (a, mentions) => {
    now += 1500 + Math.floor(rng.u() * 20_000);
    const id = String(500000000000000000n + BigInt(++idSeq));
    const author = a.kind === 'human'
      ? { id: U[a.who], kind: /** @type {const} */ ('human'), personId: a.who, personaId: null }
      : { id: BOT_IDS[a.personaId], kind: /** @type {const} */ ('persona'), personId: PERSONAS[/** @type {keyof typeof PERSONAS} */ (a.personaId)][0], personaId: a.personaId };
    /** @type {Turn} */
    const t = {
      id, channelId: CH, parentId: null, guildId: GUILD, seq: 0, ts: now, editedTs: null, deleted: false, author,
      textRaw: 'bon alors on en dit quoi', text: 'bon alors on en dit quoi', replyTo: null,
      mentions: { userIds: mentions, roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
    };
    return tr.upsert(t).turn;
  };
  const stats = { episodes: 0, maxChain: 0, capHits: 0, plannedAfterSix: 0, byK: /** @type {Record<number, { ticks: number, answered: number }>} */ ({}) };

  while (n < ticks) {
    stats.episodes++;
    let k = 0;
    let botMsgs = 0;
    const who = HUMANS[Math.floor(rng.u() * HUMANS.length)];
    const target = Object.keys(BOT_IDS)[Math.floor(rng.u() * 3)];
    /** @type {Turn[]} */
    let burst = [post({ kind: 'human', who }, rng.u() < 0.5 ? [BOT_IDS[target]] : [])];
    const lastHumanTs = now;
    for (;;) {
      const botBurst = burst[burst.length - 1].author.kind === 'persona';
      if (botBurst) k++;
      const d = decide({
        now: now + 2000,
        burst: { channelId: CH, authorId: burst[burst.length - 1].author.id, turns: burst, startTs: burst[0].ts, endTs: burst[burst.length - 1].ts },
        transcript: tr,
        people,
        personas,
        model,
        rng: rng.fork('tick', n),
        cfg: tt,
        timing: global.timing,
        channel: {
          muted: false, distressUntil: null, k, botMsgsSinceHuman: botMsgs, lastHumanTs, initiativeActive: rng.u() < 0.5,
          botShare: 0, humansPresent: true, pingPong: false,
        },
        gate: () => null,
        budgetLevel: 0,
        breakerOpen: false,
        presence: { twinState: () => 'AWAY', engaged: () => true, status: () => 'online', spokeInOtherChannelWithin: () => false },
        activity: { lastPostAnywhere: () => null, lastPostInChannel: () => null, countInChannel: () => 0 },
        mode: () => realistic,
      });
      n++;
      if (botBurst) {
        const b = (stats.byK[k] ??= { ticks: 0, answered: 0 });
        b.ticks++;
        if (d.claims.length) b.answered++;
        if (d.trace.reason === 'chain-cap') stats.capHits++;
      }
      if (d.claims.length && botMsgs >= tt.botChain.maxBotMsgsWithoutHuman) stats.plannedAfterSix++;
      if (!d.claims.length || n >= ticks) break;
      // every claim posts its parts (crossed messages included); they form the next bot burst
      burst = [];
      for (const c of d.claims) {
        for (let p = 0; p < c.plan.parts; p++) {
          const others = Object.keys(BOT_IDS).filter((x) => x !== c.personaId);
          burst.push(post({ kind: 'persona', personaId: c.personaId }, rng.u() < 0.7 ? [BOT_IDS[others[Math.floor(rng.u() * 2)]]] : []));
          botMsgs++;
        }
      }
      stats.maxChain = Math.max(stats.maxChain, k + 1);
    }
  }
  return { stats, maxChain: tt.botChain.maxChain, rho: tt.botChain.rho, gamma: tt.botChain.gamma, ticks: n };
}

test('chain property: 10⁴ ticks with ρ = γ = 1 (no probabilistic bound): no chain longer than maxChain', (t) => {
  const r = simulate({ ticks: 10_000, seed: 'chain-hard', rho: 1, gamma: 1 });
  t.diagnostic(`épisodes ${r.stats.episodes}, butées ${r.stats.capHits}, chaîne max ${r.stats.maxChain}`);
  assert.equal(r.ticks, 10_000);
  assert.ok(r.stats.maxChain <= r.maxChain, `chaîne de ${r.stats.maxChain} > ${r.maxChain}`);
  assert.equal(r.stats.plannedAfterSix, 0, 'nothing planned after 6 bot messages without a human');
  // the hard caps were really exercised
  assert.ok(r.stats.capHits > 100, `seulement ${r.stats.capHits} butées`);
  assert.equal(r.stats.maxChain, r.maxChain);
});

test('chain property: 10⁴ ticks with the default ρ = 0.6, γ = 0.5: answer rate per bot burst ≤ c_k, chains ≤ maxChain', (t) => {
  const r = simulate({ ticks: 10_000, seed: 'chain-default' });
  t.diagnostic(`épisodes ${r.stats.episodes}, chaîne max ${r.stats.maxChain}, par k ${JSON.stringify(r.stats.byK)}`);
  assert.ok(r.stats.maxChain <= r.maxChain);
  assert.equal(r.stats.plannedAfterSix, 0);
  for (const [kStr, b] of Object.entries(r.stats.byK)) {
    const k = Number(kStr);
    if (k >= r.maxChain || b.ticks < 50) continue;
    const cap = r.rho * Math.pow(r.gamma, k - 1);
    const rate = b.answered / b.ticks;
    const sigma = Math.sqrt(cap * (1 - cap) / b.ticks);
    assert.ok(rate <= cap + 3 * sigma, `k=${k} : ${rate.toFixed(3)} > c_k ${cap} (+3σ ${(3 * sigma).toFixed(3)}, n=${b.ticks})`);
  }
  // k = 1 is frequent enough to be measured
  assert.ok((r.stats.byK[1]?.ticks ?? 0) > 1000);
});

test('chain bound end to end on the Director: 40 episodes, never more than maxChain bot messages in a row', async () => {
  /** @type {Record<string, string>} */
  const next = { exemple: U.botAutre, autre: U.botTiers, tiers: U.botExemple };
  const composer = stubComposer({ partsFor: (claim) => [{ text: 'et toi tu en penses quoi', mentionIds: [next[claim.personaId]] }] });
  const w = makeWorld({ composer, seed: 'chain-e2e' });
  for (let i = 0; i < 40; i++) {
    const target = Object.values(BOT_IDS)[i % 3];
    await w.say('lea', 'allez on lance le débat', { mentions: [target] });
    await w.advance(25 * MIN);
  }
  // runs of consecutive bot messages between human messages
  const human = w.traces().filter((t) => t.data.author === 'lea').length;
  assert.equal(human, 40);
  /** @type {number[]} */
  const runs = [];
  let run = 0;
  for (const t of w.director.transcripts.get(CH).turns()) {
    if (t.author.kind === 'persona') run++;
    else {
      if (run) runs.push(run);
      run = 0;
    }
  }
  if (run) runs.push(run);
  assert.ok(runs.length > 0);
  assert.ok(Math.max(...runs) <= w.global.turnTaking.botChain.maxChain, `runs ${runs.join(',')}`);
  // eager bots do chain (the bound is reached by probability, not by a lack of activity)
  assert.ok(runs.some((x) => x >= 2), `runs ${runs.join(',')}`);
});
