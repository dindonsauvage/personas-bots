'use strict';
/**
 * Turn-taking (SPEC §8.3–§8.6): the hazard model and `decide(tick)`, the one place that chooses who speaks.
 *
 * decide() is pure: everything it needs (time, channel state, gates, presence, model, rng, planner) comes in the
 * TickContext, so the Director, the simulator and the property tests run the same code. Per tick:
 * channel gates (muted, distress, bot-chain caps, human idle) → per-persona gates → features → model hazard →
 * policy multipliers (twin, attention, bot share, ping-pong, mode, scales, chattiness, budget) → the "people answer
 * when pinged" floor → the chain cap c_k = ρ·γ^(k−1) on bot bursts → one independent draw per candidate (competing
 * hazards) → the fastest latency wins; a second speaker only as a rare crossed message (§8.4).
 *
 * The model file (data/models/turntaking.json) is fitted by pipeline step 10 (WP9). Until it exists, `loadModel(null)`
 * returns FALLBACK_MODEL, a hand-set prior documented below; it is replaced as soon as the file is there. The file's
 * per-person recalibration (A9.3, fitted on the last weeks of train) is applied here, to every hazard the Director
 * computes (hazardOf / logitOf; rawLogitOf is the model before it).
 */
const { buildScene, isSpeech } = require('./scene');
const { analyze, anchorOf } = require('./addressing');
const { FEATURE_NAMES, compute: computeFeatures } = require('./features');
const timing = require('./timing');
const { hazardMult, timingMult } = require('../modes');
const { TurnTakingModelSchema, parseOrThrow } = require('../data/schemas');
const { nullLogger } = require('../obs/log');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').Burst} Burst */
/** @typedef {import('../types').Scene} Scene */
/** @typedef {import('../types').Addressing} Addressing */
/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').Bucket} Bucket */
/** @typedef {import('../types').CtxType} CtxType */
/** @typedef {import('../types').ClaimCond} ClaimCond */
/** @typedef {import('../types').ClaimKind} ClaimKind */
/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').PresenceStatus} PresenceStatus */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Lexicon} Lexicon */
/** @typedef {import('../types').Mode} Mode */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../types').ActivityView} ActivityView */
/** @typedef {import('../types').TurnTakingModel} TurnTakingModel */
/** @typedef {import('../types').GlobalConfig} GlobalConfig */
/** @typedef {import('../types').CandTrace} CandTrace */
/** @typedef {import('../types').DecisionTrace} DecisionTrace */
/** @typedef {import('./scene').TranscriptLike} TranscriptLike */
/** @typedef {import('./scene').LexiconsInput} LexiconsInput */
/** @typedef {import('./addressing').PeopleLike} PeopleLike */

const MIN_MS = 60_000;
/** §8.4 hazards are capped below 1: nobody answers with certainty. */
const H_MAX = 0.97;
/** Explicit bot address (mention, reply, bot alias): the "answer when pinged" floor, twin HERE exception. */
const EXPLICIT_BOT_W = 0.9;
/** Addressed for the claim condition, `addressed` flag of the chain cap and §9.3 rule 2. */
const ADDRESSED_W = 0.7;
/** §8.4 crossed message: second speaker only if it would start before the winner's message lands + 3 s. */
const OVERLAP_SLACK_MS = 3000;

// ───────────────────────────── model ─────────────────────────────

/**
 * Hand-set prior used ONLY while data/models/turntaking.json does not exist (before pipeline step 10 runs).
 * Raw features (mean 0, sd 1: no standardization). Base rate σ(−3.9) ≈ 2 % per settled burst for an unaddressed,
 * idle persona; a mention (addr 1) adds +5 (≈ 75 % with a question); a vocative name (0.7) +3.5 (≈ 45 %); continuity
 * (0.6) +3. Being in the current dyad, having posted recently, being engaged, liking the author (log affinity) and an
 * active hour raise it; someone else being addressed, a dyad without P, fatigue, a laugh-only, media-only or
 * link-only burst lower it. Every person shares the base (no per-person intercepts, no deltas).
 * @type {TurnTakingModel}
 */
const FALLBACK_MODEL = Object.freeze({
  version: /** @type {1} */ (1),
  horizonSec: 300,
  features: [...FEATURE_NAMES],
  norm: { mean: FEATURE_NAMES.map(() => 0), sd: FEATURE_NAMES.map(() => 1) },
  w: FEATURE_NAMES.map((n) => /** @type {Record<string, number>} */ ({
    addr: 5.0, addrOther: -1.5, group: 0.8, question: 0.3, dyadIn: 1.5, dyadOut: -1.0, engaged: 1.0, recentChan: 1.2,
    selfLast: -0.3, aff: 0.8, topic: 0.4, heat: 0.2, fatigue: -0.8, hourw: 0.7, laughOnly: -0.8, mediaOnly: -0.3,
    linkOnly: -0.5, burstLen: 0.15,
  })[n] ?? 0),
  persons: {},
  defaultPerson: { b: -3.9 },
  metrics: {},
  trainedOn: { from: '', to: '', rows: 0, inputHash: 'fallback-prior' },
});

/**
 * @typedef {object} HazardModel  a model ready to score FEATURE_NAMES vectors
 * @property {boolean} fallback  true for FALLBACK_MODEL
 * @property {Float64Array} w  aligned to FEATURE_NAMES (absent features: 0)
 * @property {Float64Array} mean
 * @property {Float64Array} sd
 * @property {Record<PersonId, { b: number, delta: { addr: number, aff: number, engaged: number } }>} persons
 * @property {number} defaultB
 * @property {string} inputHash
 * @property {Record<PersonId, { a: number, s: number }>} recal  A9.3 per-person recalibration (empty: none)
 */

const IDX = Object.freeze({
  addr: FEATURE_NAMES.indexOf('addr'),
  aff: FEATURE_NAMES.indexOf('aff'),
  engaged: FEATURE_NAMES.indexOf('engaged'),
});

/**
 * Validates a parsed turntaking.json and aligns it on FEATURE_NAMES (by name: the file's column order may differ).
 * @param {unknown} json
 * @param {{ log?: Logger }} [o]
 * @returns {HazardModel}
 */
function prepareModel(json, { log = nullLogger } = {}) {
  const m = parseOrThrow(TurnTakingModelSchema, json, 'models/turntaking.json');
  const w = new Float64Array(FEATURE_NAMES.length);
  const mean = new Float64Array(FEATURE_NAMES.length);
  const sd = new Float64Array(FEATURE_NAMES.length).fill(1);
  /** @type {string[]} */
  const unknown = [];
  m.features.forEach((name, j) => {
    const i = FEATURE_NAMES.indexOf(name);
    if (i < 0) return void unknown.push(name);
    w[i] = m.w[j];
    mean[i] = m.norm.mean[j];
    sd[i] = m.norm.sd[j] > 0 ? m.norm.sd[j] : 1;
  });
  /** @type {string[]} */
  const missing = FEATURE_NAMES.filter((n) => !m.features.includes(n));
  if (unknown.length || missing.length) log.warn('modèle de tour de parole : colonnes inattendues', { unknown, missing });
  /** @type {Record<PersonId, { a: number, s: number }>} */
  const recal = {};
  for (const [p, r] of Object.entries(m.recalibration?.persons ?? {})) {
    if (Number.isFinite(r.a) && Number.isFinite(r.s)) recal[p] = { a: r.a, s: r.s };
  }
  return {
    fallback: m.trainedOn.inputHash === FALLBACK_MODEL.trainedOn.inputHash,
    w, mean, sd, persons: m.persons, defaultB: m.defaultPerson.b, inputHash: m.trainedOn.inputHash, recal,
  };
}

/**
 * The model to use: the fitted file when given (parsed JSON), else FALLBACK_MODEL with a warning. A file that does
 * not validate is an error (a broken fit must not silently fall back).
 * @param {unknown} json  parsed data/models/turntaking.json, or null/undefined when the file does not exist
 * @param {{ log?: Logger }} [o]
 * @returns {HazardModel}
 */
function loadModel(json, { log = nullLogger } = {}) {
  if (json === null || json === undefined) {
    log.warn('modèle de tour de parole absent : a priori réglé à la main (models/turntaking.json pas encore ajusté)');
    return prepareModel(FALLBACK_MODEL);
  }
  return prepareModel(json, { log });
}

/**
 * §8.3 logit h = b_P + Σ_k w_k x̃_k + Σ_{k∈{addr,aff,engaged}} δ_{P,k} x̃_k, before the A9.3 recalibration (what step
 * 10 fits).
 * @param {HazardModel} model
 * @param {PersonId|null} personId
 * @param {ArrayLike<number>} x  FEATURE_NAMES order
 */
function rawLogitOf(model, personId, x) {
  const person = personId !== null && Object.hasOwn(model.persons, personId) ? model.persons[personId] : null;
  /** @param {number} i */
  const z = (i) => ((Number.isFinite(x[i]) ? x[i] : 0) - model.mean[i]) / model.sd[i];
  let s = person ? person.b : model.defaultB;
  for (let i = 0; i < model.w.length; i++) s += model.w[i] * z(i);
  if (person) s += person.delta.addr * z(IDX.addr) + person.delta.aff * z(IDX.aff) + person.delta.engaged * z(IDX.engaged);
  return s;
}

/**
 * The live logit: rawLogitOf with the person's A9.3 recalibration applied (a + s · raw), fitted by step 10 on the last
 * weeks of train; a person without one (or defaultPerson) keeps the raw logit.
 * @param {HazardModel} model @param {PersonId|null} personId @param {ArrayLike<number>} x
 */
function logitOf(model, personId, x) {
  const raw = rawLogitOf(model, personId, x);
  const r = personId !== null && model.recal && Object.hasOwn(model.recal, personId) ? model.recal[personId] : null;
  return r ? r.a + r.s * raw : raw;
}

/** @param {number} v */
const sigmoid = (v) => 1 / (1 + Math.exp(-v));

/**
 * The hazard the Director uses (recalibration included).
 * @param {HazardModel} model @param {PersonId|null} personId @param {ArrayLike<number>} x
 */
function hazardOf(model, personId, x) {
  return sigmoid(logitOf(model, personId, x));
}

// ───────────────────────────── chain cap ─────────────────────────────

/** @param {readonly number[]} h */
const pAny = (h) => 1 - h.reduce((p, v) => p * (1 - v), 1);

/**
 * Largest s in [0, 1] with f(s) ≤ cap, f increasing (bisection, 60 steps).
 * @param {(s: number) => number} f @param {number} cap
 */
function largestScale(f, cap) {
  if (f(1) <= cap) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) <= cap) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * §8.4 chain cap: scales the hazards so that P(any bot answers) = 1 − Π(1 − h) ≤ cap. Non-addressed hazards are scaled
 * first (one common factor); addressed ones only if they alone exceed the cap.
 * @param {readonly number[]} h
 * @param {readonly boolean[]} addressed
 * @param {number} cap
 * @returns {number[]}
 */
function scaleToChainCap(h, addressed, cap) {
  const out = h.map((v) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0)));
  const c = Math.min(1, Math.max(0, cap));
  if (pAny(out) <= c) return out;
  const idxA = out.map((_, i) => i).filter((i) => addressed[i]);
  const idxN = out.map((_, i) => i).filter((i) => !addressed[i]);
  const keepA = idxA.reduce((p, i) => p * (1 - out[i]), 1);
  if (1 - keepA <= c) {
    const s = largestScale((x) => 1 - keepA * idxN.reduce((p, i) => p * (1 - x * out[i]), 1), c);
    for (const i of idxN) out[i] *= s;
    return out;
  }
  for (const i of idxN) out[i] = 0;
  const t = largestScale((x) => 1 - idxA.reduce((p, i) => p * (1 - x * out[i]), 1), c);
  for (const i of idxA) out[i] *= t;
  return out;
}

// ───────────────────────────── fallback planner ─────────────────────────────

/** @type {Bucket[]} */
const BUCKETS = ['XS', 'S', 'M', 'L', 'XL'];

/** §10.3 `reason` by ctxType ({X} = the anchor author's label). */
const REASONS = /** @type {Record<CtxType, string>} */ ({
  question_to_me: '{X} te pose une question',
  addressed: '{X} te parle',
  group_q: '{X} demande au groupe',
  media: '{X} a posté un truc',
  banter: 'ça chambre',
  statement: "tu rebondis si t'as un truc à dire",
  opener: "le salon est calme depuis {D} ; tu lances un truc si t'en as envie",
  late: "{X} t'a parlé il y a {D}, tu reviens seulement maintenant",
});

/**
 * Draws an index from (unnormalized) probabilities.
 * @param {readonly number[]} probs @param {number} u
 */
function drawIndex(probs, u) {
  const ps = probs.map((p) => (Number.isFinite(p) && p > 0 ? p : 0));
  const total = ps.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return 0;
  let acc = 0;
  for (let i = 0; i < ps.length; i++) {
    acc += ps[i] / total;
    if (u < acc) return i;
  }
  return ps.length - 1;
}

/**
 * @typedef {object} PlanInput
 * @property {CtxType} ctxType
 * @property {Scene} scene
 * @property {TwinState} twin
 * @property {{ length?: number }} [scales]
 * @property {Mode} [mode]
 * @property {string} [anchorLabel]  {X} of the reason text
 * @property {string} [durationText]  {D} of the reason text (late, opener)
 * @property {number} [lateMs]
 */

/**
 * Planner used when no `samplePlan` (persona/planner.js, WP12) is injected: the §13.1 rules on the persona's stats.
 * @param {PersonStats|null} stats
 * @param {PlanInput} o
 * @param {Rng} rng
 * @returns {Plan}
 */
function fallbackPlan(stats, o, rng) {
  const lengthScale = o.scales?.length ?? 1;
  const base = stats?.length?.byCtx?.[o.ctxType] ?? [0.3, 0.35, 0.25, 0.08, 0.02];
  const bucket = BUCKETS[drawIndex(base.map((p, i) => p * Math.pow(lengthScale, i - 2)), rng.u())];
  const parts = /** @type {1|2|3|4} */ (1 + drawIndex(stats?.partsByBucket?.[bucket] ?? [0.7, 0.2, 0.08, 0.02], rng.u()));
  const laugh = rng.u() < (stats?.laughs?.rate ?? 0.1) * (o.ctxType === 'banter' ? 2 : 1);
  const gifOk = rng.u() < (stats?.rates?.gif ?? 0) * (o.ctxType === 'media' ? 2 : 1);
  const reasonText = REASONS[o.ctxType].replace('{X}', o.anchorLabel ?? "quelqu'un").replace('{D}', o.durationText ?? 'un moment');
  /** @type {Plan} */
  let plan = {
    ctxType: o.ctxType,
    bucket,
    parts,
    laugh,
    gifOk,
    reasonText,
    twin: o.twin,
    noCommit: o.scene.realWorld && o.twin !== 'HERE',
    estChars: stats?.length?.medianCharsByBucket?.[bucket] ?? [8, 28, 70, 160, 320][BUCKETS.indexOf(bucket)],
  };
  if (o.lateMs !== undefined) plan.lateMs = o.lateMs;
  if (o.mode?.plannerAdjust) plan = o.mode.plannerAdjust(plan, { ...o, stats });
  return plan;
}

// ───────────────────────────── decide ─────────────────────────────

/**
 * @typedef {object} CandidatePersona
 * @property {PersonaId} id
 * @property {PersonId|null} personId  the human twin
 * @property {PersonStats|null} stats
 * @property {Lexicon|null} [lexicon]
 * @property {{ speak: number, latency: number, length?: number }} scales  the persona's scales, the global
 *   `personaScales` entry merged in (A11.7); `speak` multiplies the hazard
 * @property {Record<PersonId, number>} [affinityOverrides]
 */

/**
 * Channel state read by decide (§8.4), maintained by the Director.
 * @typedef {object} ChannelState
 * @property {boolean} muted  kill phrase, owner mute (all personas)
 * @property {number|null} distressUntil
 * @property {number} k  consecutive bot bursts since the last human turn, this one included when it is a bot burst
 * @property {number} botMsgsSinceHuman
 * @property {number|null} lastHumanTs
 * @property {boolean} initiativeActive  an initiative was posted here in the last 30 min
 * @property {number} botShare  share of bot messages among the speech turns of the last botShare.windowMin
 * @property {boolean} humansPresent  a human posted here within botShare.windowMin
 * @property {boolean} pingPong  the last turns alternate between exactly two persona bots
 */

/**
 * Presence as decide reads it, bound to the channel and the tick time.
 * @typedef {object} PresenceView
 * @property {(personaId: PersonaId) => TwinState} twinState
 * @property {(personaId: PersonaId) => boolean} engaged
 * @property {(personaId: PersonaId) => PresenceStatus} status
 * @property {(personaId: PersonaId, ms: number) => boolean} spokeInOtherChannelWithin
 */

/**
 * @typedef {object} PlanRequest
 * @property {CandidatePersona} persona
 * @property {CtxType} ctxType
 * @property {Scene} scene
 * @property {Addressing} addressing
 * @property {TwinState} twin
 * @property {string|null} anchorId
 * @property {ClaimCond} cond
 * @property {Mode} mode
 * @property {Rng} rng
 */

/**
 * @typedef {object} TickContext
 * @property {number} now
 * @property {Burst} burst  the undecided turns (§5.4)
 * @property {TranscriptLike} transcript
 * @property {PeopleLike} people
 * @property {readonly CandidatePersona[]} personas
 * @property {HazardModel} model
 * @property {Rng} rng
 * @property {GlobalConfig['turnTaking']} cfg
 * @property {Partial<GlobalConfig['timing']>} [timing]
 * @property {ChannelState} channel
 * @property {(personaId: PersonaId) => string|null} gate  external gates: disabled, not-allowed, muted, busy, caps
 * @property {number} budgetLevel  0..3 (§13.2 ladder)
 * @property {boolean} breakerOpen  §13.2: no LLM claims while the breaker is open
 * @property {PresenceView} presence
 * @property {ActivityView} activity
 * @property {(personaId: PersonaId) => Mode} mode
 * @property {(req: PlanRequest) => Plan} [plan]  default: fallbackPlan
 * @property {Scene} [scene]
 * @property {Addressing} [addressing]
 * @property {LexiconsInput} [lexicons]
 * @property {string} [traceAuthor]  personId/personaId of the burst author for the trace
 */

/**
 * @typedef {object} ClaimDraft
 * @property {PersonaId} personaId
 * @property {string} channelId
 * @property {ClaimKind} kind
 * @property {string|null} anchorId
 * @property {number} createdSeq
 * @property {ClaimCond} cond
 * @property {number} L
 * @property {number} sendAt
 * @property {Plan} plan
 * @property {boolean} forceReply
 * @property {number} addrW  bot address weight at decision time (§9.3 rules 2–4)
 * @property {number} h
 */

/**
 * @typedef {object} LateDraft  §8.5, held in memory by the Director
 * @property {PersonaId} personaId
 * @property {string} channelId
 * @property {string|null} anchorId
 * @property {number} createdSeq
 * @property {number} dueAt
 * @property {number} delayMs
 * @property {number} addrW
 */

/** @typedef {Omit<DecisionTrace, 'traceId'>} TickTrace */

/**
 * @typedef {object} Decision
 * @property {ClaimDraft[]} claims
 * @property {LateDraft[]} lateAnswers
 * @property {TickTrace} trace
 * @property {Scene|null} scene
 * @property {Addressing|null} addressing
 * @property {boolean} botBurst
 */

/** @param {number} v */
const r4 = (v) => Math.round(v * 1e4) / 1e4;

/** @param {Burst} burst @returns {Turn|null} */
function lastSpeechTurn(burst) {
  for (let i = burst.turns.length - 1; i >= 0; i--) if (isSpeech(burst.turns[i])) return burst.turns[i];
  return null;
}

/**
 * A bot burst (§8.4): every speech turn of the burst is a persona's own message (teacher-forced turns are human for
 * chains, §22.1). The undecided turns can mix authors: a bot message landing during a human's settle (a part that was
 * already being typed) must not turn the human's burst into a bot burst, or the human's ping would be held to the
 * chain cap c_k and the burst would skip the distress gate.
 * @param {Burst} burst
 */
function isBotBurst(burst) {
  let any = false;
  for (const t of burst.turns) {
    if (!isSpeech(t)) continue;
    if (t.author.kind !== 'persona' || t.teacherForced === true) return false;
    any = true;
  }
  return any;
}

/**
 * SPEC §4 / §8.4 decide(t) → { claims, lateAnswers, trace }.
 * @param {TickContext} t
 * @returns {Decision}
 */
function decide(t) {
  const { now, burst, cfg, channel } = t;
  const last = lastSpeechTurn(burst);
  /** @type {TickTrace} */
  const trace = {
    ts: now,
    ch: burst.channelId,
    burst: burst.turns.map((x) => x.id),
    author: t.traceAuthor ?? (last ? last.author.personaId ?? last.author.personId ?? last.author.id : burst.authorId),
    k: channel.k,
    claims: [],
    reason: '',
  };
  const botBurst = isBotBurst(burst);
  /** @param {string} reason @returns {Decision} */
  const stop = (reason) => ({ claims: [], lateAnswers: [], trace: { ...trace, reason }, scene: null, addressing: null, botBurst });

  if (!last) return stop('empty');
  if (channel.muted) return stop('muted');
  if (channel.distressUntil !== null && channel.distressUntil > now) return stop('distress');

  const scene = t.scene ?? buildScene(burst, t.transcript, t.lexicons);
  const A = t.addressing ?? analyze(burst, t.transcript, t.people, (p) => t.presence.twinState(p), scene, {
    lexicons: t.lexicons, personaIds: t.personas.map((p) => p.id),
  });
  trace.scene = { q: scene.question, group: scene.group, rw: scene.realWorld };
  trace.addr = { bots: A.bots };
  /** @param {string} reason @returns {Decision} */
  const stopScene = (reason) => ({ ...stop(reason), trace: { ...trace, reason }, scene, addressing: A });

  const bc = cfg.botChain;
  if (botBurst) {
    if (channel.k >= bc.maxChain || channel.botMsgsSinceHuman >= bc.maxBotMsgsWithoutHuman) return stopScene('chain-cap');
    const idle = channel.lastHumanTs === null || now - channel.lastHumanTs > bc.humanIdleStopMin * MIN_MS;
    if (idle && !channel.initiativeActive) return stopScene('human-idle');
  }

  /** @type {Record<string, CandTrace>} */
  const cands = {};
  /** @type {{ p: CandidatePersona, h: number, x: Float64Array, w: number, twin: TwinState, mode: Mode }[]} */
  const scored = [];
  /** @type {CandidatePersona[]} busy personas that were explicitly addressed (late answers) */
  const busyAddressed = [];
  const lastAuthor = last.author;
  const personas = [...t.personas].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const p of personas) {
    const w = A.bots[p.id]?.w ?? 0;
    const gate = t.gate(p.id)
      ?? (lastAuthor.kind === 'persona' && lastAuthor.personaId === p.id ? 'author' : null)
      ?? (t.breakerOpen ? 'breaker' : null)
      ?? (t.budgetLevel >= 3 ? 'llm-off' : null)
      ?? (t.budgetLevel >= 2 && w < EXPLICIT_BOT_W ? 'budget' : null);
    if (gate) {
      cands[p.id] = { gate };
      if (gate === 'busy' && w >= EXPLICIT_BOT_W) busyAddressed.push(p);
      continue;
    }
    const x = computeFeatures({
      personId: p.personId, personaId: p.id, burst, transcript: t.transcript, addressing: A, scene,
      activity: t.activity, personStats: p.stats, affinityOverrides: p.affinityOverrides ?? null, now, lexicon: p.lexicon ?? null,
    });
    const h0 = hazardOf(t.model, p.personId, x);
    const twin = t.presence.twinState(p.id);
    const mode = t.mode(p.id);
    let h = h0;
    if (twin === 'HERE') h *= w >= EXPLICIT_BOT_W ? cfg.twin.explicitBotAddressHere : cfg.twin.here;
    else if (twin === 'ELSEWHERE') h *= cfg.twin.elsewhere;
    if (twin === 'AWAY' && scene.realWorld && A.bots[p.id]?.why === 'name') h *= cfg.twin.realWorldAway;
    if (t.presence.spokeInOtherChannelWithin(p.id, cfg.attention.otherChannelMin * MIN_MS)) h *= cfg.attention.factor;
    if (channel.botShare > cfg.botShare.max && channel.humansPresent && w < EXPLICIT_BOT_W) h *= cfg.botShare.factor;
    if (botBurst && channel.pingPong) h *= bc.pingPongFactor;
    const modeCtx = { channelId: burst.channelId, now, scene, addressing: A, twin, botBurst, k: channel.k };
    h *= hazardMult(mode.adjustHazard?.(p.id, h, x, modeCtx)) * p.scales.speak * cfg.chattiness * (t.budgetLevel === 1 ? 0.5 : 1);
    if (w >= EXPLICIT_BOT_W && twin !== 'HERE' && (t.presence.engaged(p.id) || t.presence.status(p.id) === 'online')) {
      h = Math.max(h, p.stats?.answerWhenAddressedEngaged ?? 0);
    }
    h = Math.min(Math.max(h, 0), H_MAX);
    scored.push({ p, h, x, w, twin, mode });
    cands[p.id] = { gate: null, x: Array.from(x, r4), h0: r4(h0), twin, h: r4(h) };
  }

  if (botBurst && scored.length) {
    const cap = bc.rho * Math.pow(bc.gamma, Math.max(0, channel.k - 1));
    const hs = scaleToChainCap(scored.map((c) => c.h), scored.map((c) => c.w >= ADDRESSED_W), cap);
    scored.forEach((c, i) => {
      c.h = hs[i];
      /** @type {CandTrace} */ (cands[c.p.id]).h = r4(hs[i]);
    });
  }

  const lastId = last.id;
  /** @type {typeof scored} */
  const fired = [];
  for (const c of scored) {
    const u = t.rng.fork('speak', lastId, c.p.id).u();
    const ct = /** @type {CandTrace} */ (cands[c.p.id]);
    ct.u = r4(u);
    ct.fired = u < c.h;
    if (ct.fired) fired.push(c);
  }

  const createdSeq = Math.max(...burst.turns.map((x) => x.seq));
  /** @type {LateDraft[]} */
  const lateAnswers = [];
  // §8.5 answers a human's ping later; a bot's ping that the chain cap left unanswered must stay unanswered (a late
  // claim would bypass c_k, maxChain and the human-idle stop)
  if (cfg.lateAnswer.enabled && !botBurst) {
    const late = [...scored.filter((c) => !fired.includes(c) && c.w >= EXPLICIT_BOT_W).map((c) => c.p), ...busyAddressed];
    for (const p of late) {
      const r = t.rng.fork('late', lastId, p.id);
      if (!(r.u() < (p.stats?.latency?.late?.rate ?? 0))) continue;
      const { dueAt, delayMs } = timing.lateAnswerDue(p.stats, now, r, { maxAgeH: cfg.lateAnswer.maxAgeH });
      lateAnswers.push({
        personaId: p.id, channelId: burst.channelId, anchorId: anchorOf(A, p.id), createdSeq, dueAt, delayMs, addrW: A.bots[p.id]?.w ?? 0,
      });
      /** @type {CandTrace} */ (cands[p.id]).lateMs = delayMs;
    }
  }

  trace.cands = cands;
  if (!fired.length) return { claims: [], lateAnswers, trace: { ...trace, reason: 'silence' }, scene, addressing: A, botBurst };

  const timed = fired.map((c) => {
    const cond = /** @type {ClaimCond} */ (c.w >= ADDRESSED_W ? 'addressed' : t.presence.engaged(c.p.id) ? 'engaged' : 'cold');
    const L = Math.round(timing.latency(c.p.stats, cond, t.rng.fork('latency', lastId, c.p.id), {
      scale: c.p.scales.latency, timingMult: timingMult(c.mode), timing: t.timing, horizonSec: cfg.horizonSec,
    }));
    const ct = /** @type {CandTrace} */ (cands[c.p.id]);
    ct.cond = cond;
    ct.L = L;
    return { ...c, cond, L };
  }).sort((a, b) => a.L - b.L || (a.p.id < b.p.id ? -1 : 1));

  const planFor = t.plan ?? ((/** @type {PlanRequest} */ req) => fallbackPlan(req.persona.stats, {
    ctxType: req.ctxType, scene: req.scene, twin: req.twin, scales: req.persona.scales, mode: req.mode,
  }, req.rng));
  /** @param {typeof timed[number]} c @param {boolean} forceReply @returns {ClaimDraft} */
  const draft = (c, forceReply) => {
    const anchorId = anchorOf(A, c.p.id);
    const plan = planFor({
      persona: c.p, ctxType: scene.ctxTypeFor(c.p.id), scene, addressing: A, twin: c.twin, anchorId, cond: c.cond, mode: c.mode,
      rng: t.rng.fork('plan', lastId, c.p.id),
    });
    return {
      personaId: c.p.id, channelId: burst.channelId, kind: 'reply', anchorId, createdSeq, cond: c.cond, L: c.L,
      sendAt: burst.endTs + c.L, plan, forceReply, addrW: c.w, h: c.h,
    };
  };

  // a bot addressed by name or @ that drew a reply is never dropped for a faster one: it is the winner (the highest
  // address weight, then the shortest latency); the others may still overlap it
  const addressed = timed.filter((c) => c.w >= EXPLICIT_BOT_W).sort((a, b) => b.w - a.w || a.L - b.L || (a.p.id < b.p.id ? -1 : 1));
  const winner = addressed[0] ?? timed[0];
  const claims = [draft(winner, false)];
  const window = timing.typingMs(winner.p.stats, claims[0].plan.estChars, null, { timing: t.timing }) + OVERLAP_SLACK_MS;
  for (const q of timed) {
    if (q === winner) continue;
    if (claims.length >= cfg.maxSpeakersPerTick) break;
    // config overlapAll: every bot that drew a reply speaks
    if (cfg.overlapAll) {
      claims.push(draft(q, true));
      continue;
    }
    const overlap = Math.min(q.p.stats?.overlapRate ?? 0, cfg.overlapProbMax);
    if (Math.abs(q.L - winner.L) < window && t.rng.fork('overlap', lastId, q.p.id).u() < overlap) claims.push(draft(q, true));
  }
  for (const q of timed) {
    if (!claims.some((c) => c.personaId === q.p.id)) /** @type {CandTrace} */ (cands[q.p.id]).claim = null;
  }
  return { claims, lateAnswers, trace: { ...trace, reason: `winner ${winner.p.id}` }, scene, addressing: A, botBurst };
}

module.exports = {
  decide,
  scaleToChainCap,
  loadModel,
  prepareModel,
  rawLogitOf,
  logitOf,
  hazardOf,
  fallbackPlan,
  isBotBurst,
  lastSpeechTurn,
  FALLBACK_MODEL,
  REASONS,
  H_MAX,
  EXPLICIT_BOT_W,
  ADDRESSED_W,
};
