'use strict';
/**
 * Step 03 (SPEC §21, §7, §8.3): bursts, conversations, reply edges, with the shared core rules.
 * - speech = human messages that are not commands (bots, commands and system messages are context only);
 * - burst: consecutive speech messages of one author, ≤ 60 s apart;
 * - conversation: per channel, a gap above the valley of the log-gap histogram (clamped [20, 60] min) opens a new
 *   one; channels with few gaps use the pooled threshold. Ids are stable (hash of the first message id);
 * - every burst gets core/scene.buildScene and core/addressing.analyze (offline: twin state HERE, so names resolve
 *   to humans), over a transcript view positioned at the burst; `ctx_json` holds the ctxType for each addressed
 *   person and "*" for everyone else (core/scene.ctxTypeOf);
 * - reply edge of a burst (one per burst): explicit reply 1.0, mention 0.7, vocative name 0.7, adjacency (another
 *   author's burst ended ≤ 3 min before) 0.5;
 * - channels: `mined` = 0 for commandes-*, the NSFW category and pipeline.excludeChannels (§11.1), `conv_gap_min`;
 * - validation (§7.4): explicit replies to a person are hidden and the rules must find that person again.
 */
const crypto = require('node:crypto');
const { People } = require('../../src/core/people');
const { buildScene, ctxTypeOf, analyzeTurn, compileLexicons, isSpeech, CTX_ADDRESSED_MIN } = require('../../src/core/scene');
const { analyze } = require('../../src/core/addressing');
const { countWords } = require('../../src/post/text');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, progress, median, round, parisDate,
} = require('./lib/common');
const { openCorpus, getMeta, setMeta, rowToTurn, TURN_COLUMNS, inBatches } = require('./lib/corpus');
const { BURST_GAP_MS, CONV_GAP, valleyGapMin, convIdOf } = require('./lib/segment');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').Burst} Burst */
/** @typedef {import('../../src/types').Addressing} Addressing */
/** @typedef {import('../../src/store/db').Db} Db */

/** Turns kept in the transcript view (scene/addressing look at ≤ 100 turns before a burst). */
const WINDOW = 600;
const ADJACENT_MS = 3 * 60_000;
/** Channel names never mined by default (§11.1): bot command channels. Category NSFW too. */
const DEFAULT_EXCLUDE = ['^commandes-'];
const EXCLUDED_CATEGORIES = /^nsfw$/i;

/** @param {StepContext} ctx @returns {string[]} */
function excludePatterns(ctx) {
  const cfg = readJsonIfExists(ctx.paths.pipelineConfig);
  const fromCfg = Array.isArray(cfg?.pipeline?.excludeChannels) ? cfg.pipeline.excludeChannels.map(String) : [];
  return [...DEFAULT_EXCLUDE, ...fromCfg, ...ctx.args.excludeChannels];
}

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m02 = requireManifest(ctx.args.dataDir, '02', '03');
  const inputs = {
    identity: m02.outputHash,
    people: hashFile(ctx.paths.people),
    exclude: excludePatterns(ctx),
    code: codeHash(baseSources(__filename, require.resolve('../../src/post/text'))),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * People of the corpus: people.json, persona links as persona-likes (so "bot <prénom>" is never the human), and
 * the latest display name of every other author (labels of unknown users). normalize wrote "nickname || name":
 * rememberName keeps the last call, so the nickname rows come last and win.
 * @param {StepContext} ctx
 * @param {Pick<Db, 'all'>} db
 */
function loadPeople(ctx, db) {
  const file = readJsonIfExists(ctx.paths.people);
  if (!file) throw new Error('identity/people.json absent : relancez l\'étape 02');
  const personas = (file.persons ?? []).filter((/** @type {any} */ p) => p.personaId).map((/** @type {any} */ p) => ({ id: p.personaId, personId: p.personId }));
  const people = People.load(file, personas);
  for (const r of db.all(`SELECT author_id, value FROM author_names WHERE (author_id, last_ts) IN
      (SELECT author_id, max(last_ts) FROM author_names GROUP BY author_id) ORDER BY author_id, field = 'nick'`)) {
    people.rememberName(r.author_id, r.value);
  }
  return people;
}

/**
 * The part of ChannelTranscript the rules read (core/scene TranscriptLike), over a sliding window of the channel.
 */
class WindowView {
  constructor() {
    /** @type {Turn[]} */
    this.turns = [];
    /** @type {Map<string, Turn>} */
    this.byId = new Map();
    this.version = 0;
  }

  /** @param {Turn} t */
  push(t) {
    this.turns.push(t);
    this.byId.set(t.id, t);
    this.version = t.seq;
    if (this.turns.length > WINDOW * 2) {
      for (const old of this.turns.splice(0, this.turns.length - WINDOW)) this.byId.delete(old.id);
    }
  }

  /** @param {number} seq @returns {Turn[]} */
  since(seq) {
    let i = this.turns.length;
    while (i > 0 && this.turns[i - 1].seq >= seq) i--;
    return this.turns.slice(i);
  }

  /** @param {string} id */
  get(id) {
    return this.byId.get(id) ?? null;
  }
}

/**
 * ctxType per target: "*" for anyone not addressed, plus each addressed person (core/scene.ctxTypeOf).
 * @param {import('../../src/types').Scene} scene
 * @param {Addressing} addr
 */
function ctxMap(scene, addr) {
  /** @type {Record<string, string>} */
  const out = { '*': ctxTypeOf(scene, addr, { personId: '\u0000' }) };
  for (const [p, e] of Object.entries(addr.humans)) if (e.w >= CTX_ADDRESSED_MIN) out[p] = ctxTypeOf(scene, addr, { personId: p });
  return out;
}

/**
 * @typedef {object} OpenBurst
 * @property {Turn[]} turns
 * @property {string} authorId
 * @property {string} key  author id + person id
 * @property {number} convId
 */

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} fp
 */
async function run(ctx, fp) {
  const { log } = ctx;
  const db = openCorpus(ctx.paths.corpus);
  try {
    const epoch = getMeta(db, 'epoch');
    if (getMeta(db, 'step02') !== epoch) throw new Error('l\'étape 02 n\'a pas tourné sur ce corpus : relancez-la');
    const guildId = String(getMeta(db, 'guildId') ?? '');
    const people = loadPeople(ctx, db);
    const lex = compileLexicons(null);

    // ── channels: mined flag (§11.1)
    const patterns = excludePatterns(ctx).map((p) => new RegExp(p, 'i'));
    const channels = db.all('SELECT id, name, category, parent_id, is_thread, ingested FROM channels ORDER BY id');
    const byId = new Map(channels.map((c) => [String(c.id), c]));
    /** @param {any} c @returns {boolean} */
    const excluded = (c) => {
      if (!c) return false;
      const parent = c.parent_id ? byId.get(String(c.parent_id)) : null;
      const cat = c.is_thread ? parent?.category ?? null : c.category;
      if (cat && EXCLUDED_CATEGORIES.test(String(cat))) return true;
      if (patterns.some((re) => re.test(String(c.name)))) return true;
      return Boolean(parent) && excluded(parent);
    };

    // ── conversation gap per channel (speech gaps)
    /** @type {Map<string, number[]>} */
    const gaps = new Map();
    const tsStmt = db.prepare(`SELECT ts FROM messages WHERE channel_id = ? AND author_kind = 'human' AND is_command = 0
      ORDER BY seq`);
    for (const c of channels) {
      const list = [];
      let prev = null;
      for (const r of /** @type {Iterable<Record<string, any>>} */ (tsStmt.iterate(c.id))) {
        if (prev !== null) list.push((Number(r.ts) - prev) / 1000);
        prev = Number(r.ts);
      }
      gaps.set(String(c.id), list);
    }
    const pooled = valleyGapMin([...gaps.values()].flat(), { minGaps: 1 }) ?? CONV_GAP.defaultMin;
    /** @type {Map<string, number>} */
    const convGap = new Map(channels.map((c) => [String(c.id), valleyGapMin(/** @type {number[]} */ (gaps.get(String(c.id)))) ?? pooled]));
    gaps.clear();
    db.tx(() => {
      const up = db.prepare('UPDATE channels SET mined = ?, conv_gap_min = ? WHERE id = ?');
      for (const c of channels) up.run(excluded(c) ? 0 : 1, convGap.get(String(c.id)) ?? pooled, c.id);
      db.exec('DELETE FROM bursts; DELETE FROM convs; DELETE FROM reply_edges; UPDATE messages SET burst_id = NULL, conv_id = NULL');
    });

    const insBurst = db.prepare(`INSERT INTO bursts(id, channel_id, conv_id, author_id, person_id, first_id, last_id, first_seq,
        last_seq, start_ts, end_ts, n_msgs, n_words, n_chars, question, grp, laugh_only, media_only, link_only, real_world,
        react_class, addr_json, ctx_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insConv = db.prepare(`INSERT INTO convs(id, channel_id, first_id, start_ts, end_ts, start_date, n_msgs, n_bursts,
        gap_before_ms, opener_person) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insEdge = db.prepare(`INSERT INTO reply_edges(burst_id, channel_id, src_author, src_person, dst_id, dst_burst,
        dst_author, dst_person, kind, w, delta_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const upMsg = db.prepare('UPDATE messages SET burst_id = ?, conv_id = ? WHERE id = ?');
    const rowsStmt = db.prepare(`SELECT ${TURN_COLUMNS} FROM messages m WHERE m.channel_id = ? ORDER BY m.seq`);

    const prog = progress(log, 'segmentation : messages', 200_000);
    let burstId = 0;
    const stats = { bursts: 0, convs: 0, edges: /** @type {Record<string, number>} */ ({}), goldReplies: 0, goldFound: 0, goldPredicted: 0, goldAnyName: 0 };

    for (const c of channels) {
      if (!(Number(c.ingested) > 0)) continue;
      const channelId = String(c.id);
      const gapMs = /** @type {number} */ (convGap.get(channelId)) * 60_000;
      const view = new WindowView();
      const chInfo = { guildId, parentId: c.parent_id ? String(c.parent_id) : null };
      /** @type {Map<string, number>} message id → burst id (reply edge targets) */
      const burstOfMsg = new Map();
      /** @type {{ id: number, authorId: string, endTs: number, lastId: string }|null} */
      let prevBurst = null;
      /** @type {OpenBurst|null} */
      let open = null;
      /** @type {{ id: number, firstId: string, startTs: number, endTs: number, nMsgs: number, nBursts: number, gapBefore: number|null, opener: string|null }|null} */
      let conv = null;
      let lastSpeechTs = null;
      /** @type {[number|null, number|null, string][]} */
      const msgUpdates = [];

      const closeConv = () => {
        if (!conv) return;
        insConv.run(conv.id, channelId, conv.firstId, conv.startTs, conv.endTs, parisDate(conv.startTs), conv.nMsgs, conv.nBursts,
          conv.gapBefore, conv.opener);
        stats.convs++;
      };

      const closeBurst = () => {
        if (!open) return;
        const b = open;
        open = null;
        const id = ++burstId;
        /** @type {Burst} */
        const burst = { channelId, authorId: b.authorId, turns: b.turns, startTs: b.turns[0].ts, endTs: /** @type {Turn} */ (b.turns.at(-1)).ts };
        const scene = buildScene(burst, view, lex);
        const addr = analyze(burst, view, people, () => 'HERE', scene, { lexicons: lex });
        let words = 0;
        let chars = 0;
        for (const t of b.turns) {
          const content = analyzeTurn(t, lex).content.trim();
          words += countWords(content);
          chars += content.length;
          burstOfMsg.set(t.id, id);
        }
        const first = b.turns[0];
        const last = /** @type {Turn} */ (b.turns.at(-1));
        insBurst.run(id, channelId, b.convId, b.authorId, first.author.personId, first.id, last.id, first.seq, last.seq,
          first.ts, last.ts, b.turns.length, words, chars, scene.question ? 1 : 0, scene.group ? 1 : 0, scene.laughOnly ? 1 : 0,
          scene.mediaOnly ? 1 : 0, scene.linkOnly ? 1 : 0, scene.realWorld ? 1 : 0, scene.reactClass,
          JSON.stringify(addr.humans), JSON.stringify(ctxMap(scene, addr)));
        stats.bursts++;
        if (conv) conv.nBursts++;

        // reply edge: explicit reply, mention, vocative name, adjacency
        const self = first.author.personId ?? `u:${b.authorId}`;
        /** @type {{ kind: string, w: number, target: Turn|null, dstId: string|null, person: string|null, authorId: string|null }|null} */
        let edge = null;
        for (const t of b.turns) {
          if (!t.replyTo) continue;
          const target = view.get(t.replyTo.id);
          const authorId = target?.author.id ?? t.replyTo.authorId;
          if (!authorId || authorId === b.authorId) continue;
          const person = target ? target.author.personId : people.classify(authorId, t.ts).personId;
          edge = { kind: 'reply', w: 1, target, dstId: t.replyTo.id, person, authorId };
          break;
        }
        if (!edge) {
          const mentioned = b.turns.flatMap((t) => t.mentions.userIds).find((u) => u !== b.authorId && people.classify(u).kind === 'human');
          if (mentioned) edge = { kind: 'mention', w: 0.7, target: null, dstId: null, person: people.classify(mentioned).personId, authorId: mentioned };
        }
        if (!edge) {
          const named = Object.entries(addr.humans).filter(([p, e]) => e.why === 'name' && e.w >= 0.7 && p !== self)
            .sort((x, y) => y[1].w - x[1].w || (x[0] < y[0] ? -1 : 1))[0];
          if (named) edge = { kind: 'name', w: 0.7, target: null, dstId: null, person: named[0], authorId: people.person(named[0])?.userIds[0] ?? null };
        }
        if (!edge && prevBurst && prevBurst.authorId !== b.authorId && first.ts - prevBurst.endTs <= ADJACENT_MS) {
          const target = view.get(prevBurst.lastId);
          edge = { kind: 'adjacent', w: 0.5, target, dstId: prevBurst.lastId, person: target?.author.personId ?? null, authorId: prevBurst.authorId };
        }
        if (edge) {
          const dstBurst = edge.target ? burstOfMsg.get(edge.target.id) ?? null : null;
          insEdge.run(id, channelId, b.authorId, first.author.personId, edge.dstId, dstBurst, edge.authorId,
            edge.person, edge.kind, edge.w, edge.target ? first.ts - edge.target.ts : null);
          stats.edges[edge.kind] = (stats.edges[edge.kind] ?? 0) + 1;
        }

        // §7.4 validation: hide each explicit reply to another person, the rules must still find that person
        const gold = b.turns.map((t) => (t.replyTo ? view.get(t.replyTo.id) : null))
          .find((t) => t && t.author.personId && t.author.id !== b.authorId && t.author.personId !== first.author.personId);
        if (gold?.author.personId) {
          stats.goldReplies++;
          const hidden = b.turns.map((t) => ({ ...t, replyTo: null }));
          const hb = { ...burst, turns: hidden };
          const a2 = analyze(hb, view, people, () => 'HERE', null, { lexicons: lex });
          const ranked = Object.entries(a2.humans).sort((x, y) => y[1].w - x[1].w);
          if (ranked[0] && ranked[0][1].w >= CTX_ADDRESSED_MIN) {
            stats.goldPredicted++;
            if (ranked[0][0] === gold.author.personId) stats.goldFound++;
          }
          if (a2.humans[gold.author.personId]?.why === 'name') stats.goldAnyName++;
        }
        prevBurst = { id, authorId: b.authorId, endTs: last.ts, lastId: last.id };
      };

      for (const r of /** @type {Iterable<Record<string, any>>} */ (rowsStmt.iterate(channelId))) {
        prog.tick();
        const t = rowToTurn(r, chInfo);
        view.push(t);
        const speech = isSpeech(t) && t.author.kind === 'human' && (t.text.trim() !== '' || t.media.length > 0);
        if (!speech) {
          msgUpdates.push([null, conv && lastSpeechTs !== null && t.ts - lastSpeechTs <= gapMs ? conv.id : null, t.id]);
          continue;
        }
        if (lastSpeechTs === null || t.ts - lastSpeechTs > gapMs) {
          closeBurst();
          closeConv();
          conv = {
            id: convIdOf(t.id), firstId: t.id, startTs: t.ts, endTs: t.ts, nMsgs: 0, nBursts: 0,
            gapBefore: lastSpeechTs === null ? null : t.ts - lastSpeechTs, opener: t.author.personId,
          };
        }
        const cv = /** @type {NonNullable<typeof conv>} */ (conv);
        cv.endTs = t.ts;
        cv.nMsgs++;
        // one speaker per burst: the shared Deleted User id can hide several people (message-level overrides)
        const key = `${t.author.id}|${t.author.personId ?? ''}`;
        if (open && (open.key !== key || t.ts - /** @type {Turn} */ (open.turns.at(-1)).ts > BURST_GAP_MS)) closeBurst();
        if (!open) open = { turns: [], authorId: t.author.id, key, convId: cv.id };
        open.turns.push(t);
        msgUpdates.push([burstId + 1, cv.id, t.id]);
        lastSpeechTs = t.ts;
      }
      closeBurst();
      closeConv();
      inBatches(db, msgUpdates, ([b, cv, id]) => upMsg.run(b, cv, id), 20_000);
    }
    db.tx(() => setMeta(db, 'step03', String(epoch)));

    const gapsMin = [...convGap.values()];
    const summary = {
      bursts: stats.bursts,
      convs: stats.convs,
      replyEdges: stats.edges,
      minedChannels: channels.filter((c) => !excluded(c) && Number(c.ingested) > 0).length,
      excludedChannels: channels.filter((c) => excluded(c) && Number(c.ingested) > 0).length,
      convGapMin: { pooled, min: Math.min(...gapsMin), median: median(gapsMin), max: Math.max(...gapsMin) },
      addressingValidation: {
        goldReplies: stats.goldReplies,
        accuracy: stats.goldReplies ? round(stats.goldFound / stats.goldReplies) : null,
        precisionWhenPredicted: stats.goldPredicted ? round(stats.goldFound / stats.goldPredicted) : null,
        coverage: stats.goldReplies ? round(stats.goldPredicted / stats.goldReplies) : null,
        nameCue: stats.goldReplies ? round(stats.goldAnyName / stats.goldReplies) : null,
      },
    };
    log.info('segmentation terminée', { bursts: summary.bursts, convs: summary.convs });
    // convs and bursts were rewritten without their split (step 04): a fresh output hash makes step 04 run again
    return { outputs: { corpus: ctx.paths.corpus }, outputHash: hashJson({ input: fp.hash, run: crypto.randomUUID() }), summary };
  } finally {
    db.close();
  }
}

/** @type {import('./lib/runner').Step} */
const step = { id: '03', title: 'segment', fingerprint, run };
module.exports = { ...step, WindowView, ctxMap, loadPeople };

if (require.main === module) cli(step);
