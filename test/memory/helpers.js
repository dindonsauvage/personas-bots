'use strict';
/**
 * SYNTHETIC fixtures for the memory tests (WP14): the fictional people of test/turns/helpers.js (Camille ↔ persona
 * "exemple", Léa ↔ "lea-bot", Alex, Sam), an in-memory runtime store, and the real LlmClient over the stub provider
 * on a virtual clock. No real chat data, no network.
 */
const { openMemoryStore } = require('../../src/store/db');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { VirtualClock } = require('../../src/core/clock');
const { LlmClient } = require('../../src/llm/client');
const { createStubProvider } = require('../../src/llm/providers/stub');
const { makeRng } = require('../../src/core/rng');
const { createLogger } = require('../../src/obs/log');
const { Memory } = require('../../src/persona/memory');
const { IDS, makePeople, paris, turn } = require('../turns/helpers');
const { drive } = require('../llm/helpers');

/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').Denylist} Denylist */
/** @typedef {import('../../src/llm/providers/stub').StubReply} StubReply */
/** @typedef {import('../../src/llm/types').ProviderChatRequest} ProviderChatRequest */
/** @typedef {import('../../src/persona/memory').TranscriptsPort} TranscriptsPort */

const CH = IDS.spam;
/** 20:00 in Paris on 2026-10-09 (a Friday). */
const T0 = paris(20, 0);
const MIN = 60_000;
const DAY = 86_400_000;

/**
 * @typedef {object} TurnSpec
 * @property {keyof typeof IDS} by
 * @property {string} text
 * @property {number} [ts]  default: one minute after the previous turn
 * @property {string} [channelId]
 * @property {Partial<Turn>} [extra]
 */

/**
 * A summary answer as the cheap model would give it (empty lists by default).
 * @param {Record<string, unknown>} [o]
 */
function answer(o = {}) {
  return JSON.stringify({ resume: 'Ça parle de jeux.', blagues_en_cours: [], questions_ouvertes: [], faits: [], engagements_bots: [], ...o });
}

/**
 * @param {{ start?: number, script?: StubReply[], responder?: (req: ProviderChatRequest, i: number) => StubReply|undefined,
 *   denylist?: Denylist|null, cfg?: Record<string, unknown>, logLevel?: 'debug'|'info',
 *   transcripts?: (store: import('../../src/store/repos').Store, clock: VirtualClock) => TranscriptsPort }} [o]
 */
function makeMemory(o = {}) {
  const clock = new VirtualClock(o.start ?? T0);
  const store = openMemoryStore();
  const people = makePeople();
  const cfg = GlobalConfigSchema.parse({
    version: 2,
    // no route nor model rps (A8.3): the virtual clock never has to move for the LLM
    llm: { rps: 1000, modelRps: {}, routes: { cheap: { provider: 'mistral', model: 'ministral-14b-latest', fallbackModel: 'ministral-8b-latest', rps: null } } },
    ...o.cfg,
  });
  /** @type {{ line: string, level: string }[]} */
  const lines = [];
  const log = createLogger({ level: o.logLevel ?? 'debug', sink: (line, level) => lines.push({ line, level }) });
  const stub = createStubProvider({ name: 'mistral', clock, script: o.script ?? [], responder: o.responder });
  const llm = new LlmClient({ cfg: cfg.llm, clock, log, rng: makeRng('memory-test'), providers: { mistral: stub }, cache: null });
  const transcripts = o.transcripts ? o.transcripts(store, clock) : null;
  const memory = new Memory({ store, llm, people, clock, log, cfg, denylist: o.denylist ?? null, transcripts });

  /** @type {Map<string, number>} */
  const seqs = new Map();
  let n = 0;
  let lastTs = (o.start ?? T0) - MIN;
  /** @type {Map<string, Turn>} */
  const byText = new Map();

  /**
   * Stores turns like the transcript does (seq per channel, write-through) and returns them.
   * @param {TurnSpec[]} specs
   */
  function add(specs) {
    return specs.map((s) => {
      const channelId = s.channelId ?? CH;
      const seq = (seqs.get(channelId) ?? store.turns.maxSeq(channelId)) + 1;
      seqs.set(channelId, seq);
      const ts = s.ts ?? lastTs + MIN;
      lastTs = ts;
      const t = turn({ id: `m${++n}`, by: s.by, text: s.text, ts, seq, channelId, ...s.extra });
      store.turns.upsert(t);
      byText.set(s.text, t);
      return t;
    });
  }

  /** `count` short human turns, `stepMs` apart. @param {number} count @param {number} [stepMs] */
  function chatter(count, stepMs = 10_000) {
    /** @type {(keyof typeof IDS)[]} */
    const who = ['alex', 'sam', 'lea', 'camille'];
    const base = lastTs;
    return add(Array.from({ length: count }, (_, i) => ({ by: who[i % who.length], text: `message numéro ${i + 1}`, ts: base + (i + 1) * stepMs })));
  }

  /** Runs the summary job with the virtual clock driven. @param {string} [channelId] */
  const summarize = (channelId = CH) => drive(clock, memory.maybeSummarize(channelId));

  /** The user message of the n-th chat call. @param {number} [i] */
  const userPrompt = (i = 0) => {
    const call = stub.calls.filter((c) => c.kind === 'chat')[i];
    const req = /** @type {ProviderChatRequest} */ (call.req);
    return req.messages[req.messages.length - 1].content;
  };

  /**
   * A fact row written directly (createdAt one day ago, expires in a day, first-hand), for the read-side tests.
   * @param {string} subject @param {string} text @param {Partial<import('../../src/store/repos').NewFact>} [f]
   */
  const fact = (subject, text, f = {}) => {
    const now = clock.now();
    return store.facts.insert({
      subject, origin: 'chat', category: 'jeux', text, sourceIds: ['m0'], conf: 1, createdAt: now - DAY, expiresAt: now + DAY, ...f,
    });
  };

  return {
    memory, store, clock, stub, people, lines, log, cfg, transcripts, add, chatter, summarize, userPrompt, byText, fact,
    get lastTs() {
      return lastTs;
    },
  };
}

module.exports = { CH, T0, MIN, DAY, IDS, paris, answer, makeMemory, drive };
