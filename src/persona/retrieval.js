'use strict';
/**
 * Retrieval of few-shot examples (SPEC §11) from `data/index/<personaId>.sqlite` (§20 schema, built by pipeline
 * steps 07–08): real (context → reply) units of the person.
 *
 *   q  = embed(neutral render of the last 3 live turns + the last turn again)    1 embed call; failure → BM25 only
 *   C  = top150(cos) ∪ top50(bm25 on ctx_last)
 *   s(u) = 0.55·cos + 0.20·bm25n + 0.10·[interlocutor = anchor author] + 0.15·ctxMatch(u, plan.ctxType)
 *        + 0.05·[channelKind = live kind] + 0.05·recency(hl 540 d) − 0.10·[|bucket − plan.bucket| ≥ 2]
 *        − 1·[unit in the live conversation (eval) or < 7 d old] − 1·[char-3 Jaccard(target, own output) ≥ 0.7]
 *        − 0.3·[the reply carries a formula the persona has used up (G7, `avoid`; never an anchor then)]
 *        (+ mode.retrieval.boostTags)
 *        ctxMatch = 1 for the same ctxType, ½ when both are questions (question_to_me / group_q), else 0
 *        (AMENDMENTS A11.4: situational shots preferably of the same ctxType; the weight was 0.05, exact match only)
 *   MMR (λ 0.6 since A11.4, similarity = char-3 Jaccard of targets), ≤ 1 unit per corpus conversation → 6 situational
 *   (8 when the persona has < 3k units); 2 anchors (is_anchor) matching bucket and ctxType, drawn with
 *   rng.fork('anchors', persona, channel, liveConvId) of the CALL's rng (A11.4: the composer passes the claim's rng,
 *   so the anchors change from one call to the next instead of staying put during a conversation). The anchors are
 *   drawn first (independent of the query text) and the situational shots are picked among the other units and
 *   conversations.
 * Shots are returned anchors first, then situational by ascending score (best last, §10.1).
 *
 * Unit metadata and the int8 vectors are loaded in RAM at open (≈ 1 KB per unit); contexts are read per shot.
 * The database comes from the injected loader (`loader.openSqlite`, read-only, AMENDMENTS A7.2).
 * Index `meta` keys read here (written by step 07): `channel_names` (JSON {channelId: name}, shot headers),
 * `threshold` (threshold_P of §14, optional).
 */
const { foldText } = require('../core/normalize');
const { charShingles, jaccard } = require('../post/text');

/** @typedef {import('../types').Shot} Shot */
/** @typedef {import('../types').Bucket} Bucket */
/** @typedef {import('../types').CtxType} CtxType */
/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').GlobalConfig['retrieval']} RetrievalCfg */

/**
 * The part of store/db `Db` the retriever uses (read-only).
 * @typedef {object} SqlDb
 * @property {(sql: string, ...params: any[]) => Record<string, any>[]} all
 * @property {(sql: string, ...params: any[]) => Record<string, any>|undefined} get
 * @property {() => void} [close]
 */

/**
 * One unit in RAM (also what `mode.retrieval.filter` receives).
 * @typedef {object} IndexUnit
 * @property {number} id
 * @property {'reply'|'opener'} kind
 * @property {boolean} isAnchor
 * @property {string} conv  corpus conversation key (`conv_id`, or the unit id when absent)
 * @property {number|null} convId
 * @property {string|null} channelId
 * @property {string|null} channelKind
 * @property {number} ts
 * @property {string|null} interlocutor  personId (or user id) of the turn answered
 * @property {CtxType} ctxType
 * @property {Bucket} bucket
 * @property {number} parts
 * @property {string[]} tags
 * @property {string} targetJson
 * @property {number} vec  row in the vector matrix, −1 when the unit has no vector
 */

/**
 * A retrieved shot: §3 Shot plus what the prompt header and cue need.
 * @typedef {Shot & { channelName: string|null, interlocutor: string|null, convId: number|null }} RetrievedShot
 */

/**
 * @typedef {object} RetrievalQuery
 * @property {'reply'|'opener'} [kind]  default reply
 * @property {string} keyText  neutral render of the last 3 live turns + the last again (see keyText)
 * @property {string} ctxLast  text of the last live turn (BM25)
 * @property {{ ctxType: CtxType, bucket: Bucket }} plan
 * @property {{ personId?: string|null, userId?: string|null }|null} [anchorAuthor]
 * @property {string|null} [channelKind]  kind of the live channel (same vocabulary as the index's channel_kind)
 * @property {number} now
 * @property {readonly (number|string)[]} [excludeConvIds]  corpus conversations of the live case (eval)
 * @property {readonly string[]} [ownOutputs]  the persona's last outputs (≤ 50 used)
 * @property {Rng} rng  the call's rng (A11.4): anchors are drawn from rng.fork('anchors', personaId, channelId, liveConvId)
 * @property {string} personaId
 * @property {string} channelId
 * @property {number|string} liveConvId
 * @property {Record<string, number>} [boostTags]  mode.retrieval.boostTags
 * @property {(unit: IndexUnit) => boolean} [filter]  mode.retrieval.filter
 * @property {readonly RegExp[]} [avoid]  G7: the formulas the persona has used up (post/repetition.js formulasAtQuota):
 *   a unit whose reply carries one loses W.formula and is never an anchor, so that the shots do not teach it
 */

/** §19.1 retrieval defaults. */
const DEFAULT_CFG = Object.freeze({
  situational: 6, anchors: 2, lowDataSituational: 8, lowDataUnits: 3000, candidates: 150, mmrLambda: 0.6, minAgeDays: 7,
});
const BM25_TOP = 50;
const DAY_MS = 86_400_000;
const HALF_LIFE_DAYS = 540;
const OWN_COPY_JACCARD = 0.7;
const OWN_OUTPUTS = 50;
const W = Object.freeze({ cos: 0.55, bm25: 0.2, interlocutor: 0.1, ctxType: 0.15, channelKind: 0.05, recency: 0.05, bucketFar: 0.1, hard: 1, formula: 0.3 });
/** A11.4: the question contexts are close enough for half the ctxType credit. @type {ReadonlySet<string>} */
const QUESTION_CTX = new Set(['question_to_me', 'group_q']);

/**
 * ctxType closeness of a unit to the plan (A11.4): 1 same type, ½ both questions, else 0.
 * @param {CtxType} unit
 * @param {CtxType} plan
 */
function ctxMatch(unit, plan) {
  if (unit === plan) return 1;
  return QUESTION_CTX.has(unit) && QUESTION_CTX.has(plan) ? 0.5 : 0;
}
/** @type {readonly Bucket[]} */
const BUCKETS = Object.freeze(['XS', 'S', 'M', 'L', 'XL']);
/** @type {ReadonlySet<string>} */
const CTX_TYPES = new Set(['question_to_me', 'addressed', 'group_q', 'media', 'banter', 'statement', 'opener', 'late']);
const KEY_LINE_CHARS = 300;
/**
 * Target shingle sets kept between searches (≈ 2 KB each). Unbounded, the cache grew to most of a 20k-unit index
 * (~17k sets, +37 MB per persona after 300 searches); one search needs ≈ 200 candidates + anchors.
 */
const SHINGLE_CACHE_MAX = 2048;

// ───────────────────────────── key texts (shared with pipeline step 07/08) ─────────────────────────────

/**
 * Neutral render of a context for the dense key (§11.2): the last 3 rendered turns as "Label : texte", then the
 * last line once more. The pipeline must build `ctx_neutral` / the unit vectors with this same function.
 * @param {readonly Turn[]} turns chronological
 * @param {(t: Turn) => string} labelOf neutral label (People.authorLabel(author, null))
 */
function keyText(turns, labelOf) {
  const vis = turns.filter((t) => !t.deleted && !t.isCommand && t.text.trim()).slice(-3);
  const lines = vis.map((t) => {
    const text = t.text.replace(/\s*\n+\s*/g, ' / ').trim();
    const cps = [...text];
    return `${labelOf(t)} : ${cps.length > KEY_LINE_CHARS ? `${cps.slice(0, KEY_LINE_CHARS).join('')}…` : text}`;
  });
  if (lines.length) lines.push(lines[lines.length - 1]);
  return lines.join('\n');
}

/**
 * Folded words too common in the chat to say anything about a context (function words, pronouns, auxiliaries, laughs,
 * fillers). In an OR query they match nearly every unit, which made the BM25 pass score the whole index on every
 * search; their BM25 weight (idf) is near zero anyway.
 * @type {ReadonlySet<string>}
 */
const FTS_STOPWORDS = new Set((
  'de la le les un une des du et en au aux ce ca ces cet cette se sa son ses ma mon mes ta ton tes nos vos leur leurs '
  + 'je tu il elle on nous vous ils elles me te moi toi lui eux qu que qui quoi quand comme mais ou donc car si ni ne '
  + 'pas plus sur sous dans par pour avec sans chez vers est es suis sont ete etait etre ai as avait avoir ont eu fait '
  + 'faire va vas vais faut peut veut tout tous toute toutes rien meme deja encore aussi alors tres trop bien bon ben '
  + 'bah ah oh eh hein euh ya cest jsuis chui oui ouais non nan mdr mdrr ptdr ptdrr lol xd jsp jpp genre truc '
  + 'the is it to of and you in that this'
).split(' '));

/**
 * FTS5 query of a text: its distinct folded words (≥ 2 chars) that are not FTS_STOPWORDS, quoted, OR-ed. A text made
 * only of such words ("mdr ouais", "t'es où", about 5 % of real contexts) keeps them all: otherwise BM25 gives no
 * candidate and, without vectors (index not embedded yet, embed call failed or over quota), the shots would only be
 * the most recent units. That query costs what every query did before the filter (real 20k index: p50 ≈ 3 ms).
 * '' when the text has no word at all.
 * @param {string} text
 */
function ftsQuery(text) {
  const all = foldText(text).match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const kept = all.filter((w) => !FTS_STOPWORDS.has(w));
  return [...new Set(kept.length ? kept : all)].slice(0, 16).map((w) => `"${w}"`).join(' OR ');
}

/**
 * Per-vector int8 quantization (§11.2): v = round(x / scale), scale = max|x| / 127.
 * @param {ArrayLike<number>} x
 * @returns {{ scale: number, v: Int8Array }}
 */
function quantize(x) {
  let max = 0;
  for (let i = 0; i < x.length; i++) max = Math.max(max, Math.abs(x[i]));
  const scale = max > 0 ? max / 127 : 1;
  const v = new Int8Array(x.length);
  for (let i = 0; i < x.length; i++) v[i] = Math.max(-127, Math.min(127, Math.round(x[i] / scale)));
  return { scale, v };
}

// ───────────────────────────── helpers ─────────────────────────────

/** @param {unknown} s @returns {string[]} */
function parseTags(s) {
  if (typeof s !== 'string' || !s.trim()) return [];
  if (s.trim().startsWith('[')) {
    try {
      const a = JSON.parse(s);
      return Array.isArray(a) ? a.map(String) : [];
    } catch {
      return [];
    }
  }
  return s.split(/[\s,;|]+/).filter(Boolean);
}

/** @param {string} json @returns {string[]} */
function parseTarget(json) {
  try {
    const a = JSON.parse(json);
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

/** @param {Bucket} b */
const bucketIdx = (b) => Math.max(0, BUCKETS.indexOf(b));

/**
 * Deterministic Fisher–Yates.
 * @template T
 * @param {T[]} arr
 * @param {Rng} rng
 */
function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng.u() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ───────────────────────────── Retriever ─────────────────────────────

class Retriever {
  /**
   * @param {SqlDb} db
   * @param {{ cfg?: Partial<RetrievalCfg> }} [o]
   */
  constructor(db, o = {}) {
    this.db = db;
    this.cfg = { ...DEFAULT_CFG, ...o.cfg };
    /** @type {IndexUnit[]} */
    this.units = [];
    /** @type {Map<number, IndexUnit>} */
    this.byId = new Map();
    this.dim = 0;
    /** @type {Int8Array} */
    this.vecs = new Int8Array(0);
    /** @type {Float64Array} norms of the int8 vectors (the per-vector scale cancels in a cosine) */
    this.norms = new Float64Array(0);
    /** @type {Record<string, string>} */
    this.channelNames = {};
    /** @type {number|null} */
    this.threshold = null;
    /** @type {Map<number, Set<string>>} insertion order = age (the oldest is evicted first) */
    this._shingles = new Map();
    this.shingleCacheMax = SHINGLE_CACHE_MAX;
    this._copysetOk = true;
  }

  /**
   * Loads an index opened by the injected loader (`loader.openSqlite(files.index)`).
   * @param {SqlDb} db
   * @param {{ cfg?: Partial<RetrievalCfg> }} [o]
   */
  static open(db, o = {}) {
    const r = new Retriever(db, o);
    r._load();
    return r;
  }

  /** Number of units (all kinds). */
  get size() {
    return this.units.length;
  }

  _load() {
    for (const row of this._metaRows()) {
      if (row.k === 'channel_names') {
        try {
          const m = JSON.parse(String(row.v));
          if (m && typeof m === 'object') this.channelNames = m;
        } catch {
          // ignored: shot headers then omit the channel
        }
      } else if (row.k === 'threshold') {
        const t = Number(row.v);
        if (Number.isFinite(t)) this.threshold = t;
      }
    }
    const rows = this.db.all(`SELECT id, kind, is_anchor, conv_id, channel_id, channel_kind, ts, interlocutor, ctx_type, bucket,
      parts, tags, target_json FROM units ORDER BY id`);
    for (const r of rows) {
      const kind = r.kind === 'opener' ? 'opener' : 'reply';
      const bucket = /** @type {Bucket} */ (BUCKETS.includes(r.bucket) ? r.bucket : 'S');
      const ctxType = /** @type {CtxType} */ (CTX_TYPES.has(r.ctx_type) ? r.ctx_type : kind === 'opener' ? 'opener' : 'statement');
      /** @type {IndexUnit} */
      const u = {
        id: Number(r.id),
        kind,
        isAnchor: Number(r.is_anchor) === 1,
        conv: r.conv_id === null || r.conv_id === undefined ? `u${r.id}` : String(r.conv_id),
        convId: r.conv_id === null || r.conv_id === undefined ? null : Number(r.conv_id),
        channelId: r.channel_id ?? null,
        channelKind: r.channel_kind ?? null,
        ts: Number(r.ts) || 0,
        interlocutor: r.interlocutor ?? null,
        ctxType,
        bucket,
        parts: Math.max(1, Math.min(4, Number(r.parts) || 1)),
        tags: parseTags(r.tags),
        targetJson: String(r.target_json ?? '[]'),
        vec: -1,
      };
      this.units.push(u);
      this.byId.set(u.id, u);
    }
    this._loadVectors();
  }

  /** @returns {Record<string, any>[]} */
  _metaRows() {
    try {
      return this.db.all('SELECT k, v FROM meta');
    } catch {
      return [];
    }
  }

  _loadVectors() {
    /** @type {Record<string, any>[]} */
    let rows;
    try {
      rows = this.db.all('SELECT id, v FROM vecs ORDER BY id');
    } catch {
      return;
    }
    const usable = rows.filter((r) => r.v instanceof Uint8Array && r.v.byteLength > 0 && this.byId.has(Number(r.id)));
    if (!usable.length) return;
    this.dim = usable[0].v.byteLength;
    const ok = usable.filter((r) => r.v.byteLength === this.dim);
    this.vecs = new Int8Array(ok.length * this.dim);
    this.norms = new Float64Array(ok.length);
    ok.forEach((r, i) => {
      const v = new Int8Array(r.v.buffer, r.v.byteOffset, r.v.byteLength);
      this.vecs.set(v, i * this.dim);
      let n = 0;
      for (let k = 0; k < this.dim; k++) n += v[k] * v[k];
      this.norms[i] = Math.sqrt(n);
      /** @type {IndexUnit} */ (this.byId.get(Number(r.id))).vec = i;
    });
  }

  /** The persona's copyset (§14 step 7): `has(copyKey(text))`. */
  get copyset() {
    return {
      /** @param {string} h */
      has: (h) => {
        if (!this._copysetOk) return false;
        try {
          return Boolean(this.db.get('SELECT 1 AS x FROM copyset WHERE h = ?', h));
        } catch {
          this._copysetOk = false;
          return false;
        }
      },
    };
  }

  /** @param {IndexUnit} u */
  target(u) {
    return parseTarget(u.targetJson);
  }

  /**
   * The turn each reply unit answered (`ctx_last`, step 07), by unit id: read on demand, not kept (PersonaRuntime
   * measures the person's echo share with it once at load). Empty when the index cannot give it.
   * @returns {Map<number, string>}
   */
  lastTexts() {
    try {
      return new Map(this.db.all("SELECT id, ctx_last FROM units WHERE kind = 'reply'")
        .map((r) => /** @type {[number, string]} */ ([Number(r.id), String(r.ctx_last ?? '')])));
    } catch {
      return new Map();
    }
  }

  /** @param {IndexUnit} u */
  _targetShingles(u) {
    let s = this._shingles.get(u.id);
    if (!s) {
      s = charShingles(this.target(u).join(' '), 3);
      this._shingles.set(u.id, s);
      while (this._shingles.size > this.shingleCacheMax) this._shingles.delete(/** @type {number} */ (this._shingles.keys().next().value));
    }
    return s;
  }

  /**
   * Cosine of every pool unit with the query vector.
   * @param {Float32Array|number[]} q
   * @param {IndexUnit[]} pool
   * @returns {Map<number, number>}
   */
  _cosines(q, pool) {
    let qn = 0;
    for (let k = 0; k < this.dim; k++) qn += q[k] * q[k];
    qn = Math.sqrt(qn);
    /** @type {Map<number, number>} */
    const out = new Map();
    if (!(qn > 0)) return out;
    for (const u of pool) {
      if (u.vec < 0 || !(this.norms[u.vec] > 0)) continue;
      const off = u.vec * this.dim;
      let dot = 0;
      for (let k = 0; k < this.dim; k++) dot += q[k] * this.vecs[off + k];
      out.set(u.id, dot / (qn * this.norms[u.vec]));
    }
    return out;
  }

  /**
   * BM25 on ctx_last, normalized to [0, 1] (best = 1).
   * @param {string} text
   * @param {'reply'|'opener'} kind
   * @returns {Map<number, number>}
   */
  _bm25(text, kind) {
    /** @type {Map<number, number>} */
    const out = new Map();
    const q = ftsQuery(text);
    if (!q) return out;
    /** @type {Record<string, any>[]} */
    let rows;
    try {
      rows = this.db.all(`SELECT u.id AS id, bm25(units_fts) AS r FROM units_fts JOIN units u ON u.id = units_fts.rowid
        WHERE units_fts MATCH ? AND u.kind = ? ORDER BY r, u.id LIMIT ?`, q, kind, BM25_TOP);
    } catch {
      return out;
    }
    const raw = rows.map((r) => -Number(r.r));
    const max = Math.max(0, ...raw);
    rows.forEach((r, i) => out.set(Number(r.id), max > 0 ? Math.max(0, raw[i]) / max : 1 - i / rows.length));
    return out;
  }

  /**
   * @param {RetrievalQuery} q
   * @param {((text: string) => Promise<Float32Array|number[]|null>)|null} embed  null or a failure → BM25 only
   * @returns {Promise<RetrievedShot[]>} anchors first, then situational by ascending score
   */
  async search(q, embed) {
    const kind = q.kind ?? 'reply';
    const filter = q.filter;
    const pool = this.units.filter((u) => u.kind === kind && (!filter || safeFilter(filter, u)));
    if (!pool.length) return [];
    const k = this.units.length < this.cfg.lowDataUnits ? this.cfg.lowDataSituational : this.cfg.situational;

    /** @type {Float32Array|number[]|null} */
    let qv = null;
    if (embed && this.dim > 0 && q.keyText.trim()) {
      try {
        const v = await embed(q.keyText);
        if (v && v.length === this.dim) qv = v;
      } catch {
        qv = null;
      }
    }
    const cos = qv ? this._cosines(qv, pool) : new Map();
    const bm = this._bm25(q.ctxLast, kind);
    const inPool = new Set(pool.map((u) => u.id));

    /** @type {Set<number>} */
    const cand = new Set([...cos.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, this.cfg.candidates).map(([id]) => id));
    for (const id of bm.keys()) if (inPool.has(id)) cand.add(id);
    if (cand.size === 0) {
      // neither key answered (no vectors, no shared word): same context type first, then the most recent
      for (const u of [...pool].sort((a, b) => Number(b.ctxType === q.plan.ctxType) - Number(a.ctxType === q.plan.ctxType) || b.ts - a.ts || a.id - b.id).slice(0, this.cfg.candidates)) {
        cand.add(u.id);
      }
    }

    const own = (q.ownOutputs ?? []).slice(-OWN_OUTPUTS).map((t) => charShingles(t, 3)).filter((s) => s.size > 0);
    const excluded = new Set((q.excludeConvIds ?? []).map(String));
    /** @param {IndexUnit} u */
    const hard = (u) => (excluded.has(u.conv) || q.now - u.ts < this.cfg.minAgeDays * DAY_MS ? 1 : 0)
      + (own.some((o) => jaccard(this._targetShingles(u), o) >= OWN_COPY_JACCARD) ? 1 : 0);
    // G7: a reply carrying a formula the persona has used up (one shot already over-represents a rare formula)
    const avoid = q.avoid ?? [];
    /** @type {Map<number, boolean>} */
    const carriesMemo = new Map();
    /** @param {IndexUnit} u */
    const carries = (u) => {
      if (!avoid.length) return false;
      let c = carriesMemo.get(u.id);
      if (c === undefined) {
        const lines = this.target(u);
        c = avoid.some((re) => lines.some((l) => {
          re.lastIndex = 0;
          return re.test(l);
        }));
        carriesMemo.set(u.id, c);
      }
      return c;
    };
    /** @param {IndexUnit} u */
    const score = (u) => {
      const a = q.anchorAuthor;
      const interloc = Boolean(u.interlocutor && a && (u.interlocutor === a.personId || u.interlocutor === a.userId));
      const age = Math.max(0, q.now - u.ts) / DAY_MS;
      let s = W.cos * (cos.get(u.id) ?? 0)
        + W.bm25 * (bm.get(u.id) ?? 0)
        + W.interlocutor * Number(interloc)
        + W.ctxType * ctxMatch(u.ctxType, q.plan.ctxType)
        + W.channelKind * Number(Boolean(q.channelKind) && u.channelKind === q.channelKind)
        + W.recency * 0.5 ** (age / HALF_LIFE_DAYS)
        - W.bucketFar * Number(Math.abs(bucketIdx(u.bucket) - bucketIdx(q.plan.bucket)) >= 2)
        - W.hard * hard(u)
        - W.formula * Number(carries(u));
      for (const t of u.tags) s += q.boostTags?.[t] ?? 0;
      return s;
    };

    // anchors first: their draw never depends on the query text, so they stay put during a conversation
    const anchors = this._anchors(pool, q, (u) => hard(u) + Number(carries(u)));
    const anchorIds = new Set(anchors.map((u) => u.id));
    /** @type {{ u: IndexUnit, s: number }[]} */
    const scored = [...cand].filter((id) => !anchorIds.has(id))
      .map((id) => /** @type {IndexUnit} */ (this.byId.get(id))).map((u) => ({ u, s: score(u) }));
    const situational = this._mmr(scored, k, new Set(anchors.map((u) => u.conv)));

    const anchorShots = anchors.map((u) => this._shot(u, score(u), true));
    const situShots = [...situational].sort((a, b) => a.s - b.s || b.u.id - a.u.id).map((x) => this._shot(x.u, x.s, false));
    return [...anchorShots, ...situShots].filter((s) => s.target.length > 0);
  }

  /**
   * MMR over the candidates, ≤ 1 unit per corpus conversation (the anchors' conversations included).
   * @param {{ u: IndexUnit, s: number }[]} scored
   * @param {number} k
   * @param {Set<string>} [usedConvs]
   */
  _mmr(scored, k, usedConvs = new Set()) {
    const lambda = this.cfg.mmrLambda;
    /** @type {{ u: IndexUnit, s: number }[]} */
    const picked = [];
    const convs = new Set(usedConvs);
    const left = [...scored].sort((a, b) => b.s - a.s || a.u.id - b.u.id);
    while (picked.length < k) {
      /** @type {{ x: { u: IndexUnit, s: number }, m: number }|null} */
      let best = null;
      for (const x of left) {
        if (convs.has(x.u.conv) || picked.includes(x)) continue;
        let sim = 0;
        for (const p of picked) sim = Math.max(sim, jaccard(this._targetShingles(x.u), this._targetShingles(p.u)));
        const m = lambda * x.s - (1 - lambda) * sim;
        if (!best || m > best.m) best = { x, m };
      }
      if (!best) break;
      picked.push(best.x);
      convs.add(best.x.u.conv);
    }
    return picked;
  }

  /**
   * Anchors (§11.3): is_anchor units with the plan's bucket and ctxType (relaxed to bucket, then ctxType, then any),
   * in an order drawn once per (persona, channel, live conversation); the situational shots are picked among the
   * other units.
   * @param {IndexUnit[]} pool
   * @param {RetrievalQuery} q
   * @param {(u: IndexUnit) => number} hard
   * @returns {IndexUnit[]}
   */
  _anchors(pool, q, hard) {
    const need = this.cfg.anchors;
    if (need <= 0) return [];
    const all = pool.filter((u) => u.isAnchor);
    const b = q.plan.bucket;
    const c = q.plan.ctxType;
    const tiers = [
      all.filter((u) => u.bucket === b && u.ctxType === c),
      all.filter((u) => u.bucket === b),
      all.filter((u) => u.ctxType === c),
      all,
    ];
    const rng = q.rng.fork('anchors', q.personaId, q.channelId, q.liveConvId);
    /** @type {IndexUnit[]} */
    const picked = [];
    const convs = new Set();
    tiers.forEach((tier, i) => {
      for (const u of shuffle(tier, rng.fork('tier', i))) {
        if (picked.length >= need) return;
        if (picked.includes(u) || convs.has(u.conv) || hard(u) > 0) continue;
        picked.push(u);
        convs.add(u.conv);
      }
    });
    return picked;
  }

  /**
   * @param {IndexUnit} u
   * @param {number} s
   * @param {boolean} isAnchor
   * @returns {RetrievedShot}
   */
  _shot(u, s, isAnchor) {
    const row = this.db.get('SELECT ctx_render FROM units WHERE id = ?', u.id);
    return {
      unitId: u.id,
      isAnchor,
      channelId: u.channelId ?? '',
      channelName: (u.channelId && this.channelNames[u.channelId]) || null,
      ts: u.ts,
      ctxRender: String(row?.ctx_render ?? ''),
      target: this.target(u).map((l) => l.trim()).filter(Boolean),
      bucket: u.bucket,
      parts: u.parts,
      ctxType: u.ctxType,
      score: Math.round(s * 1e4) / 1e4,
      interlocutor: u.interlocutor,
      convId: u.convId,
    };
  }

  close() {
    this.db.close?.();
  }
}

/**
 * A mode filter that throws keeps the unit (a broken mode must not empty the shots).
 * @param {(u: IndexUnit) => boolean} f @param {IndexUnit} u
 */
function safeFilter(f, u) {
  try {
    return f(u) !== false;
  } catch {
    return true;
  }
}

module.exports = { Retriever, keyText, ftsQuery, quantize, ctxMatch, DEFAULT_CFG, W, SHINGLE_CACHE_MAX, FTS_STOPWORDS };
