'use strict';
/**
 * Step 07 (SPEC §11.1, §20): retrieval units → data/index/<personaId>.sqlite (production: every split) and
 * data/index/eval/<personaId>.sqlite (train only), each with units, FTS5 on ctx_last, copyset and meta.
 *
 * Units of persona P (person p), over the mined channels:
 * - reply: a burst of p (≤ 4 parts) that carries an explicit reply to another author, or whose previous visible turn
 *   (same conversation, ≤ 10 min before) is another author's. The answered turn gives `interlocutor` (personId, else
 *   user id), `ctx_last` and the ctxType (its burst's ctx_json for p, step 03; an explicit reply to a turn > 30 min
 *   older is `late`). Context = the previous ≤ 4 visible turns of the conversation within 10 min, the answered turn
 *   forced in;
 * - opener: p's burst that opens a conversation (step 03); context = the last ≤ 3 visible turns before the gap.
 * Exclusions: a flag (safety localFlags: pii, slur, minorsex, selfharm, threat, denylist; plus the distress lexicon)
 * on the target or a context turn — per message, per multi-message burst (a rule can span the parts of a burst: a
 * sexual term in one message, a minor cue in the next) and on the unit's context + target joined; every unit of a
 * sensitive conversation (selfharm, minorsex or a private term anywhere in it, a burst included: session-level
 * propagation, see SESSION_FLAGS); an explicit reply to a turn the render never shows (external or legacy bot output,
 * command); spam-like or media-only/too-short targets; unmined channels (commandes-*, NSFW, pipeline.excludeChannels;
 * step 03). The eval index also drops every unit with a dev/test (or unknown) split on its target or a context turn.
 * Cap 20k units per index, recency-weighted (half-life 540 d); typicality = percentile of the char-LM log-ratio
 * person − server (post/score meanLogRatio) of the target; ≈ 300 anchors in the [40, 80] band.
 * Copyset = copyKey (post/anticopy) of every real message of p ≥ 25 chars (every channel; eval: train only).
 * ctx_render = core/render renderShotContext (viewer p); ctx_neutral = persona/retrieval keyText (neutral labels):
 * the text step 08 embeds. channel_kind = core/channelKinds over the channel's own name (A8.6), with the rules the
 * live bot reads (persona/shared channelKindSource: data/config.json first).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { renderShotContext } = require('../../src/core/render');
const { analyzeTurn, compileLexicons, CTX_ADDRESSED_MIN } = require('../../src/core/scene');
const { channelKindOf, compileChannelKinds } = require('../../src/core/channelKinds');
const { keyText } = require('../../src/persona/retrieval');
const { meanLogRatio } = require('../../src/post/score');
const { localFlags, isDistress } = require('../../src/safety/safety');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, progress, sha1,
} = require('./lib/common');
const { openCorpus, getMeta, rowToTurn, TURN_COLUMNS } = require('./lib/corpus');
const { loadPeople } = require('./03-segment');
const { safetySources } = require('./06-lexicon');
const { isDegenerate } = require('./persona/lexicon');
const U = require('./persona/units');
const { wp8Paths, charLmFile, indexFile, personasOf, channelKindSource } = require('./persona/shared');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').CharLm} CharLm */
/** @typedef {import('../../src/types').CtxType} CtxType */
/** @typedef {import('./persona/units').IndexRow} IndexRow */

const CAP = 20_000;
const CTX_WINDOW_MS = 10 * 60_000;
const REPLY_CTX = 4;
const OPENER_CTX = 3;
const LATE_MS = 30 * 60_000;
const LOOKBACK = 60;
/**
 * Flags whose presence anywhere in a conversation excludes the whole conversation (§11.1 session propagation): the
 * red lines (first-person self-harm phrases, sexual terms near a minor cue) and private terms. The distress PREFILTER
 * (safety isDistress: "je craque", "je pleure"… — banter hyperbole most of the time, confirmed by moderation live)
 * only excludes the units whose target or context carries it: propagated, it removed ~30 % of the corpus.
 */
const SESSION_FLAGS = new Set(['selfharm', 'minorsex', 'denylist']);
const CTX_TYPES = new Set(['question_to_me', 'addressed', 'group_q', 'media', 'banter', 'statement', 'opener', 'late']);

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const dataDir = ctx.args.dataDir;
  const m04 = requireManifest(dataDir, '04', '07');
  const m06 = requireManifest(dataDir, '06', '07');
  const P = wp8Paths(dataDir);
  const src = path.join(__dirname, '..', '..', 'src');
  const inputs = {
    corpus: m04.outputHash,
    lexicon: m06.outputHash,
    people: hashFile(ctx.paths.people),
    denylist: hashFile(P.denylist),
    channelKinds: channelKindSource(dataDir).rules,
    params: { CAP, CTX_WINDOW_MS, REPLY_CTX, OPENER_CTX, LATE_MS, band: U.ANCHOR_BAND, anchors: U.ANCHOR_TARGET, hl: U.HALF_LIFE_DAYS },
    code: codeHash(baseSources(__filename, path.join(__dirname, '03-segment.js'), path.join(__dirname, '06-lexicon.js'),
      ...['lexicon.js', 'units.js', 'shared.js'].map((f) => path.join(__dirname, 'persona', f)),
      ...['core/render.js', 'core/channelKinds.js', 'persona/retrieval.js', 'post/score.js', 'post/anticopy.js', 'post/text.js']
        .map((f) => path.join(src, ...f.split('/'))),
      ...safetySources())),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * @typedef {object} Candidate  a unit before capping (rendered already)
 * @property {string} key  first message id of the target (sampling, anchors)
 * @property {'reply'|'opener'} kind
 * @property {number|null} convId
 * @property {string} channelId
 * @property {string} channelKind
 * @property {number} ts
 * @property {string|null} interlocutor
 * @property {boolean} wasAddressed
 * @property {CtxType} ctxType
 * @property {string} split  the target's split
 * @property {boolean} evalOk  target and context all in train
 * @property {string[]} target
 * @property {string} ctxRender
 * @property {string} ctxNeutral
 * @property {string} ctxLast
 */

/** Visible in a render (§6.3: not deleted, not a command, not empty). @param {Turn} t */
const visible = (t) => !t.deleted && !t.isCommand && t.text.trim() !== '';

/** @param {Turn} a @param {Turn} b */
function sameAuthor(a, b) {
  if (a.author.personId && b.author.personId) return a.author.personId === b.author.personId;
  return a.author.id === b.author.id;
}

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} fp
 */
async function run(ctx, fp) {
  const { log } = ctx;
  const dataDir = ctx.args.dataDir;
  const P = wp8Paths(dataDir);
  const peopleJson = readJsonIfExists(ctx.paths.people);
  if (!peopleJson) throw new Error('identity/people.json absent : relancez l\'étape 02');
  const personas = personasOf(peopleJson);
  if (personas.length === 0) throw new Error('aucune persona dans identity/people.json');
  const personaOf = new Map(personas.map((x) => [x.personId, x.personaId]));
  const denylist = readJsonIfExists(P.denylist);
  const kinds = channelKindSource(dataDir);
  const kindRules = compileChannelKinds(kinds.rules);
  const lex = compileLexicons(null);
  /** Every local flag of a text (with the denylist), plus the distress prefilter. @param {string} text */
  const flagsOf = (text) => {
    const f = /** @type {string[]} */ (localFlags(text, { denylist }));
    if (isDistress(text)) f.push('distress');
    return f;
  };

  const serverLm = /** @type {CharLm} */ (readGz(P.serverLm, '06'));
  /**
   * A person with too few train messages has no LM (step 06 MIN_MESSAGES): every unit then gets the same typicality.
   * @type {Map<string, CharLm|null>}
   */
  const lms = new Map(personas.map((x) => {
    const file = charLmFile(dataDir, x.personId);
    if (!fs.existsSync(file)) {
      log.warn('unités : pas de LM pour cette personne (trop peu de messages), typicalité uniforme', { persona: x.personaId });
      return [x.personId, null];
    }
    return [x.personId, /** @type {CharLm} */ (readGz(file, '06'))];
  }));

  const db = openCorpus(ctx.paths.corpus, { readOnly: true });
  /** @type {Map<string, Candidate[]>} personId → candidates */
  const cands = new Map(personas.map((x) => [x.personId, []]));
  /** @type {Map<string, Record<string, number>>} */
  const reasons = new Map(personas.map((x) => [x.personId, {}]));
  /** @param {string} p @param {string} why */
  const drop = (p, why) => {
    const r = /** @type {Record<string, number>} */ (reasons.get(p));
    r[why] = (r[why] ?? 0) + 1;
  };
  /** @type {Map<string, Set<string>>} personId → copyset (prod), eval copyset */
  const copyProd = new Map(personas.map((x) => [x.personId, new Set()]));
  const copyEval = new Map(personas.map((x) => [x.personId, new Set()]));
  /** @type {Record<string, string>} */
  const channelNames = {};
  let refTs = 0;
  try {
    const epoch = getMeta(db, 'epoch');
    if (getMeta(db, 'step04') !== epoch) throw new Error('l\'étape 04 n\'a pas tourné sur ce corpus : relancez-la');
    const guildId = String(getMeta(db, 'guildId') ?? '');
    const people = loadPeople(ctx, db);
    refTs = Number(db.get('SELECT max(ts) AS t FROM messages')?.t ?? Date.now());

    // ── flags of every message of the mined channels, and the sensitive conversations
    /** @type {Map<string, string[]>} message id → flags (flagged messages only) */
    const flags = new Map();
    /** @type {Set<number>} */
    const sensitive = new Set();
    const progF = progress(log, 'unités : drapeaux', 200_000);
    for (const r of /** @type {Iterable<Record<string, any>>} */ (db.prepare(`SELECT m.id, m.conv_id, m.text FROM messages m
        JOIN channels c ON c.id = m.channel_id WHERE c.mined = 1`).iterate())) {
      progF.tick();
      const text = String(r.text ?? '');
      if (!text.trim()) continue;
      const f = flagsOf(text);
      if (f.length === 0) continue;
      flags.set(String(r.id), f);
      if (r.conv_id !== null && f.some((x) => SESSION_FLAGS.has(x))) sensitive.add(Number(r.conv_id));
    }
    /** multi-message bursts whose joined text trips a rule (a rule can span parts that are clean one by one) */
    let flaggedBursts = 0;

    // ── units, channel by channel
    log.info('unités : types de salon', { source: kinds.source, rules: kinds.rules.length });
    const channels = db.all('SELECT id, name, parent_id, is_thread FROM channels WHERE mined = 1 AND ingested > 0 ORDER BY id');
    const rowsStmt = db.prepare(`SELECT ${TURN_COLUMNS}, m.burst_id, m.conv_id, m.split FROM messages m WHERE m.channel_id = ? ORDER BY m.seq`);
    const burstStmt = db.prepare(`SELECT id, conv_id, person_id, ctx_json, addr_json FROM bursts WHERE channel_id = ? ORDER BY id`);
    const convStmt = db.prepare(`SELECT id, first_id, opener_person FROM convs WHERE channel_id = ?`);
    const prog = progress(log, 'unités : messages', 200_000);
    for (const c of channels) {
      const channelId = String(c.id);
      const kind = channelKindOf({ name: String(c.name), isThread: Number(c.is_thread) === 1 }, kindRules);
      const chInfo = { guildId, parentId: c.parent_id ? String(c.parent_id) : null };
      /** @type {Turn[]} */
      const turns = [];
      /** @type {{ burst: number|null, conv: number|null, split: string }[]} */
      const extra = [];
      /** @type {Map<string, number>} */
      const pos = new Map();
      /** @type {Map<number, number[]>} burst id → positions */
      const burstPos = new Map();
      for (const r of /** @type {Iterable<Record<string, any>>} */ (rowsStmt.iterate(channelId))) {
        prog.tick();
        const t = rowToTurn(r, chInfo);
        const i = turns.length;
        turns.push(t);
        const burst = r.burst_id === null ? null : Number(r.burst_id);
        // a message without a split (never expected after step 04) is not train: it stays out of the eval index
        extra.push({ burst, conv: r.conv_id === null ? null : Number(r.conv_id), split: r.split == null ? 'inconnu' : String(r.split) });
        pos.set(t.id, i);
        if (burst !== null) {
          const l = burstPos.get(burst);
          if (l) l.push(i);
          else burstPos.set(burst, [i]);
        }
      }
      /** @type {Map<number, Record<string, any>>} */
      const bursts = new Map(burstStmt.all(channelId).map((b) => [Number(b.id), b]));
      /** @type {Map<number, Record<string, any>>} */
      const convs = new Map(convStmt.all(channelId).map((v) => [Number(v.id), v]));
      // a rule can span the parts of one burst: the whole burst is flagged, its conversation too for a session flag
      // (a conversation lives in one channel, so this runs before any unit of it is built)
      /** @type {Set<number>} */
      const burstFlagged = new Set();
      for (const [burstId, idx] of burstPos) {
        if (idx.length < 2) continue;
        const f = flagsOf(idx.map((i) => turns[i].text).join('\n'));
        if (f.length === 0) continue;
        burstFlagged.add(burstId);
        flaggedBursts++;
        const cv = extra[idx[0]].conv;
        if (cv !== null && f.some((x) => SESSION_FLAGS.has(x))) sensitive.add(cv);
      }
      /** @param {number} i position of a turn in `turns` */
      const flaggedAt = (i) => flags.has(turns[i].id) || (extra[i].burst !== null && burstFlagged.has(/** @type {number} */ (extra[i].burst)));
      let used = false;

      for (const [burstId, b] of bursts) {
        const p = b.person_id ? String(b.person_id) : null;
        if (!p || !personaOf.has(p)) continue;
        const idx = burstPos.get(burstId);
        if (!idx || idx.length === 0) continue;
        const targetTurns = idx.map((i) => turns[i]);
        const first = targetTurns[0];
        const i0 = idx[0];
        const convId = b.conv_id === null ? null : Number(b.conv_id);

        // answered turn / kind
        /** @type {Turn|null} */
        let answered = null;
        let explicit = false;
        let hiddenTarget = false;
        for (const t of targetTurns) {
          if (!t.replyTo) continue;
          const j = pos.get(t.replyTo.id);
          if (j === undefined || j >= i0) continue;
          if (sameAuthor(turns[j], first)) continue;
          // the answer to a turn no render shows (external or legacy bot output, a command): the shot would answer
          // something its context lacks, and the bot's text would become the BM25 key
          if (!visible(turns[j])) {
            hiddenTarget = true;
            continue;
          }
          answered = turns[j];
          explicit = true;
          break;
        }
        if (!answered && hiddenTarget) {
          drop(p, 'reponse-a-un-bot');
          continue;
        }
        /** @type {'reply'|'opener'|null} */
        let unitKind = answered ? 'reply' : null;
        const conv = convId !== null ? convs.get(convId) : undefined;
        if (!unitKind && conv && String(conv.first_id) === first.id && conv.opener_person === p) unitKind = 'opener';
        if (!unitKind) {
          for (let j = i0 - 1; j >= 0 && j >= i0 - LOOKBACK; j--) {
            const t = turns[j];
            if (first.ts - t.ts > CTX_WINDOW_MS || extra[j].conv !== convId) break;
            if (!visible(t)) continue;
            if (!sameAuthor(t, first)) {
              answered = t;
              unitKind = 'reply';
            }
            break;
          }
        }
        if (!unitKind) continue;

        // context
        /** @type {number[]} */
        let ctxIdx = [];
        if (unitKind === 'reply') {
          for (let j = i0 - 1; j >= 0 && ctxIdx.length < REPLY_CTX && j >= i0 - LOOKBACK; j--) {
            const t = turns[j];
            if (first.ts - t.ts > CTX_WINDOW_MS || extra[j].conv !== convId) break;
            if (visible(t)) ctxIdx.push(j);
          }
          const a = /** @type {Turn} */ (answered);
          const ja = /** @type {number} */ (pos.get(a.id));
          if (!ctxIdx.includes(ja)) {
            if (ctxIdx.length >= REPLY_CTX) ctxIdx.splice(ctxIdx.length - 1, 1);
            ctxIdx.push(ja);
          }
        } else {
          for (let j = i0 - 1; j >= 0 && ctxIdx.length < OPENER_CTX; j--) if (visible(turns[j])) ctxIdx.push(j);
        }
        ctxIdx = ctxIdx.sort((x, y) => x - y);
        const ctxTurns = ctxIdx.map((j) => turns[j]);

        // exclusions
        const lines = U.targetLines(targetTurns);
        if (U.thinTarget(lines)) {
          drop(p, 'cible-vide');
          continue;
        }
        if (isDegenerate(lines.join(' '))) {
          drop(p, 'spam');
          continue;
        }
        if (idx.some(flaggedAt) || ctxIdx.some(flaggedAt)) {
          drop(p, 'drapeau');
          continue;
        }
        // a rule spanning turns of the shot (a context turn and the reply, or two context turns)
        if (flagsOf([...ctxTurns.map((t) => t.text), ...lines].join('\n')).length) {
          drop(p, 'drapeau-joint');
          continue;
        }
        const convsTouched = new Set([convId, ...ctxIdx.map((j) => extra[j].conv)].filter((x) => x !== null));
        if ([...convsTouched].some((x) => sensitive.has(/** @type {number} */ (x)))) {
          drop(p, 'conversation-sensible');
          continue;
        }

        // metadata
        /** @type {CtxType} */
        let ctxType = 'opener';
        let wasAddressed = false;
        if (unitKind === 'reply') {
          const a = /** @type {Turn} */ (answered);
          const ja = /** @type {number} */ (pos.get(a.id));
          const ab = extra[ja].burst !== null ? bursts.get(/** @type {number} */ (extra[ja].burst)) : undefined;
          const ctxMap = ab?.ctx_json ? JSON.parse(ab.ctx_json) : null;
          const addr = ab?.addr_json ? JSON.parse(ab.addr_json) : null;
          const w = Number(addr?.[p]?.w ?? 0);
          const fromMap = ctxMap ? (ctxMap[p] ?? ctxMap['*']) : null;
          ctxType = /** @type {CtxType} */ (CTX_TYPES.has(fromMap) ? fromMap : a.media.length ? 'media' : 'statement');
          wasAddressed = w >= CTX_ADDRESSED_MIN || ctxType === 'question_to_me' || ctxType === 'addressed'
            || (a.mentions.userIds ?? []).some((u) => people.classify(u).personId === p);
          if (explicit && first.ts - a.ts > LATE_MS) ctxType = 'late';
        }
        const splits = [...idx.map((i) => extra[i].split), ...ctxIdx.map((j) => extra[j].split)];
        const neutral = (/** @type {Turn} */ t) => people.authorLabel(t.author, null);
        const lastCtx = ctxTurns.length ? ctxTurns[ctxTurns.length - 1] : null;
        const ctxLastTurn = unitKind === 'reply' ? /** @type {Turn} */ (answered) : lastCtx;
        /** @type {Candidate} */
        const cand = {
          key: first.id,
          kind: unitKind,
          convId,
          channelId,
          channelKind: kind,
          ts: first.ts,
          interlocutor: unitKind === 'reply' ? (/** @type {Turn} */ (answered).author.personId ?? /** @type {Turn} */ (answered).author.id) : null,
          wasAddressed,
          ctxType,
          split: extra[i0].split,
          evalOk: splits.every((s) => s === 'train'),
          target: lines,
          ctxRender: renderShotContext(ctxTurns, p, people),
          ctxNeutral: keyText(ctxTurns, neutral),
          ctxLast: ctxLastTurn ? ctxLastTurn.text.replace(/\s*\n+\s*/g, ' / ').trim() : '',
        };
        /** @type {Candidate[]} */ (cands.get(p)).push(cand);
        used = true;
      }
      if (used) channelNames[channelId] = String(c.name);
    }
    log.info('unités : drapeaux posés', { flagged: flags.size, flaggedBursts, sensitiveConvs: sensitive.size });

    // ── copysets: every real message of p (any channel), messages and multi-part bursts
    for (const { personId: p } of personas) {
      const prodSet = /** @type {Set<string>} */ (copyProd.get(p));
      const evalSet = /** @type {Set<string>} */ (copyEval.get(p));
      let cur = { burst: /** @type {number|null} */ (-1), parts: /** @type {string[]} */ ([]), train: true };
      const flush = () => {
        if (cur.parts.length > 1) {
          const joined = cur.parts.join('\n');
          U.addCopyKeys([joined], prodSet);
          if (cur.train) U.addCopyKeys([joined], evalSet);
        }
      };
      for (const r of /** @type {Iterable<Record<string, any>>} */ (db.prepare(`SELECT m.burst_id, m.text, m.media_json, m.split
          FROM messages m WHERE m.person_id = ? AND m.author_kind = 'human' ORDER BY m.burst_id, m.seq`).iterate(p))) {
        const burst = r.burst_id === null ? null : Number(r.burst_id);
        if (burst === null || burst !== cur.burst) {
          flush();
          cur = { burst, parts: [], train: true };
        }
        const media = r.media_json ? JSON.parse(r.media_json) : [];
        const content = analyzeTurn(/** @type {Turn} */ (/** @type {unknown} */ ({ text: String(r.text ?? ''), media })), lex).content.trim();
        if (!content) continue;
        const train = r.split === 'train';
        cur.parts.push(content);
        cur.train &&= train;
        U.addCopyKeys([content], prodSet);
        if (train) U.addCopyKeys([content], evalSet);
      }
      flush();
    }
  } finally {
    db.close();
  }

  // ── per persona: cap, typicality, anchors, files
  /** @type {Record<string, string>} */
  const outputs = {};
  /** @type {string[]} */
  const hashes = [];
  /** @type {Record<string, unknown>} */
  const summary = {};
  fs.mkdirSync(P.evalIndexDir, { recursive: true });
  for (const { personaId, personId: p } of personas) {
    const all = /** @type {Candidate[]} */ (cands.get(p)).sort((a, b) => a.ts - b.ts || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const lm = lms.get(p) ?? null;
    /** @type {Map<string, number>} */
    const ratio = new Map();
    /** @param {Candidate} c */
    const typ = (c) => {
      let r = ratio.get(c.key);
      if (r === undefined) {
        const texts = c.target.filter((l) => !l.startsWith('[gif: '));
        r = texts.length && lm ? meanLogRatio(texts, lm, serverLm) : 0;
        ratio.set(c.key, r);
      }
      return r;
    };
    /** @type {Record<string, unknown>} */
    const per = { candidates: all.length, excluded: reasons.get(p) };
    for (const variant of /** @type {const} */ (['prod', 'eval'])) {
      const pool = variant === 'eval' ? all.filter((c) => c.evalOk) : all;
      const kept = U.sampleByRecency(pool, CAP, refTs);
      const pcts = U.percentileRanks(kept.map(typ));
      const anchors = U.pickAnchors(kept.map((c, i) => ({ key: c.key, kind: c.kind, ctxType: c.ctxType, bucket: U.measure(c.target).bucket, pct: pcts[i] })));
      /** @type {IndexRow[]} */
      const rows = kept.map((c, i) => {
        const m = U.measure(c.target);
        return {
          id: i + 1, kind: c.kind, isAnchor: anchors.has(i), convId: c.convId, channelId: c.channelId, channelKind: c.channelKind,
          ts: c.ts, interlocutor: c.interlocutor, wasAddressed: c.wasAddressed, ctxType: c.ctxType, bucket: m.bucket,
          parts: m.parts, typicality: pcts[i], split: c.split, tags: [], ctxRender: c.ctxRender, ctxNeutral: c.ctxNeutral,
          ctxLast: c.ctxLast, target: c.target,
        };
      });
      const copyset = /** @type {Set<string>} */ ((variant === 'eval' ? copyEval : copyProd).get(p));
      const usedChannels = Object.fromEntries([...new Set(rows.map((r) => r.channelId))].sort().map((id) => [id, channelNames[id] ?? '']));
      const file = indexFile(dataDir, personaId, variant);
      U.writeIndex(file, {
        units: rows,
        copyset,
        meta: {
          persona_id: personaId, person_id: p, variant, units: String(rows.length), anchors: String(anchors.size),
          openers: String(rows.filter((r) => r.kind === 'opener').length), copyset: String(copyset.size),
          channel_names: JSON.stringify(usedChannels), input_hash: fp.hash, built_at: new Date().toISOString(),
          cap: String(CAP), half_life_days: String(U.HALF_LIFE_DAYS), typicality: 'percentile of meanLogRatio(person, server)',
        },
      });
      outputs[`${personaId}.${variant}`] = file;
      hashes.push(sha1(JSON.stringify(rows.map((r) => [r.id, r.kind, r.isAnchor, r.ts, r.ctxNeutral, r.target]))));
      per[variant] = { units: rows.length, anchors: anchors.size, openers: rows.filter((r) => r.kind === 'opener').length, copyset: copyset.size };
    }
    summary[personaId] = per;
    log.info('index écrit', { persona: personaId, ...(/** @type {object} */ (per.prod)), eval: /** @type {any} */ (per.eval).units });
  }
  // the index files were rewritten without their vectors: a fresh output hash makes step 08 run again (it refills
  // them from its embedding store, at no cost)
  return { outputs, outputHash: hashJson({ hashes, run: crypto.randomUUID() }), summary: { refTs, personas: summary } };
}

/**
 * @param {string} file
 * @param {string} step
 */
function readGz(file, step) {
  if (!fs.existsSync(file)) throw new Error(`${path.basename(file)} absent : relancez l'étape ${step}`);
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
}

/** @type {import('./lib/runner').Step} */
const step = { id: '07', title: 'units', fingerprint, run };
module.exports = { ...step, CAP };

if (require.main === module) cli(step);
