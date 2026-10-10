'use strict';
/**
 * Turn-taking features (SPEC §8.1). The same code builds the training rows offline (pipeline step 10, over a
 * corpus-backed transcript and ActivityView positioned at each burst) and scores every candidate live
 * (turnTaking.decide), so the fitted model sees the same inputs. Deterministic: the result depends only on the
 * arguments (no clock, no randomness); caches are keyed by the input objects and never change a value.
 *
 * Who "P" is:
 * - offline: the human `personId` (no `personaId`): his address weight, his posts, his stats;
 * - live: the candidate persona's bot (`personaId`, "live: P's bot" in §8.1): its address weight and its own posts
 *   (engaged, recentChan, selfLast, fatigue, dyads), with the human twin's stats (hourw, aff, topic).
 */
const { explicitOtherTargetFor } = require('./addressing');
const { foldText } = require('./normalize');
const { analyzeTurn, burstTimeline, isSpeech, lexiconsOf, speakerKey, turnsBefore } = require('./scene');

/** @typedef {import('../types').Addressing} Addressing */
/** @typedef {import('../types').ActivityView} ActivityView */
/** @typedef {import('../types').Burst} Burst */
/** @typedef {import('../types').Lexicon} Lexicon */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Scene} Scene */
/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('./scene').TranscriptLike} TranscriptLike */
/** @typedef {import('./scene').CompiledLexicons} CompiledLexicons */

/** Column order of the model (data/models/turntaking.json `features`). */
const FEATURE_NAMES = Object.freeze([
  'addr', 'addrOther', 'group', 'question', 'dyadIn', 'dyadOut', 'engaged', 'recentChan', 'selfLast', 'aff', 'topic',
  'heat', 'fatigue', 'hourw', 'laughOnly', 'mediaOnly', 'linkOnly', 'burstLen',
]);

/** Constants of the feature definitions; changing one requires refitting the model. */
const FEATURE_PARAMS = Object.freeze({
  engagedMs: 45 * 60_000,
  recentTauMs: 300_000,
  recentMaxMs: 24 * 3_600_000,
  dyadWindowMs: 5 * 60_000,
  dyadRuns: 4,
  heatWindowMs: 5 * 60_000,
  fatigueWindowMs: 10 * 60_000,
  /** Used when PersonStats has no `fatigue.p90Per10Min`. */
  fatigueRefDefault: 3,
  hourwFloor: -4,
  topicCap: 3,
  timeZone: 'Europe/Paris',
});

/** @typedef {typeof FEATURE_PARAMS} FeatureParams */

/**
 * @typedef {object} FeatureInput
 * @property {PersonId|null} [personId]  the human P (live: the persona's twin)
 * @property {PersonaId|null} [personaId]  live: the candidate persona; absent or null offline
 * @property {Burst} burst
 * @property {TranscriptLike|null} [transcript]  the burst's channel, as of the burst
 * @property {Addressing} addressing
 * @property {Scene} scene
 * @property {ActivityView} activity  keyed by `personaId` live (the bot's posts) and by `personId` offline;
 *   it must answer as of `now` (a later timestamp is ignored)
 * @property {PersonStats|null} [personStats]  P's stats (activity.how, affinity; optional fatigue.p90Per10Min)
 * @property {Record<PersonId, number>|null} [affinityOverrides]  live only: the candidate persona's
 *   `affinityOverrides` (PersonaConfig, keyed by the author's personId, default 1), which multiply the data
 *   affinity in `aff` (AMENDMENTS A7.5); absent offline, so the model is fitted on the data affinity alone
 * @property {number} now  UTC ms: tick time live, settle time of the burst offline
 * @property {Lexicon|null} [lexicon]  P's distinctive terms (`topic` is 0 without them)
 * @property {Partial<FeatureParams>} [params]
 */

/**
 * @typedef {object} BurstCtx
 * @property {string|null} prevKey  speaker of the turn just before the burst
 * @property {string[]|null} dyad  the two speakers of a dyad in progress
 * @property {number} heat  turns in the channel in the last heatWindowMs
 * @property {PersonId|null} authorPersonId
 * @property {Set<string>} terms  folded unigrams, bigrams and emojis of the burst
 */

/** @type {WeakMap<Burst, { transcript: TranscriptLike|null, version: number|undefined, now: number, prm: FeatureParams, lex: CompiledLexicons, ctx: BurstCtx }>} */
const ctxCache = new WeakMap();

/**
 * Speakers of the last `dyadRuns` runs of non-trivial turns within the window (consecutive turns of one speaker
 * form one run), when they are exactly two (§8.1 dyadIn/dyadOut).
 * @param {Turn[]} history  oldest first, burst included
 * @param {number} now
 * @param {FeatureParams} prm
 * @param {CompiledLexicons} lex
 */
function dyadOf(history, now, prm, lex) {
  /** @type {string[]} */
  const runs = [];
  for (const t of history) {
    if (!isSpeech(t) || t.ts < now - prm.dyadWindowMs || t.ts > now || analyzeTurn(t, lex).trivial) continue;
    const k = speakerKey(t.author);
    if (runs.at(-1) !== k) runs.push(k);
  }
  if (runs.length < prm.dyadRuns) return null;
  const last = new Set(runs.slice(-prm.dyadRuns));
  return last.size === 2 ? [...last].sort() : null;
}

/**
 * @param {Turn[]} turns
 * @param {CompiledLexicons} lex
 */
function burstTerms(turns, lex) {
  /** @type {Set<string>} */
  const terms = new Set();
  for (const turn of turns) {
    if (!isSpeech(turn)) continue;
    const toks = analyzeTurn(turn, lex).tokens.filter((t) => t.k !== 'punct');
    toks.forEach((tok, i) => {
      terms.add(tok.t);
      if (tok.k === 'word') {
        // "t'es" also as "t'" + "es", "peut-etre" as "peut" + "etre", whatever the lexicon's tokenizer did
        for (const part of tok.t.split(/(?<=')|-/u)) if (part && part !== tok.t) terms.add(part);
      } else {
        for (const m of tok.t.matchAll(/\p{Extended_Pictographic}/gu)) terms.add(m[0]);
      }
      if (i > 0) terms.add(`${toks[i - 1].t} ${tok.t}`);
    });
  }
  return terms;
}

/**
 * Per-burst part of the features, shared by every candidate of a tick (and every person offline).
 * @param {Burst} burst
 * @param {TranscriptLike|null} transcript
 * @param {number} now
 * @param {FeatureParams} prm
 * @param {CompiledLexicons} lex
 * @returns {BurstCtx}
 */
function burstContext(burst, transcript, now, prm, lex) {
  const hit = ctxCache.get(burst);
  if (hit && hit.transcript === transcript && hit.version === transcript?.version && hit.now === now && hit.prm === prm && hit.lex === lex) {
    return hit.ctx;
  }
  const before = turnsBefore(burst, transcript);
  const own = burst.turns.filter((t) => !t.deleted);
  const history = burstTimeline(burst, transcript);
  const prev = before.filter((t) => t.author.kind !== 'system').at(-1);
  const author = own.find((t) => t.author.id === burst.authorId) ?? own[0];
  /** @type {BurstCtx} */
  const ctx = {
    prevKey: prev ? speakerKey(prev.author) : null,
    dyad: dyadOf(history, now, prm, lex),
    heat: history.filter((t) => t.author.kind !== 'system' && t.ts >= now - prm.heatWindowMs && t.ts <= now).length,
    authorPersonId: author?.author.personId ?? null,
    terms: burstTerms(own, lex),
  };
  ctxCache.set(burst, { transcript, version: transcript?.version, now, prm, lex, ctx });
  return ctx;
}

/** @type {WeakMap<Lexicon, Map<string, number>>} */
const termCache = new WeakMap();

/** @param {Lexicon} lexicon @returns {Map<string, number>} folded term → z (> 0 only) */
function termMap(lexicon) {
  let map = termCache.get(lexicon);
  if (!map) {
    map = new Map();
    for (const { t, z } of lexicon.terms ?? []) {
      if (typeof t !== 'string' || !(z > 0)) continue;
      const k = foldText(t).trim().replace(/\s+/gu, ' ');
      if (k) map.set(k, Math.max(map.get(k) ?? 0, z));
    }
    termCache.set(lexicon, map);
  }
  return map;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** @type {Map<string, Intl.DateTimeFormat>} */
const dtfCache = new Map();
/** @type {Map<string, number>} */
const howCache = new Map();

/**
 * Hour of week in a time zone: dow * 24 + hour, dow 0 = Monday (§20 `how`).
 * @param {number} ts UTC ms
 * @param {string} [timeZone]
 */
function hourOfWeek(ts, timeZone = FEATURE_PARAMS.timeZone) {
  // Every UTC offset in use is a multiple of 15 min, so `how` is constant within a UTC quarter-hour.
  const key = `${timeZone}|${Math.floor(ts / 900_000)}`;
  let how = howCache.get(key);
  if (how === undefined) {
    let dtf = dtfCache.get(timeZone);
    if (!dtf) {
      dtf = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', hourCycle: 'h23' });
      dtfCache.set(timeZone, dtf);
    }
    const parts = dtf.formatToParts(new Date(ts));
    const dow = WEEKDAYS.indexOf(parts.find((p) => p.type === 'weekday')?.value ?? '');
    const hour = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
    how = dow * 24 + hour;
    if (howCache.size >= 50_000) howCache.clear();
    howCache.set(key, how);
  }
  return how;
}

/** @type {WeakMap<number[], number>} */
const meanCache = new WeakMap();

/** @param {number[]} xs */
function meanOf(xs) {
  let m = meanCache.get(xs);
  if (m === undefined) {
    m = xs.reduce((s, v) => s + (Number.isFinite(v) ? v : 0), 0) / xs.length;
    meanCache.set(xs, m);
  }
  return m;
}

/**
 * @param {PersonStats|null} stats
 * @param {number} now
 * @param {FeatureParams} prm
 */
function hourWeight(stats, now, prm) {
  const how = stats?.activity?.how;
  if (!Array.isArray(how) || how.length !== 168) return 0;
  const mean = meanOf(how);
  if (!(mean > 0)) return 0;
  const v = how[hourOfWeek(now, prm.timeZone)];
  return v > 0 ? Math.max(Math.log(v / mean), prm.hourwFloor) : prm.hourwFloor;
}

/**
 * §8.1 `aff` = log(affinity[P][author] × override[author]). An unknown data affinity counts as the mean (1), so
 * without an override it gives 0 as before; an override that is absent, invalid or 1 changes nothing.
 * @param {PersonStats|null} stats
 * @param {PersonId|null} authorPersonId
 * @param {PersonId|null} personId
 * @param {Record<PersonId, number>|null} [overrides]
 */
function affinity(stats, authorPersonId, personId, overrides = null) {
  if (!authorPersonId || authorPersonId === personId) return 0;
  const v = stats?.affinity && Object.hasOwn(stats.affinity, authorPersonId) ? stats.affinity[authorPersonId] : undefined;
  const base = typeof v === 'number' && v > 0 ? v : 1;
  const o = overrides && Object.hasOwn(overrides, authorPersonId) ? overrides[authorPersonId] : undefined;
  const mult = typeof o === 'number' && o > 0 && Number.isFinite(o) ? o : 1;
  return Math.log(base * mult);
}

/**
 * P's p90 of own turns per 10 min in a channel: the optional PersonStats `fatigue.p90Per10Min` (pipeline step 05),
 * else FEATURE_PARAMS.fatigueRefDefault.
 * @param {PersonStats|null} stats
 * @param {FeatureParams} prm
 */
function fatigueRef(stats, prm) {
  const ref = stats?.fatigue?.p90Per10Min;
  return typeof ref === 'number' && ref > 0 ? Math.max(ref, 1) : prm.fatigueRefDefault;
}

/**
 * @param {number|null|undefined} ts
 * @param {number} now
 * @returns {number|null}
 */
const asOf = (ts, now) => (typeof ts === 'number' && Number.isFinite(ts) && ts <= now ? ts : null);

/**
 * SPEC §4 compute(): the 18 features of FEATURE_NAMES for one subject and one burst.
 * @param {FeatureInput} input
 * @returns {Float64Array}
 */
function compute(input) {
  const { burst, addressing, scene, activity, now } = input;
  if (!Number.isFinite(now)) throw new TypeError('features.compute : `now` doit être un horodatage UTC en ms');
  const personId = input.personId ?? null;
  const personaId = input.personaId ?? null;
  const stats = input.personStats ?? null;
  const prm = input.params ? Object.freeze({ ...FEATURE_PARAMS, ...input.params }) : FEATURE_PARAMS;

  const selfKey = personaId !== null ? `p:${personaId}` : `h:${personId}`;
  const actKey = personaId ?? personId;
  const ctx = burstContext(burst, input.transcript ?? null, now, prm, lexiconsOf(scene));

  let addr = 0;
  if (personaId !== null) addr = addressing.bots[personaId]?.w ?? 0;
  else if (personId !== null) addr = addressing.humans[personId]?.w ?? 0;

  const lastAny = actKey !== null ? asOf(activity.lastPostAnywhere(actKey), now) : null;
  const lastHere = actKey !== null ? asOf(activity.lastPostInChannel(actKey, burst.channelId), now) : null;
  const recent = actKey !== null ? activity.countInChannel(actKey, burst.channelId, now - prm.fatigueWindowMs) : 0;

  let topic = 0;
  if (input.lexicon) {
    const terms = termMap(input.lexicon);
    let sum = 0;
    for (const t of ctx.terms) sum += terms.get(t) ?? 0;
    topic = Math.min(prm.topicCap, sum / Math.sqrt(Math.max(scene.words, 1)));
  }

  const x = new Float64Array(FEATURE_NAMES.length);
  x[0] = addr;
  x[1] = explicitOtherTargetFor(addressing, { personId, personaId }) ? 1 : 0;
  x[2] = scene.group ? 1 : 0;
  x[3] = scene.question ? 1 : 0;
  x[4] = ctx.dyad !== null && ctx.dyad.includes(selfKey) ? 1 : 0;
  x[5] = ctx.dyad !== null && !ctx.dyad.includes(selfKey) ? 1 : 0;
  x[6] = lastAny !== null && now - lastAny <= prm.engagedMs ? 1 : 0;
  x[7] = lastHere !== null && now - lastHere <= prm.recentMaxMs ? Math.exp(-(now - lastHere) / prm.recentTauMs) : 0;
  x[8] = ctx.prevKey === selfKey ? 1 : 0;
  x[9] = affinity(stats, ctx.authorPersonId, personId, input.affinityOverrides);
  x[10] = topic;
  x[11] = Math.log1p(ctx.heat);
  x[12] = Math.max(0, recent) / fatigueRef(stats, prm);
  x[13] = hourWeight(stats, now, prm);
  x[14] = scene.laughOnly ? 1 : 0;
  x[15] = scene.mediaOnly ? 1 : 0;
  x[16] = scene.linkOnly ? 1 : 0;
  x[17] = Math.log1p(Math.max(0, scene.words));
  return x;
}

/**
 * Named view of a feature vector (traces, `why`).
 * @param {ArrayLike<number>} x
 * @returns {Record<string, number>}
 */
function featureRecord(x) {
  return Object.fromEntries(FEATURE_NAMES.map((n, i) => [n, x[i]]));
}

module.exports = { FEATURE_NAMES, FEATURE_PARAMS, compute, featureRecord, hourOfWeek };
