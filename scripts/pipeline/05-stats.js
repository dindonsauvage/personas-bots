'use strict';
/**
 * Step 05 (SPEC §20, §21): data/stats/<personId>.json for every person of people.json, data/stats/_global.json,
 * and a numbers-only data/stats/_report.md. Train split and mined channels only.
 *
 * - recency: weight 0.5^(age / 540 d) before the end of the train window, or all-time (weight 1, halfLifeDays null)
 *   for a person with fewer than 500 messages in those 540 days; the addressed / engaged / cold latency distributions
 *   use their own half-life of 180 d (AMENDMENTS A9.2: answer speeds drift faster than style), validated on the last
 *   train quarter (the report compares half-lives by KS against that quarter's real latencies; test is never read);
 * - shrinkage toward the server (all persons pooled): rates (k + 50μ)/(n + 50), distributions per component,
 *   quantile curves blended with weight n/(n + 30);
 * - latency rows: a burst by someone else → P's first message in that channel within H = 300 s; condition
 *   addressed (P's address weight ≥ 0.7) / engaged (P posted anywhere ≤ 45 min before) / cold; rows only while P
 *   was active on the server in the previous 7 days (§8.3), in train conversations, never in a low-data person's
 *   hold-out conversations for that person (his messages there are test);
 * - late answers: explicitly addressed (≥ 0.9), no answer within H, an answer to that person in the channel within 8 h;
 * - affinity: P's reply edges to Q (step 03) / Q's bursts while P was engaged (±45 min), normalized to mean 1,
 *   shrunk n/(n + 50);
 * - reactions: per message seen while P was engaged, by reaction class of its burst (§15); the pile-on lift is
 *   relative to the class rate (lib/stats pileOnLiftOf); G9 review: also per message P did not see while engaged
 *   (perIdle, lurking reactions) and that rate per unit of P's online probability (idleAround), all with their own
 *   recency half-life (REACTION_HALF_LIFE_DAYS);
 * - style rates from lib/style.js (the post-processing's own helpers);
 * - G10: the opener table (`openers`: first words and first two words, the server's vocabulary and the person's own,
 *   lib/stats openerShares) and how the person writes two sentences in one message (`joins`).
 */
const fs = require('node:fs');
const path = require('node:path');
const { PersonStatsSchema, GlobalStatsSchema, parseOrThrow } = require('../../src/data/schemas');
const { People } = require('../../src/core/people');
const { foldPair } = require('../../src/core/normalize');
const { analyzeTurn, compileLexicons } = require('../../src/core/scene');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, writeJson, writeFileAtomic, progress,
  parisMidnight, addDays, lowerBound, upperBound, round, clamp, DAY_MS,
} = require('./lib/common');
const { openCorpus, getMeta } = require('./lib/corpus');
const { messageStyle } = require('./lib/style');
const { PersonAcc, Counter, finalizeStats, onlineRaw, meanArrays, bucketShares, Sample, CTX_TYPES } = require('./lib/stats');
const { TRAIN_END } = require('./04-split');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../src/types').Turn} Turn */

const H_MS = 300_000;
const ENGAGED_MS = 45 * 60_000;
const ACTIVE_MS = 7 * DAY_MS;
const LATE_MAX_MS = 8 * 3_600_000;
const LATE_MIN_MS = 5 * 60_000;
const OVERLAP_MS = 10_000;
const HALF_LIFE_DAYS = 540;
/** A9.2: half-life of the latency distributions (persons with a recency window only). */
const LATENCY_HALF_LIFE_DAYS = 180;
/**
 * G9 review: half-life of the reaction rates (perSeen, perIdle, class lifts, emojis). Reactions took off recently (one
 * person's per-message rate ×10 in a year), so the 540-day weights kept the rates 3–4 × under the last train quarter's:
 * rates estimated before that quarter with HL 45 / 90 / 180 / 365 / 540 days, against the quarter's real reactions (train
 * split, 11 persons): absolute error 196 / 113 / 295 / 486 / 560 reactions — 90 days.
 */
const REACTION_HALF_LIFE_DAYS = 90;
/** A9.2 validation: half-lives compared on the last train quarter (null = all-time). */
const LATENCY_HL_CANDIDATES = Object.freeze([null, 540, 365, 180, 90]);
/** First day of the last train quarter (TRAIN_END = 2026-06-30). */
const LAST_QUARTER_FROM = '2026-04-01';
/** A (person, condition) cell enters the validation with at least this many latencies in the quarter. */
const VALIDATION_MIN_ROWS = 30;
const RECENT_MIN = 500;
const SETTLE_MIN_BURSTS = 20;
const LATENCY_CONDS = /** @type {const} */ (['addressed', 'engaged', 'cold']);

/**
 * Two-sample KS statistic between a weighted reference sample and an unweighted one (sup |F_ref − F_val|).
 * @param {readonly number[]} ref @param {readonly number[]} refW @param {readonly number[]} val
 * @returns {number|null}
 */
function weightedKs(ref, refW, val) {
  if (!ref.length || !val.length) return null;
  const order = ref.map((_, i) => i).sort((a, b) => ref[a] - ref[b]);
  const W = refW.reduce((s, w) => s + w, 0);
  if (!(W > 0)) return null;
  const v = [...val].sort((a, b) => a - b);
  let i = 0;
  let j = 0;
  let cw = 0;
  let d = 0;
  while (i < order.length || j < v.length) {
    const x = Math.min(i < order.length ? ref[order[i]] : Infinity, j < v.length ? v[j] : Infinity);
    while (i < order.length && ref[order[i]] <= x) cw += refW[order[i++]];
    while (j < v.length && v[j] <= x) j++;
    d = Math.max(d, Math.abs(cw / W - j / v.length));
  }
  return d;
}

/**
 * A9.2 validation of the latency half-life: per person (with a recency window) and condition, the latencies before
 * the last train quarter weighted 0.5^(age / HL) at the quarter's start, against the real latencies of the quarter
 * (KS); pooled = mean KS weighted by the quarter's rows. Train rows only.
 * @param {{ p: string, cond: string, end: number, L: number }[]} rows
 * @param {number} qFrom  quarter start (UTC ms)
 * @param {number} qTo  quarter end (exclusive)
 * @returns {{ candidates: { halfLifeDays: number|null, pooledKs: number|null, cells: number, rows: number }[],
 *   cells: { personId: string, cond: string, n: number, ks: Record<string, number|null> }[] }}
 */
function validateLatencyHalfLife(rows, qFrom, qTo) {
  /** @type {Map<string, { ref: number[], refTs: number[], val: number[] }>} */
  const cells = new Map();
  for (const r of rows) {
    if (r.end >= qTo) continue;
    const k = `${r.p}|${r.cond}`;
    let c = cells.get(k);
    if (!c) cells.set(k, (c = { ref: [], refTs: [], val: [] }));
    if (r.end < qFrom) {
      c.ref.push(r.L);
      c.refTs.push(r.end);
    } else {
      c.val.push(r.L);
    }
  }
  /** @type {{ personId: string, cond: string, n: number, ks: Record<string, number|null> }[]} */
  const out = [];
  for (const [k, c] of [...cells.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (c.val.length < VALIDATION_MIN_ROWS || c.ref.length < VALIDATION_MIN_ROWS) continue;
    const [personId, cond] = k.split('|');
    /** @type {Record<string, number|null>} */
    const ks = {};
    for (const hl of LATENCY_HL_CANDIDATES) {
      const w = c.refTs.map((ts) => (hl === null ? 1 : Math.pow(0.5, (qFrom - ts) / (hl * DAY_MS))));
      const v = weightedKs(c.ref, w, c.val);
      ks[String(hl ?? 'tout')] = v === null ? null : round(v, 4);
    }
    out.push({ personId, cond, n: c.val.length, ks });
  }
  const candidates = LATENCY_HL_CANDIDATES.map((hl) => {
    let s = 0;
    let n = 0;
    for (const c of out) {
      const v = c.ks[String(hl ?? 'tout')];
      if (v === null || v === undefined) continue;
      s += v * c.n;
      n += c.n;
    }
    return { halfLifeDays: hl, pooledKs: n ? round(s / n, 4) : null, cells: out.length, rows: n };
  });
  return { candidates, cells: out };
}

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m04 = requireManifest(ctx.args.dataDir, '04', '05');
  const post = path.join(__dirname, '..', '..', 'src', 'post');
  const inputs = {
    split: m04.outputHash,
    people: hashFile(ctx.paths.people),
    // G10: the opener keys (post/tics.js openerKeys) are measured here too
    code: codeHash(baseSources(__filename, path.join(post, 'text.js'), path.join(post, 'idiolect.js'), path.join(post, 'tics.js'))),
  };
  return { hash: hashJson(inputs), inputs };
}

/** Monday-based week number of a Paris date. @param {string} date "YYYY-MM-DD" */
function weekOf(date) {
  const [y, m, d] = date.split('-').map(Number);
  return Math.floor((Date.UTC(y, m - 1, d) / DAY_MS + 3) / 7);
}

/** At least one value of the ascending array within [lo, hi]. @param {Float64Array} arr @param {number} lo @param {number} hi */
function hasIn(arr, lo, hi) {
  const i = lowerBound(arr, lo);
  return i < arr.length && arr[i] <= hi;
}

/** @param {number[]} xs */
const sortedF64 = (xs) => Float64Array.from(xs).sort();

/**
 * @typedef {object} AnswerList  P's explicit answers (reply, mention, vocative name) in one channel, in time order
 * @property {number[]} ts  start of P's answering burst
 * @property {string[]} dst  user id answered
 * @property {(string|null)[]} dstPerson  person answered, when known
 * @property {number[]} id  P's burst id
 */

/**
 * Late answer (§8.5) to a burst that ended at `end`: index in `list` of P's first explicit answer to the burst's
 * author within `maxMs`, or -1. The author is matched by person when known: one person can post from several
 * accounts (Deleted User overrides), and a name edge points to the person's first account.
 * @param {AnswerList} list
 * @param {number} end
 * @param {{ personId: string|null, userId: string }} target
 * @param {number} maxMs
 */
function findLateAnswer(list, end, target, maxMs) {
  for (let x = upperBound(list.ts, end); x < list.ts.length && list.ts[x] - end <= maxMs; x++) {
    if (target.personId ? list.dstPerson[x] === target.personId : list.dst[x] === target.userId) return x;
  }
  return -1;
}

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} fp
 */
async function run(ctx, fp) {
  const { log } = ctx;
  const db = openCorpus(ctx.paths.corpus, { readOnly: false });
  try {
    if (getMeta(db, 'step04') !== getMeta(db, 'epoch')) throw new Error('l\'étape 04 n\'a pas tourné sur ce corpus : relancez-la');
    const peopleJson = readJsonIfExists(ctx.paths.people);
    if (!peopleJson) throw new Error('identity/people.json absent : relancez l\'étape 02');
    /** @type {{ personId: string, userIds: string[], personaId: string|null }[]} */
    const persons = peopleJson.persons;
    const people = People.load(peopleJson, persons.filter((p) => p.personaId).map((p) => ({ id: /** @type {string} */ (p.personaId), personId: p.personId })));
    const lex = compileLexicons(null);
    const refTs = parisMidnight(addDays(TRAIN_END, 1));
    const recentFrom = refTs - HALF_LIFE_DAYS * DAY_MS;
    // speech = the messages step 03 put in a burst (human, not a command, with text or media)
    const speechMined = `m.author_kind = 'human' AND m.is_command = 0 AND m.burst_id IS NOT NULL AND c.mined = 1`;

    // ── recency weighting per person
    /** @type {Map<string, number>} */
    const recent = new Map(db.all(`SELECT m.person_id AS p, count(*) AS n FROM messages m JOIN channels c ON c.id = m.channel_id
      WHERE ${speechMined} AND m.split = 'train' AND m.person_id IS NOT NULL AND m.ts >= ? GROUP BY m.person_id`, recentFrom)
      .map((r) => [String(r.p), Number(r.n)]));
    /** @type {Map<string, number|null>} */
    const halfLife = new Map(persons.map((p) => [p.personId, (recent.get(p.personId) ?? 0) >= RECENT_MIN ? HALF_LIFE_DAYS : null]));
    /** @param {string} p @param {number} ts */
    const weight = (p, ts) => {
      const hl = halfLife.get(p);
      return hl ? Math.pow(0.5, Math.max(0, refTs - ts) / (hl * DAY_MS)) : 1;
    };
    /** A9.2: the latency distributions' own half-life (persons with a recency window). @param {string} p @param {number} ts */
    const latencyWeight = (p, ts) => (halfLife.get(p) ? Math.pow(0.5, Math.max(0, refTs - ts) / (LATENCY_HALF_LIFE_DAYS * DAY_MS)) : 1);
    /** G9 review: the reactions' own half-life (persons with a recency window). @param {string} p @param {number} ts */
    const reactionWeight = (p, ts) => (halfLife.get(p) ? Math.pow(0.5, Math.max(0, refTs - ts) / (REACTION_HALF_LIFE_DAYS * DAY_MS)) : 1);
    /** @type {{ p: string, cond: string, end: number, L: number }[]} latency rows of the A9.2 validation */
    const latencyRows = [];
    /** @param {string} p @returns {(week: number) => number} */
    const weekWeight = (p) => (week) => weight(p, (week * 7 - 3 + 3.5) * DAY_MS);

    /** @type {Map<string, PersonAcc>} */
    const accs = new Map(persons.map((p) => [p.personId, new PersonAcc()]));
    const server = new PersonAcc();
    /** @type {Map<string, string>} user id → personId (persons only) */
    const personOfUser = new Map(persons.flatMap((p) => p.userIds.map((u) => /** @type {[string, string]} */ ([u, p.personId]))));

    // ── pass A: the persons' own messages (style, intra-burst gaps, aliases used)
    const prog = progress(log, 'statistiques : messages', 200_000);
    /** @type {Map<string, Map<string, number>>} person → "channel|10-min window" → messages */
    const windows = new Map(persons.map((p) => [p.personId, new Map()]));
    let prev = { burst: -1, ts: 0 };
    const msgStmt = db.prepare(`SELECT m.ts, m.edited_ts, m.paris_date, m.paris_how, m.person_id, m.text, m.media_json,
        m.mentions_json, m.burst_id, m.channel_id FROM messages m JOIN channels c ON c.id = m.channel_id
      WHERE ${speechMined} AND m.split = 'train' AND m.person_id IS NOT NULL ORDER BY m.burst_id, m.seq`);
    for (const r of /** @type {Iterable<Record<string, any>>} */ (msgStmt.iterate())) {
      prog.tick();
      const p = String(r.person_id);
      const acc = accs.get(p);
      if (!acc) continue;
      const ts = Number(r.ts);
      const w = weight(p, ts);
      const media = r.media_json ? JSON.parse(r.media_json) : [];
      const info = analyzeTurn(/** @type {Turn} */ (/** @type {unknown} */ ({ text: r.text, media })), lex);
      const style = messageStyle(info.content);
      const mentions = r.mentions_json ? /** @type {string[]} */ (JSON.parse(r.mentions_json).userIds ?? []) : [];
      const m = {
        ts, how: Number(r.paris_how), week: weekOf(String(r.paris_date)), media: media.map((/** @type {any} */ x) => String(x.kind)),
        mention: mentions.some((u) => people.classify(u).kind !== 'extbot'), edited: r.edited_ts !== null,
        question: info.question, recent: ts >= recentFrom,
      };
      acc.addMessage(style, { ...m, w });
      server.addMessage(style, { ...m, w: 1 });
      const burst = Number(r.burst_id);
      if (burst === prev.burst) {
        const gap = ts - prev.ts;
        acc.intraGap.add(gap, w);
        server.intraGap.add(gap, 1);
        if (style.chars > 0) {
          acc.typingPairs.push([style.chars, gap]);
          server.typingPairs.push([style.chars, gap]);
        }
      }
      prev = { burst, ts };
      const wk = `${r.channel_id}|${Math.floor(ts / 600_000)}`;
      const win = /** @type {Map<string, number>} */ (windows.get(p));
      win.set(wk, (win.get(wk) ?? 0) + 1);
      // aliases this person uses for the others (§20 aliasesUsedFor), in the text without mentions
      const pair = foldPair(info.nameText);
      for (const nm of people.matchNames(info.nameText)) {
        if (nm.personId === p) continue;
        let c = acc.aliasUse.get(nm.personId);
        if (!c) {
          c = new Counter();
          acc.aliasUse.set(nm.personId, c);
        }
        c.add(pair.cased.slice(nm.start, nm.end));
      }
    }
    for (const [p, win] of windows) {
      const acc = /** @type {PersonAcc} */ (accs.get(p));
      for (const n of win.values()) {
        acc.fatigue.add(n);
        server.fatigue.add(n);
      }
    }
    windows.clear();

    // ── timelines: every speech message (any split, any channel: "engaged" is guild-wide)
    /** @type {Map<string, number[]>} */
    const allTsRaw = new Map(persons.map((p) => [p.personId, []]));
    /** @type {Map<string, Map<string, number[]>>} channel → person → ts */
    const chanTsRaw = new Map();
    /** @type {Map<string, { ts: number[], author: string[], id: string[] }>} mined channels: every speech message */
    const chanSeq = new Map();
    const tlStmt = db.prepare(`SELECT m.id, m.ts, m.channel_id, m.author_id, m.person_id, c.mined FROM messages m
      JOIN channels c ON c.id = m.channel_id WHERE m.author_kind = 'human' AND m.is_command = 0 AND m.burst_id IS NOT NULL
      ORDER BY m.channel_id, m.seq`);
    for (const r of /** @type {Iterable<Record<string, any>>} */ (tlStmt.iterate())) {
      const ts = Number(r.ts);
      const p = r.person_id === null ? null : String(r.person_id);
      if (p && allTsRaw.has(p)) /** @type {number[]} */ (allTsRaw.get(p)).push(ts);
      if (r.mined !== 1) continue;
      const ch = String(r.channel_id);
      let seq = chanSeq.get(ch);
      if (!seq) {
        seq = { ts: [], author: [], id: [] };
        chanSeq.set(ch, seq);
        chanTsRaw.set(ch, new Map());
      }
      seq.ts.push(ts);
      seq.author.push(p ? `p:${p}` : `u:${r.author_id}`);
      seq.id.push(String(r.id));
      if (p) {
        const byP = /** @type {Map<string, number[]>} */ (chanTsRaw.get(ch));
        const list = byP.get(p) ?? [];
        list.push(ts);
        byP.set(p, list);
      }
    }
    /** @type {Map<string, Float64Array>} */
    const allTs = new Map([...allTsRaw.entries()].map(([p, xs]) => [p, sortedF64(xs)]));
    allTsRaw.clear();
    /** @type {Map<string, Map<string, Float64Array>>} */
    const chanTs = new Map([...chanTsRaw.entries()].map(([ch, m]) => [ch, new Map([...m.entries()].map(([p, xs]) => [p, sortedF64(xs)]))]));
    chanTsRaw.clear();
    /** @param {string} p @param {number} lo @param {number} hi */
    const postedIn = (p, lo, hi) => {
      const a = allTs.get(p);
      return a ? hasIn(a, lo, hi) : false;
    };

    // ── pass B: bursts (turns, ctxType, latency, late answers, overlap, reply rates, affinity)
    /** @type {Map<number, { kind: string, dstId: string|null, dstPerson: string|null }>} */
    const edges = new Map(db.all(`SELECT e.burst_id, e.kind, e.dst_id, e.dst_person FROM reply_edges e`)
      .map((r) => [Number(r.burst_id), { kind: String(r.kind), dstId: r.dst_id ?? null, dstPerson: r.dst_person ?? null }]));
    const burstStmt = db.prepare(`SELECT b.id, b.channel_id, b.conv_id, b.author_id, b.person_id, b.start_ts, b.end_ts, b.n_msgs,
        b.n_words, b.n_chars, b.addr_json, b.ctx_json, b.split, v.split AS conv_split, v.holdout FROM bursts b
        JOIN channels c ON c.id = b.channel_id
        LEFT JOIN convs v ON v.id = b.conv_id
      WHERE c.mined = 1 ORDER BY b.channel_id, b.start_ts, b.id`);
    // the low-data persons' hold-out conversations (step 04): their messages there are test, so the rows that would
    // read them (P's latency, answers, exposure) are left out too
    const lowData = new Set(/** @type {string[]} */ (readJsonIfExists(ctx.paths.split)?.lowDataPersons ?? []));
    let heldOutRows = 0;
    // explicit answers (reply, mention, vocative name) of each person, per channel: what a late answer is
    /** @type {Map<string, AnswerList>} "channel|person" → answers in time order */
    const answers = new Map();
    for (const r of db.all(`SELECT b.channel_id, b.person_id, b.start_ts, b.id, e.dst_author, e.dst_person FROM reply_edges e
        JOIN bursts b ON b.id = e.burst_id JOIN channels c ON c.id = b.channel_id
        WHERE c.mined = 1 AND b.person_id IS NOT NULL AND e.kind IN ('reply', 'mention', 'name')
          AND (e.dst_author IS NOT NULL OR e.dst_person IS NOT NULL)
        ORDER BY b.channel_id, b.start_ts, b.id`)) {
      const k = `${r.channel_id}|${r.person_id}`;
      const list = answers.get(k) ?? { ts: [], dst: [], dstPerson: [], id: [] };
      list.ts.push(Number(r.start_ts));
      list.dst.push(String(r.dst_author ?? ''));
      list.dstPerson.push(r.dst_person === null ? null : String(r.dst_person));
      list.id.push(Number(r.id));
      answers.set(k, list);
    }
    /** @type {Set<number>} P's bursts that answer an explicit address after more than H */
    const lateBursts = new Set();
    let channel = '';
    /** @type {{ id: number, convId: number, key: string, ctx: Record<string, string> }|null} */
    let prevOther = null;
    /** @type {{ id: number, convId: number, key: string, ctx: Record<string, string> }|null} */
    let last = null;
    const progB = progress(log, 'statistiques : bursts', 200_000);
    for (const b of /** @type {Iterable<Record<string, any>>} */ (burstStmt.iterate())) {
      progB.tick();
      const ch = String(b.channel_id);
      if (ch !== channel) {
        channel = ch;
        prevOther = null;
        last = null;
      }
      const id = Number(b.id);
      const author = b.person_id === null ? null : String(b.person_id);
      const key = author ? `p:${author}` : `u:${b.author_id}`;
      const convId = Number(b.conv_id);
      const start = Number(b.start_ts);
      const end = Number(b.end_ts);
      const ctxMap = /** @type {Record<string, string>} */ (JSON.parse(b.ctx_json));
      const train = b.split === 'train';
      if (last && last.key !== key) prevOther = last;

      if (train && author && accs.has(author)) {
        const acc = /** @type {PersonAcc} */ (accs.get(author));
        const w = weight(author, start);
        const bi = acc.addTurn(Number(b.n_words), Number(b.n_chars), Number(b.n_msgs), w);
        server.addTurn(Number(b.n_words), Number(b.n_chars), Number(b.n_msgs), 1);
        const opener = !last || last.convId !== convId;
        const answered = prevOther && prevOther.convId === convId ? prevOther.ctx[author] ?? prevOther.ctx['*'] : 'statement';
        const ctxType = lateBursts.has(id) ? 'late' : opener ? 'opener' : answered;
        const ctxKey = CTX_TYPES.includes(/** @type {any} */ (ctxType)) ? ctxType : 'statement';
        acc.byCtx[ctxKey][bi] += w;
        server.byCtx[ctxKey][bi] += 1;

        // reply rates (§9.4): explicit reply to the turn just before, or to one older than the last two
        const seq = chanSeq.get(ch);
        const edge = edges.get(id);
        if (seq && edge) {
          const i = lowerBound(seq.ts, start);
          const prev1 = i - 1 >= 0 && seq.author[i - 1] !== key ? seq.id[i - 1] : null;
          const recentIds = new Set([seq.id[i - 1], seq.id[i - 2]].filter(Boolean));
          if (edge.kind === 'reply' && edge.dstId) {
            if (edge.dstId === prev1) acc.replyAdj.add(true, w);
            else if (!recentIds.has(edge.dstId)) acc.replyNonAdj.add(true, w);
          } else if (edge.kind === 'adjacent' && prev1) {
            acc.replyAdj.add(false, w);
          } else if ((edge.kind === 'name' || edge.kind === 'mention') && edge.dstPerson) {
            const dstKey = `p:${edge.dstPerson}`;
            const lastByDst = (() => {
              for (let j = i - 1; j >= Math.max(0, i - 200); j--) if (seq.author[j] === dstKey) return j;
              return -1;
            })();
            if (lastByDst >= 0 && lastByDst < i - 2) acc.replyNonAdj.add(false, w);
          }
          if (edge.dstPerson && edge.dstPerson !== author) {
            const e = acc.affinity.get(edge.dstPerson) ?? { replies: 0, exposure: 0 };
            e.replies++;
            acc.affinity.set(edge.dstPerson, e);
          }
        }
      }

      // rows of the other persons: the conversation's split (the author's own hold-out does not remove the stimulus)
      if (b.conv_split === 'train') {
        const addr = /** @type {Record<string, { w: number }>} */ (JSON.parse(b.addr_json));
        const byP = chanTs.get(ch);
        const seq = chanSeq.get(ch);
        const heldOut = Number(b.holdout) === 1;
        for (const p of accs.keys()) {
          if (p === author) continue;
          if (heldOut && lowData.has(p)) {
            heldOutRows++;
            continue;
          }
          if (!postedIn(p, end - ACTIVE_MS, end)) continue;
          const acc = /** @type {PersonAcc} */ (accs.get(p));
          const w = weight(p, end);
          const engaged = postedIn(p, end - ENGAGED_MS, end);
          if (author && postedIn(p, end - ENGAGED_MS, end + ENGAGED_MS)) {
            const e = acc.affinity.get(author) ?? { replies: 0, exposure: 0 };
            e.exposure++;
            acc.affinity.set(author, e);
          }
          const arr = byP?.get(p);
          const j = arr ? upperBound(arr, end) : 0;
          const next = arr && j < arr.length ? arr[j] : null;
          const responded = next !== null && next - end <= H_MS;
          const aw = addr[p]?.w ?? 0;
          const cond = aw >= 0.7 ? 'addressed' : engaged ? 'engaged' : 'cold';
          if (responded) {
            const L = /** @type {number} */ (next) - end;
            acc.latency[cond].add(L, latencyWeight(p, end));
            server.latency[cond].add(L, 1);
            if (halfLife.get(p)) latencyRows.push({ p, cond, end, L });
            if (seq) {
              // the first answer to this burst came from someone else, < 10 s before P's: P was typing too
              const k = upperBound(seq.ts, end);
              let firstOther = -1;
              for (let x = k; x < seq.ts.length && seq.ts[x] < /** @type {number} */ (next); x++) {
                if (seq.author[x] !== key) {
                  firstOther = x;
                  break;
                }
              }
              const overlap = firstOther >= 0 && seq.author[firstOther] !== `p:${p}` && /** @type {number} */ (next) - seq.ts[firstOther] <= OVERLAP_MS;
              acc.overlap.add(overlap, w);
              server.overlap.add(overlap, 1);
            }
          }
          if (aw >= 0.9 && engaged) {
            acc.answerAE.add(responded, w);
            server.answerAE.add(responded, 1);
          }
          if (aw >= 0.9 && !responded) {
            // a late answer (§8.5): P's next explicit answer to this author in the channel, within 8 h
            const list = answers.get(`${ch}|${p}`);
            const hit = list ? findLateAnswer(list, end, { personId: author, userId: String(b.author_id) }, LATE_MAX_MS) : -1;
            acc.lateRate.add(hit >= 0, w);
            server.lateRate.add(hit >= 0, 1);
            if (list && hit >= 0) {
              const d = clamp(list.ts[hit] - end, LATE_MIN_MS, LATE_MAX_MS);
              acc.lateDelay.add(d, w);
              server.lateDelay.add(d, 1);
              lateBursts.add(list.id[hit]);
            }
          }
        }
      }
      last = { id, convId, key, ctx: ctxMap };
    }
    edges.clear();
    answers.clear();
    // A9.2: the latency half-life checked on the last train quarter (train rows only, numbers only)
    const latencyValidation = validateLatencyHalfLife(latencyRows, parisMidnight(LAST_QUARTER_FROM), refTs);
    latencyRows.length = 0;
    log.info('demi-vie des latences : validation sur le dernier trimestre train', {
      cells: latencyValidation.cells.length,
      pooledKs: Object.fromEntries(latencyValidation.candidates.map((c) => [String(c.halfLifeDays ?? 'tout'), c.pooledKs])),
    });

    // ── pass C: conversation openers (§16)
    for (const r of db.all(`SELECT v.gap_before_ms, v.opener_person, m.paris_how, m.paris_date, m.ts, m.mentions_json
        FROM convs v JOIN messages m ON m.id = v.first_id JOIN channels c ON c.id = v.channel_id
        WHERE c.mined = 1 AND m.split = 'train' AND v.opener_person IS NOT NULL`)) {
      const p = String(r.opener_person);
      const acc = accs.get(p);
      if (!acc) continue;
      const w = weight(p, Number(r.ts));
      acc.openerHow[Number(r.paris_how)] += w;
      server.openerHow[Number(r.paris_how)] += 1;
      if (r.gap_before_ms !== null) {
        acc.openerGapMin.add(Number(r.gap_before_ms) / 60_000, w);
        server.openerGapMin.add(Number(r.gap_before_ms) / 60_000, 1);
      }
      const ids = r.mentions_json ? /** @type {string[]} */ (JSON.parse(r.mentions_json).userIds ?? []) : [];
      const ping = ids.some((u) => people.classify(u).kind === 'human');
      acc.openerPing.add(ping, w);
      server.openerPing.add(ping, 1);
    }

    // ── pass D: reactions given by the persons (§15)
    /** @type {Map<string, [string, string][]>} message id → (key, user) */
    const reactionsOf = new Map();
    for (const r of db.all(`SELECT r.message_id, r.key, r.user_id FROM reactions r JOIN channels c ON c.id = r.channel_id WHERE c.mined = 1`)) {
      const list = reactionsOf.get(r.message_id) ?? [];
      list.push([String(r.key), String(r.user_id)]);
      reactionsOf.set(r.message_id, list);
    }
    const progD = progress(log, 'statistiques : réactions', 200_000);
    const reactStmt = db.prepare(`SELECT m.id, m.ts, m.paris_how AS how, m.person_id, b.react_class FROM messages m JOIN bursts b ON b.id = m.burst_id
      JOIN channels c ON c.id = m.channel_id WHERE c.mined = 1 AND m.split = 'train'`);
    for (const r of /** @type {Iterable<Record<string, any>>} */ (reactStmt.iterate())) {
      progD.tick();
      const ts = Number(r.ts);
      const how = Number(r.how);
      const cls = String(r.react_class);
      const list = reactionsOf.get(r.id) ?? [];
      for (const [p, acc] of accs) {
        if (r.person_id === p) continue;
        // G9 review: the reactions' own recency weight (REACTION_HALF_LIFE_DAYS, validated on the last train quarter)
        const w = reactionWeight(p, ts);
        const mine = list.filter(([, u]) => personOfUser.get(u) === p).map(([k]) => k);
        const reacted = mine.length > 0;
        if (!postedIn(p, ts - ENGAGED_MS, ts + ENGAGED_MS)) {
          // G9 review: a message the person did not see while engaged (lurking reactions), by hour of week (idleAround)
          acc.reactIdle.add(reacted, w);
          server.reactIdle.add(reacted, 1);
          if (how >= 0 && how < 168) acc.reactIdleHow[how] += w;
          continue;
        }
        const others = list.filter(([, u]) => personOfUser.get(u) !== p);
        acc.reactSeen.add(reacted, w);
        server.reactSeen.add(reacted, 1);
        acc.reactByClass[cls]?.add(reacted, w);
        server.reactByClass[cls]?.add(reacted, 1);
        for (const k of mine) {
          acc.reactEmoji.add(k, w);
          acc.reactEmojiByClass[cls]?.add(k, w);
          server.reactEmoji.add(k, 1);
          server.reactEmojiByClass[cls]?.add(k, 1);
        }
        if (others.length > 0) {
          /** @type {Map<string, number>} */
          const byKey = new Map();
          for (const [k] of others) byKey.set(k, (byKey.get(k) ?? 0) + 1);
          const top = [...byKey.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
          if (top[1] >= 2) {
            acc.pileByClass[cls]?.add(reacted, w);
            server.pileByClass[cls]?.add(reacted, 1);
          }
          if (reacted) {
            acc.pileSame.add(mine.includes(top[0]), w);
            server.pileSame.add(mine.includes(top[0]), 1);
          }
        }
      }
    }
    reactionsOf.clear();

    // ── settle per author (§8.2): q80 of intra-burst gaps, P(burst ≥ 2)
    /** @type {Map<string, { gaps: Sample, bursts: number, multi: number }>} */
    const settle = new Map();
    let prevBurst = -1;
    let prevTs = 0;
    let multiCounted = false;
    for (const r of /** @type {Iterable<Record<string, any>>} */ (db.prepare(`SELECT m.author_id, m.burst_id, m.ts FROM messages m
        WHERE m.burst_id IS NOT NULL AND m.split = 'train' ORDER BY m.burst_id, m.seq`).iterate())) {
      const a = String(r.author_id);
      let e = settle.get(a);
      if (!e) {
        e = { gaps: new Sample(), bursts: 0, multi: 0 };
        settle.set(a, e);
      }
      const burst = Number(r.burst_id);
      const ts = Number(r.ts);
      if (burst === prevBurst) {
        e.gaps.add(ts - prevTs);
        if (!multiCounted) {
          e.multi++;
          multiCounted = true;
        }
      } else {
        e.bursts++;
        multiCounted = false;
      }
      prevBurst = burst;
      prevTs = ts;
    }

    // ── finalize
    const inputHash = fp.hash;
    const firstTrainDate = (/** @type {PersonAcc} */ a) => (Number.isFinite(a.firstTs) ? new Date(a.firstTs).toISOString().slice(0, 10) : TRAIN_END);
    const lastTrainDate = (/** @type {PersonAcc} */ a) => (Number.isFinite(a.lastTs) ? new Date(a.lastTs).toISOString().slice(0, 10) : TRAIN_END);
    const rawOnline = [...accs.entries()].filter(([, a]) => a.messages > 0).map(([p, a]) => onlineRaw(a, weekWeight(p)));
    const serverOnline = meanArrays(rawOnline.map((o) => o.prob));
    const serverOpener = meanArrays([...accs.entries()].filter(([, a]) => a.messages > 0).map(([p, a], i) => {
      const weeks = rawOnline[i]?.weeks ?? 0;
      return a.openerHow.map((x) => (weeks > 0 ? x / weeks : 0));
    }));
    const serverBucket = bucketShares(server);
    const serverStats = finalizeStats(server, null, {
      personId: 'server', inputHash, window: { from: firstTrainDate(server), to: lastTrainDate(server), halfLifeDays: null },
      weekWeight: () => 1, serverOnline, serverOpener, serverBucket,
    });

    fs.mkdirSync(ctx.paths.statsDir, { recursive: true });
    /** @type {Record<string, PersonStats>} */
    const written = {};
    for (const p of persons) {
      const acc = /** @type {PersonAcc} */ (accs.get(p.personId));
      const st = finalizeStats(acc, serverStats, {
        personId: p.personId,
        inputHash,
        window: { from: firstTrainDate(acc), to: lastTrainDate(acc), halfLifeDays: halfLife.get(p.personId) ?? null },
        weekWeight: weekWeight(p.personId),
        serverOnline,
        serverOpener,
        serverBucket,
      });
      const valid = parseOrThrow(PersonStatsSchema, st, `stats/${p.personId}.json`);
      writeJson(path.join(ctx.paths.statsDir, `${p.personId}.json`), valid);
      written[p.personId] = valid;
    }
    // stats of persons no longer in people.json
    const keep = new Set(persons.map((p) => `${p.personId}.json`));
    for (const f of fs.readdirSync(ctx.paths.statsDir)) {
      if (/^[a-z0-9][a-z0-9_-]*\.json$/.test(f) && !keep.has(f)) fs.rmSync(path.join(ctx.paths.statsDir, f));
    }

    /** @type {Record<string, { q80IntraGapMs: number, pBurst2: number }>} */
    const settleByUserId = {};
    for (const [a, e] of [...settle.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
      if (e.bursts < SETTLE_MIN_BURSTS) continue;
      settleByUserId[a] = { q80IntraGapMs: Math.round(e.gaps.count ? e.gaps.quantile(0.8) : 0), pBurst2: round(e.multi / e.bursts) };
    }
    const { personId: _p, inputHash: _h, window: _w, counts: _c, affinity: _a, aliasesUsedFor: _u, ...serverMeans } = serverStats;
    const global = parseOrThrow(GlobalStatsSchema, {
      version: 1,
      settleByUserId,
      convGapMinByChannel: Object.fromEntries(db.all('SELECT id, conv_gap_min FROM channels WHERE conv_gap_min IS NOT NULL ORDER BY id')
        .map((r) => [String(r.id), Number(r.conv_gap_min)])),
      serverMeans,
      inlineEmojiMap: Object.fromEntries(db.all('SELECT code, emoji FROM emoji_codes ORDER BY code').map((r) => [`:${r.code}:`, String(r.emoji)])),
    }, 'stats/_global.json');
    writeJson(ctx.paths.globalStats, global);
    writeFileAtomic(ctx.paths.statsReport, renderReport(persons, written, accs, latencyValidation));

    const summary = {
      persons: persons.length,
      thin: persons.filter((p) => (written[p.personId]?.counts.messages ?? 0) < 200).map((p) => p.personId),
      settleAuthors: Object.keys(settleByUserId).length,
      heldOutRows,
      latencyHalfLifeDays: LATENCY_HALF_LIFE_DAYS,
      latencyHalfLifeValidation: latencyValidation.candidates,
      headline: Object.fromEntries(persons.map((p) => [p.personId, headline(written[p.personId])])),
    };
    return {
      outputs: { globalStats: ctx.paths.globalStats, report: ctx.paths.statsReport, ...Object.fromEntries(persons.map((p) => [`stats:${p.personId}`, path.join(ctx.paths.statsDir, `${p.personId}.json`)])) },
      summary,
    };
  } finally {
    db.close();
  }
}

/** Numbers of a stats file for the report (no text). @param {PersonStats} s */
function headline(s) {
  const top = Object.entries(s.laughs.forms).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([f, p]) => `${f} ${Math.round(p * 100)}%`);
  return {
    messages: s.counts.messages,
    turns: s.counts.turns,
    p50Words: s.length.words[10],
    lowerStart: s.casing.lowerStart,
    laughRate: s.laughs.rate,
    laughTop3: top,
    latencyP50Ms: { addressed: s.latency.addressed[10], engaged: s.latency.engaged[10], cold: s.latency.cold[10] },
    answerWhenAddressedEngaged: s.answerWhenAddressedEngaged,
    cps: s.typing.cps,
    halfLifeDays: s.window.halfLifeDays,
  };
}

/**
 * @param {{ personId: string, personaId: string|null }[]} persons
 * @param {Record<string, PersonStats>} written
 * @param {Map<string, PersonAcc>} accs
 * @param {ReturnType<typeof validateLatencyHalfLife>|null} [validation]
 */
function renderReport(persons, written, accs, validation = null) {
  const L = ['# Statistiques par personne (étape 05)', '', 'Split train, salons minés. Chiffres seulement.', ''];
  L.push('| personne | persona | messages | tours | mots p50 | minuscule initiale | rires | 3 rires | latence p50 adressé / engagé / froid (s) | répond si pingé | cps | demi-vie |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const p of persons) {
    const s = written[p.personId];
    const h = headline(s);
    const sec = (/** @type {number} */ ms) => round(ms / 1000, 1);
    L.push(`| ${p.personId} | ${p.personaId ?? '—'} | ${h.messages} | ${h.turns} | ${h.p50Words} | ${round(h.lowerStart, 2)} | ${round(h.laughRate, 2)} | ${h.laughTop3.join(', ')} | ${sec(h.latencyP50Ms.addressed)} / ${sec(h.latencyP50Ms.engaged)} / ${sec(h.latencyP50Ms.cold)} | ${round(h.answerWhenAddressedEngaged, 2)} | ${h.cps} | ${h.halfLifeDays ?? 'tout'} |`);
  }
  L.push('', 'Lignes de latence (réponses observées sous 5 min) par personne :', '');
  for (const p of persons) {
    const a = /** @type {PersonAcc} */ (accs.get(p.personId));
    L.push(`- ${p.personId} : adressé ${a.latency.addressed.count}, engagé ${a.latency.engaged.count}, froid ${a.latency.cold.count}, réponses tardives ${a.lateDelay.count}`);
  }
  if (validation) {
    const hls = LATENCY_HL_CANDIDATES.map((h) => String(h ?? 'tout'));
    L.push('', `## Demi-vie des latences (A9.2 : ${LATENCY_HALF_LIFE_DAYS} j, validée sur le dernier trimestre train)`, '');
    L.push(`Latences avant le ${LAST_QUARTER_FROM} pondérées 0,5^(âge / demi-vie) au début du trimestre, comparées (KS) aux vraies `
      + `latences du trimestre ${LAST_QUARTER_FROM} → fin du train ; cellules personne × condition avec ≥ ${VALIDATION_MIN_ROWS} latences de chaque côté. `
      + 'Le split test n\'est jamais lu.', '');
    L.push(`| demi-vie (j) | ${hls.join(' | ')} |`, `|---|${hls.map(() => '---').join('|')}|`);
    L.push(`| KS moyen (pondéré par n) | ${validation.candidates.map((c) => (c.pooledKs === null ? '—' : String(c.pooledKs))).join(' | ')} |`, '');
    L.push(`| personne | condition | n trimestre | ${hls.map((h) => `KS ${h}`).join(' | ')} |`, `|---|---|---|${hls.map(() => '---').join('|')}|`);
    for (const c of validation.cells) L.push(`| ${c.personId} | ${c.cond} | ${c.n} | ${hls.map((h) => (c.ks[h] === null ? '—' : String(c.ks[h]))).join(' | ')} |`);
  }
  return `${L.join('\n')}\n`;
}

/** @type {import('./lib/runner').Step} */
const step = { id: '05', title: 'stats', fingerprint, run };
module.exports = {
  ...step, headline, weekOf, findLateAnswer, weightedKs, validateLatencyHalfLife, LATENCY_HALF_LIFE_DAYS, LATENCY_HL_CANDIDATES,
  REACTION_HALF_LIFE_DAYS,
};

if (require.main === module) cli(step);
