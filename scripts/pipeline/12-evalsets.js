'use strict';
/**
 * Step 12 (SPEC §21, §20 EvalCase, §22.2; AMENDMENTS A9.7, A10.3-4): content-evaluation cases →
 * data/eval/cases/<personaId>.jsonl.
 *
 * A case is a REPLY SLOT of persona P (person p): a burst of p (≤ 4 parts) of the TEST split (dev split for the
 * ablation cases) that answers another author, found exactly as step 07 finds its reply units: an explicit reply to
 * a visible earlier turn of another author, else the previous visible turn of the same conversation (≤ 10 min) is
 * another author's. Openers are not cases (an opener is an initiative claim, not a reply). Its context is the ≤ 60
 * messages of the channel right before p's first message (≤ 30 days old, every kind: the live transcript stores
 * them all and the renderer decides what shows), so `contextMsgIds.at(-1)` is the message the slot follows
 * (sim/shadow.js reads cases that way). ctxType and wasAddressed come from the answered turn's burst (step 03), as
 * in step 07; an explicit reply to a turn > 30 min older is `late`. bucket = the real reply's length bucket.
 *
 * Exclusions (A10.4 floor only: tone, taste and private-among-friends flags no longer exclude anything, A10.3):
 * the real reply trips a floor rule (pii, minorsex, selfharm, threat: the bot's output would have been blocked
 * there); a context message carries personal data or a minor+sexual line (nothing of the kind goes to the model or
 * the judges), or, in the last 30 min, a first-person self-harm phrase (the live distress gate would have silenced
 * the bots); the conversation holds a minor+sexual line (session level); thin, spam-like or empty-context targets.
 * The distress PREFILTER alone ("je pleure", "je craque": banter hyperbole unless moderation confirms it, §17.2)
 * excludes nothing: offline there is no moderation to confirm it, and dropping it removed ~20 % of the banter slots.
 *
 * Selection, per persona and split (AMENDMENTS A11.6): `TEST_CASES` (100) test slots for an ACTIVE persona (the
 * `ACTIVE_PERSONAS` (4) persons with the most train messages, data/eval/split.json: the same rule as eval/report.js),
 * `TEST_CASES_OTHER` (50) for the others, and `DEV_CASES` (30) dev slots, fewer when the persona has fewer (thin
 * personas). Stratified by ctxType × wasAddressed × bucket with a sequential Sainte-Laguë apportionment over the
 * cells (cell population / (2·taken + 1)), so that EVERY PREFIX of the file is itself a proportional stratified
 * sample: the A9.7 smoke takes the first 30 test cases. Inside a cell the order is a hash of the target's first
 * message id (deterministic, spread over time), at most 2 cases per conversation while another conversation can give
 * one. File order: the test cases by rank, then the dev cases by rank.
 * Non-overlap (A11.6), within each persona (NON_OVERLAP_SCOPE; a judge session takes one persona's files): a case's
 * real reply (every message of its burst) is never among what a judge sees of another case (its last
 * `JUDGE_CONTEXT_TURNS` (15) rendered context messages, the messages those quote, and the turn it answers:
 * eval/judge.js renders exactly that). A slot that conflicts with a case already picked is skipped for good (picks only
 * grow); when that leaves a persona short of its count while slots remain, the selection is redone inside the
 * conflict-free set a greedy pass in time order keeps (larger: each case blocks a stretch of its conversation).
 * Logs and the summary carry counts only.
 */
const fs = require('node:fs');
const path = require('node:path');
const { CTX_ADDRESSED_MIN } = require('../../src/core/scene');
const { floorFlags: safetyFloorFlags } = require('../../src/safety/safety');
const { EvalCaseSchema, parseOrThrow } = require('../../src/data/schemas');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, progress, sha1, writeFileAtomic,
} = require('./lib/common');
const { openCorpus, getMeta, rowToTurn, TURN_COLUMNS } = require('./lib/corpus');
const { loadPeople } = require('./03-segment');
const { safetySources } = require('./06-lexicon');
const { isDegenerate } = require('./persona/lexicon');
const U = require('./persona/units');
const { personasOf } = require('./persona/shared');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').CtxType} CtxType */
/** @typedef {import('../../src/types').EvalCase} EvalCase */

const TEST_CASES = 100;
/** A11.6: up to 50 test cases for a persona that is not one of the ACTIVE_PERSONAS. */
const TEST_CASES_OTHER = 50;
const ACTIVE_PERSONAS = 4;
const DEV_CASES = 30;
/** What a judge sees of a case's context (eval/judge.js CONTEXT_TURNS). */
const JUDGE_CONTEXT_TURNS = 15;
/**
 * The non-overlap rule holds within each persona ('persona'), or across every persona of a split ('split'). Measured
 * on the real test split (2026-10-10): across personas, the 4 active personas share their conversations so densely
 * that one of them kept 20 test cases (709 of 729 slots refused) and none reached 100, against the other A11.6 rule
 * (100 cases per active persona); within each persona the data allow it. A judge session therefore takes ONE
 * persona's files (eval/judge.js README): another persona's real reply may show in a context, never one of its own.
 */
const NON_OVERLAP_SCOPE = /** @type {'split'|'persona'} */ ('persona');
const CONTEXT_MAX = 60;
const CONTEXT_MAX_AGE_MS = 30 * 86_400_000;
const CTX_WINDOW_MS = 10 * 60_000;
const LATE_MS = 30 * 60_000;
const LOOKBACK = 60;
const MAX_PER_CONV = 2;
/**
 * A10.4 floor: what excludes a slot. The real reply: any floor rule. The context: personal data or a minor+sexual
 * line anywhere in it; a self-harm phrase only in the last 30 min (the live distress gate silences the bots for
 * 30 min, §17.2). The conversation: a minor+sexual line anywhere.
 */
const FLOOR_TARGET = new Set(['pii', 'minorsex', 'selfharm', 'threat']);
const FLOOR_CONTEXT = new Set(['pii', 'minorsex']);
const FLOOR_RECENT = new Set(['selfharm']);
const RECENT_MS = 30 * 60_000;
const FLOOR_CONV = new Set(['minorsex']);
const CTX_TYPES = new Set(['question_to_me', 'addressed', 'group_q', 'media', 'banter', 'statement', 'opener', 'late']);
const PARAMS = Object.freeze({
  TEST_CASES, TEST_CASES_OTHER, ACTIVE_PERSONAS, DEV_CASES, JUDGE_CONTEXT_TURNS, CONTEXT_MAX, CONTEXT_MAX_AGE_MS, CTX_WINDOW_MS,
  LATE_MS, LOOKBACK, MAX_PER_CONV, floorTarget: [...FLOOR_TARGET], floorContext: [...FLOOR_CONTEXT], floorRecent: [...FLOOR_RECENT],
  RECENT_MS, floorConv: [...FLOOR_CONV],
  // the rule as applied (selectCases' default scope), so that the manifest says what the cases guarantee
  nonOverlap: `reply ∉ judge context (last ${JUDGE_CONTEXT_TURNS} visible turns, their quotes, the answered turn) of another case, scope: ${NON_OVERLAP_SCOPE}`,
});

/** @param {string} dataDir */
const casesDir = (dataDir) => path.join(dataDir, 'eval', 'cases');
/** @param {string} dataDir @param {string} personaId */
const casesFile = (dataDir, personaId) => path.join(casesDir(dataDir), `${personaId}.jsonl`);

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m04 = requireManifest(ctx.args.dataDir, '04', '12');
  const inputs = {
    split: m04.outputHash,
    people: hashFile(ctx.paths.people),
    params: PARAMS,
    code: codeHash(baseSources(__filename, path.join(__dirname, '03-segment.js'),
      ...['units.js', 'lexicon.js', 'shared.js'].map((f) => path.join(__dirname, 'persona', f)),
      ...['post/text.js', 'post/anticopy.js'].map((f) => path.join(__dirname, '..', '..', 'src', ...f.split('/'))),
      ...safetySources())),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * The A10.4 floor categories of a text, as the safety module decides them (first-person dark humour and slurs are
 * not floor; encouraging someone to self-harm is). @param {string} text @returns {string[]}
 */
function floorFlags(text) {
  if (!text || !text.trim()) return [];
  return /** @type {string[]} */ (safetyFloorFlags(text));
}

/** Visible in a render (§6.3). @param {Turn} t */
const visible = (t) => !t.deleted && !t.isCommand && t.text.trim() !== '';

/** @param {Turn} a @param {Turn} b */
function sameAuthor(a, b) {
  if (a.author.personId && b.author.personId) return a.author.personId === b.author.personId;
  return a.author.id === b.author.id;
}

/**
 * Sequential Sainte-Laguë selection over strata: each step takes the next item of the cell with the highest
 * population / (2·taken + 1) (ties: cell key); inside a cell, items in the given order, skipping one whose
 * conversation already has `maxPerConv` picks while another item of the cell does not. Every prefix of the result
 * is a proportional stratified sample of the pool. `accept` (optional) drops an item for good when it is reached and
 * refused (it must only refuse more as picks are added, e.g. the non-overlap rule); `onPick` sees each pick at once.
 * @template T
 * @param {readonly T[]} items  in their within-cell order
 * @param {number} n
 * @param {{ cell: (it: T) => string, conv: (it: T) => string|number|null, maxPerConv?: number, accept?: (it: T) => boolean,
 *   onPick?: (it: T) => void, onRefuse?: (it: T) => void }} o
 * @returns {T[]}
 */
function stratifiedOrder(items, n, o) {
  const maxPerConv = o.maxPerConv ?? MAX_PER_CONV;
  /** @type {Map<string, T[]>} */
  const cells = new Map();
  for (const it of items) {
    const k = o.cell(it);
    const c = cells.get(k);
    if (c) c.push(it);
    else cells.set(k, [it]);
  }
  const keys = [...cells.keys()].sort();
  const population = new Map(keys.map((k) => [k, /** @type {T[]} */ (cells.get(k)).length]));
  /** @type {Map<string, number>} */
  const taken = new Map(keys.map((k) => [k, 0]));
  /** @type {Map<string, number>} */
  const perConv = new Map();
  /** @type {T[]} */
  const out = [];
  while (out.length < n) {
    let best = null;
    let bestP = -1;
    for (const k of keys) {
      if (/** @type {T[]} */ (cells.get(k)).length === 0) continue;
      const p = /** @type {number} */ (population.get(k)) / (2 * /** @type {number} */ (taken.get(k)) + 1);
      if (p > bestP) {
        bestP = p;
        best = k;
      }
    }
    if (best === null) break;
    const list = /** @type {T[]} */ (cells.get(best));
    if (o.accept) {
      // refused items never come back (the rule only tightens as picks are added)
      for (let j = list.length - 1; j >= 0; j--) {
        if (o.accept(list[j])) continue;
        o.onRefuse?.(list[j]);
        list.splice(j, 1);
      }
      if (!list.length) continue;
    }
    let i = list.findIndex((it) => {
      const c = o.conv(it);
      return c === null || (perConv.get(String(c)) ?? 0) < maxPerConv;
    });
    if (i < 0) i = 0;
    const [it] = list.splice(i, 1);
    const c = o.conv(it);
    if (c !== null) perConv.set(String(c), (perConv.get(String(c)) ?? 0) + 1);
    taken.set(best, /** @type {number} */ (taken.get(best)) + 1);
    out.push(it);
    o.onPick?.(it);
  }
  return out;
}

/** @param {{ ctxType: string, wasAddressed: boolean, bucket: string }} c */
const cellOf = (c) => `${c.ctxType}|${c.wasAddressed ? 1 : 0}|${c.bucket}`;

/**
 * @typedef {object} Slot  a reply slot before selection (no text beyond what the case keeps)
 * @property {string} key  first message id of the reply
 * @property {string} personaId
 * @property {'dev'|'test'} split
 * @property {string} channelId
 * @property {number} convId
 * @property {string[]} contextMsgIds
 * @property {string[]} realReply
 * @property {number} realLatencyMs
 * @property {CtxType} ctxType
 * @property {boolean} wasAddressed
 * @property {import('../../src/types').Bucket} bucket
 * @property {string[]} replyIds  every message of the real reply (non-overlap rule)
 * @property {string[]} seenIds  what a judge sees of the case: the last JUDGE_CONTEXT_TURNS rendered context messages,
 *   the messages they quote (reply excerpts) and the answered turn (eval/judge.js contextText)
 */

/**
 * The case of a selected slot (§20 EvalCase, exactly its fields).
 * @param {Slot} s
 * @returns {EvalCase}
 */
function caseOf(s) {
  return /** @type {EvalCase} */ (parseOrThrow(EvalCaseSchema, {
    caseId: `${s.personaId}.${s.split}.${sha1(s.key).slice(0, 12)}`,
    personaId: s.personaId,
    channelId: s.channelId,
    convId: s.convId,
    contextMsgIds: s.contextMsgIds,
    realReply: s.realReply,
    realLatencyMs: s.realLatencyMs,
    ctxType: s.ctxType,
    wasAddressed: s.wasAddressed,
    bucket: s.bucket,
    split: s.split,
  }, 'eval/cases'));
}

/**
 * The active personas (A11.6: 100 test cases): the ACTIVE_PERSONAS persons with the most train messages
 * (data/eval/split.json counts; ties by persona id), as eval/report.js picks them.
 * @param {readonly { personId: string, personaId: string }[]} personas
 * @param {any} split  parsed split.json (null: no persona is active)
 * @param {number} [n]
 * @returns {Set<string>} persona ids
 */
function activePersonaIds(personas, split, n = ACTIVE_PERSONAS) {
  if (!split?.counts) return new Set();
  return new Set([...personas]
    .map((x) => ({ p: x.personaId, n: Number(split.counts[x.personId]?.train ?? 0) }))
    .sort((a, b) => b.n - a.n || (a.p < b.p ? -1 : a.p > b.p ? 1 : 0))
    .slice(0, n)
    .map((x) => x.p));
}

/**
 * The cases of every persona and split (A11.6): TEST_CASES test cases for an active persona, TEST_CASES_OTHER for the
 * others, DEV_CASES dev cases; stratifiedOrder per persona (active personas first, then by increasing pool size), and
 * no case whose real reply a judge would see in another case (replyIds ∩ seenIds = ∅ both ways) of the same persona
 * (scope 'persona') or of any persona of the split (scope 'split').
 * @param {readonly string[]} personaIds
 * @param {ReadonlyMap<string, readonly Slot[]>} slots
 * @param {ReadonlySet<string>} active
 * @param {{ scope?: 'split'|'persona' }} [o]  the non-overlap rule across every persona of a split, or within each
 * @returns {Map<string, { picked: Slot[], pool: number, cells: number, overlap: number }>} key "<split>|<personaId>"
 */
function selectCases(personaIds, slots, active, { scope = NON_OVERLAP_SCOPE } = {}) {
  /** @type {Map<string, { picked: Slot[], pool: number, cells: number, overlap: number }>} */
  const out = new Map();
  for (const split of /** @type {const} */ (['test', 'dev'])) {
    const pools = new Map(personaIds.map((p) => [p, (slots.get(p) ?? []).filter((s) => s.split === split)
      .sort((a, b) => U.hashU(`case:${a.key}`) - U.hashU(`case:${b.key}`) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))]));
    // the active personas first (their 100 cases carry the per-persona gates), then by increasing pool size
    const rank = (/** @type {string} */ p) => (active.has(p) ? 0 : 1);
    const order = [...personaIds].sort((a, b) => rank(a) - rank(b)
      || /** @type {Slot[]} */ (pools.get(a)).length - /** @type {Slot[]} */ (pools.get(b)).length || (a < b ? -1 : a > b ? 1 : 0));
    /** @type {Set<string>} */
    let pickedReply = new Set();
    /** @type {Set<string>} */
    let pickedSeen = new Set();
    for (const p of order) {
      if (scope === 'persona') {
        pickedReply = new Set();
        pickedSeen = new Set();
      }
      const pool = /** @type {Slot[]} */ (pools.get(p));
      const n = split === 'dev' ? DEV_CASES : active.has(p) ? TEST_CASES : TEST_CASES_OTHER;
      /** @param {readonly Slot[]} items */
      const pick = (items) => {
        const reply = new Set(pickedReply);
        const seen = new Set(pickedSeen);
        let refused = 0;
        const picked = stratifiedOrder(items, n, {
          cell: cellOf,
          conv: (s) => s.convId,
          accept: (s) => !conflicts(s, reply, seen),
          onRefuse: () => { refused++; },
          onPick: (s) => {
            for (const id of s.replyIds) reply.add(id);
            for (const id of s.seenIds) seen.add(id);
          },
        });
        return { picked, reply, seen, overlap: refused + pool.length - items.length };
      };
      let r = pick(pool);
      // short of n with slots left: the random order wasted room; the largest conflict-free set is close to what a
      // greedy pass in time order keeps (each case blocks a stretch of its conversation), then stratify inside it
      if (r.picked.length < n && r.picked.length < pool.length) {
        const packed = packInTime(pool, pickedReply, pickedSeen);
        if (packed.length > r.picked.length) {
          const r2 = pick(packed);
          if (r2.picked.length > r.picked.length) r = r2;
        }
      }
      pickedReply = r.reply;
      pickedSeen = r.seen;
      out.set(`${split}|${p}`, { picked: r.picked, pool: pool.length, cells: new Set(pool.map(cellOf)).size, overlap: r.overlap });
    }
  }
  return out;
}

/**
 * A11.6 conflict with the cases picked so far: the slot's real reply is among what they show, or it shows their reply.
 * @param {Slot} s @param {ReadonlySet<string>} reply @param {ReadonlySet<string>} seen
 */
function conflicts(s, reply, seen) {
  return s.replyIds.some((id) => seen.has(id)) || s.seenIds.some((id) => reply.has(id));
}

/**
 * A large conflict-free subset of `pool` (given the cases already picked): a greedy pass in time order (snowflake ids
 * of the replies), keeping every slot that conflicts with nothing kept.
 * @param {readonly Slot[]} pool @param {ReadonlySet<string>} reply0 @param {ReadonlySet<string>} seen0
 * @returns {Slot[]}  in the pool's own order (stratifiedOrder's within-cell order)
 */
function packInTime(pool, reply0, seen0) {
  const reply = new Set(reply0);
  const seen = new Set(seen0);
  const byTime = [...pool].sort((a, b) => a.key.length - b.key.length || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  /** @type {Set<Slot>} */
  const kept = new Set();
  for (const s of byTime) {
    if (conflicts(s, reply, seen)) continue;
    kept.add(s);
    for (const id of s.replyIds) reply.add(id);
    for (const id of s.seenIds) seen.add(id);
  }
  return pool.filter((s) => kept.has(s));
}

/**
 * @param {StepContext} ctx
 */
async function run(ctx) {
  const { log } = ctx;
  const dataDir = ctx.args.dataDir;
  const peopleJson = readJsonIfExists(ctx.paths.people);
  if (!peopleJson) throw new Error('identity/people.json absent : relancez l\'étape 02');
  const personas = personasOf(peopleJson);
  if (personas.length === 0) throw new Error('aucune persona dans identity/people.json');
  const personaOf = new Map(personas.map((x) => [x.personId, x.personaId]));

  /** @type {Map<string, Slot[]>} personaId → slots */
  const slots = new Map(personas.map((x) => [x.personaId, []]));
  /** @type {Map<string, Record<string, number>>} */
  const excluded = new Map(personas.map((x) => [x.personaId, {}]));
  /** @param {string} p @param {string} why */
  const drop = (p, why) => {
    const r = /** @type {Record<string, number>} */ (excluded.get(p));
    r[why] = (r[why] ?? 0) + 1;
  };

  const db = openCorpus(ctx.paths.corpus, { readOnly: true });
  try {
    const epoch = getMeta(db, 'epoch');
    if (getMeta(db, 'step04') !== epoch) throw new Error('l\'étape 04 n\'a pas tourné sur ce corpus : relancez-la');
    const guildId = String(getMeta(db, 'guildId') ?? '');
    const people = loadPeople(ctx, db);
    const channels = db.all('SELECT id, parent_id FROM channels WHERE mined = 1 AND ingested > 0 ORDER BY id');
    const rowsStmt = db.prepare(`SELECT ${TURN_COLUMNS}, m.burst_id, m.conv_id FROM messages m WHERE m.channel_id = ? ORDER BY m.seq`);
    const burstStmt = db.prepare(`SELECT id, conv_id, person_id, split, ctx_json, addr_json FROM bursts WHERE channel_id = ? ORDER BY id`);
    const prog = progress(log, 'cas : messages', 200_000);
    for (const c of channels) {
      const channelId = String(c.id);
      /** @type {Map<number, Record<string, any>>} */
      const bursts = new Map(burstStmt.all(channelId).map((b) => [Number(b.id), b]));
      const wanted = [...bursts.values()].some((b) => b.person_id && personaOf.has(String(b.person_id)) && (b.split === 'test' || b.split === 'dev'));
      if (!wanted) continue;
      const chInfo = { guildId, parentId: c.parent_id ? String(c.parent_id) : null };
      /** @type {Turn[]} */
      const turns = [];
      /** @type {{ burst: number|null, conv: number|null }[]} */
      const extra = [];
      /** @type {Map<string, number>} */
      const pos = new Map();
      /** @type {Map<number, number[]>} */
      const burstPos = new Map();
      /** @type {Map<number, number[]>} conv → positions */
      const convPos = new Map();
      for (const r of /** @type {Iterable<Record<string, any>>} */ (rowsStmt.iterate(channelId))) {
        prog.tick();
        const t = rowToTurn(r, chInfo);
        const i = turns.length;
        turns.push(t);
        const burst = r.burst_id === null ? null : Number(r.burst_id);
        const conv = r.conv_id === null ? null : Number(r.conv_id);
        extra.push({ burst, conv });
        pos.set(t.id, i);
        if (burst !== null) {
          const l = burstPos.get(burst);
          if (l) l.push(i);
          else burstPos.set(burst, [i]);
        }
        if (conv !== null) {
          const l = convPos.get(conv);
          if (l) l.push(i);
          else convPos.set(conv, [i]);
        }
      }
      /** @type {Map<number, string[]>} */
      const flagCache = new Map();
      /** @param {number} i */
      const flagsAt = (i) => {
        let f = flagCache.get(i);
        if (!f) flagCache.set(i, (f = floorFlags(turns[i].text)));
        return f;
      };
      /** @type {Map<number, boolean>} */
      const convSensitive = new Map();
      /** @param {number} conv */
      const sensitive = (conv) => {
        let s = convSensitive.get(conv);
        if (s === undefined) {
          s = (convPos.get(conv) ?? []).some((i) => flagsAt(i).some((f) => FLOOR_CONV.has(f)));
          convSensitive.set(conv, s);
        }
        return s;
      };

      for (const [burstId, b] of bursts) {
        const p = b.person_id ? String(b.person_id) : null;
        const personaId = p ? personaOf.get(p) : undefined;
        if (!p || !personaId) continue;
        const split = b.split === 'test' || b.split === 'dev' ? /** @type {'test'|'dev'} */ (b.split) : null;
        if (!split) continue;
        const idx = burstPos.get(burstId);
        if (!idx || idx.length === 0) continue;
        const targetTurns = idx.map((i) => turns[i]);
        const first = targetTurns[0];
        const i0 = idx[0];
        const convId = b.conv_id === null ? null : Number(b.conv_id);
        if (convId === null) {
          drop(personaId, 'sans-conversation');
          continue;
        }

        // the answered turn, as step 07 finds it
        /** @type {Turn|null} */
        let answered = null;
        let explicit = false;
        let hiddenTarget = false;
        for (const t of targetTurns) {
          if (!t.replyTo) continue;
          const j = pos.get(t.replyTo.id);
          if (j === undefined || j >= i0) continue;
          if (sameAuthor(turns[j], first)) continue;
          if (!visible(turns[j])) {
            hiddenTarget = true;
            continue;
          }
          answered = turns[j];
          explicit = true;
          break;
        }
        if (!answered && hiddenTarget) {
          drop(personaId, 'reponse-a-un-bot');
          continue;
        }
        if (!answered) {
          for (let j = i0 - 1; j >= 0 && j >= i0 - LOOKBACK; j--) {
            const t = turns[j];
            if (first.ts - t.ts > CTX_WINDOW_MS || extra[j].conv !== convId) break;
            if (!visible(t)) continue;
            if (!sameAuthor(t, first)) answered = t;
            break;
          }
        }
        if (!answered) {
          drop(personaId, 'pas-une-reponse');
          continue;
        }

        const lines = U.targetLines(targetTurns);
        if (U.thinTarget(lines)) {
          drop(personaId, 'cible-vide');
          continue;
        }
        if (isDegenerate(lines.join(' '))) {
          drop(personaId, 'spam');
          continue;
        }

        // context: the ≤ 60 messages right before, ≤ 30 days old
        /** @type {number[]} */
        const ctxIdx = [];
        for (let j = i0 - 1; j >= 0 && ctxIdx.length < CONTEXT_MAX; j--) {
          if (first.ts - turns[j].ts > CONTEXT_MAX_AGE_MS) break;
          ctxIdx.push(j);
        }
        ctxIdx.reverse();
        if (!ctxIdx.some((j) => visible(turns[j]))) {
          drop(personaId, 'contexte-vide');
          continue;
        }

        // A10.4 floor
        const targetFlags = [...new Set([...idx.flatMap(flagsAt), ...(idx.length > 1 ? floorFlags(lines.join('\n')) : [])])];
        const tf = targetFlags.find((f) => FLOOR_TARGET.has(f));
        if (tf) {
          drop(personaId, `plancher-reponse:${tf}`);
          continue;
        }
        /** @type {string|undefined} */
        let cf;
        for (const j of ctxIdx) {
          const recent = first.ts - turns[j].ts <= RECENT_MS;
          cf = flagsAt(j).find((f) => FLOOR_CONTEXT.has(f) || (recent && FLOOR_RECENT.has(f)));
          if (cf) break;
        }
        if (cf) {
          drop(personaId, `plancher-contexte:${cf}`);
          continue;
        }
        // a rule spanning the last context turns and the reply (step 07's joined check): minor + sexual
        const near = ctxIdx.filter((j) => visible(turns[j])).slice(-4).map((j) => turns[j].text);
        if (floorFlags([...near, ...lines].join('\n')).some((f) => FLOOR_CONV.has(f))) {
          drop(personaId, 'plancher-joint');
          continue;
        }
        const convsTouched = new Set([convId, ...ctxIdx.map((j) => extra[j].conv)].filter((x) => x !== null));
        if ([...convsTouched].some((x) => sensitive(/** @type {number} */ (x)))) {
          drop(personaId, 'conversation-sensible');
          continue;
        }

        // ctxType / wasAddressed from the answered turn's burst (step 03), as step 07
        const ja = /** @type {number} */ (pos.get(answered.id));
        const ab = extra[ja].burst !== null ? bursts.get(/** @type {number} */ (extra[ja].burst)) : undefined;
        const ctxMap = ab?.ctx_json ? JSON.parse(ab.ctx_json) : null;
        const addr = ab?.addr_json ? JSON.parse(ab.addr_json) : null;
        const w = Number(addr?.[p]?.w ?? 0);
        const fromMap = ctxMap ? (ctxMap[p] ?? ctxMap['*']) : null;
        /** @type {CtxType} */
        let ctxType = /** @type {CtxType} */ (CTX_TYPES.has(fromMap) && fromMap !== 'opener' ? fromMap : answered.media.length ? 'media' : 'statement');
        const wasAddressed = w >= CTX_ADDRESSED_MIN || ctxType === 'question_to_me' || ctxType === 'addressed'
          || (answered.mentions.userIds ?? []).some((u) => people.classify(u).personId === p);
        if (explicit && first.ts - answered.ts > LATE_MS) ctxType = 'late';

        // what a judge sees (eval/judge.js contextText: render keeps the last 15 visible turns, quotes their reply
        // targets, pins the answered turn)
        const shown = ctxIdx.filter((j) => visible(turns[j])).slice(-JUDGE_CONTEXT_TURNS).map((j) => turns[j]);
        const seenIds = [...new Set([...shown.map((t) => t.id), ...shown.map((t) => t.replyTo?.id ?? '').filter(Boolean), answered.id])];

        /** @type {Slot[]} */ (slots.get(personaId)).push({
          key: first.id,
          personaId,
          split,
          channelId,
          convId,
          contextMsgIds: ctxIdx.map((j) => turns[j].id),
          realReply: lines,
          realLatencyMs: Math.max(0, first.ts - answered.ts),
          ctxType,
          wasAddressed,
          bucket: U.measure(lines).bucket,
          replyIds: targetTurns.map((t) => t.id),
          seenIds,
        });
      }
    }
  } finally {
    db.close();
  }

  // ── selection and files
  const active = activePersonaIds(personas, readJsonIfExists(path.join(dataDir, 'eval', 'split.json')));
  const picks = selectCases(personas.map((x) => x.personaId), slots, active);
  fs.mkdirSync(casesDir(dataDir), { recursive: true });
  /** @type {Record<string, string>} */
  const outputs = {};
  /** @type {Record<string, unknown>} */
  const summary = {};
  /** @type {string[]} */
  const hashes = [];
  for (const { personaId } of personas) {
    /** @type {EvalCase[]} */
    const cases = [];
    /** @type {Record<string, unknown>} */
    const per = { excluded: excluded.get(personaId), active: active.has(personaId) };
    for (const split of /** @type {const} */ (['test', 'dev'])) {
      const r = /** @type {{ picked: Slot[], pool: number, cells: number, overlap: number }} */ (picks.get(`${split}|${personaId}`));
      cases.push(...r.picked.map(caseOf));
      per[split] = {
        pool: r.pool,
        cases: r.picked.length,
        cells: r.cells,
        convs: new Set(r.picked.map((s) => s.convId)).size,
        addressed: r.picked.filter((s) => s.wasAddressed).length,
        refusedOverlap: r.overlap,
      };
    }
    const file = casesFile(dataDir, personaId);
    const text = cases.map((c) => `${JSON.stringify(c)}\n`).join('');
    writeFileAtomic(file, text);
    hashes.push(sha1(text));
    outputs[personaId] = file;
    summary[personaId] = per;
    log.info('cas écrits', { persona: personaId, test: /** @type {any} */ (per.test).cases, dev: /** @type {any} */ (per.dev).cases });
  }
  return { outputs, outputHash: hashJson({ hashes }), summary: { personas: summary } };
}

/** @type {import('./lib/runner').Step} */
const step = { id: '12', title: 'evalsets', fingerprint, run };
module.exports = {
  ...step, stratifiedOrder, cellOf, caseOf, floorFlags, casesFile, casesDir, activePersonaIds, selectCases, TEST_CASES, TEST_CASES_OTHER,
  ACTIVE_PERSONAS, DEV_CASES, JUDGE_CONTEXT_TURNS, NON_OVERLAP_SCOPE, PARAMS, CONTEXT_MAX, FLOOR_TARGET, FLOOR_CONTEXT,
};

if (require.main === module) cli(step);
