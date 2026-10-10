'use strict';
/**
 * Records of a sim run (shadow, closed), written under the run directory for eval/turns.js. Ids, times, numbers and
 * reasons only, never message text (triples.jsonl of `--compose teacher` is the one exception, for eval/style.js):
 *   run.json      the run's parameters and counts
 *   turns.jsonl   { id, ch, ts, a, sp, rt }  every turn the Director received in the run's channels (a = author key)
 *   ticks.jsonl   { id, ts, ch, why, burst, end, author, reason, k, cands }  one per tick (§8.8, compacted)
 *   claims.jsonl  { id, p, ch, kind, cond, L, createdAt, sendAt, state, reason, parts, sent, ids, trace, anchor }
 *   reactions.jsonl  { p, ch, ts, m }  every reaction the bots posted (persona, channel, time, message id; A11.7)
 */
const fs = require('node:fs');
const path = require('node:path');
const { isSpeech } = require('../src/core/scene');
const { authorKey } = require('./corpus');

/** @typedef {import('../src/types').Turn} Turn */
/** @typedef {import('../src/types').DecisionTrace} DecisionTrace */
/** @typedef {import('../src/core/director').Director} Director */
/** @typedef {import('../src/store/repos').Store} Store */

const ALL_STATES = /** @type {const} */ (['planned', 'composing', 'typing', 'sending', 'sent', 'cancelled', 'failed']);

/**
 * @typedef {object} TickRecord
 * @property {string} id
 * @property {number} ts
 * @property {string} ch
 * @property {string|null} why  what triggered the tick: settle, fresh, bootstrap-ping…
 * @property {string[]} burst
 * @property {number|null} end  ts of the burst's last speech turn
 * @property {string} author
 * @property {string} reason
 * @property {number|undefined} k
 * @property {Record<string, Record<string, any>>} cands  g gate, h0, h, u, f fired, c cond, L, w address weight, e engaged, tw twin, cl claim
 */

/** Captures a Director's ticks and turns. */
class RunRecorder {
  /**
   * @param {Director} director
   * @param {{ features?: boolean, channels?: Set<string>|null }} [o]  features: keep the 18 features; channels: record
   *   only these channels' turns and ticks (null: all)
   */
  constructor(director, { features = false, channels = null } = {}) {
    this.director = director;
    this.features = features;
    this.channels = channels;
    /** @type {{ id: string, ch: string, ts: number, a: string, sp: number, rt: string|null }[]} */
    this.turns = [];
    /** @type {TickRecord[]} */
    this.ticks = [];
    /** @type {Map<string, string>} channel → reason of the tick running there (ticks of a channel run one at a time) */
    const reasons = new Map();
    /** @type {(...args: any[]) => any} */
    const runTick = director.runTick.bind(director);
    /** @type {any} */ (director).runTick = (/** @type {any[]} */ ...args) => {
      reasons.set(String(args[0]), String(args[1]));
      return runTick(...args);
    };
    const record = director.tracer.record.bind(director.tracer);
    director.tracer.record = (/** @type {DecisionTrace} */ t, /** @type {string} [kind] */ kind = 'tick') => {
      if (kind === 'tick' && (!this.channels || this.channels.has(t.ch))) this.ticks.push(this.compact(t, reasons.get(t.ch) ?? null));
      record(t, kind);
    };
    const onEvent = director.onEvent.bind(director);
    director.onEvent = async (ev) => {
      if (ev.type === 'message' && (!this.channels || this.channels.has(ev.turn.channelId))) this.addTurn(ev.turn);
      return onEvent(ev);
    };
    /** @type {{ p: string, ch: string, ts: number, m: string }[]} reactions actually posted (not in a dry run) */
    this.reactions = [];
    const transport = /** @type {any} */ (director.transport);
    if (transport && typeof transport.react === 'function') {
      const react = transport.react.bind(transport);
      transport.react = (/** @type {string} */ p, /** @type {string} */ ch, /** @type {string} */ m, /** @type {string} */ key) => {
        if (!this.channels || this.channels.has(ch)) this.reactions.push({ p, ch, ts: director.clock.now(), m });
        return react(p, ch, m, key);
      };
    }
  }

  /** @param {Turn} t */
  addTurn(t) {
    this.turns.push({ id: t.id, ch: t.channelId, ts: t.ts, a: authorKey(t), sp: isSpeech(t) ? 1 : 0, rt: t.replyTo?.id ?? null });
  }

  /**
   * @param {DecisionTrace} t @param {string|null} why
   * @returns {TickRecord}
   */
  compact(t, why) {
    const tr = this.director.transcripts.get(t.ch);
    let end = null;
    for (const id of t.burst ?? []) {
      const turn = tr.get(id);
      if (turn && isSpeech(turn)) end = Math.max(end ?? -Infinity, turn.ts);
    }
    /** @type {Record<string, Record<string, any>>} */
    const cands = {};
    for (const [p, c] of Object.entries(t.cands ?? {})) {
      if (c.gate) {
        cands[p] = { g: c.gate };
        continue;
      }
      /** @type {Record<string, any>} */
      const r = { h0: c.h0, h: c.h, u: c.u, f: c.fired ? 1 : 0, tw: c.twin, w: c.x?.[0] ?? 0, e: c.x?.[6] ?? 0 };
      if (c.fired) {
        r.c = c.cond;
        r.L = c.L;
        r.cl = c.claim ?? null;
      }
      if (c.lateMs !== undefined) r.late = c.lateMs;
      if (this.features) r.x = c.x;
      cands[p] = r;
    }
    return { id: t.traceId, ts: t.ts, ch: t.ch, why, burst: t.burst ?? [], end, author: t.author, reason: t.reason, k: t.k, cands };
  }

  /**
   * Claims of the run, with the time of each sent part (outputs).
   * @param {Store} store
   */
  claims(store) {
    return store.claims.byState(ALL_STATES)
      .filter((c) => !this.channels || this.channels.has(c.channelId))
      .map((c) => ({
        id: c.id, p: c.personaId, ch: c.channelId, kind: c.kind, cond: c.cond, L: c.L, createdAt: c.createdAt, sendAt: c.sendAt,
        state: c.state, reason: c.reason, parts: c.parts.length, trace: c.traceId, anchor: c.anchorId,
        sent: c.sentIds.map((id) => store.outputs.get(id)?.ts ?? null),
        // the sent messages' ids (eval/turns.js ties each bot message to the tick that planned it: chain depth)
        ids: [...c.sentIds],
      }));
  }

  /**
   * Writes the records.
   * @param {string} dir @param {Store} store @param {Record<string, unknown>} meta
   * @returns {any}  run.json as written
   */
  write(dir, store, meta) {
    fs.mkdirSync(dir, { recursive: true });
    const claims = this.claims(store);
    writeJsonl(path.join(dir, 'turns.jsonl'), this.turns);
    writeJsonl(path.join(dir, 'ticks.jsonl'), this.ticks);
    writeJsonl(path.join(dir, 'claims.jsonl'), claims);
    writeJsonl(path.join(dir, 'reactions.jsonl'), this.reactions);
    const run = { version: 1, ...meta, counts: { turns: this.turns.length, ticks: this.ticks.length, claims: claims.length, reactions: this.reactions.length } };
    fs.writeFileSync(path.join(dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
    return run;
  }
}

/** @param {string} file @param {readonly unknown[]} rows */
function writeJsonl(file, rows) {
  const fd = fs.openSync(file, 'w');
  try {
    let buf = '';
    for (const r of rows) {
      buf += `${JSON.stringify(r)}\n`;
      if (buf.length > 1 << 20) {
        fs.writeSync(fd, buf);
        buf = '';
      }
    }
    if (buf) fs.writeSync(fd, buf);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A run directory under data/sim/runs (gitignored): `<mode>-<YYYYMMDD-HHMMSS>` unless given.
 * @param {string} dataDir @param {string} mode @param {string|null} out
 */
function runDir(dataDir, mode, out) {
  if (out) return out;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return path.join(dataDir, 'sim', 'runs', `${mode}-${stamp}`);
}

module.exports = { RunRecorder, writeJsonl, runDir };
