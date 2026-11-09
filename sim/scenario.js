'use strict';
/**
 * Scenario mode of the simulator (SPEC §22.1 "scenario"): committed, synthetic event scripts (sim/scenarios/*.json)
 * run on the real Director (VirtualClock, seeded Rng, sim transport, in-memory store, stub LLM), with assertions on
 * what the engine did (sends, typing, reactions, claims, traces, mutes, counters, LLM calls, prompts).
 *
 * Scenario file:
 *   { "id", "title", "spec", "seed",
 *     "world": { "config": {GlobalConfig overrides}, "personas": ["exemple", …], "personaCfg": {…},
 *                "stats": { "*": { "dotted.path": value | { "q": [lo, hi] } }, "<personaId>": {…} },
 *                "model": { "weights": {feature: w}, "b": n } | null (fallback prior) | absent (addr-only model),
 *                "composer": { "kind": "stub", "parts": [...], "delayMs": n, "llm": bool, "mention": "next" } | { "kind": "real" },
 *                "llm": { "script": [StubReply…], "replies": [[…], …], "moderationRules": [{ "pattern", "flags", "category", "score" }],
 *                         "spentToday": n },
 *                "guildEmojis": { "<name>": "<id>" } (the guild's custom emotes; default none),
 *                "memory": { "config": {memory overrides}, "summaries": [{ "uptoSeq", "ago", "data" }],
 *                            "facts": [{ "subject", "text", "category", "origin", "ago" }],
 *                            "outputs": [{ "persona", "text", "ago" }] } (G15: a real Memory on the stub LLM, its store
 *                            seeded; "ago": a duration before the start) },
 *     "steps": [ step… ], "assert": [ assertion… ] }
 * Steps: say (a person of the fixtures, or "bot:<persona>": another process's persona bot — G15), advance, until, repeat,
 * delete, edit, embedUpdate, react, typing, capture, check, restart, property.
 * Assertions: { "path": "tick.m1.cands.exemple.h", "lte": 0.03 } (ops eq ne gt gte lt lte in includes excludes match
 * notMatch present absent), { "count": { "of": "sent", "where": { "personaId": "exemple" } }, "eq": 1 },
 * { "if": assertion, "then": [assertion…] }. A value "$path" reads a fact, "@alias" is the id of a message,
 * { "add": [a, b] } / { "mul": [a, b] } compute.
 * Facts: now, cfg, t.<alias>, id.<alias>, sent, typing, reactions, statuses, ticks, tick.<alias>, tickClaims.<alias>,
 * claims, claim.<captured>, activeClaim.<persona>, composer.calls, llm.calls.<kind>, llm.breakerOpen, llm.budgetLevel,
 * prompts, mutes.channel, mutes.distress, mutes.persona.<persona>, counters.<key>, q.<persona>.<cond>.p10|p50|p90,
 * captured.<name>, property.<name>.
 */
const fs = require('node:fs');
const path = require('node:path');
const { decide, loadModel } = require('../src/core/turnTaking');
const { ChannelTranscript } = require('../src/core/transcript');
const { People } = require('../src/core/people');
const { makeRng } = require('../src/core/rng');
const { sampleQ } = require('../src/core/timing');
const { assertAlternation } = require('../src/persona/promptBuilder');
const { samplePlan } = require('../src/persona/planner');
const { compose: realCompose } = require('../src/persona/composer');
const { distressScope } = require('../src/core/director');
const realistic = require('../src/modes/realistic');
const { createLogger } = require('../src/obs/log');
const { createEngine } = require('./engine');
const { Memory } = require('../src/persona/memory');
const { snowflakeAt } = require('./transport');
const F = require('./fixtures');

/** @typedef {import('../src/types').Turn} Turn */
/** @typedef {import('../src/types').ComposeFn} ComposeFn */
/** @typedef {import('../src/types').TurnMedia} TurnMedia */
/** @typedef {import('./engine').Engine} Engine */

const HOUR = 3_600_000;
const ALL_STATES = /** @type {const} */ (['planned', 'composing', 'typing', 'sending', 'sent', 'cancelled', 'failed']);

/**
 * "4s", "2m", "1h", "500ms" or a number of ms.
 * @param {string|number} v
 */
function duration(v) {
  if (typeof v === 'number') return v;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|min|h)$/.exec(String(v).trim());
  if (!m) throw new Error(`durée invalide : ${v}`);
  const n = Number(m[1]);
  return Math.round(n * ({ ms: 1, s: 1000, m: 60_000, min: 60_000, h: HOUR })[/** @type {'ms'|'s'|'m'|'min'|'h'} */ (m[2])]);
}

// ───────────────────────────── values, paths, assertions ─────────────────────────────

/**
 * Reads a dotted path ("sent[0].ts", "tick.m1.cands.exemple.h", "ticks[-1].reason", "counters.persona:exemple").
 * @param {any} root @param {string} p
 */
function getPath(root, p) {
  let cur = root;
  for (const part of p.split('.')) {
    const m = /^([^[\]]*)((?:\[-?\d+\])*)$/.exec(part);
    if (!m) return undefined;
    if (m[1] !== '') {
      if (cur === null || cur === undefined) return undefined;
      cur = m[1] === 'length' && (Array.isArray(cur) || typeof cur === 'string') ? cur.length : cur[m[1]];
    }
    for (const idx of m[2].match(/-?\d+/g) ?? []) {
      if (!Array.isArray(cur)) return undefined;
      const i = Number(idx);
      cur = cur[i < 0 ? cur.length + i : i];
    }
  }
  return cur;
}

/**
 * Resolves references in an expected value: "$path" → fact, "@alias" → message id, { add | sub | mul: [...] }.
 * @param {any} v @param {any} facts @param {Map<string, Turn>} msgs
 * @returns {any}
 */
function resolveValue(v, facts, msgs) {
  if (typeof v === 'string' && v.startsWith('$')) return getPath(facts, v.slice(1));
  if (typeof v === 'string' && v.startsWith('@')) return msgs.get(v.slice(1))?.id ?? `<alias inconnu ${v}>`;
  if (Array.isArray(v)) return v.map((x) => resolveValue(x, facts, msgs));
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && ['add', 'sub', 'mul'].includes(keys[0]) && Array.isArray(v[keys[0]])) {
      /** @type {number[]} */
      const xs = v[keys[0]].map((/** @type {any} */ x) => Number(resolveValue(x, facts, msgs)));
      if (keys[0] === 'add') return xs.reduce((a, b) => a + b, 0);
      if (keys[0] === 'sub') return xs.slice(1).reduce((a, b) => a - b, xs[0]);
      return xs.reduce((a, b) => a * b, 1);
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveValue(x, facts, msgs)]));
  }
  return v;
}

/** @param {any} a @param {any} b */
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const OPS = /** @type {const} */ (['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'includes', 'excludes', 'match', 'notMatch', 'present', 'absent', 'anyOf']);

/**
 * Applies every operator of `spec` to `actual`.
 * @param {any} actual @param {Record<string, any>} spec @param {any} facts @param {Map<string, Turn>} msgs
 * @returns {{ ok: boolean, op: string, expected: any }|null}  the first failing operator, or null
 */
function applyOps(actual, spec, facts, msgs) {
  for (const op of OPS) {
    if (!(op in spec)) continue;
    const exp = resolveValue(spec[op], facts, msgs);
    let ok;
    switch (op) {
      case 'eq': ok = same(actual, exp); break;
      case 'ne': ok = !same(actual, exp); break;
      case 'gt': ok = typeof actual === 'number' && actual > exp; break;
      case 'gte': ok = typeof actual === 'number' && actual >= exp; break;
      case 'lt': ok = typeof actual === 'number' && actual < exp; break;
      case 'lte': ok = typeof actual === 'number' && actual <= exp; break;
      case 'in': ok = Array.isArray(exp) && exp.some((x) => same(x, actual)); break;
      case 'includes': ok = (Array.isArray(actual) && actual.some((x) => same(x, exp))) || (typeof actual === 'string' && actual.includes(String(exp))); break;
      case 'excludes': ok = !((Array.isArray(actual) && actual.some((x) => same(x, exp))) || (typeof actual === 'string' && actual.includes(String(exp)))); break;
      case 'match': ok = typeof actual === 'string' && new RegExp(String(exp), 'iu').test(actual); break;
      case 'notMatch': ok = typeof actual !== 'string' || !new RegExp(String(exp), 'iu').test(actual); break;
      case 'present': ok = (actual !== undefined && actual !== null) === Boolean(exp); break;
      case 'absent': ok = (actual === undefined || actual === null) === Boolean(exp); break;
      case 'anyOf': ok = Array.isArray(actual) && Array.isArray(exp) && actual.some((x) => exp.some((y) => same(x, y))); break;
      default: ok = false;
    }
    if (!ok) return { ok: false, op, expected: exp };
  }
  return null;
}

/**
 * Items of a list matching a `where` (field path → value or operators).
 * @param {any[]} list @param {Record<string, any>|undefined} where @param {any} facts @param {Map<string, Turn>} msgs
 */
function selectWhere(list, where, facts, msgs) {
  if (!where) return list;
  return list.filter((item) => Object.entries(where).every(([field, m]) => {
    const v = getPath(item, field);
    if (m && typeof m === 'object' && !Array.isArray(m) && Object.keys(m).some((k) => OPS.includes(/** @type {any} */ (k)))) {
      return applyOps(v, m, facts, msgs) === null;
    }
    return same(v, resolveValue(m, facts, msgs));
  }));
}

/**
 * @typedef {object} AssertResult
 * @property {boolean} ok
 * @property {string} what
 * @property {any} [actual]
 * @property {any} [expected]
 * @property {string} [op]
 * @property {string} [note]
 */

/**
 * @param {Record<string, any>} a @param {any} facts @param {Map<string, Turn>} msgs
 * @returns {AssertResult[]}
 */
function evaluate(a, facts, msgs) {
  if (a.if) {
    const cond = evaluate(a.if, facts, msgs);
    if (!cond.every((r) => r.ok)) return [{ ok: true, what: 'si (non applicable)' }];
    return (a.then ?? []).flatMap((/** @type {any} */ x) => evaluate(x, facts, msgs));
  }
  let actual;
  let what;
  if (a.count) {
    const list = getPath(facts, a.count.of);
    actual = Array.isArray(list) ? selectWhere(list, a.count.where, facts, msgs).length : undefined;
    what = `count(${a.count.of}${a.count.where ? ` where ${JSON.stringify(a.count.where)}` : ''})`;
  } else {
    actual = getPath(facts, a.path);
    what = a.path;
  }
  const fail = applyOps(actual, a, facts, msgs);
  if (!fail) return [{ ok: true, what }];
  return [{ ok: false, what, actual, expected: fail.expected, op: fail.op, note: a.note }];
}

// ───────────────────────────── world ─────────────────────────────

/**
 * The stub composer of the turn-taking scenarios (no persona text pipeline): fixed lines, an optional delay, an
 * optional call through the real LLM gateway (so the breaker and the budget act end to end), or a mention of the next
 * bot (bot↔bot chains).
 * @param {Record<string, any>} spec
 * @param {{ claimId: string, personaId: string, regen: number, anchorId: string|null, at: number }[]} calls
 * @returns {ComposeFn}
 */
function stubComposer(spec, calls) {
  const order = Object.keys(F.PERSONAS);
  return async (claim, ctx) => {
    calls.push({ claimId: claim.id, personaId: claim.personaId, regen: claim.regen, anchorId: claim.anchorId, at: ctx.now });
    if (spec.delayMs) await ctx.clock.sleep(spec.delayMs);
    if (spec.llm) {
      await /** @type {any} */ (ctx.llm).chat({
        route: 'reply', purpose: 'reply', priority: claim.cond === 'addressed' ? 0 : 1, signal: ctx.signal,
        messages: [{ role: 'user', content: 'transcript synthétique' }],
      });
    }
    /** @type {string[]} */
    let lines = spec.parts ?? ['ouais grave'];
    if (spec.mention === 'next') {
      const next = order[(order.indexOf(claim.personaId) + 1) % order.length];
      lines = [`<@${F.PERSONAS[/** @type {keyof typeof F.PERSONAS} */ (next)][1]}> et toi tu en dis quoi`];
    }
    return {
      kind: 'speak',
      parts: lines.map((text) => ({
        text, mentionIds: [...text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]), replyTo: null, typingMs: 0, gapMs: 0,
      })),
      candidateScore: 1,
    };
  };
}

/**
 * Compiles the scenario's stub LLM options (JSON → regexes, reply lists).
 * @param {Record<string, any>} spec
 */
function stubOptions(spec = {}) {
  /** @type {Record<string, any>} */
  const o = {};
  if (Array.isArray(spec.script)) o.script = spec.script;
  if (Array.isArray(spec.moderationRules)) {
    o.moderationRules = spec.moderationRules.map((/** @type {any} */ r) => ({ pattern: new RegExp(r.pattern, r.flags ?? 'iu'), category: r.category, score: r.score }));
  }
  if (Array.isArray(spec.replies) && spec.replies.length) {
    const replies = spec.replies;
    // persona calls answer from the list in turn (the last one repeats); other chat calls (none here) get the canned line
    o.responder = (/** @type {any} */ _req, /** @type {number} */ i) => replies[Math.min(i, replies.length - 1)];
  }
  return o;
}

/**
 * One simulated world of a scenario.
 * @param {Record<string, any>} scn
 * @param {{ store?: any, start?: number, idBase?: number, logSink?: (line: string) => void }} [o]
 */
async function makeWorld(scn, o = {}) {
  const w = scn.world ?? {};
  const global = F.makeGlobal(w.config ?? {});
  const enabled = w.personas ?? Object.keys(F.PERSONAS);
  const personaCfgs = F.makePersonaCfgs(enabled, w.personaCfg ?? {});
  const statsOver = w.stats ?? {};
  const composerSpec = w.composer ?? { kind: 'stub' };
  /** @type {{ claimId: string, personaId: string, regen: number, anchorId: string|null, at: number }[]} */
  const calls = [];
  const real = composerSpec.kind === 'real';
  /** @type {ComposeFn} */
  const compose = real
    ? async (claim, ctx) => {
      calls.push({ claimId: claim.id, personaId: claim.personaId, regen: claim.regen, anchorId: claim.anchorId, at: ctx.now });
      return realCompose(claim, /** @type {any} */ (ctx));
    }
    : stubComposer(composerSpec, calls);
  const log = createLogger({ level: o.logSink ? 'debug' : 'error', sink: (line) => o.logSink?.(line) });
  const model = w.model === null ? null : w.model ? F.makeModel(w.model.weights ?? { addr: 12 }, w.model.b ?? -7) : F.makeModel();
  const start = o.start ?? (w.start ? Date.parse(w.start) : F.T0);
  const engine = await createEngine({
    global, personaCfgs, peopleFile: F.makePeopleFile(), start, seed: scn.seed ?? scn.id, llm: 'stub', stub: stubOptions(w.llm),
    spentToday: w.llm?.spentToday ?? 0, compose, samplePlan: /** @type {any} */ (samplePlan), model, globalStats: null,
    store: o.store, log, echo: true, guildId: F.GUILD, idSeed: (o.idBase ?? 0) * 100_000,
    guildEmojis: new Map(Object.entries(w.guildEmojis ?? {}).map(([name, id]) => [name, { id: String(id), animated: false }])),
    personas: async (people) => {
      /** @type {any[]} */
      const out = [];
      for (const cfg of personaCfgs.filter((c) => c.enabled)) {
        const over = { ...(statsOver['*'] ?? {}), ...(statsOver[cfg.id] ?? {}) };
        if (real && cfg.id === 'exemple') {
          const rt = await F.fixturePersonaRuntime(cfg, people);
          for (const [k, v] of Object.entries(over)) F.setPath(/** @type {any} */ (rt.stats), k, Array.isArray(/** @type {any} */ (v)?.q) ? F.quantiles(/** @type {any} */ (v).q[0], /** @type {any} */ (v).q[1]) : v);
          out.push(rt);
        } else {
          out.push({ id: cfg.id, personId: cfg.personId, stats: F.makeStats(/** @type {string} */ (cfg.personId), over), lexicon: null, cfg });
        }
      }
      return out;
    },
  });
  for (const c of Object.values(F.CHANNELS)) engine.director.registerChannel({ id: c.id, name: c.name });
  // G15: a real Memory (the stub LLM answers its summary calls), its store seeded with the scenario's summaries, facts
  // and earlier outputs
  if (w.memory) {
    const m = w.memory;
    const memCfg = F.makeGlobal(F.deepMerge(w.config ?? {}, { memory: m.config ?? {} }));
    engine.director.memory = new Memory({ store: engine.store, llm: engine.llm, people: engine.people, clock: engine.clock, log, cfg: memCfg });
    const CH = F.CHANNELS.CH.id;
    for (const s of m.summaries ?? []) {
      engine.store.summaries.add({ channelId: CH, uptoSeq: s.uptoSeq ?? 0, ts: start - duration(s.ago ?? '1h'), data: s.data });
    }
    for (const f of m.facts ?? []) {
      const ts = start - duration(f.ago ?? '1h');
      engine.store.facts.insert({
        subject: f.subject, origin: f.origin ?? 'chat', category: f.category ?? 'jeux', text: f.text, sourceIds: [], conf: f.conf ?? 1,
        createdAt: ts, expiresAt: ts + 30 * 24 * HOUR,
      });
    }
    let k = 0;
    for (const o of m.outputs ?? []) {
      engine.store.outputs.insert({ id: `seed-${++k}`, personaId: o.persona, channelId: CH, ts: start - duration(o.ago ?? '1h'), text: o.text, score: null });
    }
  }
  await engine.director.start();
  return { engine, global, calls, idBase: o.idBase ?? 0, humanSeq: 0 };
}

/** @typedef {Awaited<ReturnType<typeof makeWorld>>} World */

// ───────────────────────────── facts ─────────────────────────────

/**
 * Everything assertions can read, computed now.
 * @param {World} world @param {Map<string, Turn>} msgs @param {Record<string, any>} captured @param {Record<string, any>} property
 */
function factsOf(world, msgs, captured, property) {
  const { engine } = world;
  const { store, director, transport, stubs, llm } = engine;
  const now = engine.clock.now();
  const ticks = store.db.all("SELECT json FROM traces WHERE kind = 'tick' ORDER BY ts, id").map((r) => JSON.parse(String(r.json)));
  const claims = store.claims.byState(ALL_STATES);
  /** @type {Record<string, any>} */
  const tick = {};
  /** @type {Record<string, any>} */
  const tickClaims = {};
  /** @type {Record<string, number>} */
  const t = {};
  /** @type {Record<string, string>} */
  const id = {};
  for (const [alias, m] of msgs) {
    t[alias] = m.ts;
    id[alias] = m.id;
    const tr = [...ticks].reverse().find((x) => Array.isArray(x.burst) && x.burst.includes(m.id));
    if (tr) {
      tick[alias] = tr;
      tickClaims[alias] = (tr.claims ?? []).map((/** @type {string} */ c) => store.claims.get(c));
    }
  }
  /** @type {Record<string, number>} */
  const llmCalls = { chat: 0, embed: 0, moderate: 0 };
  /** @type {any[]} */
  const prompts = [];
  for (const s of Object.values(stubs)) {
    for (const c of s.calls) {
      llmCalls[c.kind] = (llmCalls[c.kind] ?? 0) + 1;
      if (c.kind !== 'chat') continue;
      const messages = /** @type {any} */ (c.req).messages ?? [];
      let alternates = true;
      try {
        assertAlternation(messages);
      } catch {
        alternates = false;
      }
      prompts.push({
        roles: messages.map((/** @type {any} */ m) => m.role), lastRole: messages.at(-1)?.role ?? null, alternates,
        shots: messages.filter((/** @type {any} */ m) => m.role === 'assistant').length, last: messages.at(-1)?.content ?? '',
        system: messages[0]?.content ?? '',
      });
    }
  }
  const CH = F.CHANNELS.CH.id;
  /** @type {Record<string, any>} */
  const q = {};
  for (const [p, info] of director.personas) {
    const lat = info.stats?.latency;
    if (!lat) continue;
    q[p] = Object.fromEntries(['addressed', 'engaged', 'cold'].map((cond) => [cond, {
      p10: sampleQ(/** @type {any} */ (lat)[cond], 0.1), p50: sampleQ(/** @type {any} */ (lat)[cond], 0.5), p90: sampleQ(/** @type {any} */ (lat)[cond], 0.9),
    }]));
  }
  const counters = new Proxy({}, { get: (_, key) => store.counters.count(String(key), HOUR, now) });
  const claim = new Proxy({}, { get: (_, key) => (captured[String(key)] ? store.claims.get(captured[String(key)]) : undefined) });
  const activeClaim = new Proxy({}, { get: (_, key) => director.claims.activeFor(String(key)) });
  const personaMutes = new Proxy({}, { get: (_, key) => store.mutes.isMuted({ personaId: String(key), channelId: CH }, now)?.until ?? null });
  return {
    now, cfg: world.global, t, id, tick, tickClaims, ticks, claims, claim, activeClaim, captured, property,
    sent: transport.sent, typing: transport.typing, reactions: transport.reactions, statuses: transport.statuses,
    composer: { calls: world.calls },
    llm: { calls: llmCalls, breakerOpen: llm.breakerOpen('reply'), budgetLevel: llm.budget().level },
    prompts,
    mutes: { channel: store.mutes.isMuted({ channelId: CH }, now)?.until ?? null, distress: store.mutes.until(distressScope(CH), now), persona: personaMutes },
    counters, q,
  };
}

// ───────────────────────────── chain property (§22.1 #4) ─────────────────────────────

/**
 * §8.4 bound as a property: `ticks` decide() calls over random episodes where every bot is eager to answer (a human
 * burst, then every claim posts 1–4 parts which form the next bot burst, until nobody is planned).
 * @param {{ ticks?: number, seed?: string, rho?: number, gamma?: number }} o
 */
function chainProperty({ ticks = 10_000, seed = 'chain', rho, gamma } = {}) {
  const global = F.makeGlobal({ turnTaking: { botChain: { ...(rho !== undefined ? { rho } : {}), ...(gamma !== undefined ? { gamma } : {}) } } });
  const tt = global.turnTaking;
  const personaCfgs = F.makePersonaCfgs(Object.keys(F.PERSONAS));
  const people = People.load(F.makePeopleFile(), personaCfgs);
  const rng = makeRng(seed);
  const model = loadModel(F.makeModel({ addr: 6 }, 1.5));
  const personas = personaCfgs.map((c) => ({
    id: c.id, personId: c.personId, stats: F.makeStats(/** @type {string} */ (c.personId), { overlapRate: 0.6 }), lexicon: null, scales: c.scales,
  }));
  const CH = F.CHANNELS.CH.id;
  const tr = new ChannelTranscript({ channelId: CH });
  const humans = ['camille', 'alex', 'sam', 'lea'];
  const bots = Object.keys(F.PERSONAS);
  let now = F.T0;
  let n = 0;
  let idSeq = 0;
  /** @param {{ human?: string, persona?: string }} a @param {string[]} mentions */
  const post = (a, mentions) => {
    now += 1500 + Math.floor(rng.u() * 20_000);
    const author = a.human
      ? { id: F.U[/** @type {keyof typeof F.U} */ (a.human)], kind: /** @type {const} */ ('human'), personId: a.human, personaId: null }
      : { id: F.PERSONAS[/** @type {keyof typeof F.PERSONAS} */ (a.persona)][1], kind: /** @type {const} */ ('persona'), personId: F.PERSONAS[/** @type {keyof typeof F.PERSONAS} */ (a.persona)][0], personaId: /** @type {string} */ (a.persona) };
    /** @type {Turn} */
    const t = {
      id: snowflakeAt(now, ++idSeq), channelId: CH, parentId: null, guildId: F.GUILD, seq: 0, ts: now, editedTs: null, deleted: false, author,
      textRaw: 'bon alors on en dit quoi', text: 'bon alors on en dit quoi', replyTo: null,
      mentions: { userIds: mentions, roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
    };
    return tr.upsert(t).turn;
  };
  const out = { ticks: 0, episodes: 0, longestChain: 0, capHits: 0, plannedAtMaxBotMsgs: 0, maxChain: tt.botChain.maxChain };
  while (n < ticks) {
    out.episodes++;
    let k = 0;
    let botMsgs = 0;
    const who = humans[Math.floor(rng.u() * humans.length)];
    const target = bots[Math.floor(rng.u() * bots.length)];
    let burst = [post({ human: who }, rng.u() < 0.5 ? [F.PERSONAS[/** @type {keyof typeof F.PERSONAS} */ (target)][1]] : [])];
    const lastHumanTs = now;
    for (;;) {
      const botBurst = burst[burst.length - 1].author.kind === 'persona';
      if (botBurst) k++;
      const d = decide({
        now: now + 2000,
        burst: { channelId: CH, authorId: burst[burst.length - 1].author.id, turns: burst, startTs: burst[0].ts, endTs: burst[burst.length - 1].ts },
        transcript: tr, people, personas, model, rng: rng.fork('tick', n), cfg: tt, timing: global.timing,
        channel: {
          muted: false, distressUntil: null, k, botMsgsSinceHuman: botMsgs, lastHumanTs, initiativeActive: rng.u() < 0.5,
          botShare: 0, humansPresent: true, pingPong: false,
        },
        gate: () => null, budgetLevel: 0, breakerOpen: false,
        presence: { twinState: () => 'AWAY', engaged: () => true, status: () => 'online', spokeInOtherChannelWithin: () => false },
        activity: { lastPostAnywhere: () => null, lastPostInChannel: () => null, countInChannel: () => 0 },
        mode: () => realistic,
      });
      n++;
      if (d.trace.reason === 'chain-cap') out.capHits++;
      if (d.claims.length && botMsgs >= tt.botChain.maxBotMsgsWithoutHuman) out.plannedAtMaxBotMsgs++;
      if (!d.claims.length || n >= ticks) break;
      burst = [];
      for (const c of d.claims) {
        for (let p = 0; p < c.plan.parts; p++) {
          const others = bots.filter((x) => x !== c.personaId);
          burst.push(post({ persona: c.personaId }, rng.u() < 0.7 ? [F.PERSONAS[/** @type {keyof typeof F.PERSONAS} */ (others[Math.floor(rng.u() * 2)])][1]] : []));
          botMsgs++;
        }
      }
      out.longestChain = Math.max(out.longestChain, k + 1);
    }
  }
  out.ticks = n;
  return out;
}

// ───────────────────────────── steps ─────────────────────────────

/**
 * @typedef {object} RunState
 * @property {World} world
 * @property {Map<string, Turn>} msgs  alias → the turn as posted
 * @property {Record<string, any>} captured
 * @property {Record<string, any>} property
 * @property {AssertResult[]} failures
 * @property {Record<string, any>} scn
 * @property {(line: string) => void} [logSink]
 */

/**
 * @param {RunState} st @param {string} who @param {string} text @param {Record<string, any>} s
 * @returns {Turn}
 */
function humanTurn(st, who, text, s) {
  const { engine } = st.world;
  const userId = F.U[/** @type {keyof typeof F.U} */ (who)];
  if (!userId) throw new Error(`auteur inconnu : ${who}`);
  // G15: "bot:<persona>" — a message of another process's persona bot (no claim of this engine behind it)
  const bot = who.startsWith('bot:') ? who.slice(4) : null;
  const author = bot
    ? { id: userId, kind: /** @type {const} */ ('persona'), personId: F.PERSONAS[/** @type {keyof typeof F.PERSONAS} */ (bot)][0], personaId: bot }
    : { id: userId, kind: /** @type {const} */ ('human'), personId: who, personaId: null };
  const now = engine.clock.now();
  const channel = F.CHANNELS[/** @type {keyof typeof F.CHANNELS} */ (s.channel ?? 'CH')].id;
  const mentions = (s.mentions ?? []).map((/** @type {string} */ m) => F.U[/** @type {keyof typeof F.U} */ (m)] ?? m);
  const reply = s.replyTo ? st.msgs.get(s.replyTo) : null;
  /** @type {Turn} */
  const turn = {
    id: snowflakeAt(now, 2_000_000 + st.world.idBase * 100_000 + ++st.world.humanSeq), channelId: channel, parentId: null, guildId: F.GUILD,
    seq: 0, ts: now, editedTs: null, deleted: false, author,
    textRaw: text, text, replyTo: reply ? { id: reply.id, authorId: reply.author.id, excerpt: '' } : null,
    mentions: { userIds: mentions, roleIds: [], everyone: Boolean(s.everyone) }, media: s.media ?? [], reactions: [],
    isCommand: Boolean(s.isCommand), nonce: null,
  };
  return turn;
}

/**
 * Runs one step.
 * @param {RunState} st @param {Record<string, any>} s @param {string} where
 */
async function runStep(st, s, where) {
  const { engine } = st.world;
  const d = engine.director;
  const facts = () => factsOf(st.world, st.msgs, st.captured, st.property);
  /** @param {any} cond */
  const holds = (cond) => evaluate(cond, facts(), st.msgs).every((r) => r.ok);
  if (s.say) {
    const turn = humanTurn(st, s.say, s.text ?? '', s);
    if (s.as) st.msgs.set(s.as, turn);
    await d.onEvent({ type: 'message', turn });
  } else if (s.advance !== undefined) {
    await engine.driver.advanceBy(duration(s.advance));
  } else if (s.repeat) {
    // hazards are capped at 0.97: a scenario must not hinge on a single draw of its seed
    let done = false;
    for (let i = 0; i < (s.max ?? 5) && !done; i++) {
      for (const [j, sub] of s.repeat.entries()) await runStep(st, sub, `${where}.repeat[${j}]`);
      done = await st.world.engine.driver.until(() => holds(s.until), duration(s.within ?? '1m'));
    }
    if (!done) st.failures.push({ ok: false, what: `${where} : répétition sans succès`, expected: s.until });
  } else if (s.until) {
    if (!(await engine.driver.until(() => holds(s.until), duration(s.max ?? '10m')))) {
      st.failures.push({ ok: false, what: `${where} : condition jamais atteinte`, expected: s.until });
    }
  } else if (s.delete) {
    const m = st.msgs.get(s.delete);
    if (!m) throw new Error(`${where} : alias inconnu ${s.delete}`);
    await d.onEvent({ type: 'delete', channelId: m.channelId, id: m.id });
  } else if (s.edit || s.embedUpdate) {
    const alias = s.edit ?? s.embedUpdate;
    const m = st.msgs.get(alias);
    if (!m) throw new Error(`${where} : alias inconnu ${alias}`);
    const now = engine.clock.now();
    /** @type {Turn} */
    const turn = s.edit
      ? { ...m, textRaw: s.text, text: s.text, editedTs: now, media: s.media ?? m.media }
      : { ...m, text: s.text ?? m.text, media: /** @type {TurnMedia[]} */ (s.media ?? m.media) };
    await d.onEvent({ type: 'edit', turn, contentChanged: Boolean(s.edit) });
  } else if (s.react) {
    const m = st.msgs.get(s.react);
    if (!m) throw new Error(`${where} : alias inconnu ${s.react}`);
    await d.onEvent({ type: 'reaction', channelId: m.channelId, messageId: m.id, key: s.emoji, userId: F.U[/** @type {keyof typeof F.U} */ (s.by)], add: true });
  } else if (s.typing) {
    const channelId = F.CHANNELS[/** @type {keyof typeof F.CHANNELS} */ (s.channel ?? 'CH')].id;
    await d.onEvent({ type: 'typing', channelId, userId: F.U[/** @type {keyof typeof F.U} */ (s.typing)], ts: engine.clock.now() });
  } else if (s.capture) {
    const f = facts();
    for (const [name, p] of Object.entries(s.capture)) st.captured[name] = getPath(f, String(p));
  } else if (s.check) {
    const f = facts();
    for (const a of s.check) for (const r of evaluate(a, f, st.msgs)) if (!r.ok) st.failures.push({ ...r, what: `${where} : ${r.what}` });
  } else if (s.restart) {
    // the process dies (its clock never moves again); a new one boots on the same store
    const store = engine.store;
    const at = engine.clock.now() + duration(s.restart.afterMs ?? '30s');
    st.world = await makeWorld(st.scn, { store, start: at, idBase: st.world.idBase + 1, logSink: st.logSink });
  } else if (s.property) {
    if (s.property !== 'chainBound') throw new Error(`${where} : propriété inconnue ${s.property}`);
    st.property[s.as ?? s.property] = chainProperty({ ticks: s.ticks, seed: s.seed ?? `${st.scn.seed ?? st.scn.id}|chain`, rho: s.rho, gamma: s.gamma });
  } else {
    throw new Error(`${where} : étape inconnue ${JSON.stringify(Object.keys(s))}`);
  }
}

/**
 * Runs one scenario object. A scenario may carry `knownIssue` (a defect of the engine it found, whose fix is pending
 * in a package that does not own the scenario): its result says so, and the runners report it without failing.
 * @param {Record<string, any>} scn
 * @param {{ logSink?: (line: string) => void }} [o]
 * @returns {Promise<{ id: string, title: string, ok: boolean, failures: AssertResult[], checks: number, ms: number, knownIssue: string|null }>}
 */
async function runScenario(scn, o = {}) {
  const t0 = Date.now();
  /** @type {RunState} */
  const st = { world: await makeWorld(scn, { logSink: o.logSink }), msgs: new Map(), captured: {}, property: {}, failures: [], scn, logSink: o.logSink };
  /** @type {World[]} */
  const worlds = [st.world];
  let checks = 0;
  try {
    for (const [i, s] of (scn.steps ?? []).entries()) {
      const before = st.world;
      await runStep(st, s, `étape ${i + 1}`);
      if (st.world !== before) worlds.push(st.world);
    }
    const facts = factsOf(st.world, st.msgs, st.captured, st.property);
    for (const a of scn.assert ?? []) {
      for (const r of evaluate(a, facts, st.msgs)) {
        checks++;
        if (!r.ok) st.failures.push(r);
      }
    }
  } catch (e) {
    st.failures.push({ ok: false, what: `erreur : ${e instanceof Error ? e.message : String(e)}` });
  } finally {
    const shared = worlds[0].engine.store;
    for (const w of worlds) await w.engine.close({ keepStore: true });
    shared.close();
  }
  return {
    id: String(scn.id), title: String(scn.title ?? ''), ok: st.failures.length === 0, failures: st.failures, checks, ms: Date.now() - t0,
    knownIssue: typeof scn.knownIssue === 'string' && scn.knownIssue ? scn.knownIssue : null,
  };
}

/**
 * @param {string} file
 * @param {{ logSink?: (line: string) => void }} [o]
 */
async function runScenarioFile(file, o = {}) {
  const scn = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { file: path.basename(file), ...(await runScenario(scn, o)) };
}

/**
 * Scenario files of a glob ("sim/scenarios/*.json"): the directory part is literal, the file part may hold `*`, `?`
 * and `[…]` classes.
 * @param {string} pattern
 */
function scenarioFiles(pattern) {
  const abs = path.resolve(pattern);
  const dir = path.dirname(abs);
  let src = '';
  for (const part of path.basename(abs).split(/(\[[^\]]*\]|\*|\?)/)) {
    if (part === '*') src += '.*';
    else if (part === '?') src += '.';
    else if (/^\[[^\]]*\]$/.test(part)) src += part;
    else src += part.replace(/[.+?^${}()|[\]\\*]/g, '\\$&');
  }
  const re = new RegExp(`^${src}$`);
  return fs.readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => path.join(dir, f));
}

/** @param {Awaited<ReturnType<typeof runScenarioFile>>} r */
function formatResult(r) {
  const mark = r.ok ? '✔' : r.knownIssue ? '✘ (problème connu)' : '✘';
  const head = `${mark} ${r.id} ${r.title} (${r.checks} vérifications, ${r.ms} ms)`;
  if (r.ok && r.knownIssue) return `${head}\n    le problème connu ne se produit plus : retirez « knownIssue » du scénario`;
  if (r.ok) return head;
  return [
    head,
    ...(r.knownIssue ? [`    connu : ${r.knownIssue}`] : []),
    ...r.failures.map((f) => `    ${f.what}${f.op ? ` ${f.op} ${JSON.stringify(f.expected)} (obtenu ${JSON.stringify(f.actual)})` : ''}${f.note ? ` — ${f.note}` : ''}`),
  ].join('\n');
}

module.exports = {
  runScenario, runScenarioFile, scenarioFiles, formatResult, chainProperty, getPath, resolveValue, evaluate, duration, makeWorld,
};
