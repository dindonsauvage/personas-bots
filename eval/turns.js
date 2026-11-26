#!/usr/bin/env node
'use strict';
/**
 * Turn-taking evaluation (SPEC §22.2) and the addressing measurement (AMENDMENTS A8.2).
 *
 *   node eval/turns.js --run <dir> [--data <dir>] [--json]
 *       metrics of a sim run (sim/run.js shadow or closed), written to <dir>/turns.json:
 *       shadow: per-persona AUC / Brier / ECE of the live decision h ("speaks within H"), also month by month, volume
 *       (Σh/Σy per persona, A9.5; and the simulated/real messages per hour), latency KS per condition (per tick, and
 *       `latencyUncond`: realized bot latency vs the step-05 latency reference read from the corpus of --data),
 *       multi-responder rate vs real, settle accuracy and interruption rates (A9.5);
 *       closed: chain length distribution, cap hits and violations (posted messages, A9.5; plan time), bot share,
 *       cancels by reason, [rien] rate, bot messages vs the real persona humans of the same conversations (A9.5).
 *       `gates` holds the A9.5 definitions, `gatesOriginal` the §22.3 ones as first written (for information).
 *   node eval/turns.js --addressing [--split dev] [--data <dir>] [--out <file>] [--max-convs N]
 *       precision of the addressing rules on the corpus (A8.2: gate = precision at w ≥ 0.7 ≥ 0.75 on the dev split),
 *       per signal, with the "previous speaker" baseline, against two gold labels:
 *       - G1 "réponse masquée": a message that explicitly replies to another known person; the reply is hidden and the
 *         rules must name that person (the §7.4 check of step 03, per message);
 *       - G2 "qui répond": every burst; the addressees are the people who answer it (explicit reply to the burst
 *         within H, or one of the first two other speakers within H). Reply and mention signals are visible.
 *
 * Outputs carry numbers, ids and reasons only, never message text. Pure functions are exported for the tests.
 */
const fs = require('node:fs');
const path = require('node:path');
const { People } = require('../src/core/people');
const { analyze } = require('../src/core/addressing');
const { compileLexicons, isSpeech, speakerKey } = require('../src/core/scene');
const { openCorpus, getMeta, rowToTurn, TURN_COLUMNS } = require('../scripts/pipeline/lib/corpus');
const { readJsonIfExists, readJsonl, writeJson } = require('../scripts/pipeline/lib/common');

/** @typedef {import('../src/types').Turn} Turn */
/** @typedef {import('../src/types').Burst} Burst */
/** @typedef {import('../src/types').Addressing} Addressing */
/** @typedef {import('../src/store/db').Db} Db */

const REPO_ROOT = path.resolve(__dirname, '..');
const H_MS = 300_000;
/** Bursts (step 03): consecutive speech of one author at most this far apart. */
const BURST_GAP_MS = 60_000;
/** Turns of history loaded before a conversation (the rules look at ≤ 100 turns before a burst). */
const HISTORY_TURNS = 120;
/** A8.2 gate (kept for information since A9.5). */
const ADDRESSING_GATE = Object.freeze({ minW: 0.7, precision: 0.75 });
/**
 * A9.5 addressing gate, on G2p of the dev split: the precision of the inferred signals (a vocative name with a cue,
 * 0.7, and continuity, 0.6: what the rules read from the text, not a mention or a reply) ≥ the previous-speaker
 * baseline + 5 points; the explicit signals (mention, reply) are reported alongside.
 */
const ADDRESSING_GATE_A95 = Object.freeze({ gold: 'g2p', inferredMinW: 0.6, margin: 0.05 });
/** G2p: a target is present when he spoke in the channel at most this long before the burst (twin HERE, §8.7). */
const PRESENT_MS = 20 * 60_000;
/**
 * Signals reported by A8.2 / A9.5: name = vocative with a cue (0.7), bareName = bare vocative (0.5, A9.4), reference =
 * name 0.3 (informational).
 */
const SIGNALS = /** @type {const} */ (['mention', 'reply', 'botAlias', 'name', 'bareName', 'reference', 'continuity', 'followUp']);
/** A9.5: signals inferred from the text vs explicit ones. */
const INFERRED = new Set(['name', 'continuity', 'followUp']);
const EXPLICIT = new Set(['mention', 'reply']);

// ───────────────────────────── small statistics ─────────────────────────────

/** @param {number} x @param {number} [d] */
const round = (x, d = 4) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);

/**
 * ROC AUC by the rank statistic (ties get half credit); null without both classes.
 * @param {readonly number[]} scores @param {readonly (0|1|boolean)[]} labels
 * @returns {number|null}
 */
function auc(scores, labels) {
  const idx = scores.map((_, i) => i).sort((a, b) => scores[a] - scores[b]);
  let nPos = 0;
  let nNeg = 0;
  for (const y of labels) (y ? nPos++ : nNeg++);
  if (!nPos || !nNeg) return null;
  let rankSum = 0;
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && scores[idx[j + 1]] === scores[idx[i]]) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) if (labels[idx[k]]) rankSum += avgRank;
    i = j + 1;
  }
  return (rankSum - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

/** @param {readonly number[]} p @param {readonly (0|1|boolean)[]} y */
function brier(p, y) {
  if (!p.length) return null;
  let s = 0;
  for (let i = 0; i < p.length; i++) s += (p[i] - (y[i] ? 1 : 0)) ** 2;
  return s / p.length;
}

/**
 * Expected calibration error, `bins` equal-width bins on [0, 1].
 * @param {readonly number[]} p @param {readonly (0|1|boolean)[]} y @param {number} [bins]
 */
function ece(p, y, bins = 10) {
  if (!p.length) return null;
  const n = new Array(bins).fill(0);
  const sp = new Array(bins).fill(0);
  const sy = new Array(bins).fill(0);
  for (let i = 0; i < p.length; i++) {
    const b = Math.min(bins - 1, Math.max(0, Math.floor(p[i] * bins)));
    n[b]++;
    sp[b] += p[i];
    sy[b] += y[i] ? 1 : 0;
  }
  let e = 0;
  for (let b = 0; b < bins; b++) if (n[b]) e += (n[b] / p.length) * Math.abs(sp[b] / n[b] - sy[b] / n[b]);
  return e;
}

/**
 * Two-sample Kolmogorov–Smirnov statistic D; null when a sample is empty.
 * @param {readonly number[]} a @param {readonly number[]} b
 */
function ks(a, b) {
  if (!a.length || !b.length) return null;
  const x = [...a].sort((u, v) => u - v);
  const z = [...b].sort((u, v) => u - v);
  let i = 0;
  let j = 0;
  let d = 0;
  while (i < x.length && j < z.length) {
    const v = Math.min(x[i], z[j]);
    while (i < x.length && x[i] <= v) i++;
    while (j < z.length && z[j] <= v) j++;
    d = Math.max(d, Math.abs(i / x.length - j / z.length));
  }
  return d;
}

/** @param {readonly number[]} xs @param {number} q in [0, 1] */
function quantile(xs, q) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** @param {number} hit @param {number} n */
const ratio = (hit, n) => (n ? round(hit / n) : null);

// ───────────────────────────── corpus access (A8.2) ─────────────────────────────

/**
 * People of the corpus (as pipeline step 03 builds them): people.json, persona links (so a bot alias is never the
 * human), and the latest display name of every author (labels of mentions).
 * @param {string} dataDir @param {Pick<Db, 'all'>} db
 */
function corpusPeople(dataDir, db) {
  const file = readJsonIfExists(path.join(dataDir, 'identity', 'people.json'));
  if (!file) throw new Error('identity/people.json absent : lancez le pipeline (étape 02)');
  const personas = (file.persons ?? []).filter((/** @type {any} */ p) => p.personaId).map((/** @type {any} */ p) => ({ id: p.personaId, personId: p.personId }));
  const people = People.load(file, personas);
  for (const r of db.all(`SELECT author_id, value FROM author_names WHERE (author_id, last_ts) IN
      (SELECT author_id, max(last_ts) FROM author_names GROUP BY author_id) ORDER BY author_id, field = 'nick'`)) {
    people.rememberName(String(r.author_id), String(r.value));
  }
  return people;
}

/**
 * Transcript view over a list of turns (core/scene TranscriptLike): the rules only read turns before a burst
 * (they filter by seq), so the whole conversation can be loaded at once.
 * @param {Turn[]} turns ascending seq
 */
function listView(turns) {
  const byId = new Map(turns.map((t) => [t.id, t]));
  return {
    /** @param {number} seq */
    since: (seq) => {
      let lo = 0;
      let hi = turns.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (turns[mid].seq > seq) hi = mid;
        else lo = mid + 1;
      }
      return turns.slice(lo);
    },
    /** @param {string} id */
    get: (id) => byId.get(id) ?? null,
    version: turns.length ? turns[turns.length - 1].seq : 0,
  };
}

/** Speech of a human as step 03 defines it. @param {Turn} t */
const isHumanSpeech = (t) => isSpeech(t) && t.author.kind === 'human' && (t.text.trim() !== '' || t.media.length > 0);

/**
 * Bursts of a conversation (step 03 rules): consecutive human speech of one author (id and person), ≤ 60 s apart.
 * @param {Turn[]} turns
 * @returns {Turn[][]}
 */
function burstsOf(turns) {
  /** @type {Turn[][]} */
  const out = [];
  /** @type {Turn[]|null} */
  let cur = null;
  let key = '';
  for (const t of turns) {
    if (!isHumanSpeech(t)) continue;
    const k = `${t.author.id}|${t.author.personId ?? ''}`;
    if (cur && (k !== key || t.ts - cur[cur.length - 1].ts > BURST_GAP_MS)) cur = null;
    if (!cur) {
      cur = [];
      out.push(cur);
      key = k;
    }
    cur.push(t);
  }
  return out;
}

/**
 * Known person behind a turn author, or null.
 * @param {Turn['author']} a
 */
const personOf = (a) => (a.kind === 'human' ? a.personId ?? null : null);

/**
 * The person a message replies to (another known person), or null.
 * @param {Turn} m @param {ReturnType<typeof listView>} view @param {People} people
 */
function replyGold(m, view, people) {
  if (!m.replyTo) return null;
  const anchor = view.get(m.replyTo.id);
  const target = anchor ? personOf(anchor.author) : m.replyTo.authorId ? people.classify(m.replyTo.authorId, m.ts).personId ?? null : null;
  if (!target || target === m.author.personId) return null;
  return target;
}

/**
 * The last other speaker before `seq` (the "previous speaker" baseline), as a person id, or null.
 * @param {Turn[]} turns @param {number} seq @param {Turn['author']} self
 */
function previousSpeaker(turns, seq, self) {
  const key = speakerKey(self);
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.seq >= seq || !isSpeech(t) || t.author.kind === 'extbot') continue;
    if (speakerKey(t.author) === key) continue;
    return personOf(t.author);
  }
  return null;
}

/**
 * G2 gold: the people who answer a burst — an explicit reply to one of its messages within H, or one of the first
 * two other speakers within H.
 * @param {Turn[]} turns the conversation (ascending) @param {Turn[]} burst
 * @returns {Set<string>}
 */
function responders(turns, burst) {
  const ids = new Set(burst.map((t) => t.id));
  const author = burst[0].author;
  const self = personOf(author);
  const key = speakerKey(author);
  const end = burst[burst.length - 1].ts;
  const lastSeq = burst[burst.length - 1].seq;
  /** @type {Set<string>} */
  const out = new Set();
  /** @type {string[]} */
  const firstOthers = [];
  for (const t of turns) {
    if (t.seq <= lastSeq || !isHumanSpeech(t)) continue;
    if (t.ts - end > H_MS) break;
    if (speakerKey(t.author) === key) continue;
    const p = personOf(t.author);
    const k = speakerKey(t.author);
    if (!firstOthers.includes(k)) firstOthers.push(k);
    if (p && p !== self && (firstOthers.indexOf(k) < 2 || (t.replyTo && ids.has(t.replyTo.id)))) out.add(p);
  }
  return out;
}

/**
 * @typedef {object} SignalCount
 * @property {number} n  predictions
 * @property {number} hit  correct predictions
 */

/** @returns {Record<string, SignalCount>} */
const emptySignals = () => Object.fromEntries(SIGNALS.map((s) => [s, { n: 0, hit: 0 }]));

/**
 * The signal of one target: name 0.7 → `name`, a bare vocative (0.5, A9.4) → `bareName`, name 0.3 → `reference`.
 * @param {{ w: number, why: string }} e
 */
const signalOf = (e) => (e.why === 'name' ? (e.w >= 0.7 ? 'name' : e.w >= 0.45 ? 'bareName' : 'reference') : e.why);

/**
 * Accumulates the predictions of one addressing result against a gold set.
 * @param {{ signals: Record<string, SignalCount>, gate: SignalCount, any: SignalCount, top1: SignalCount, inferred: SignalCount,
 *   explicit: SignalCount }} acc
 * @param {Addressing} A
 * @param {Set<string>} gold
 * @param {(personId: string) => boolean} [keep]  targets taken into account (G2p: present ones)
 */
function score(acc, A, gold, keep = () => true) {
  let best = null;
  for (const [p, e] of Object.entries(A.humans)) {
    if (!keep(p)) continue;
    const sig = signalOf(e);
    const hit = gold.has(p) ? 1 : 0;
    const s = acc.signals[sig];
    if (s) {
      s.n++;
      s.hit += hit;
    }
    if (INFERRED.has(sig) && e.w >= ADDRESSING_GATE_A95.inferredMinW) {
      acc.inferred.n++;
      acc.inferred.hit += hit;
    }
    if (EXPLICIT.has(sig)) {
      acc.explicit.n++;
      acc.explicit.hit += hit;
    }
    if (e.w >= 0.6) {
      acc.any.n++;
      acc.any.hit += hit;
    }
    if (e.w >= ADDRESSING_GATE.minW) {
      acc.gate.n++;
      acc.gate.hit += hit;
    }
    if (e.w >= 0.6 && (!best || e.w > best.w)) best = { p, w: e.w };
  }
  if (best) {
    acc.top1.n++;
    acc.top1.hit += gold.has(best.p) ? 1 : 0;
  }
  let bots = 0;
  for (const e of Object.values(A.bots)) if (e.why === 'botAlias') bots++;
  return bots;
}

/** @returns {{ signals: Record<string, SignalCount>, gate: SignalCount, any: SignalCount, top1: SignalCount, inferred: SignalCount, explicit: SignalCount, items: number, baseline: SignalCount, botAlias: number }} */
const emptyAcc = () => ({
  signals: emptySignals(), gate: { n: 0, hit: 0 }, any: { n: 0, hit: 0 }, top1: { n: 0, hit: 0 }, inferred: { n: 0, hit: 0 },
  explicit: { n: 0, hit: 0 }, items: 0, baseline: { n: 0, hit: 0 }, botAlias: 0,
});

/**
 * Wilson 95 % interval of a proportion, or null without data.
 * @param {number} hit @param {number} n
 * @returns {[number, number]|null}
 */
function wilson(hit, n) {
  if (!n) return null;
  const z = 1.96;
  const p = hit / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [/** @type {number} */ (round(Math.max(0, c - h))), /** @type {number} */ (round(Math.min(1, c + h)))];
}

/** @param {SignalCount} c */
const prec = (c) => ({ n: c.n, precision: ratio(c.hit, c.n), ci95: wilson(c.hit, c.n) });

/**
 * Summary of an accumulator (precisions with Wilson 95 % intervals, counts).
 * @param {ReturnType<typeof emptyAcc>} acc
 */
function summarizeAcc(acc) {
  return {
    items: acc.items,
    gate: { minW: ADDRESSING_GATE.minW, ...prec(acc.gate), coverage: ratio(acc.gate.n, acc.items) },
    any06: prec(acc.any),
    top1: { ...prec(acc.top1), recall: ratio(acc.top1.hit, acc.items) },
    inferred: { minW: ADDRESSING_GATE_A95.inferredMinW, ...prec(acc.inferred), coverage: ratio(acc.inferred.n, acc.items) },
    explicit: prec(acc.explicit),
    signals: Object.fromEntries(Object.entries(acc.signals).map(([s, c]) => [s, prec(c)])),
    previousSpeaker: { ...prec(acc.baseline), coverage: ratio(acc.baseline.n, acc.items) },
    botAliasHits: acc.botAlias,
  };
}

/**
 * One conversation of the corpus: G1 per replying message, G2 per burst.
 * @param {Turn[]} turns history + conversation, ascending seq
 * @param {Set<string>} convIds message ids of the conversation itself
 * @param {People} people
 * @param {ReturnType<typeof compileLexicons>} lex
 * @param {{ g1: ReturnType<typeof emptyAcc>, g2: ReturnType<typeof emptyAcc>, g2p: ReturnType<typeof emptyAcc> }} acc
 * @param {(ev: { gold: 'g1'|'g2', turns: Turn[], A: Addressing, goldSet: Set<string>, prev: string|null, view: ReturnType<typeof listView> }) => void} [onItem]
 */
function evalConversation(turns, convIds, people, lex, acc, onItem) {
  const view = listView(turns);
  const conv = turns.filter((t) => convIds.has(t.id));
  const twin = () => /** @type {const} */ ('HERE');
  // G1: each message replying to another known person, reply hidden
  for (const m of conv) {
    if (!isHumanSpeech(m)) continue;
    const gold = replyGold(m, view, people);
    if (!gold) continue;
    const hidden = { ...m, replyTo: null };
    const burst = { channelId: m.channelId, authorId: m.author.id, turns: [hidden], startTs: m.ts, endTs: m.ts };
    const A = analyze(burst, view, people, twin, null, { lexicons: lex });
    const goldSet = new Set([gold]);
    acc.g1.items++;
    acc.g1.botAlias += score(acc.g1, A, goldSet);
    const prev = previousSpeaker(turns, m.seq, m.author);
    if (prev) {
      acc.g1.baseline.n++;
      if (prev === gold) acc.g1.baseline.hit++;
    }
    onItem?.({ gold: 'g1', turns: [hidden], A, goldSet, prev, view });
  }
  // G2: each burst, who answers it
  for (const b of burstsOf(conv)) {
    const burst = { channelId: b[0].channelId, authorId: b[0].author.id, turns: b, startTs: b[0].ts, endTs: b[b.length - 1].ts };
    const A = analyze(burst, view, people, twin, null, { lexicons: lex });
    const goldSet = responders(conv, b);
    acc.g2.items++;
    acc.g2.botAlias += score(acc.g2, A, goldSet);
    const prev = previousSpeaker(turns, b[0].seq, b[0].author);
    if (prev) {
      acc.g2.baseline.n++;
      if (goldSet.has(prev)) acc.g2.baseline.hit++;
    }
    // G2p: only the targets present in the channel (spoke ≤ PRESENT_MS before the burst), who could answer
    const present = presentBefore(turns, b[0]);
    if (Object.keys(A.humans).some((p) => present.has(p)) || (prev && present.has(prev))) acc.g2p.items++;
    acc.g2p.botAlias += score(acc.g2p, A, goldSet, (p) => present.has(p));
    if (prev && present.has(prev)) {
      acc.g2p.baseline.n++;
      if (goldSet.has(prev)) acc.g2p.baseline.hit++;
    }
    onItem?.({ gold: 'g2', turns: b, A, goldSet, prev, view });
  }
}

/**
 * Persons who spoke in the channel at most PRESENT_MS before a turn (the twin's HERE window, §8.7).
 * @param {Turn[]} turns ascending @param {Turn} first
 * @returns {Set<string>}
 */
function presentBefore(turns, first) {
  /** @type {Set<string>} */
  const out = new Set();
  let lo = 0;
  let hi = turns.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (turns[mid].seq < first.seq) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1; i >= 0; i--) {
    const t = turns[i];
    if (first.ts - t.ts > PRESENT_MS) break;
    const p = personOf(t.author);
    if (p && isSpeech(t)) out.add(p);
  }
  return out;
}

/**
 * A9.5 addressing gate from a measurement: inferred-signal precision on G2p ≥ the previous-speaker baseline + 5 points
 * (null when either is not measurable); the explicit signals and the A8.2 gate are reported alongside.
 * @param {{ g1: ReturnType<typeof summarizeAcc>, g2: ReturnType<typeof summarizeAcc>, g2p: ReturnType<typeof summarizeAcc> }} r
 */
function addressingGateA95(r) {
  const g = r[ADDRESSING_GATE_A95.gold === 'g2p' ? 'g2p' : 'g2'];
  const inferred = g.inferred.precision;
  const baseline = g.previousSpeaker.precision;
  const threshold = baseline === null ? null : round(baseline + ADDRESSING_GATE_A95.margin);
  return {
    gold: ADDRESSING_GATE_A95.gold,
    inferred: g.inferred,
    baseline: g.previousSpeaker,
    threshold,
    explicit: { all: g.explicit, mention: g.signals.mention, reply: g.signals.reply, botAliasHits: g.botAliasHits },
    ok: inferred === null || threshold === null ? null : inferred >= threshold,
    a82: { gold: 'g1', precision: r.g1.gate.precision, n: r.g1.gate.n, ok: r.g1.gate.precision === null ? null : r.g1.gate.precision >= ADDRESSING_GATE.precision },
  };
}

/**
 * A8.2 measurement over the conversations of one split.
 * @param {{ dataDir?: string, split?: string, maxConvs?: number|null, onItem?: Parameters<typeof evalConversation>[5],
 *   log?: (msg: string) => void }} [o]
 */
function addressingEval({ dataDir = path.join(REPO_ROOT, 'data'), split = 'dev', maxConvs = null, onItem, log = () => {} } = {}) {
  const db = openCorpus(path.join(dataDir, 'corpus', 'corpus.sqlite'), { readOnly: true });
  try {
    const people = corpusPeople(dataDir, db);
    const lex = compileLexicons(null);
    const guildId = String(getMeta(db, 'guildId') ?? '');
    const convs = db.all(`SELECT v.id, v.channel_id, c.parent_id FROM convs v JOIN channels c ON c.id = v.channel_id
      WHERE v.split = ? AND c.mined = 1 ORDER BY v.channel_id, v.start_ts`, split);
    const range = db.prepare('SELECT min(seq) lo, max(seq) hi FROM messages WHERE conv_id = ?');
    const rows = db.prepare(`SELECT ${TURN_COLUMNS} FROM messages m WHERE m.channel_id = ? AND m.seq BETWEEN ? AND ? ORDER BY m.seq`);
    const acc = { g1: emptyAcc(), g2: emptyAcc(), g2p: emptyAcc() };
    let done = 0;
    for (const c of convs) {
      if (maxConvs !== null && done >= maxConvs) break;
      const r = /** @type {any} */ (range.get(c.id));
      if (!r || r.lo === null) continue;
      const ch = { guildId, parentId: c.parent_id ? String(c.parent_id) : null };
      const turns = /** @type {Record<string, any>[]} */ (rows.all(c.channel_id, Number(r.lo) - HISTORY_TURNS, Number(r.hi))).map((x) => rowToTurn(x, ch));
      const ids = new Set(turns.filter((t) => t.seq >= Number(r.lo)).map((t) => t.id));
      evalConversation(turns, ids, people, lex, acc, onItem);
      done++;
      if (done % 200 === 0) log(`adressage : ${done}/${convs.length} conversations`);
    }
    const out = {
      version: 1,
      split,
      conversations: done,
      gate: { ...ADDRESSING_GATE, gold: 'g1' },
      presentMin: PRESENT_MS / 60_000,
      g1: summarizeAcc(acc.g1),
      g2: summarizeAcc(acc.g2),
      g2p: summarizeAcc(acc.g2p),
    };
    return { ...out, gateA95: addressingGateA95(out) };
  } finally {
    db.close();
  }
}

// ───────────────────────────── run metrics (§22.2) ─────────────────────────────

/** §22.3 turn-taking gates as first written (reported for information since A9.5). */
const TURN_GATES = Object.freeze({
  auc: 0.75, ece: 0.05, minPositives: 300, volume: [0.75, 1.25], ks: 0.2, multiResponderSlack: 0.05, settle: 0.95, chainP95: 3,
});
/**
 * AMENDMENTS A9.5 redefinitions:
 * - volume (shadow): Σh / Σy in [0.75, 1.25] for every active persona (≥ activeMinPositives positive ticks); closed runs:
 *   bot messages vs the real persona humans of the same conversations over the same hours, within ±25 %;
 * - settle: the bots' interruption rate (messages landing inside another author's real burst) ≤ the real persona
 *   humans' rate;
 * - latency: KS ≤ 0.2 against the step-05 reference (realized bot latency, `latencyUncond`);
 * - caps: counted on the messages actually posted;
 * - calibration unchanged (AUC ≥ 0.75, ECE ≤ 0.05, personas with ≥ 300 positives), also month by month (a persona-month
 *   with fewer than monthMinPositives positives is reported, not judged).
 * AMENDMENTS A10.5 / A11.7 (closed runs):
 * - personaShare: in all-bots closed runs, every persona posts ≥ personaShareMin of the bot messages; judge it on
 *   ~1000 runs: a thin persona's human is in the prefix of 0–1 of 50 random conversations, so 50 runs are noise;
 * - "no twin present" volume: the `--swap` closed runs (each persona replaces only its own human, every other human
 *   replayed) put the bots' total against the real persona humans' within closedVolume (the all-bots runs keep their
 *   ratio, reported with the runs that have / have no non-persona human after the prefix, since a dialogue between
 *   persona humans can only be a capped bot chain there).
 */
const TURN_GATES_A95 = Object.freeze({
  activeMinPositives: 50, volume: [0.75, 1.25], closedVolume: [0.75, 1.25], monthMinPositives: 50, personaShareMin: 0.04,
});
const MULTI_RESPONDER_MS = 30_000;
const MONTH_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' });
/** Paris month "YYYY-MM" of a UTC ms time. @param {number} ts */
const monthOf = (ts) => MONTH_FMT.format(new Date(ts)).slice(0, 7);

/**
 * A9.5 settle measure: the share of messages that land inside another author's real burst, i.e. between two speech
 * turns of one other author at most 60 s apart (step-03 bursts), the sender's own real turns (his teacher-forced
 * human, for a bot) skipped. Real persona humans' messages are judged against the real stream, the bots' (dry) sends
 * against the same stream, so both rates compare.
 * @param {Map<string, TurnRec[]>} idx  speech turns per channel, ascending ts
 * @param {Map<string, { ts: number, p: string }[]>} sends  bots' sends per channel
 * @param {(ts: number) => boolean} judged  messages taken into account (window, look-ahead)
 */
function interruptions(idx, sends, judged) {
  /** @type {Record<string, { bot: SignalCount, real: SignalCount }>} */
  const byPersona = {};
  const bot = { n: 0, hit: 0 };
  const real = { n: 0, hit: 0 };
  /** @param {string} p */
  const cell = (p) => (byPersona[p] ??= { bot: { n: 0, hit: 0 }, real: { n: 0, hit: 0 } });
  /**
   * @param {TurnRec[]} arr @param {number} before  index of the first turn after the message (prev = before − 1 …)
   * @param {number} from  index to look forward from @param {string} self  author key to skip
   */
  const inside = (arr, before, from, self) => {
    let i = before - 1;
    while (i >= 0 && arr[i].a === self) i--;
    let j = from;
    while (j < arr.length && arr[j].a === self) j++;
    return i >= 0 && j < arr.length && arr[i].a === arr[j].a && arr[j].ts - arr[i].ts <= BURST_GAP_MS;
  };
  for (const [ch, arr] of idx) {
    for (let k = 0; k < arr.length; k++) {
      const t = arr[k];
      if (!t.a.startsWith('tf:') || !judged(t.ts)) continue;
      const hit = inside(arr, k, k + 1, t.a) ? 1 : 0;
      real.n++;
      real.hit += hit;
      const c = cell(t.a.slice(3)).real;
      c.n++;
      c.hit += hit;
    }
    for (const s of sends.get(ch) ?? []) {
      if (!judged(s.ts)) continue;
      const j = after(arr, s.ts);
      const hit = inside(arr, j, j, `tf:${s.p}`) ? 1 : 0;
      bot.n++;
      bot.hit += hit;
      const c = cell(s.p).bot;
      c.n++;
      c.hit += hit;
    }
  }
  const rate = (/** @type {SignalCount} */ c) => ({ n: c.n, inside: c.hit, rate: ratio(c.hit, c.n) });
  return {
    bot: rate(bot),
    real: rate(real),
    byPersona: Object.fromEntries(Object.entries(byPersona).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([p, c]) => [p, { bot: rate(c.bot), real: rate(c.real) }])),
  };
}

/**
 * @typedef {{ id: string, ch: string, ts: number, a: string, sp: number, rt: string|null }} TurnRec
 * @typedef {{ id: string, ts: number, ch: string, why: string|null, burst: string[], end: number|null, author: string, reason: string,
 *   k?: number, cands: Record<string, Record<string, any>> }} TickRec
 * @typedef {{ id: string, p: string, ch: string, kind: string, cond: string, L: number, createdAt: number, sendAt: number, state: string,
 *   reason: string|null, parts: number, trace: string, anchor: string|null, sent: (number|null)[], ids?: string[] }} ClaimRec
 */

/**
 * Speech turns per channel and author key, ascending ts.
 * @param {TurnRec[]} turns
 */
function speechIndex(turns) {
  /** @type {Map<string, TurnRec[]>} channel → speech turns */
  const byCh = new Map();
  for (const t of turns) {
    if (!t.sp) continue;
    let arr = byCh.get(t.ch);
    if (!arr) byCh.set(t.ch, (arr = []));
    arr.push(t);
  }
  for (const arr of byCh.values()) arr.sort((x, y) => x.ts - y.ts);
  return byCh;
}

/** First index of `arr` (ascending ts) with ts > x. @param {readonly { ts: number }[]} arr @param {number} x */
function after(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].ts > x) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** @typedef {'addressed'|'engaged'|'cold'} LatencyCond */
/** @typedef {Record<LatencyCond, number[]>} LatencySamples */
/** @returns {LatencySamples} */
const emptyLatencies = () => ({ addressed: [], engaged: [], cold: [] });

/** Latency reference windows (pipeline step 05: rows only while P was active; "engaged" = posted ≤ 45 min before). */
const ACTIVE_MS = 7 * 86_400_000;
const ENGAGED_MS = 45 * 60_000;

/** Last index of `arr` (ascending) with value ≤ x, plus one. @param {readonly number[]} arr @param {number} x */
function upper(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] > x) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * The real latencies the bots should reproduce (the §9.1 latency model: pipeline step 05's definition, the very
 * distribution `timing.latency` samples), by condition: for every step-03 burst of the run's channels ending in
 * [fromTs, toTs − H], every person P of the run's personas other than its author, active on the server in the 7 days
 * before, whose first message in that channel after the burst comes within H: that delay. Condition: addressed (the
 * burst's offline address weight for P ≥ 0.7), engaged (P posted anywhere ≤ 45 min before), cold.
 * Unlike the per-tick latencies of shadowMetrics (P's first post after a settled tick, P evaluable), it keeps the
 * answers that came before the settle tick fired: those are merged into the tick's burst (P is then its author), so the
 * per-tick reference is conditioned on "no answer before the tick" while the sampled L is not (biased comparison).
 * @param {readonly { ch: string, author: string|null, end: number, addr: Record<string, { w?: number }> }[]} bursts
 * @param {Map<string, { all: number[], byCh: Map<string, number[]> }>} posts  person → speech message times, ascending
 * @param {{ channels: Set<string>, persons: readonly string[], fromTs: number, toTs: number, H?: number }} o
 * @returns {LatencySamples}
 */
function referenceLatencies(bursts, posts, { channels, persons, fromTs, toTs, H = H_MS }) {
  const out = emptyLatencies();
  /** @param {number[]} arr @param {number} lo @param {number} hi */
  const postedIn = (arr, lo, hi) => {
    const i = upper(arr, lo);
    return i < arr.length && arr[i] <= hi;
  };
  for (const b of bursts) {
    if (!channels.has(b.ch) || b.end < fromTs || b.end + H > toTs) continue;
    for (const p of persons) {
      if (p === b.author) continue;
      const mine = posts.get(p);
      if (!mine || !postedIn(mine.all, b.end - ACTIVE_MS, b.end)) continue;
      const arr = mine.byCh.get(b.ch) ?? [];
      const j = upper(arr, b.end);
      if (j >= arr.length || arr[j] - b.end > H) continue;
      const cond = (b.addr?.[p]?.w ?? 0) >= 0.7 ? 'addressed' : postedIn(mine.all, b.end - ENGAGED_MS, b.end) ? 'engaged' : 'cold';
      out[cond].push(arr[j] - b.end);
    }
  }
  return out;
}

/**
 * The latency reference of a shadow run from the corpus of `dataDir` (step-03 bursts and the persons' speech, as
 * pipeline step 05 reads them); null without a corpus. Numbers only.
 * @param {string} dataDir @param {any} run
 * @returns {LatencySamples|null}
 */
function loadLatencyReference(dataDir, run) {
  const file = path.join(dataDir, 'corpus', 'corpus.sqlite');
  if (!fs.existsSync(file)) return null;
  const H = (run.horizonSec ?? 300) * 1000;
  const persons = /** @type {string[]} */ ((run.personas ?? []).map((/** @type {any} */ p) => String(p.personId ?? '')).filter(Boolean));
  const channels = new Set(/** @type {string[]} */ ((run.channels ?? []).map(String)));
  if (!persons.length || !channels.size) return null;
  const db = openCorpus(file, { readOnly: true });
  try {
    const bursts = db.all('SELECT channel_id, person_id, end_ts, addr_json FROM bursts WHERE end_ts >= ? AND end_ts <= ? ORDER BY end_ts',
      run.fromTs, run.toTs - H)
      .filter((r) => channels.has(String(r.channel_id)))
      .map((r) => ({ ch: String(r.channel_id), author: r.person_id === null ? null : String(r.person_id), end: Number(r.end_ts), addr: r.addr_json ? JSON.parse(String(r.addr_json)) : {} }));
    /** @type {Map<string, { all: number[], byCh: Map<string, number[]> }>} */
    const posts = new Map(persons.map((p) => [p, { all: [], byCh: new Map() }]));
    // speech as step 05 counts it (any channel: "engaged" and "active" are guild-wide)
    for (const r of db.all(`SELECT person_id, channel_id, ts FROM messages WHERE author_kind = 'human' AND is_command = 0
        AND burst_id IS NOT NULL AND person_id IN (${persons.map(() => '?').join(', ')}) AND ts >= ? AND ts <= ? ORDER BY ts`,
    ...persons, run.fromTs - ACTIVE_MS, run.toTs)) {
      const mine = /** @type {{ all: number[], byCh: Map<string, number[]> }} */ (posts.get(String(r.person_id)));
      const ts = Number(r.ts);
      mine.all.push(ts);
      const ch = String(r.channel_id);
      let arr = mine.byCh.get(ch);
      if (!arr) mine.byCh.set(ch, (arr = []));
      arr.push(ts);
    }
    return referenceLatencies(bursts, posts, { channels, persons, fromTs: run.fromTs, toTs: run.toTs, H });
  } finally {
    db.close();
  }
}

/**
 * Realized bot latencies of a run: the first sent part of each sent reply claim − the end of the burst its tick
 * decided on, by claim condition (ticks whose label window H lies inside the replay).
 * @param {any} run @param {TickRec[]} ticks @param {ClaimRec[]} claims
 * @returns {LatencySamples}
 */
function realizedLatencies(run, ticks, claims) {
  const H = (run.horizonSec ?? 300) * 1000;
  const tickById = new Map(ticks.map((t) => [t.id, t]));
  const out = emptyLatencies();
  for (const c of claims) {
    if (c.kind !== 'reply' || c.state !== 'sent') continue;
    const t = tickById.get(c.trace);
    if (!t || t.end === null || t.end < run.fromTs || t.end + H > run.toTs) continue;
    const first = c.sent.find((x) => x !== null);
    if (first === undefined || first === null) continue;
    out[/** @type {LatencyCond} */ (c.cond)]?.push(first - t.end);
  }
  return out;
}

/**
 * Shadow metrics (§22.2, `--compose none`).
 * @param {any} run @param {TurnRec[]} turns @param {TickRec[]} ticks @param {ClaimRec[]} claims
 * @param {LatencySamples|null} [reference]  real latencies of the run's window (loadLatencyReference): adds the
 *   `latencyUncond` block and gate (realized bot latency vs the latency model's own reference)
 */
function shadowMetrics(run, turns, ticks, claims, reference = null) {
  const H = (run.horizonSec ?? 300) * 1000;
  /** @type {string[]} */
  const personas = (run.personas ?? []).map((/** @type {any} */ p) => String(p.id));
  const idx = speechIndex(turns);
  const inWindow = (/** @type {number} */ ts) => ts >= run.fromTs && ts < run.toTs;
  /** @type {Record<string, { h: number[], h0: number[], y: (0|1)[], m: string[], gates: Record<string, number> }>} */
  const per = Object.fromEntries(personas.map((p) => [p, { h: [], h0: [], y: [], m: [], gates: {} }]));
  /** @type {Record<string, number[]>} */
  const simL = { addressed: [], engaged: [], cold: [] };
  /** @type {Record<string, number[]>} */
  const realL = { addressed: [], engaged: [], cold: [] };
  let settleTicks = 0;
  let settleInside = 0;
  const multi = { ticks: 0, sim1: 0, sim2: 0, real1: 0, real2: 0 };
  /** @type {Map<string, { ts: number, p: string }[]>} channel → the bots' (dry) sends, ascending ts */
  const sends = new Map();
  for (const c of claims) {
    for (const ts of c.sent) {
      if (ts === null) continue;
      let arr = sends.get(c.ch);
      if (!arr) sends.set(c.ch, (arr = []));
      arr.push({ ts, p: c.p });
    }
  }
  for (const arr of sends.values()) arr.sort((x, y) => x.ts - y.ts);
  /** speech turns by id (a tick's burst → its turns without a scan of the channel) */
  const speechById = new Map(turns.filter((t) => t.sp).map((t) => [t.id, t]));
  for (const t of ticks) {
    const end = t.end;
    if (end === null || !inWindow(end)) continue;
    const chTurns = idx.get(t.ch) ?? [];
    const i0 = after(chTurns, end);
    // first post of each persona human within H after the burst
    /** @type {Map<string, number>} */
    const firstPost = new Map();
    for (let i = i0; i < chTurns.length && chTurns[i].ts - end <= H; i++) {
      const a = chTurns[i].a;
      if (a.startsWith('tf:') && !firstPost.has(a.slice(3))) firstPost.set(a.slice(3), chTurns[i].ts);
    }
    const lastBurst = t.burst.map((id) => speechById.get(id)).filter((x) => x && x.ch === t.ch).at(-1);
    // a label needs its whole look-ahead inside the replay: the run delivers no real turn after toTs
    /** @param {number} ms */
    const seen = (ms) => end + ms <= run.toTs;
    for (const [p, c] of Object.entries(t.cands)) {
      const acc = per[p];
      if (!acc) continue;
      if (c.g) {
        acc.gates[c.g] = (acc.gates[c.g] ?? 0) + 1;
        continue;
      }
      if (!seen(H)) continue;
      const posted = firstPost.get(p);
      acc.h.push(Number(c.h));
      acc.h0.push(Number(c.h0));
      acc.y.push(posted !== undefined ? 1 : 0);
      acc.m.push(monthOf(end));
      const cond = c.w >= 0.7 ? 'addressed' : c.e ? 'engaged' : 'cold';
      if (posted !== undefined) realL[cond].push(posted - end);
      if (c.f && typeof c.L === 'number' && c.c) simL[c.c]?.push(c.L);
    }
    // multi-responder (persona bots / persona humans, distinct, within 30 s of the burst)
    const burstAuthor = lastBurst?.a ?? '';
    const realResp = new Set();
    for (let i = i0; i < chTurns.length && chTurns[i].ts - end <= MULTI_RESPONDER_MS; i++) {
      const a = chTurns[i].a;
      if (a.startsWith('tf:') && a !== burstAuthor) realResp.add(a);
    }
    const chSends = sends.get(t.ch) ?? [];
    const simResp = new Set();
    for (let i = after(chSends, end); i < chSends.length && chSends[i].ts - end <= MULTI_RESPONDER_MS; i++) simResp.add(chSends[i].p);
    if (seen(MULTI_RESPONDER_MS)) {
      multi.ticks++;
      if (realResp.size >= 1) multi.real1++;
      if (realResp.size >= 2) multi.real2++;
      if (simResp.size >= 1) multi.sim1++;
      if (simResp.size >= 2) multi.sim2++;
    }
    // settle accuracy: the tick fired while the author's real burst was still going
    if (t.why === 'settle' && lastBurst && seen(BURST_GAP_MS)) {
      settleTicks++;
      for (let i = i0; i < chTurns.length; i++) {
        const n = chTurns[i];
        if (n.ts - end > BURST_GAP_MS) break;
        if (n.a !== lastBurst.a) break;
        if (n.ts > t.ts) {
          settleInside++;
          break;
        }
      }
    }
  }
  const hours = Math.max(1e-9, (run.toTs - run.fromTs) / 3_600_000);
  /** @type {Record<string, any>} */
  const byPersona = {};
  let simTotal = 0;
  let realTotal = 0;
  for (const p of personas) {
    const acc = per[p];
    const nPos = acc.y.filter((y) => y).length;
    const sim = claims.filter((c) => c.p === p && c.state === 'sent' && inWindow(c.sendAt)).reduce((s, c) => s + c.sent.filter((x) => x !== null).length, 0);
    const real = turns.filter((t) => t.sp && t.a === `tf:${p}` && inWindow(t.ts)).length;
    simTotal += sim;
    realTotal += real;
    byPersona[p] = {
      n: acc.h.length, nPos, base: ratio(nPos, acc.h.length),
      auc: round(auc(acc.h, acc.y) ?? NaN), brier: round(brier(acc.h, acc.y) ?? NaN), ece: round(ece(acc.h, acc.y) ?? NaN),
      aucModel: round(auc(acc.h0, acc.y) ?? NaN), meanH: round(acc.h.reduce((s, x) => s + x, 0) / (acc.h.length || 1)),
      volume: { simPerHour: round(sim / hours), realPerHour: round(real / hours), ratio: real ? round(sim / real) : null, sim, real },
      gates: acc.gates,
    };
  }
  const allH = personas.flatMap((p) => per[p].h);
  const allY = personas.flatMap((p) => per[p].y);
  /** @type {Record<string, any>} */
  const latency = {};
  for (const cond of ['addressed', 'engaged', 'cold']) {
    latency[cond] = {
      ks: round(ks(simL[cond], realL[cond]) ?? NaN), nSim: simL[cond].length, nReal: realL[cond].length,
      medianSimMs: quantile(simL[cond], 0.5), medianRealMs: quantile(realL[cond], 0.5),
    };
  }
  const multiResponder = {
    ticks: multi.ticks,
    sim: { anyRate: ratio(multi.sim1, multi.ticks), multiRate: ratio(multi.sim2, multi.ticks), multiGivenAny: ratio(multi.sim2, multi.sim1) },
    real: { anyRate: ratio(multi.real1, multi.ticks), multiRate: ratio(multi.real2, multi.ticks), multiGivenAny: ratio(multi.real2, multi.real1) },
  };
  const settle = { ticks: settleTicks, insideRealBurst: settleInside, accuracy: settleTicks ? round(1 - settleInside / settleTicks) : null };
  const volume = { simPerHour: round(simTotal / hours), realPerHour: round(realTotal / hours), ratio: realTotal ? round(simTotal / realTotal) : null };
  const pooled = { n: allH.length, auc: round(auc(allH, allY) ?? NaN), brier: round(brier(allH, allY) ?? NaN), ece: round(ece(allH, allY) ?? NaN) };
  /** @type {Record<string, any>|null} realized bot latency vs the latency model's reference (both keep the fast answers) */
  let latencyUncond = null;
  if (reference) {
    const sim = realizedLatencies(run, ticks, claims);
    latencyUncond = {};
    for (const cond of /** @type {LatencyCond[]} */ (['addressed', 'engaged', 'cold'])) {
      const s = sim[cond];
      const r = reference[cond];
      /** @param {number[]} xs @param {number} q */
      const ms = (xs, q) => round(quantile(xs, q) ?? NaN, 0);
      latencyUncond[cond] = {
        ks: round(ks(s, r) ?? NaN), nSim: s.length, nReal: r.length, medianSimMs: ms(s, 0.5), medianRealMs: ms(r, 0.5),
        p10SimMs: ms(s, 0.1), p10RealMs: ms(r, 0.1),
      };
    }
  }
  // §22.3 gates (personas with enough positives)
  const big = personas.filter((p) => byPersona[p].nPos >= TURN_GATES.minPositives);
  const g = TURN_GATES;
  const G = TURN_GATES_A95;
  const calOk = big.length ? big.every((p) => (byPersona[p].auc ?? 0) >= g.auc && (byPersona[p].ece ?? 1) <= g.ece) : null;
  const multiOk = multiResponder.sim.multiRate === null || multiResponder.real.multiRate === null ? null
    : multiResponder.sim.multiRate <= multiResponder.real.multiRate + g.multiResponderSlack;
  const latencyUncondOk = latencyUncond === null ? null : Object.values(latencyUncond).every((l) => l.ks === null || l.ks <= g.ks);
  const gatesOriginal = {
    calibration: { personas: big, ok: calOk },
    volume: volume.ratio === null ? null : volume.ratio >= g.volume[0] && volume.ratio <= g.volume[1],
    latency: Object.values(latency).every((l) => l.ks === null || l.ks <= g.ks),
    multiResponder: multiOk,
    settle: settle.accuracy === null ? null : settle.accuracy >= g.settle,
  };

  // A9.5 volume: Σh / Σy per active persona (calibration in the large of the live decision). With A11.7 personaScales
  // (run.json `scales`), h carries the persona's speak scale on purpose (A10.5: more active than its twin): the ratio
  // without it, Σ(h / speak) / Σy (approximate: the addressed floor and the 0.97 cap are not scaled), is the model's
  // calibration, gated as `volumeUnscaled`.
  /** @param {string} p */
  const speakOf = (p) => {
    const s = Number(run.scales?.[p]?.speak ?? 1);
    return Number.isFinite(s) && s > 0 ? s : 1;
  };
  /** @type {Record<string, { sumH: number|null, sumY: number, ratio: number|null, speak: number, ratioUnscaled: number|null, active: boolean }>} */
  const volByPersona = {};
  for (const p of personas) {
    const acc = per[p];
    const sumH = acc.h.reduce((s, x) => s + x, 0);
    const sumY = byPersona[p].nPos;
    const speak = speakOf(p);
    volByPersona[p] = {
      sumH: round(sumH), sumY, ratio: sumY ? round(sumH / sumY) : null, speak,
      ratioUnscaled: sumY ? round(sumH / speak / sumY) : null, active: sumY >= G.activeMinPositives,
    };
  }
  const active = personas.filter((p) => volByPersona[p].active);
  /** @param {'ratio'|'ratioUnscaled'} k */
  const inBand = (k) => (active.length ? active.every((p) => { const r = volByPersona[p][k]; return r !== null && r >= G.volume[0] && r <= G.volume[1]; }) : null);
  const volumeA95 = {
    activeMinPositives: G.activeMinPositives, band: G.volume, active, byPersona: volByPersona, ok: inBand('ratio'), okUnscaled: inBand('ratioUnscaled'),
  };

  // calibration month by month (same personas)
  const months = [...new Set(personas.flatMap((p) => per[p].m))].sort();
  /** @type {Record<string, Record<string, { n: number, nPos: number, auc: number|null, ece: number|null, meanH: number|null, rate: number|null, ok: boolean|null }>>} */
  const monthly = {};
  for (const p of big) {
    const acc = per[p];
    monthly[p] = {};
    for (const mo of months) {
      const ix = acc.m.map((x, i) => (x === mo ? i : -1)).filter((i) => i >= 0);
      const h = ix.map((i) => acc.h[i]);
      const y = ix.map((i) => acc.y[i]);
      const nPos = y.filter((v) => v).length;
      const a = round(auc(h, y) ?? NaN);
      const e = round(ece(h, y) ?? NaN);
      monthly[p][mo] = {
        n: ix.length, nPos, auc: a, ece: e, meanH: ix.length ? round(h.reduce((s, x) => s + x, 0) / ix.length) : null,
        rate: ratio(nPos, ix.length),
        ok: nPos < G.monthMinPositives ? null : (a ?? 0) >= g.auc && (e ?? 1) <= g.ece,
      };
    }
  }
  const judgedMonths = Object.values(monthly).flatMap((m) => Object.values(m)).filter((c) => c.ok !== null);
  const calibrationMonthly = {
    personas: big, months, monthMinPositives: G.monthMinPositives, byPersona: monthly,
    ok: judgedMonths.length ? judgedMonths.every((c) => c.ok) : null,
  };

  // A9.5 settle: interruption rates (bots' sends vs real persona humans), messages with their whole 60 s look-ahead
  const interruption = interruptions(idx, sends, (ts) => inWindow(ts) && ts + BURST_GAP_MS <= run.toTs);
  const gates = {
    calibration: { personas: big, ok: calOk },
    calibrationMonthly: calibrationMonthly.ok,
    volume: volumeA95.ok,
    volumeUnscaled: volumeA95.okUnscaled,
    latency: latencyUncondOk,
    multiResponder: multiOk,
    settle: interruption.bot.rate === null || interruption.real.rate === null ? null : interruption.bot.rate <= interruption.real.rate,
  };
  return {
    hours: round(hours, 2), pooled, byPersona, volume, volumeA95, latency, ...(latencyUncond ? { latencyUncond } : {}), multiResponder,
    settle, interruption, calibrationMonthly, gates, gatesOriginal,
  };
}

/** Bot author key of a recorded turn (sim/corpus.js authorKey). @param {string} a */
const isBotKey = (a) => a.startsWith('p:');
/** A turn that resets the Director's chain counters (director.js humanLike: humans, teacher-forced turns). @param {string} a */
const isHumanLikeKey = (a) => a.startsWith('h:') || a.startsWith('tf:') || a === 'u';

/**
 * Chain depth of every bot message of a run (§8.4): the `k` of the tick that planned its claim + 1, k being the
 * Director's count of consecutive bot bursts since the last human turn (0 at a human tick). A message whose planning
 * tick is unknown (late answer, initiative, records without part ids) has no depth.
 * @param {TickRec[]} ticks @param {ClaimRec[]} claims
 * @returns {(t: TurnRec) => number|null}
 */
function depthIndex(ticks, claims) {
  const tickById = new Map(ticks.map((t) => [t.id, t]));
  /** @type {Map<string, number>} message id → depth */
  const byId = new Map();
  /** @type {Map<string, number>} "<persona>|<ts>" → depth (records without part ids) */
  const byTs = new Map();
  for (const c of claims) {
    const tk = tickById.get(c.trace);
    if (!tk) continue;
    const d = (tk.k ?? 0) + 1;
    for (const id of c.ids ?? []) byId.set(id, d);
    for (const ts of c.sent ?? []) if (ts !== null) byTs.set(`${c.p}|${ts}`, d);
  }
  return (t) => byId.get(t.id) ?? byTs.get(`${t.a.slice(2)}|${t.ts}`) ?? null;
}

/**
 * Closed-run metrics (§22.2): chains, caps, bot share, cancels, `[rien]`.
 * - `chains`: per episode (the bot messages between two human turns), the deepest bot→bot continuation (§8.4 k + 1 of
 *   the planning tick, at most the episode's bot bursts in a row): what the chain cap bounds and the "chain p95 ≤ 3"
 *   gate measures. Answers to earlier human messages that land one after the other are depth 1 each.
 * - `consecutive`: per episode, the bot bursts in a row (author changes) whatever planned them (descriptive; it can
 *   exceed maxChain without any cap being broken, e.g. three humans each answered late).
 * - `violations`: what the engine must never do: plan a claim on a bot burst at k ≥ maxChain or after
 *   maxBotMsgsWithoutHuman bot messages (§8.4, checked at plan time like the Director: `chain`, `botMsgs`), post more
 *   than maxBotMsgsWithoutHuman bot messages without a human turn whatever planned them (C6 hard cap, outcome level:
 *   `botMsgsSent`, e.g. a claim planned below the cap whose parts carry the episode over it), more replies per rolling
 *   hour than the persona or channel cap (§8.6; G14: the caps count replies — one per claim — not their messages).
 * - `volume` (A9.5, with a reference): the bot messages of the run vs the real persona humans' messages of the same
 *   conversation over the same hours (after the prefix), per persona too, with the non-persona humans' count.
 * - `byPersona`: the run's bot messages per persona (A11.7 shares); `reactionsByPersona` (null for runs that did not
 *   record them) and `openersByPersona` (sent initiative claims, WP17).
 * @param {any} run @param {TurnRec[]} turns @param {TickRec[]} ticks @param {ClaimRec[]} claims
 * @param {ClosedReference|null} [reference]  loadClosedReferences
 * @param {{ p: string }[]|null} [reactions]  reactions.jsonl
 */
function closedMetrics(run, turns, ticks, claims, reference = null, reactions = null) {
  const start = run.startTs ?? -Infinity;
  const all = [...turns].sort((x, y) => x.ts - y.ts);
  const speech = all.filter((t) => t.sp && t.ts > start);
  const isBot = isBotKey;
  const depthOf = depthIndex(ticks, claims);
  const maxChain = run.maxChain ?? 4;
  const maxBotMsgsCap = run.maxBotMsgsWithoutHuman ?? 6;
  /** @type {number[]} */
  const chains = [];
  /** @type {number[]} */
  const consecutive = [];
  let chain = 0;
  /** @type {number|null} */
  let depth = null;
  let prevBot = null;
  let botMsgs = 0;
  let maxBotMsgs = 0;
  /** episodes with more bot messages than maxBotMsgsWithoutHuman */
  let botMsgsOver = 0;
  const close = () => {
    if (!chain) return;
    if (botMsgs > maxBotMsgsCap) botMsgsOver++;
    consecutive.push(chain);
    // a claim planned deep in a chain may land after a human turn (its episode is then shorter than its depth)
    chains.push(depth === null ? chain : Math.min(chain, depth));
  };
  // a sent opener (§16) starts a new episode, as the Director resets its chain counters there (WP17, signed off by its
  // review): its first message closes the previous episode and counts as the first bot message of the new one
  const openerFirst = new Set(claims.filter((c) => c.kind === 'initiative' && c.ids?.length).map((c) => /** @type {string[]} */ (c.ids)[0]));
  for (const t of speech) {
    if (isBot(t.a) && openerFirst.has(t.id)) {
      close();
      chain = 0;
      depth = null;
      prevBot = null;
      botMsgs = 0;
    }
    if (isBot(t.a)) {
      if (t.a !== prevBot) chain++;
      prevBot = t.a;
      botMsgs++;
      maxBotMsgs = Math.max(maxBotMsgs, botMsgs);
      const d = depthOf(t);
      if (d !== null) depth = Math.max(depth ?? 0, d);
    } else {
      close();
      chain = 0;
      depth = null;
      prevBot = null;
      botMsgs = 0;
    }
  }
  close();
  // rolling-hour caps on the bot replies (G14: core/claims.js — the §8.6 hourly caps count replies, one per claim, not
  // their messages): a later part of a claim (its message id, or its persona and send time for records without ids) is
  // not counted; a bot message tied to no claim counts as one reply
  const caps = run.caps ?? { personaPerHour: 12, channelPerHour: 30, serverPerHour: 60 };
  /** @type {Set<string>} */
  const laterIds = new Set();
  /** @type {Set<string>} */
  const laterTs = new Set();
  /** @type {Set<string>} */
  const firstTs = new Set();
  for (const c of claims) {
    (c.ids ?? []).forEach((/** @type {string} */ id, /** @type {number} */ i) => { if (i > 0) laterIds.add(id); });
    (c.sent ?? []).forEach((/** @type {number|null} */ ts, /** @type {number} */ i) => {
      if (ts !== null) (i > 0 ? laterTs : firstTs).add(`${c.p}|${ts}`);
    });
  }
  /** @param {TurnRec} t */
  const laterPart = (t) => laterIds.has(t.id) || (laterTs.has(`${t.a.slice(2)}|${t.ts}`) && !firstTs.has(`${t.a.slice(2)}|${t.ts}`));
  const botTs = speech.filter((t) => isBot(t.a) && !laterPart(t));
  let personaHour = 0;
  let channelHour = 0;
  for (let i = 0; i < botTs.length; i++) {
    let jc = i;
    while (jc > 0 && botTs[i].ts - botTs[jc - 1].ts < 3_600_000) jc--;
    channelHour = Math.max(channelHour, i - jc + 1);
    const same = botTs.slice(jc, i + 1).filter((x) => x.a === botTs[i].a).length;
    personaHour = Math.max(personaHour, same);
  }
  // plan-time checks, as the Director applies them (§8.4: on a bot burst, k ≥ maxChain or too many bot messages)
  const byId = new Map(all.map((t) => [t.id, t]));
  /**
   * Bot messages since the last human-like turn or sent opener (included), as of `ts` (the Director's
   * botMsgsSinceHuman). @param {number} ts
   */
  const botMsgsAt = (ts) => {
    let n = 0;
    for (let i = after(all, ts) - 1; i >= 0 && !isHumanLikeKey(all[i].a); i--) {
      if (isBot(all[i].a)) n++;
      if (openerFirst.has(all[i].id)) break;
    }
    return n;
  };
  let chainCapBroken = 0;
  let botMsgsCapBroken = 0;
  for (const tk of ticks) {
    if (!Object.values(tk.cands ?? {}).some((c) => c.cl)) continue;
    const burst = (tk.burst ?? []).map((id) => byId.get(id)).filter((t) => t && t.sp);
    const botBurst = burst.length > 0 && burst.every((t) => isBot(/** @type {TurnRec} */ (t).a));
    if (!botBurst) continue;
    if ((tk.k ?? 0) >= maxChain) chainCapBroken++;
    if (botMsgsAt(tk.ts) >= maxBotMsgsCap) botMsgsCapBroken++;
  }
  // records whose bot messages cannot be tied to their planning ticks (older runs): the chains themselves
  const mapped = speech.some((t) => isBot(t.a) && depthOf(t) !== null);
  const violations = {
    chain: mapped ? chainCapBroken : chains.filter((c) => c > maxChain).length,
    botMsgs: botMsgsCapBroken,
    botMsgsSent: botMsgsOver,
    personaPerHour: personaHour > caps.personaPerHour ? 1 : 0,
    channelPerHour: channelHour > caps.channelPerHour ? 1 : 0,
  };
  /** @type {Record<string, number>} */
  const cancels = {};
  /** @type {Record<string, number>} */
  const failures = {};
  let rien = 0;
  let composed = 0;
  for (const c of claims) {
    if (c.state === 'cancelled') cancels[c.reason ?? '?'] = (cancels[c.reason ?? '?'] ?? 0) + 1;
    if (c.state === 'failed') failures[c.reason ?? '?'] = (failures[c.reason ?? '?'] ?? 0) + 1;
    if (c.state === 'sent' || String(c.reason ?? '').startsWith('silence:')) composed++;
    if (/^silence:\[?rien/.test(String(c.reason ?? ''))) rien++;
  }
  const reasons = {};
  for (const t of ticks) /** @type {any} */ (reasons)[t.reason.startsWith('winner') ? 'winner' : t.reason] = (/** @type {any} */ (reasons)[t.reason.startsWith('winner') ? 'winner' : t.reason] ?? 0) + 1;
  const end = run.endTs ?? Infinity;
  /** @type {Record<string, number>} bot messages per persona (the whole run) */
  const byPersona = {};
  for (const id of run.personaIds ?? []) byPersona[id] = 0;
  for (const t of botTs) byPersona[t.a.slice(2)] = (byPersona[t.a.slice(2)] ?? 0) + 1;
  /** @type {Record<string, number>} */
  const botInWindow = {};
  for (const t of botTs) if (t.ts <= end) botInWindow[t.a.slice(2)] = (botInWindow[t.a.slice(2)] ?? 0) + 1;
  const volume = reference ? {
    bot: botTs.filter((t) => t.ts <= end).length, real: reference.realPersonaMsgs, hours: run.hours ?? null,
    otherHumans: reference.otherHumanMsgs ?? null,
    byPersona: Object.fromEntries([...new Set([...Object.keys(reference.byPersona ?? {}), ...Object.keys(botInWindow), ...(run.personaIds ?? [])])].sort()
      .map((p) => [p, { bot: botInWindow[p] ?? 0, real: reference.byPersona?.[p] ?? 0 }])),
  } : null;
  /** @type {Record<string, number>|null} */
  let reactionsByPersona = null;
  if (reactions) {
    reactionsByPersona = {};
    for (const r of reactions) reactionsByPersona[r.p] = (reactionsByPersona[r.p] ?? 0) + 1;
  }
  /** @type {Record<string, number>} */
  const openersByPersona = {};
  for (const c of claims) if (c.kind === 'initiative' && (c.sent?.length ?? 0) > 0) openersByPersona[c.p] = (openersByPersona[c.p] ?? 0) + 1;
  return {
    ...(volume ? { volume } : {}),
    byPersona, swap: run.swap === true, reactionsByPersona, openersByPersona, hours: run.hours ?? null,
    chains, consecutive, botMsgs: botTs.length, speech: speech.length, botShare: ratio(botTs.length, speech.length),
    maxBotMsgsWithoutHuman: maxBotMsgs, maxPersonaPerHour: personaHour, maxChannelPerHour: channelHour, violations,
    capHits: { chainCap: /** @type {any} */ (reasons)['chain-cap'] ?? 0, humanIdle: /** @type {any} */ (reasons)['human-idle'] ?? 0,
      capsGate: ticks.reduce((s, t) => s + Object.values(t.cands ?? {}).filter((c) => c.g === 'caps').length, 0) },
    cancels, failures, rien, composed, tickReasons: reasons,
  };
}

/**
 * Aggregates closed runs.
 * @param {ReturnType<typeof closedMetrics>[]} list
 */
function aggregateClosed(list) {
  /** @param {number[]} xs */
  const distribution = (xs) => {
    /** @type {Record<string, number>} */
    const d = {};
    for (const c of xs) d[c] = (d[c] ?? 0) + 1;
    return d;
  };
  /** @param {number[]} xs */
  const max = (xs) => xs.reduce((m, x) => Math.max(m, x), 0);
  const chains = list.flatMap((m) => m.chains);
  const consecutive = list.flatMap((m) => m.consecutive ?? m.chains);
  const dist = distribution(chains);
  /** @param {(m: ReturnType<typeof closedMetrics>) => Record<string, number>} f */
  const sumMap = (f) => {
    /** @type {Record<string, number>} */
    const out = {};
    for (const m of list) for (const [k, v] of Object.entries(f(m))) out[k] = (out[k] ?? 0) + v;
    return out;
  };
  const violations = sumMap((m) => m.violations);
  const runsWithViolation = list.filter((m) => Object.values(m.violations).some((v) => v > 0)).length;
  // A9.5 caps on the messages actually posted; the plan-time checks (WP11's first definition) stay reported
  const runsWithPostedViolation = list.filter((m) => m.violations.botMsgsSent + m.violations.personaPerHour + m.violations.channelPerHour > 0).length;
  const runsWithPlanViolation = list.filter((m) => m.violations.chain + m.violations.botMsgs + m.violations.personaPerHour + m.violations.channelPerHour > 0).length;
  const bot = list.reduce((s, m) => s + m.botMsgs, 0);
  const speech = list.reduce((s, m) => s + m.speech, 0);
  const composed = list.reduce((s, m) => s + m.composed, 0);
  const p95 = quantile(chains, 0.95);
  // A9.5 closed volume: bot messages vs the real persona humans of the same conversations, same hours
  const withRef = list.filter((m) => m.volume);
  /** @param {readonly ReturnType<typeof closedMetrics>[]} ms */
  const volOf = (ms) => {
    const b = ms.reduce((s, m) => s + /** @type {any} */ (m.volume).bot, 0);
    const r = ms.reduce((s, m) => s + /** @type {any} */ (m.volume).real, 0);
    return { runs: ms.length, bot: b, real: r, ratio: r ? round(b / r) : null };
  };
  const volBot = volOf(withRef).bot;
  const volReal = volOf(withRef).real;
  const hours = withRef.reduce((s, m) => s + (/** @type {{ hours: number|null }} */ (m.volume).hours ?? 0), 0);
  const volRatio = volReal ? round(volBot / volReal) : null;
  /** @type {Record<string, { bot: number, real: number, ratio: number|null }>} */
  const volByPersona = {};
  for (const m of withRef) {
    for (const [p, v] of Object.entries(/** @type {any} */ (m.volume).byPersona ?? {})) {
      const e = volByPersona[p] ?? (volByPersona[p] = { bot: 0, real: 0, ratio: null });
      e.bot += v.bot;
      e.real += v.real;
    }
  }
  for (const e of Object.values(volByPersona)) e.ratio = e.real ? round(e.bot / e.real) : null;
  const known = withRef.filter((m) => /** @type {any} */ (m.volume).otherHumans !== null && /** @type {any} */ (m.volume).otherHumans !== undefined);
  const volume = withRef.length ? {
    runs: withRef.length, bot: volBot, real: volReal, hours,
    botPerHour: hours ? round(volBot / hours) : null, realPerHour: hours ? round(volReal / hours) : null, ratio: volRatio,
    runsWithoutRealPersona: withRef.filter((m) => /** @type {{ real: number }} */ (m.volume).real === 0).length,
    byPersona: Object.fromEntries(Object.entries(volByPersona).sort(([a], [b]) => (a < b ? -1 : 1))),
    ...(known.length ? {
      withOtherHumans: volOf(known.filter((m) => /** @type {any} */ (m.volume).otherHumans > 0)),
      withoutOtherHumans: volOf(known.filter((m) => /** @type {any} */ (m.volume).otherHumans === 0)),
    } : {}),
  } : null;
  const B = TURN_GATES_A95.closedVolume;
  const chainP95 = p95 === null ? null : p95 <= TURN_GATES.chainP95;
  // A10.5 / A11.7: every persona's share of the bot messages (all-bots runs only: a --swap run has one bot)
  const swap = list.length > 0 && list.every((m) => m.swap);
  /** @type {Record<string, number>} */
  const botsBy = {};
  for (const m of list) for (const [p, n] of Object.entries(m.byPersona ?? {})) botsBy[p] = (botsBy[p] ?? 0) + n;
  const totalBots = Object.values(botsBy).reduce((s, n) => s + n, 0);
  const shares = Object.fromEntries(Object.entries(botsBy).sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, n]) => [p, { bot: n, share: ratio(n, totalBots) }]));
  const minShare = !swap && totalBots ? Math.min(...Object.values(shares).map((s) => /** @type {number} */ (s.share))) : null;
  // reactions (runs that recorded them) and sent openers, per persona (A11.7, WP17)
  const withReactions = list.filter((m) => m.reactionsByPersona);
  const reactions = withReactions.length ? { runs: withReactions.length, byPersona: sumMap((m) => m.reactionsByPersona ?? {}) } : null;
  const runHours = list.reduce((s, m) => s + (m.hours ?? 0), 0);
  const openersBy = sumMap((m) => m.openersByPersona ?? {});
  const openers = {
    total: Object.values(openersBy).reduce((s, n) => s + n, 0), byPersona: openersBy,
    perDay: runHours ? round(Object.values(openersBy).reduce((s, n) => s + n, 0) / (runHours / 24)) : null,
  };
  return {
    runs: list.length,
    swap,
    reactions,
    openers,
    chainLength: { n: chains.length, distribution: dist, p95, max: max(chains) },
    consecutiveBotBursts: { n: consecutive.length, distribution: distribution(consecutive), p95: quantile(consecutive, 0.95), max: max(consecutive) },
    capHits: sumMap((m) => m.capHits),
    violations, runsWithViolation, runsWithPostedViolation, runsWithPlanViolation,
    botShare: ratio(bot, speech),
    maxBotMsgsWithoutHuman: max(list.map((m) => m.maxBotMsgsWithoutHuman)),
    cancels: sumMap((m) => m.cancels), failures: sumMap((m) => m.failures),
    rienRate: ratio(list.reduce((s, m) => s + m.rien, 0), composed),
    ...(volume ? { volume } : {}),
    personaShare: { min: minShare, threshold: TURN_GATES_A95.personaShareMin, byPersona: shares },
    gates: {
      capViolations: runsWithPostedViolation === 0,
      chainP95,
      volume: volRatio === null ? null : volRatio >= B[0] && volRatio <= B[1],
      personaShare: minShare === null ? null : minShare >= TURN_GATES_A95.personaShareMin,
    },
    gatesOriginal: { capViolations: runsWithPlanViolation === 0, chainP95 },
  };
}

/**
 * @typedef {object} ClosedReference
 * @property {number} realPersonaMsgs  the run's persona humans' speech messages after the prefix
 * @property {Record<string, number>} [byPersona]  the same per persona id
 * @property {number} [otherHumanMsgs]  the other humans' (no persona of the run) speech messages over the same span
 */

/**
 * A9.5 closed-run volume reference: per run, the real persona humans' speech messages of the run's conversation after
 * the prefix (startTs, endTs], per persona, and the other humans' count, from the corpus of `dataDir` (null without a
 * corpus). Counts only.
 * @param {string} dataDir @param {any[]} runs  run.json contents
 * @returns {(ClosedReference|null)[]|null}
 */
function loadClosedReferences(dataDir, runs) {
  const file = path.join(dataDir, 'corpus', 'corpus.sqlite');
  if (!fs.existsSync(file)) return null;
  const db = openCorpus(file, { readOnly: true });
  try {
    // one pass over the corpus for every conversation of the runs (it has no conv_id index)
    const convIds = [...new Set(runs.filter((r) => r.convId !== undefined).map((r) => Number(r.convId)))];
    /** @type {Map<number, { p: string|null, ts: number }[]>} */
    const byConv = new Map(convIds.map((c) => [c, []]));
    for (let i = 0; i < convIds.length; i += 500) {
      const chunk = convIds.slice(i, i + 500);
      if (!chunk.length) continue;
      for (const r of db.all(`SELECT conv_id, person_id, ts FROM messages WHERE conv_id IN (${chunk.map(() => '?').join(', ')})
          AND author_kind = 'human' AND is_command = 0 AND burst_id IS NOT NULL`, ...chunk)) {
        byConv.get(Number(r.conv_id))?.push({ p: r.person_id === null ? null : String(r.person_id), ts: Number(r.ts) });
      }
    }
    return runs.map((run) => {
      /** @type {Map<string, string>} personId → persona id */
      const personaOf = new Map((run.personas ?? []).filter((/** @type {any} */ p) => p.personId).map((/** @type {any} */ p) => [String(p.personId), String(p.id)]));
      if (run.convId === undefined || run.startTs === undefined || run.endTs === undefined || !personaOf.size) return null;
      /** @type {Record<string, number>} */
      const byPersona = {};
      let real = 0;
      let others = 0;
      for (const m of byConv.get(Number(run.convId)) ?? []) {
        if (!(m.ts > Number(run.startTs) && m.ts <= Number(run.endTs))) continue;
        const p = m.p === null ? undefined : personaOf.get(m.p);
        if (p) {
          byPersona[p] = (byPersona[p] ?? 0) + 1;
          real++;
        } else others++;
      }
      return { realPersonaMsgs: real, byPersona, otherHumanMsgs: others };
    });
  } finally {
    db.close();
  }
}

/** @param {string} dir */
function readRun(dir) {
  const run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  const reactionsFile = path.join(dir, 'reactions.jsonl');
  return {
    run,
    turns: /** @type {TurnRec[]} */ (readJsonl(path.join(dir, 'turns.jsonl'))),
    ticks: /** @type {TickRec[]} */ (readJsonl(path.join(dir, 'ticks.jsonl'))),
    claims: /** @type {ClaimRec[]} */ (readJsonl(path.join(dir, 'claims.jsonl'))),
    /** older runs did not record them */
    reactions: /** @type {{ p: string }[]|null} */ (fs.existsSync(reactionsFile) ? readJsonl(reactionsFile) : null),
  };
}

/**
 * Metrics of a run directory (sim/run.js): a shadow run, a closed run, or a set of closed runs (runs.json).
 * @param {string} dir
 * @param {{ dataDir?: string|null }} [o]  dataDir: the data dir whose corpus gives a shadow run its latency reference
 *   (`latencyUncond`); none: only the per-tick latencies
 * @returns {any}  { version, mode, shadow } or { version, mode, closed }
 */
function runMetrics(dir, { dataDir = null } = {}) {
  const multi = path.join(dir, 'runs.json');
  if (fs.existsSync(multi)) {
    const { runs } = JSON.parse(fs.readFileSync(multi, 'utf8'));
    const all = runs.map((/** @type {any} */ r) => readRun(path.join(dir, r.dir)));
    const refs = dataDir ? loadClosedReferences(dataDir, all.map((/** @type {any} */ x) => x.run)) : null;
    const list = all.map((/** @type {any} */ x, /** @type {number} */ i) => closedMetrics(x.run, x.turns, x.ticks, x.claims, refs?.[i] ?? null, x.reactions));
    return { version: 1, mode: 'closed', closed: aggregateClosed(list) };
  }
  const x = readRun(dir);
  if (x.run.mode === 'shadow') {
    const reference = dataDir ? loadLatencyReference(dataDir, x.run) : null;
    return { version: 1, mode: 'shadow', from: x.run.from, to: x.run.to, model: x.run.model, shadow: shadowMetrics(x.run, x.turns, x.ticks, x.claims, reference) };
  }
  const refs = dataDir ? loadClosedReferences(dataDir, [x.run]) : null;
  return { version: 1, mode: 'closed', closed: aggregateClosed([closedMetrics(x.run, x.turns, x.ticks, x.claims, refs?.[0] ?? null, x.reactions)]) };
}

/** @param {any} r */
function formatRunMetrics(r) {
  /** @param {any} v */
  const f = (v) => (v === null || v === undefined || Number.isNaN(v) ? '-' : String(v));
  /** @param {any} ok */
  const g = (ok) => (ok === null ? 'n/a' : ok ? 'OK' : 'NON');
  if (r.mode === 'shadow') {
    const s = r.shadow;
    const lines = [`shadow ${r.from} → ${r.to} (${s.hours} h), modèle ${r.model}`];
    lines.push(`  regroupé : AUC ${f(s.pooled.auc)}, Brier ${f(s.pooled.brier)}, ECE ${f(s.pooled.ece)} (n=${s.pooled.n})`);
    for (const [p, m] of Object.entries(s.byPersona)) {
      lines.push(`  ${p.padEnd(12)} n=${String(m.n).padStart(5)} pos=${String(m.nPos).padStart(4)} AUC ${f(m.auc)} (modèle ${f(m.aucModel)}) Brier ${f(m.brier)} ECE ${f(m.ece)} volume ${f(m.volume.sim)}/${f(m.volume.real)} (×${f(m.volume.ratio)})`);
    }
    lines.push(`  volume : ${f(s.volume.simPerHour)} msg/h simulés vs ${f(s.volume.realPerHour)} réels (×${f(s.volume.ratio)}) → ${g(s.gates.volume)}`);
    for (const [c, l] of Object.entries(s.latency)) lines.push(`  latence ${c.padEnd(9)} : KS ${f(l.ks)} (n sim ${l.nSim}, réel ${l.nReal}; médianes ${f(l.medianSimMs)} / ${f(l.medianRealMs)} ms)`);
    if (s.latencyUncond) {
      for (const [c, l] of Object.entries(s.latencyUncond)) {
        lines.push(`  latence réalisée vs référence (étape 05) ${c.padEnd(9)} : KS ${f(l.ks)} (n sim ${l.nSim}, réel ${l.nReal}; médianes ${f(l.medianSimMs)} / ${f(l.medianRealMs)} ms; p10 ${f(l.p10SimMs)} / ${f(l.p10RealMs)} ms)`);
      }
      lines.push(`  latence réalisée vs référence KS ≤ ${TURN_GATES.ks} → ${g(s.gates.latency)}`);
    }
    lines.push(`  multi-répondants (≥ 2 en 30 s) : sim ${f(s.multiResponder.sim.multiRate)} vs réel ${f(s.multiResponder.real.multiRate)} → ${g(s.gates.multiResponder)}`);
    lines.push(`  settle (d'origine) : ${f(s.settle.accuracy)} (${s.settle.insideRealBurst}/${s.settle.ticks} ticks dans une vraie rafale) → ${g(s.gatesOriginal.settle)}`);
    lines.push(`  interruptions (A9.5) : bots ${f(s.interruption.bot.rate)} (${s.interruption.bot.inside}/${s.interruption.bot.n}) vs vrais humains des personas ${f(s.interruption.real.rate)} (${s.interruption.real.inside}/${s.interruption.real.n}) → ${g(s.gates.settle)}`);
    for (const [p, v] of Object.entries(s.volumeA95.byPersona)) {
      const sc = v.speak !== undefined && v.speak !== 1 ? ` ; sans l'échelle speak ×${v.speak} : ${f(v.ratioUnscaled)}` : '';
      lines.push(`  Σh/Σy ${p.padEnd(12)} ${f(v.sumH)} / ${v.sumY} = ${f(v.ratio)}${sc}${v.active ? '' : ' (inactive)'}`);
    }
    lines.push(`  volume A9.5 (Σh/Σy dans [${TURN_GATES_A95.volume.join(', ')}] pour les personas actives : ${s.volumeA95.active.join(', ') || '-'}) → ${g(s.gates.volume)} ; sans les échelles personaScales (calibration du modèle) → ${g(s.gates.volumeUnscaled)} ; volume d'origine → ${g(s.gatesOriginal.volume)}`);
    lines.push(`  calibration (personas ≥ ${TURN_GATES.minPositives} positifs : ${s.gates.calibration.personas.join(', ') || '-'}) → ${g(s.gates.calibration.ok)} ; mois par mois → ${g(s.gates.calibrationMonthly)}`);
    for (const [p, ms] of Object.entries(s.calibrationMonthly.byPersona)) {
      for (const [mo, c] of Object.entries(/** @type {Record<string, any>} */ (ms))) {
        lines.push(`    ${p} ${mo} : n=${c.n} pos=${c.nPos} AUC ${f(c.auc)} ECE ${f(c.ece)} (h moyen ${f(c.meanH)}, taux ${f(c.rate)}) → ${g(c.ok)}`);
      }
    }
    lines.push(`  latence A9.5 (réalisée vs référence étape 05) → ${g(s.gates.latency)} ; latence par tick (d'origine) → ${g(s.gatesOriginal.latency)}`);
    return lines.join('\n');
  }
  const c = r.closed;
  return [
    `closed : ${c.runs} run(s)`,
    `  chaînes (profondeur bot→bot) : n=${c.chainLength.n}, p95 ${f(c.chainLength.p95)}, max ${c.chainLength.max}, distribution ${JSON.stringify(c.chainLength.distribution)} → p95 ≤ ${TURN_GATES.chainP95} ${g(c.gates.chainP95)}`,
    `  rafales de bots d'affilée : p95 ${f(c.consecutiveBotBursts?.p95)}, max ${c.consecutiveBotBursts?.max ?? '-'}, distribution ${JSON.stringify(c.consecutiveBotBursts?.distribution ?? {})}`,
    `  violations de plafond : ${JSON.stringify(c.violations)} ; messages postés (A9.5) : ${c.runsWithPostedViolation} run(s) → ${g(c.gates.capViolations)} ; au moment du plan (d'origine) : ${c.runsWithPlanViolation} run(s) → ${g(c.gatesOriginal.capViolations)}`,
    `  plafonds atteints : ${JSON.stringify(c.capHits)} ; bots sans humain max ${c.maxBotMsgsWithoutHuman}`,
    c.volume ? `  volume${c.swap ? ' sans jumeau (--swap, A11.7)' : ' A9.5'} : ${c.volume.bot} messages de bots vs ${c.volume.real} des vrais humains des personas (mêmes conversations, ${f(c.volume.hours)} h) = ×${f(c.volume.ratio)} → ${g(c.gates.volume)}` : '  volume A9.5 : pas de référence (--data sans corpus)',
    ...(c.volume?.withOtherHumans ? [`    runs avec d'autres humains après le préfixe : ${c.volume.withOtherHumans.runs} (×${f(c.volume.withOtherHumans.ratio)}) ; sans : ${c.volume.withoutOtherHumans.runs} (×${f(c.volume.withoutOtherHumans.ratio)})`] : []),
    ...(c.volume?.byPersona ? [`    par persona (bots/réels) : ${Object.entries(c.volume.byPersona).map(([p, v]) => `${p} ${v.bot}/${v.real}`).join(' · ')}`] : []),
    ...(c.personaShare?.min !== null && c.personaShare?.min !== undefined ? [`  part de chaque persona dans les messages de bots (A10.5 ≥ ${c.personaShare.threshold}) : min ${f(c.personaShare.min)} ; ${Object.entries(c.personaShare.byPersona).map(([p, s]) => `${p} ${f(s.share)}`).join(' · ')} → ${g(c.gates.personaShare)}`] : []),
    ...(c.reactions ? [`  réactions des bots : ${Object.entries(c.reactions.byPersona).map(([p, n]) => `${p} ${n}`).join(' · ') || '0'}`] : []),
    ...(c.openers?.total ? [`  initiatives envoyées : ${c.openers.total} (${f(c.openers.perDay)}/jour) ; ${Object.entries(c.openers.byPersona).map(([p, n]) => `${p} ${n}`).join(' · ')}`] : []),
    `  part des bots ${f(c.botShare)} ; [rien] ${f(c.rienRate)}`,
    `  annulations : ${JSON.stringify(c.cancels)} ; échecs : ${JSON.stringify(c.failures)}`,
  ].join('\n');
}

// ───────────────────────────── CLI ─────────────────────────────

/**
 * @param {readonly string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ run: string|null, addressing: boolean, split: string, data: string, out: string|null, json: boolean, maxConvs: number|null }} */
  const a = { run: null, addressing: false, split: 'dev', data: path.join(REPO_ROOT, 'data'), out: null, json: false, maxConvs: null };
  /** @param {number} i @param {string} name */
  const value = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`argument manquant après ${name}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--run': a.run = path.resolve(value(i++, arg)); break;
      case '--addressing': a.addressing = true; break;
      case '--split': a.split = value(i++, arg); break;
      case '--data': a.data = path.resolve(value(i++, arg)); break;
      case '--out': a.out = path.resolve(value(i++, arg)); break;
      case '--json': a.json = true; break;
      case '--max-convs': {
        const v = value(i++, arg);
        const n = Math.floor(Number(v));
        if (v.trim() === '' || !Number.isFinite(n) || n < 1) throw new Error(`${arg} : entier positif attendu (${v})`);
        a.maxConvs = n;
        break;
      }
      default: throw new Error(`option inconnue : ${arg}`);
    }
  }
  if (!a.run && !a.addressing) throw new Error('usage : node eval/turns.js --run <dossier> | --addressing [--split dev]');
  return a;
}

/** @param {ReturnType<typeof addressingEval>} r */
function formatAddressing(r) {
  /** @param {{ precision: number|null, n: number, ci95: [number, number]|null }} c */
  const p = (c) => `${c.precision ?? '-'} [${c.ci95 ? c.ci95.join('–') : '-'}] (n=${c.n})`;
  /** @param {ReturnType<typeof summarizeAcc>} g @param {string} title */
  const block = (g, title) => {
    const lines = [`${title} : ${g.items} cas`];
    lines.push(`  règles w ≥ ${g.gate.minW} : précision ${p(g.gate)}, couverture ${g.gate.coverage ?? '-'}`);
    lines.push(`  règles w ≥ 0.6 : précision ${p(g.any06)} ; top-1 rappel ${g.top1.recall ?? '-'}`);
    lines.push(`  signaux déduits (nom 0.7 + continuité) : précision ${p(g.inferred)}, couverture ${g.inferred.coverage ?? '-'} ; explicites (mention, réponse) : ${p(g.explicit)}`);
    for (const [s, c] of Object.entries(g.signals)) lines.push(`  signal ${s.padEnd(10)} : précision ${p(c)}`);
    lines.push(`  base « locuteur précédent » : précision ${p(g.previousSpeaker)}, couverture ${g.previousSpeaker.coverage ?? '-'}`);
    lines.push(`  alias de bot détectés : ${g.botAliasHits}`);
    return lines.join('\n');
  };
  const gate = r.g1.gate.precision;
  const a = r.gateA95 ?? addressingGateA95(r);
  return [
    `adressage (A8.2 / A9.5), split ${r.split}, ${r.conversations} conversations`,
    block(r.g1, 'G1 réponse explicite masquée'),
    block(r.g2, 'G2 qui répond (H = 300 s)'),
    block(r.g2p, `G2p qui répond, cibles présentes (≤ ${r.presentMin} min)`),
    `porte A9.5 (${a.gold}) : signaux déduits ${p(a.inferred)} ≥ locuteur précédent ${a.baseline.precision ?? '-'} + ${ADDRESSING_GATE_A95.margin} = ${a.threshold ?? '-'} → ${a.ok === null ? 'n/a' : a.ok ? 'OK' : 'NON'} ; explicites : mention ${p(a.explicit.mention)}, réponse ${p(a.explicit.reply)}`,
    `porte A8.2 (pour information) : précision G1 à w ≥ ${r.gate.minW} = ${gate ?? '-'} (seuil ${r.gate.precision}, n=${r.g1.gate.n}) → ${gate !== null && gate >= r.gate.precision ? 'OK' : 'NON'}`,
  ].join('\n');
}

/** @param {readonly string[]} argv */
function main(argv) {
  const a = parseArgs(argv);
  if (a.addressing) {
    const r = addressingEval({ dataDir: a.data, split: a.split, maxConvs: a.maxConvs, log: (m) => process.stderr.write(`${m}\n`) });
    if (a.out) writeJson(a.out, r);
    process.stdout.write(`${a.json ? JSON.stringify(r, null, 2) : formatAddressing(r)}\n`);
  }
  if (a.run) {
    const r = runMetrics(a.run, { dataDir: a.data });
    writeJson(path.join(a.run, 'turns.json'), r);
    process.stdout.write(`${a.json ? JSON.stringify(r, null, 2) : formatRunMetrics(r)}\n`);
  }
}

module.exports = {
  auc, brier, ece, ks, quantile, round, wilson,
  corpusPeople, listView, burstsOf, replyGold, previousSpeaker, responders, presentBefore, evalConversation, addressingEval,
  formatAddressing, shadowMetrics, closedMetrics, aggregateClosed, runMetrics, formatRunMetrics, parseArgs,
  referenceLatencies, loadLatencyReference, realizedLatencies, interruptions, loadClosedReferences, addressingGateA95, monthOf,
  ADDRESSING_GATE, ADDRESSING_GATE_A95, TURN_GATES, TURN_GATES_A95, SIGNALS, H_MS, PRESENT_MS,
};

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
