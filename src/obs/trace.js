'use strict';
/**
 * Decision traces (SPEC §8.8): every tick writes one row to `traces` and one console line; `explain()` rebuilds
 * the chain message → trace → claims → output for scripts/why.js and the `pb why` admin command.
 * Traces carry ids, labels, numbers and reasons only, never message text.
 *
 * Console line, e.g.:
 *   #spam 21:42 burst(Alex×2,q) addr=exemple:.7 → exemple .41@+8.2s | autre busy | tiers .06 | silence-rest
 * = channel, local time, burst author × size (+ q question, g group, rw real world), bot addressing weights,
 * then: claims (h@latency), dropped pile-ons, gated personas, late answers, non-fired personas with h ≥ .05
 * (at most 3), and `silence-rest` for the other non-fired ones. Without a claim the line starts with the reason.
 */
const { nullLogger } = require('./log');

/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').ClaimCond} ClaimCond */
/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../store/repos').Store} Store */
/** @typedef {import('../store/repos').TraceRow} TraceRow */
/** @typedef {import('../store/repos').StoredClaim} StoredClaim */
/** @typedef {import('../store/repos').OutputRow} OutputRow */

/**
 * One persona in a tick (§8.4).
 * @typedef {object} CandTrace
 * @property {string|null} [gate]  why it was not scored ('busy', 'muted', 'caps', …); absent or null = scored
 * @property {number[]} [x]  features (§8.1)
 * @property {number} [h0]  model hazard
 * @property {TwinState} [twin]
 * @property {number} [h]  after the policy multipliers
 * @property {number} [u]  the uniform draw
 * @property {boolean} [fired]
 * @property {ClaimCond} [cond]
 * @property {number} [L]  sampled latency, ms
 * @property {string|null} [claim]  claim created for it; `null` on a fired candidate = dropped pile-on
 * @property {number} [lateMs]  a late answer was scheduled after this delay (§8.5)
 * @property {boolean} [lateSkip]  G14: explicitly addressed, not fired, no late answer: the channel is active and the bot
 *   around (turnTaking.decide)
 * @property {number} [pace]  G14 review: cap pacing factor < 1 applied to the hazard (config caps.paceFrom)
 * @property {number} [press]  G15: the hazard floor of a human's question waiting for an answer (core/questions.js)
 */

/**
 * The §8.8 trace of one decision. `kind` (tick, late, initiative, reaction…) is given to `record`.
 * @typedef {object} DecisionTrace
 * @property {string} traceId
 * @property {number} ts  UTC ms
 * @property {string} ch  channel id
 * @property {string[]} burst  message ids
 * @property {string} author  personId / personaId of the burst author (a user id for others)
 * @property {{ q: boolean, group: boolean, rw: boolean }} [scene]
 * @property {{ bots: Record<string, { w: number, why: string }> }} [addr]
 * @property {number} [k]  consecutive bot bursts
 * @property {boolean} [hot]  G14: several messages a minute in the channel (latencies of the bots in the conversation capped)
 * @property {boolean} [active]  G14: a conversation going on in the channel (no late answer for a bot that is around)
 * @property {string} [press]  G15: the id of the pressing question this tick raised the answer hazard for
 * @property {Record<string, CandTrace>} [cands]
 * @property {string[]} claims  claim ids
 * @property {string} reason  'winner <personaId>' | 'silence' | 'muted' | 'chain-cap' | 'human-idle' | …
 */

/**
 * @typedef {object} LineOptions
 * @property {string} [timeZone]
 * @property {(channelId: string) => string|null} [channelName]
 * @property {(author: string) => string} [label]  e.g. personId → first name
 * @property {ReadonlySet<string>} [quietGates]  gates left out of the line (still in the trace)
 */

/**
 * Gates that hold for most personas on most ticks: listing them would drown the line. `decided`: a fresh tick of a
 * dropped claim (§9.3 rule 2) on turns already decided, where only that persona draws again.
 */
const QUIET_GATES = new Set(['disabled', 'not-allowed', 'author', 'decided']);
const SHOW_MIN_H = 0.05;
const SHOW_MAX = 3;

/**
 * Probability as in §8.8: .41, .7, .06, 1.
 * @param {number|undefined} v
 */
function fmtP(v) {
  if (v === undefined || !Number.isFinite(v)) return '?';
  if (v <= 0) return '0';
  if (v >= 1) return '1';
  const s = v >= 0.01 ? v.toFixed(2) : v.toPrecision(1);
  return s.replace(/0+$/, '').replace(/\.$/, '').replace(/^0\./, '.');
}

/** @param {number|undefined} ms */
function fmtMs(ms) {
  if (ms === undefined || !Number.isFinite(ms)) return '?';
  if (ms < 100_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 6_000_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

/** @type {Map<string, Intl.DateTimeFormat>} */
const clockFormats = new Map();

/** @param {number} ts @param {string} timeZone */
function hhmm(ts, timeZone) {
  if (!Number.isFinite(ts)) return '--:--'; // Intl throws RangeError on NaN
  let f = clockFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('fr-FR', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    clockFormats.set(timeZone, f);
  }
  return f.format(ts);
}

/**
 * The one-line console summary of a trace (ids, labels, numbers and reasons only).
 * @param {DecisionTrace} t
 * @param {LineOptions} [o]
 */
function formatTraceLine(t, { timeZone = 'Europe/Paris', channelName = () => null, label = (a) => a, quietGates = QUIET_GATES } = {}) {
  const flags = [t.scene?.q && 'q', t.scene?.group && 'g', t.scene?.rw && 'rw'].filter(Boolean).map((f) => `,${f}`).join('');
  const claims = t.claims ?? [];
  let line = `#${channelName(t.ch) ?? t.ch} ${hhmm(t.ts, timeZone)} burst(${label(t.author)}×${t.burst?.length ?? 0}${flags})`;
  const addr = Object.entries(t.addr?.bots ?? {})
    .filter(([, a]) => a.w > 0)
    .sort((a, b) => b[1].w - a[1].w)
    .map(([p, a]) => `${p}:${fmtP(a.w)}`);
  if (addr.length) line += ` addr=${addr.join(',')}`;

  const cands = Object.entries(t.cands ?? {});
  const scored = cands.filter(([, c]) => !c.gate);
  /** @type {string[]} */
  const segs = claims.length ? [] : [t.reason];
  for (const [p, c] of scored.filter(([, c]) => c.fired).sort((a, b) => (a[1].L ?? 0) - (b[1].L ?? 0))) {
    segs.push(`${p} ${fmtP(c.h)}@+${fmtMs(c.L)}${c.claim === null ? ' drop' : ''}`);
  }
  for (const [p, c] of cands) if (c.gate && !quietGates.has(c.gate)) segs.push(`${p} ${c.gate}`);
  const silent = scored.filter(([, c]) => !c.fired).sort((a, b) => (b[1].h ?? 0) - (a[1].h ?? 0));
  for (const [p, c] of silent) if (c.lateMs !== undefined) segs.push(`${p} late+${fmtMs(c.lateMs)}`);
  const rest = silent.filter(([, c]) => c.lateMs === undefined);
  const shown = rest.filter(([, c]) => (c.h ?? 0) >= SHOW_MIN_H).slice(0, SHOW_MAX);
  for (const [p, c] of shown) segs.push(`${p} ${fmtP(c.h)}`);
  if (rest.length > shown.length) segs.push('silence-rest');
  if (!segs.length) segs.push(t.reason); // claims without candidates (initiative, late answer)
  return `${line} → ${segs.join(' | ')}`;
}

/**
 * @param {{ clock: Clock, store?: Store|null, log?: Logger } & LineOptions} deps
 */
function createTracer({ clock, store = null, log = nullLogger, ...lineOptions }) {
  let seq = 0;
  return {
    /** Unique within a process and across restarts (time-based). @param {string} [prefix] */
    newId(prefix = 't') {
      return `${prefix}_${clock.now().toString(36)}_${(seq++).toString(36)}`;
    },

    /** @param {DecisionTrace} t */
    line(t) {
      return formatTraceLine(t, lineOptions);
    },

    /**
     * Stores the trace and prints its line. A failing write is logged, never thrown: tracing must not break a tick.
     * @param {DecisionTrace} t @param {string} [kind]
     */
    record(t, kind = 'tick') {
      try {
        store?.traces.insert({ id: t.traceId, ts: t.ts, channelId: t.ch, kind, data: t });
      } catch (e) {
        log.warn('trace non enregistrée', { traceId: t.traceId, err: e });
      }
      /** @type {string|null} */
      let line = null;
      try {
        line = formatTraceLine(t, lineOptions);
      } catch (e) {
        log.warn('ligne de trace illisible', { traceId: t.traceId, err: e });
      }
      if (line !== null) log.info(line, kind === 'tick' ? undefined : { kind });
    },
  };
}

/**
 * Everything known about a decision, from a trace id, a claim id, a message we sent, or a message of the burst.
 * @param {Store} store @param {string} ref
 * @returns {{ trace: TraceRow|null, claims: StoredClaim[], output: OutputRow|null }}
 */
function explain(store, ref) {
  const output = store.outputs.get(ref);
  const claim = store.claims.get(ref) ?? store.claims.bySentId(ref);
  const trace = store.traces.get(ref) ?? (claim ? store.traces.get(claim.traceId) : null) ?? store.traces.byMessage(ref);
  /** @type {StoredClaim[]} */
  const claims = [];
  for (const id of trace?.data?.claims ?? []) {
    const c = store.claims.get(id);
    if (c) claims.push(c);
  }
  if (claim && !claims.some((c) => c.id === claim.id)) claims.push(claim);
  return { trace, claims, output };
}

/**
 * Multi-line French report for why.js / `pb why`. The output text is shown only with `withText` (local CLI use).
 * @param {ReturnType<typeof explain>} r
 * @param {{ timeZone?: string, withText?: boolean }} [o]
 */
function formatExplain({ trace, claims, output }, { timeZone = 'Europe/Paris', withText = false } = {}) {
  if (!trace && !claims.length && !output) return 'rien trouvé (trace, claim ou message inconnu, ou plus vieux que la rétention)';
  /** @type {string[]} */
  const out = [];
  if (trace) {
    /** @type {DecisionTrace} */
    const t = trace.data;
    const day = new Intl.DateTimeFormat('fr-FR', { timeZone, dateStyle: 'short', timeStyle: 'medium' }).format(trace.ts);
    out.push(`trace ${trace.id} · ${trace.kind} · salon ${trace.channelId} · ${day}`);
    out.push(`rafale : ${t.burst?.length ?? 0} message(s) de ${t.author} · question ${t.scene?.q ? 'oui' : 'non'} · groupe ${t.scene?.group ? 'oui' : 'non'} · vie réelle ${t.scene?.rw ? 'oui' : 'non'} · k=${t.k ?? 0}`);
    const addr = Object.entries(t.addr?.bots ?? {}).map(([p, a]) => `${p} ${fmtP(a.w)} (${a.why})`);
    if (addr.length) out.push(`adressage : ${addr.join(', ')}`);
    for (const [p, c] of Object.entries(t.cands ?? {})) {
      if (c.gate) {
        out.push(`  ${p} : écarté (${c.gate})`);
        continue;
      }
      const draw = c.fired ? `tiré (${c.cond ?? '?'}, L=${fmtMs(c.L)})${c.claim ? ` → ${c.claim}` : c.claim === null ? ' → abandonné' : ''}` : 'pas tiré';
      const late = c.lateMs !== undefined ? ` · réponse tardive dans ${fmtMs(c.lateMs)}` : '';
      out.push(`  ${p} : h0=${fmtP(c.h0)} jumeau=${c.twin ?? '?'} h=${fmtP(c.h)} u=${fmtP(c.u)} → ${draw}${late}`);
    }
    out.push(`décision : ${t.reason}`);
  }
  for (const c of claims) {
    const chars = c.parts.reduce((n, p) => n + p.chars, 0);
    out.push(`claim ${c.id} (${c.personaId}, ${c.kind}) : ${c.state}${c.reason ? ` (${c.reason})` : ''} · ${c.parts.length} partie(s), ${chars} car. · envoyés ${c.sentIds.length}`);
  }
  if (output) {
    out.push(`message ${output.id} (${output.personaId}) : score ${JSON.stringify(output.score)}`);
    if (withText) out.push(`  « ${output.text} »`);
  }
  return out.join('\n');
}

module.exports = { createTracer, formatTraceLine, explain, formatExplain, fmtP, fmtMs, QUIET_GATES };
