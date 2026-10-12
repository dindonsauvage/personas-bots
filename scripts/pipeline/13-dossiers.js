'use strict';
/**
 * Step 13 (SPEC §21): bible dossiers → data/bibles/_inputs/
 *   <personaId>/dossier.md    the material a bible-writing agent reads (French), see bible/dossier.js
 *   <personaId>/dossier.json  counts only (sizes, exchanges, lore candidates, flagged themes)
 *   _serveur.md               server-wide lore: people, every clean pin, the top shared phrases
 *   _consignes.md             the writing rules (format, budgets, content rules)
 * TRAIN SPLIT ONLY: corpus messages with split = 'train' (mined channels, humans, no commands) and the EVAL retrieval
 * indexes of step 07 (train-only units, already cleared of flagged turns and sensitive conversations).
 *
 * Per persona: stats summary (stats/<personId>.json, style card), distinctive lexicon with rates (lexicon terms
 * counted again per 1000 messages, for the person and the server), top relationships (reply edges of step 03, both
 * directions) with 5 short exchanges per dyad from the eval indexes (the person answering, and — when the other person
 * has a bot index — the other answering the person), topics (distinctive content terms) with examples and years, eras
 * (per-year distinctive words), lore candidates (pins, phrases used by ≥ 3 people across ≥ 3 months, nicknames, most
 * reacted messages), the flagged themes TO EXCLUDE (§11.1 flags of the person's messages, sensitive conversations,
 * private topics vs the server, sensitive content of the legacy public example), and the legacy v1 personality from
 * `git show cec17fc:data/personas/<id>.json.example` (style hints only; flagged parts redacted; the token is never read).
 * Every example text shown passed the safety flags (with the denylist) and the private-topic filter (bible/themes.js).
 * Logs and the manifest carry counts only.
 */
const fs = require('node:fs');
const path = require('node:path');
const { foldText } = require('../../src/core/normalize');
const { analyzeTurn, compileLexicons, tokenize } = require('../../src/core/scene');
const { hash32 } = require('../../src/core/rng');
const { openDatabase } = require('../../src/store/db');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, readManifest, requireManifest, progress, sha1, writeFileAtomic,
  parisMidnight, addDays,
} = require('./lib/common');
const { openCorpus, getMeta } = require('./lib/corpus');
const { stripBom } = require('../../src/config/load');
const { loadPeople } = require('./03-segment');
const { excludedWords, safetySources } = require('./06-lexicon');
const L = require('./persona/lexicon');
const { wp8Paths, lexiconFile, indexFile, personasOf } = require('./persona/shared');
const T = require('./bible/themes');
const D = require('./bible/dossier');
const { minePhrases, loreScore, TokenStoreBuilder } = require('./bible/phrases');
const { biblePaths, readFacts, gitLegacyReader } = require('./bible/shared');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('./lib/runner').Step} Step */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../src/types').Lexicon} Lexicon */
/** @typedef {import('../../src/types').Denylist} Denylist */
/** @typedef {import('../../src/store/db').Db} Db */
/** @typedef {import('./bible/dossier').DossierData} DossierData */
/** @typedef {import('./bible/dossier').Exchange} Exchange */

const PARAMS = Object.freeze({
  relations: 8, minRelationScore: 5, exchanges: 5, exchangesOwn: 3,
  terms: 40, topics: 15, topicExamples: 2, eras: 8, eraMinMessages: 150, eraMinZ: 2,
  pins: 15, phrasesPersona: 15, phrasesServer: 40, phraseMinOwn: 2, phraseMinPmi: 6, reacted: 8, minReactions: 2,
  commonTokens: 500, exampleMaxChars: 180, replyMaxChars: 220, replyMaxLines: 3, ctxLines: 3, ctxLineMax: 240,
  nicknames: 12, mined: 10,
});
/** §11.1 session-level propagation: a conversation with one of these anywhere is sensitive as a whole (as step 07). */
const SESSION_FLAGS = new Set(['selfharm', 'minorsex', 'denylist']);
/** Step 02's exclusion reason of a "Deleted User" message without a message-level override (AMENDMENTS A4-bis). */
const UNASSIGNED = 'deleted-user-unassigned';
const GIF_LINE = /^\[gif: /;

/** @template K @param {Map<K, number>} m @param {K} k @param {number} [by] */
function inc(m, k, by = 1) {
  m.set(k, (m.get(k) ?? 0) + by);
}

/** @template K, J @param {Map<K, Map<J, number>>} m @param {K} k @param {J} j */
function inc2(m, k, j) {
  let x = m.get(k);
  if (!x) {
    x = new Map();
    m.set(k, x);
  }
  inc(x, j);
}

/** @param {string} text @param {any[]} [media] @returns {Turn} */
const asTurn = (text, media = []) => /** @type {Turn} */ (/** @type {unknown} */ ({ text, media }));

/** Chronological month number (2019-09 → 2019·12 + 8). @param {string} ym */
const monthNo = (ym) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
/** @param {number} no */
const ymOfNo = (no) => `${Math.floor(no / 12)}-${String((no % 12) + 1).padStart(2, '0')}`;

/**
 * @typedef {object} PersonAcc  one persona person, over the train messages of the mined channels
 * @property {number} n  messages
 * @property {number} nTerm  messages that reached the term count (content, not spam)
 * @property {Map<string, number>} years
 * @property {Set<string>} months
 * @property {Map<string, number>} channels
 * @property {Set<number>} convs
 * @property {Map<string, number>} flags
 * @property {Map<string, number>} topics
 * @property {Map<string, Map<string, number>>} topicEntries
 * @property {Map<string, number>} terms  term → messages containing it
 * @property {Set<string>} topicTerms
 * @property {Map<string, Map<string, number>>} termYears  topic term → year → messages
 * @property {Map<string, Map<string, number>>} eraYears  year → word → occurrences
 * @property {Map<string, number>} eraAll
 */

/** @param {Set<string>} topicTerms @returns {PersonAcc} */
function newAcc(topicTerms) {
  return {
    n: 0, nTerm: 0, years: new Map(), months: new Set(), channels: new Map(), convs: new Set(), flags: new Map(),
    topics: new Map(), topicEntries: new Map(), terms: new Map(), topicTerms, termYears: new Map(), eraYears: new Map(),
    eraAll: new Map(),
  };
}

/**
 * Folded words naming a person (first names, person ids, aliases): rare by definition for the phrase miner.
 * @param {any} peopleJson
 */
function nameWords(peopleJson) {
  /** @type {Set<string>} */
  const out = new Set();
  /** @param {unknown} s */
  const add = (s) => {
    if (typeof s !== 'string') return;
    for (const w of foldText(s).split(/[\s_.]+/)) if (w.length >= 2) out.add(w);
  };
  for (const p of peopleJson?.persons ?? []) {
    add(p.firstName);
    add(p.personId);
    for (const a of p.aliases ?? []) add(a?.a);
  }
  return out;
}

/**
 * The legacy v1 persona file → its style hints, with every sensitive sentence or line redacted (the token and every
 * other technical field are never read).
 * @param {string|null} raw
 * @param {Denylist|null} denylist
 * @returns {{ legacy: DossierData['legacy'], themes: Map<string, number> }}
 */
function legacyDigest(raw, denylist) {
  /** @type {Map<string, number>} */
  const themes = new Map();
  if (!raw) return { legacy: null, themes };
  let j;
  try {
    j = JSON.parse(stripBom(raw));
  } catch {
    return { legacy: null, themes };
  }
  /** @param {string} s @returns {string} */
  const screen = (s) => {
    const th = T.themesOf(s, denylist);
    /** @type {string[]} */
    const labels = [];
    for (const f of th.flags) labels.push(T.FLAG_LABELS[f] ?? f);
    for (const [t, e] of Object.entries(th.topics)) labels.push(`${T.TOPIC_LABELS[t] ?? t} (mot-clé « ${e} »)`);
    if (T.hasAgeDetail(s)) labels.push('âge');
    if (!labels.length) return s;
    for (const l of labels) inc(themes, l);
    return `[retiré — ${labels.join(', ')}]`;
  };
  const personality = typeof j?.personality === 'string'
    ? j.personality.split(/(?<=[.!?])\s+/).map((/** @type {string} */ s) => s.trim()).filter(Boolean).map(screen)
    : [];
  /** @type {Set<string>} */
  const exprs = new Set();
  /** @param {unknown} v @param {number} depth */
  const walk = (v, depth) => {
    if (depth > 6 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    for (const [k, x] of Object.entries(v)) {
      if (k === 'expressions' && Array.isArray(x)) for (const e of x) if (typeof e === 'string' && e.trim()) exprs.add(e.trim());
      if (k === 'expression' && typeof x === 'string' && x.trim()) exprs.add(x.trim());
      if (k === 'responses' || k === 'routines') walk(x, depth + 1);
    }
  };
  walk(j, 0);
  const reactions = Array.isArray(j?.reactions) ? j.reactions.filter((/** @type {unknown} */ r) => typeof r === 'string' && r.length <= 16) : [];
  const affinities = j?.affinities && typeof j.affinities === 'object'
    ? Object.entries(j.affinities).filter(([, v]) => typeof v === 'number').map(([k, v]) => /** @type {[string, number]} */ ([screen(k), v]))
    : [];
  return { legacy: { personality, expressions: [...exprs].map(screen), reactions, affinities }, themes };
}

/**
 * @param {{ legacy?: (personaId: string) => string|null }} [deps]  legacy: v1 example reader (tests inject one)
 * @returns {Step & { PARAMS: typeof PARAMS }}
 */
function makeStep(deps = {}) {
  const legacyOf = deps.legacy ?? gitLegacyReader();

  /** @param {StepContext} ctx @returns {Fingerprint} */
  function fingerprint(ctx) {
    const dataDir = ctx.args.dataDir;
    const m04 = requireManifest(dataDir, '04', '13');
    const m05 = requireManifest(dataDir, '05', '13');
    const m06 = requireManifest(dataDir, '06', '13');
    const m07 = readManifest(dataDir, '07');
    const B = biblePaths(dataDir);
    const personas = personasOf(readJsonIfExists(ctx.paths.people));
    const helpers = ['themes.js', 'dossier.js', 'phrases.js', 'shared.js'].map((f) => path.join(__dirname, 'bible', f));
    const src = path.join(__dirname, '..', '..', 'src');
    const inputs = {
      corpus: m04.outputHash,
      stats: m05.outputHash,
      lexicon: m06.outputHash,
      index: m07?.outputHash ?? null,
      people: hashFile(ctx.paths.people),
      draft: hashFile(ctx.paths.peopleDraft),
      denylist: hashFile(wp8Paths(dataDir).denylist),
      facts: hashFile(B.facts),
      legacy: personas.map(({ personaId }) => [personaId, sha1(legacyOf(personaId) ?? '')]),
      params: PARAMS,
      code: codeHash(baseSources(__filename, path.join(__dirname, '03-segment.js'), path.join(__dirname, '06-lexicon.js'),
        ...['lexicon.js', 'shared.js'].map((f) => path.join(__dirname, 'persona', f)), ...helpers,
        ...['core/render.js', 'persona/styleCard.js', 'post/score.js'].map((f) => path.join(src, ...f.split('/'))),
        ...safetySources())),
    };
    return { hash: hashJson(inputs), inputs };
  }

  /**
   * @param {StepContext} ctx
   * @param {Fingerprint} fp
   */
  async function run(ctx, fp) {
    const { log } = ctx;
    const dataDir = ctx.args.dataDir;
    const W = wp8Paths(dataDir);
    const B = biblePaths(dataDir);
    const peopleJson = readJsonIfExists(ctx.paths.people);
    if (!peopleJson) throw new Error('identity/people.json absent : relancez l\'étape 02');
    const personas = personasOf(peopleJson);
    if (personas.length === 0) throw new Error('aucune persona dans identity/people.json');
    const split = readJsonIfExists(ctx.paths.split);
    if (!split?.trainEnd) throw new Error('eval/split.json absent : relancez l\'étape 04');
    const trainEnd = String(split.trainEnd);
    const trainEndTs = parisMidnight(addDays(trainEnd, 1));
    /** @type {Denylist|null} */
    const denylist = readJsonIfExists(W.denylist);
    const facts = readFacts(B.facts);
    const draft = readJsonIfExists(ctx.paths.peopleDraft);
    /** @type {any[]} */
    const persons = peopleJson.persons ?? [];
    const personIndex = new Map(persons.map((p, i) => [String(p.personId), i]));
    const lex = compileLexicons(null);
    const excluded = excludedWords(peopleJson);
    const names = nameWords(peopleJson);

    // ── stats and lexicons
    /** @type {Map<string, PersonStats>} */
    const statsOf = new Map();
    for (const p of persons) {
      const s = readJsonIfExists(path.join(W.statsDir, `${p.personId}.json`));
      if (s) statsOf.set(String(p.personId), s);
    }
    /** @type {Map<string, Lexicon|null>} */
    const lexOf = new Map();
    /** @type {Map<string, string[]>} person → topic terms */
    const topicTermsOf = new Map();
    /** @type {Set<string>} every counted term */
    const counted = new Set();
    for (const { personaId, personId } of personas) {
      if (!statsOf.has(personId)) throw new Error(`stats/${personId}.json absent (persona ${personaId}) : relancez l'étape 05`);
      /** @type {Lexicon|null} */
      const lx = readJsonIfExists(lexiconFile(dataDir, personId));
      lexOf.set(personId, lx);
      const ticKeys = new Set((lx?.tics ?? []).map((t) => foldText(t.id)));
      const terms = (lx?.terms ?? []).filter((t) => T.isCleanExample(t.t.replace(/:/g, ' '), denylist));
      for (const t of terms.slice(0, PARAMS.terms)) counted.add(t.t);
      const topics = terms.filter((t) => isTopicTerm(t.t, ticKeys)).slice(0, PARAMS.topics).map((t) => t.t);
      for (const t of topics) counted.add(t);
      topicTermsOf.set(personId, topics);
    }
    /** @param {string} t folded unigram or bigram */
    function isTopicTerm(t, /** @type {Set<string>} */ ticKeys) {
      const ws = t.split(' ');
      if (ws.length > 2 || ticKeys.has(t)) return false;
      if (ws.some((w) => !/^\p{L}[\p{L}\p{N}'-]*$/u.test(w) || lex.laughToken(w) || excluded.has(w))) return false;
      if (ws.every((w) => L.STOPWORDS.has(w))) return false;
      return !(ws.length === 1 && t.replace(/'/g, '').length < 3);
    }

    /** @type {Map<string, PersonAcc>} */
    const accs = new Map(personas.map((x) => [x.personId, newAcc(new Set(topicTermsOf.get(x.personId)))]));
    const server = { n: 0, nTerm: 0, topics: /** @type {Map<string, number>} */ (new Map()), terms: /** @type {Map<string, number>} */ (new Map()) };
    /** @type {Set<number>} */
    const sensitive = new Set();
    const builder = new TokenStoreBuilder();
    /** @type {Map<string, number>} */
    const vocab = new Map();
    /** @type {string[]} */
    const vocabWords = [];
    /** @type {number[]} */
    const vocabCount = [];
    /** @type {Map<string, number>} */
    const speakers = new Map();
    /** @type {string[]} message ids of the phrase store */
    const storeIds = [];
    /** @param {string} w */
    const vocabId = (w) => {
      let id = vocab.get(w);
      if (id === undefined) {
        id = vocabWords.length;
        vocab.set(w, id);
        vocabWords.push(w);
        vocabCount.push(0);
      }
      vocabCount[id]++;
      return id;
    };

    const db = openCorpus(ctx.paths.corpus, { readOnly: true });
    /** @type {Map<string, Db|null>} */
    const evalDbs = new Map();
    /** @param {string} personaId */
    const evalDb = (personaId) => {
      if (!evalDbs.has(personaId)) {
        const file = indexFile(dataDir, personaId, 'eval');
        evalDbs.set(personaId, fs.existsSync(file) ? openDatabase(file, { readOnly: true, selfTest: false }) : null);
        if (!fs.existsSync(file)) log.warn('dossiers : index d\'évaluation absent, pas d\'échanges ni d\'exemples', { persona: personaId });
      }
      return evalDbs.get(personaId) ?? null;
    };
    const outDir = `${B.inputsDir}.tmp-${process.pid}`;
    fs.rmSync(outDir, { recursive: true, force: true });
    /** @type {Record<string, string>} */
    const outputs = {};
    /** @type {string[]} */
    const hashes = [];
    /** @type {Record<string, unknown>} */
    const summary = {};
    try {
      if (getMeta(db, 'step04') !== getMeta(db, 'epoch')) throw new Error('l\'étape 04 n\'a pas tourné sur ce corpus : relancez-la');
      const people = loadPeople(ctx, db);
      /** @type {Map<string, string>} */
      const channelNames = new Map(db.all('SELECT id, name FROM channels').map((c) => [String(c.id), String(c.name)]));

      // ── pass 1: train messages of the mined channels
      const prog = progress(log, 'dossiers : messages', 200_000);
      const stmt = db.prepare(`SELECT m.id, m.channel_id, m.paris_date, m.author_id, m.person_id, m.text, m.media_json, m.conv_id,
          m.exclude_reason FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE c.mined = 1 AND m.split = 'train' AND m.author_kind = 'human' AND m.is_command = 0`);
      let unassigned = 0;
      for (const r of /** @type {Iterable<Record<string, any>>} */ (stmt.iterate())) {
        prog.tick();
        const text = String(r.text ?? '');
        if (!text.trim()) continue;
        const pid = r.person_id ? String(r.person_id) : null;
        const conv = r.conv_id === null ? null : Number(r.conv_id);
        const date = String(r.paris_date ?? '');
        const year = date.slice(0, 4);
        const ym = date.slice(0, 7);
        const fl = T.flagsOf(text, denylist);
        if (conv !== null && fl.some((f) => SESSION_FLAGS.has(f))) sensitive.add(conv);
        // AMENDMENTS A4-bis: an unassigned "Deleted User" message is never mined (it still makes its conversation
        // sensitive above)
        if (r.exclude_reason === UNASSIGNED) {
          unassigned++;
          continue;
        }
        const topics = T.topicHits(text);
        server.n++;
        for (const t of Object.keys(topics)) inc(server.topics, t);
        const a = pid ? accs.get(pid) : undefined;
        if (a) {
          a.n++;
          inc(a.years, year);
          a.months.add(ym);
          inc(a.channels, String(r.channel_id));
          if (conv !== null) a.convs.add(conv);
          for (const f of fl) inc(a.flags, f);
          for (const [t, e] of Object.entries(topics)) {
            inc(a.topics, t);
            inc2(a.topicEntries, t, /** @type {string} */ (e));
          }
        }
        const media = r.media_json ? JSON.parse(r.media_json) : [];
        const info = analyzeTurn(asTurn(text, media), lex);
        if (!info.content.trim() || L.isDegenerate(info.content, info.tokens)) continue;
        // term rates (messages containing the term), the way step 06 counted terms
        const { uni, bi } = L.messageTerms(info.tokens);
        /** @type {Set<string>} */
        const present = new Set();
        for (const t of uni) if (counted.has(t)) present.add(t);
        for (const t of bi) if (counted.has(t)) present.add(t);
        server.nTerm++;
        for (const t of present) inc(server.terms, t);
        if (a) {
          a.nTerm++;
          for (const t of present) {
            inc(a.terms, t);
            if (a.topicTerms.has(t)) inc2(a.termYears, t, year);
          }
          for (const tok of info.tokens) {
            if (tok.k !== 'word' || !eraWord(tok.t)) continue;
            inc2(a.eraYears, year, tok.t);
            inc(a.eraAll, tok.t);
          }
        }
        // phrase store (words of the text without mentions, links or custom emojis)
        const words = tokenize(foldText(info.nameText)).filter((t) => t.k === 'word').map((t) => vocabId(t.t));
        if (words.length >= 3 && ym.length === 7) {
          const spk = pid ?? `u:${r.author_id}`;
          let s = speakers.get(spk);
          if (s === undefined) {
            s = speakers.size;
            speakers.set(spk, s);
          }
          builder.add(words, { speaker: s, person: pid ? personIndex.get(pid) ?? -1 : -1, month: monthNo(ym) });
          storeIds.push(String(r.id));
        }
      }
      log.info('dossiers : corpus lu', { messages: server.n, unassigned, sensitiveConvs: sensitive.size, store: storeIds.length, vocab: vocabWords.length });

      /** @param {string} w folded word */
      function eraWord(w) {
        return w.replace(/'/g, '').length >= 3 && !/^\d+$/.test(w) && !L.STOPWORDS.has(w) && !lex.laughToken(w) && !excluded.has(w);
      }

      // ── shared phrases
      const t0 = Date.now();
      // the most frequent words never make a phrase rare (at most 5 % of the vocabulary: a small corpus keeps phrases)
      const nCommon = Math.min(PARAMS.commonTokens, Math.floor(vocabWords.length * 0.05));
      const common = new Set(vocabCount.map((n, id) => [n, id]).sort((x, y) => y[0] - x[0] || x[1] - y[1]).slice(0, nCommon).map((x) => x[1]));
      const nameIds = new Set([...names].map((w) => vocab.get(w)).filter((x) => x !== undefined));
      const store = builder.build();
      const logTotal = Math.log(Math.max(1, vocabCount.reduce((s, n) => s + n, 0)));
      const mined = minePhrases(store, {
        isRare: (id) => !common.has(id) || nameIds.has(id),
        isEdgeBad: (id) => L.STOPWORDS.has(vocabWords[id]) || lex.laughToken(vocabWords[id]),
        logP: (id) => Math.log(Math.max(1, vocabCount[id])) - logTotal,
      });
      /** @type {Map<import('./bible/phrases').Phrase, number>} */
      const lore = new Map(mined.map((p) => [p, loreScore(p, p.ids.some((id) => nameIds.has(id)))]));
      const phrases = mined.filter((p) => p.pmi >= PARAMS.phraseMinPmi)
        .sort((p, q) => /** @type {number} */ (lore.get(q)) - /** @type {number} */ (lore.get(p)) || q.count - p.count);
      log.info('dossiers : expressions partagées', { candidates: phrases.length, s: Math.round((Date.now() - t0) / 1000) });
      const textStmt = db.prepare('SELECT text, person_id, author_id, paris_date, conv_id FROM messages WHERE id = ?');
      /** @param {import('./bible/phrases').Phrase} p */
      const phraseText = (p) => p.ids.map((id) => vocabWords[id]).join(' ');
      /** @type {Map<import('./bible/phrases').Phrase, string|null>} */
      const exampleCache = new Map();
      /** @param {import('./bible/phrases').Phrase} p */
      const phraseExample = (p) => {
        if (exampleCache.has(p)) return exampleCache.get(p) ?? null;
        /** @type {string|null} */
        let ex = null;
        for (const m of p.examples) {
          const row = textStmt.get(storeIds[m]);
          if (!row) continue;
          const text = String(row.text ?? '');
          if (text.length > PARAMS.exampleMaxChars || (row.conv_id !== null && sensitive.has(Number(row.conv_id)))) continue;
          if (!T.isCleanExample(text, denylist)) continue;
          const who = people.authorLabel({ id: String(row.author_id), kind: 'human', personId: row.person_id ? String(row.person_id) : null, personaId: null }, null);
          ex = `${who} (${D.monthLabel(String(row.paris_date))}) : ${text}`;
          break;
        }
        exampleCache.set(p, ex);
        return ex;
      };
      const cleanPhrases = phrases.filter((p) => T.isCleanExample(phraseText(p), denylist));
      const span = (/** @type {import('./bible/phrases').Phrase} */ p) => `${D.monthLabel(ymOfNo(p.firstMonth))} → ${D.monthLabel(ymOfNo(p.lastMonth))}`;
      const serverPhrases = cleanPhrases.slice(0, PARAMS.phrasesServer).map((p) => ({
        phrase: phraseText(p), speakers: p.speakers, months: p.months, count: p.count, span: span(p), example: phraseExample(p),
      }));

      // ── relations: reply edges of the train split, both directions
      /** @type {Map<string, Map<string, Record<string, number>>>} src → dst → kind → n */
      const edges = new Map();
      for (const e of db.all(`SELECT e.src_person AS s, e.dst_person AS d, e.kind AS k, count(*) AS n
          FROM reply_edges e JOIN bursts b ON b.id = e.burst_id JOIN channels c ON c.id = e.channel_id
          WHERE c.mined = 1 AND b.split = 'train' AND e.src_person IS NOT NULL AND e.dst_person IS NOT NULL
            AND e.src_person <> e.dst_person
          GROUP BY 1, 2, 3`)) {
        let m = edges.get(String(e.s));
        if (!m) edges.set(String(e.s), (m = new Map()));
        const rec = m.get(String(e.d)) ?? {};
        rec[String(e.k)] = Number(e.n);
        m.set(String(e.d), rec);
      }

      // ── pins (train, mined, humans)
      /** @type {{ when: string, channel: string, author: string, text: string, reactions: number, about: Set<string>, authorPid: string|null }[]} */
      const pins = [];
      let pinsDropped = 0;
      for (const r of db.all(`SELECT m.id, m.channel_id, m.paris_date, m.author_id, m.person_id, m.text, m.mentions_json, m.n_reactions, m.conv_id
          FROM messages m JOIN channels c ON c.id = m.channel_id
          WHERE m.pinned = 1 AND m.split = 'train' AND m.author_kind = 'human' AND c.mined = 1
            AND (m.exclude_reason IS NULL OR m.exclude_reason <> ?) ORDER BY m.ts`, UNASSIGNED)) {
        const text = String(r.text ?? '').trim();
        if (!text) continue;
        if ((r.conv_id !== null && sensitive.has(Number(r.conv_id))) || !T.isCleanExample(text, denylist)) {
          pinsDropped++;
          continue;
        }
        const authorPid = r.person_id ? String(r.person_id) : null;
        const about = new Set(authorPid ? [authorPid] : []);
        const mentions = r.mentions_json ? JSON.parse(r.mentions_json) : null;
        for (const u of mentions?.userIds ?? []) {
          const c = people.classify(String(u));
          if (c.personId) about.add(c.personId);
        }
        for (const m of people.matchNames(text)) about.add(m.personId);
        pins.push({
          when: String(r.paris_date), channel: channelNames.get(String(r.channel_id)) ?? '?', reactions: Number(r.n_reactions ?? 0),
          author: people.authorLabel({ id: String(r.author_id), kind: 'human', personId: authorPid, personaId: null }, null),
          text, about, authorPid,
        });
      }

      // ── per persona
      const peopleTable = persons.map((p) => ({ personId: String(p.personId), firstName: people.displayName(String(p.personId)), personaId: p.personaId ? String(p.personaId) : null }));
      fs.mkdirSync(outDir, { recursive: true });
      const reactedStmt = db.prepare(`SELECT m.channel_id, m.paris_date, m.text, m.media_json, m.n_reactions, m.conv_id
        FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE m.person_id = ? AND m.split = 'train' AND m.author_kind = 'human' AND m.is_command = 0 AND c.mined = 1 AND m.n_reactions >= ?
        ORDER BY m.n_reactions DESC, m.ts LIMIT 300`);
      const namesStmt = db.prepare('SELECT field, value, n, first_ts, last_ts FROM author_names WHERE author_id = ? ORDER BY first_ts');

      for (const { personaId, personId } of personas) {
        const a = /** @type {PersonAcc} */ (accs.get(personId));
        const stats = /** @type {PersonStats} */ (statsOf.get(personId));
        const lx = lexOf.get(personId) ?? null;
        const person = persons.find((p) => String(p.personId) === personId);
        const firstName = people.displayName(personId);
        const pronoun = person?.pronoun === 'elle' ? 'elle' : 'il';
        const pIdx = personIndex.get(personId) ?? -1;
        const months = [...a.months].sort();
        const writtenFrom = `${months[0] ?? '?'} → ${trainEnd}`;
        const perK = (/** @type {number} */ n, /** @type {number} */ d) => (d > 0 ? (n * 1000) / d : 0);

        // stats
        const years = /** @type {[string, number][]} */ ([...a.years].sort((x, y) => (x[0] < y[0] ? -1 : 1)));
        const channels = /** @type {[string, number][]} */ ([...a.channels].sort((x, y) => y[1] - x[1]).slice(0, 8)
          .map(([c, n]) => [channelNames.get(c) ?? '?', a.n ? n / a.n : 0]));

        // lexicon
        const terms = (lx?.terms ?? []).filter((t) => T.isCleanExample(t.t.replace(/:/g, ' '), denylist)).slice(0, PARAMS.terms)
          .map((t) => ({ t: t.t, z: t.z, ownPerK: perK(a.terms.get(t.t) ?? 0, a.nTerm), serverPerK: perK(server.terms.get(t.t) ?? 0, server.nTerm) }));
        // G7 FIX7A §4 (applied G8 B): the formulas of step 15 (`mode`) are quotas on what the bots over-played, not the
        // person's style: listed "déjà dans la carte de style", the bible writers would bring them back
        const tics = (lx?.tics ?? []).filter((t) => !t.mode).map((t) => ({ id: t.id, rate: t.ratePerMsg }));

        // relations and exchanges
        const out = edges.get(personId) ?? new Map();
        /** @type {Map<string, { out: Record<string, number>, in: Record<string, number> }>} */
        const rel = new Map();
        for (const [x, rec] of out) rel.set(x, { out: rec, in: {} });
        for (const [src, m] of edges) {
          const rec = m.get(personId);
          if (!rec || src === personId) continue;
          const cur = rel.get(src) ?? { out: {}, in: {} };
          cur.in = rec;
          rel.set(src, cur);
        }
        const score = (/** @type {{ out: Record<string, number>, in: Record<string, number> }} */ r) => {
          const ex = (/** @type {Record<string, number>} */ k) => (k.reply ?? 0) + (k.mention ?? 0) + (k.name ?? 0) + 0.5 * (k.adjacent ?? 0);
          return ex(r.out) + ex(r.in);
        };
        const top = [...rel].filter(([x]) => personIndex.has(x) && x !== personId)
          .map(([x, r]) => ({ x, r, s: score(r) })).filter((e) => e.s >= PARAMS.minRelationScore)
          .sort((p, q) => q.s - p.s || (p.x < q.x ? -1 : 1)).slice(0, PARAMS.relations);
        const ownDb = evalDb(personaId);
        /** @type {import('./bible/dossier').Relation[]} */
        const relations = [];
        let exchangeCount = 0;
        for (const { x, r } of top) {
          const xp = persons.find((p) => String(p.personId) === x);
          const xPersona = xp?.personaId ? String(xp.personaId) : null;
          const xName = people.displayName(x);
          const mine = ownDb ? exchangesFrom(ownDb, x, personaId, { replier: firstName, answered: xName, denylist }) : [];
          const xDb = xPersona ? evalDb(xPersona) : null;
          const theirs = xDb ? exchangesFrom(xDb, personId, xPersona ?? x, { replier: xName, answered: firstName, denylist }) : [];
          const nMine = Math.min(mine.length, Math.max(PARAMS.exchangesOwn, PARAMS.exchanges - theirs.length));
          const exchanges = [...mine.slice(0, nMine), ...theirs.slice(0, PARAMS.exchanges - nMine)];
          exchangeCount += exchanges.length;
          const used = stats.aliasesUsedFor?.[x] ?? [];
          relations.push({
            personId: x, firstName: xName, hasBot: Boolean(xPersona), out: r.out, in: r.in,
            affinity: typeof stats.affinity?.[x] === 'number' ? stats.affinity[x] : null,
            namesUsed: dedupeCi(used).filter((n) => T.isCleanExample(n, denylist)), exchanges,
          });
        }

        // topics: examples from the person's own (train) replies in the eval index
        const topicList = topicTermsOf.get(personId) ?? [];
        /** @type {Map<string, { id: number, ts: number, channel: string, text: string }[]>} */
        const topicCands = new Map(topicList.map((t) => [t, []]));
        if (ownDb && topicList.length) {
          const want = new Set(topicList);
          for (const u of ownDb.all('SELECT id, channel_id, ts, target_json FROM units')) {
            const lines = /** @type {string[]} */ (JSON.parse(String(u.target_json))).filter((l) => !GIF_LINE.test(l));
            const text = lines.join(' / ');
            if (!text || text.length > PARAMS.exampleMaxChars) continue;
            const info = analyzeTurn(asTurn(lines.join('\n')), lex);
            const { uni, bi } = L.messageTerms(info.tokens);
            const hit = new Set([...uni, ...bi].filter((t) => want.has(t)));
            for (const t of hit) /** @type {any[]} */ (topicCands.get(t)).push({ id: Number(u.id), ts: Number(u.ts), channel: String(u.channel_id), text });
          }
        }
        /** @type {import('./bible/dossier').Topic[]} */
        const topicsOut = topicList.map((t) => {
          const yrs = a.termYears.get(t) ?? new Map();
          const tot = [...yrs.values()].reduce((s, v) => s + v, 0);
          const cands = (topicCands.get(t) ?? []).sort((p, q) => hash32(`topic:${personaId}:${t}:${p.id}`) - hash32(`topic:${personaId}:${t}:${q.id}`));
          /** @type {typeof cands} */
          const clean = [];
          for (const c of cands) {
            if (clean.length >= 12) break;
            if (T.isCleanExample(c.text, denylist)) clean.push(c);
          }
          const picked = D.pickSpread(clean, PARAMS.topicExamples, (c) => D.ymOfTs(c.ts).slice(0, 4));
          const lexT = lx?.terms.find((x) => x.t === t);
          return {
            t, z: lexT?.z ?? 0, ownPerK: perK(a.terms.get(t) ?? 0, a.nTerm), serverPerK: perK(server.terms.get(t) ?? 0, server.nTerm),
            years: /** @type {[string, number][]} */ ([...yrs].sort((p, q) => q[1] - p[1]).slice(0, 3).map(([y, n]) => [y, tot ? n / tot : 0])),
            examples: picked.map((c) => ({ text: c.text, channel: channelNames.get(c.channel) ?? '?', ym: D.ymOfTs(c.ts) })),
          };
        });

        // eras
        const eras = [...a.eraYears.keys()].sort().filter((y) => (a.years.get(y) ?? 0) >= PARAMS.eraMinMessages).map((y) => ({
          year: y, n: a.years.get(y) ?? 0,
          terms: L.fightinWords(/** @type {Map<string, number>} */ (a.eraYears.get(y)), a.eraAll, { minOwn: 5 })
            .filter((x) => x.z >= PARAMS.eraMinZ && T.isCleanExample(x.t, denylist)).slice(0, PARAMS.eras).map((x) => x.t),
        }));

        // lore
        const myPins = pins.filter((p) => p.about.has(personId)).slice(0, PARAMS.pins).map((p) => ({
          when: p.when, channel: p.channel, author: p.author, text: p.text, reactions: p.reactions,
          why: p.authorPid === personId ? `écrit par ${firstName}` : `${firstName} y est nommé ou mentionné`,
        }));
        // cleanPhrases is in lore-score order already
        const myPhrases = pIdx < 0 ? [] : cleanPhrases.filter((p) => (p.byPerson.get(pIdx) ?? 0) >= PARAMS.phraseMinOwn)
          .slice(0, PARAMS.phrasesPersona)
          .map((p) => ({ phrase: phraseText(p), speakers: p.speakers, months: p.months, count: p.count, own: p.byPerson.get(pIdx) ?? 0, span: span(p), example: phraseExample(p) }));
        /** @type {string[]} */
        const discord = [];
        for (const uid of person?.userIds ?? []) {
          for (const r of namesStmt.all(String(uid))) {
            const first = Number(r.first_ts);
            if (!(first < trainEndTs)) continue;
            const value = String(r.value ?? '').trim();
            if (!value || value === 'Deleted User' || !T.isCleanExample(value, denylist)) continue;
            const last = Math.min(Number(r.last_ts), trainEndTs - 1);
            discord.push(`« ${value} » (${r.field === 'nick' ? 'surnom serveur' : 'pseudo'}, ${D.monthLabel(D.ymOfTs(first))} → ${D.monthLabel(D.ymOfTs(last))})`);
          }
        }
        /** @type {Map<string, string[]>} alias → who uses it */
        const byOthers = new Map();
        for (const [x, s] of statsOf) {
          if (x === personId) continue;
          for (const al of dedupeCi(s.aliasesUsedFor?.[personId] ?? [])) {
            if (!T.isCleanExample(al, denylist)) continue;
            const k = al.toLowerCase();
            byOthers.set(k, [...(byOthers.get(k) ?? []), people.displayName(x)]);
          }
        }
        /** @type {string[]} */
        const aliases = (person?.aliases ?? []).map((/** @type {any} */ x) => String(x.a));
        const aliasKeys = new Set(aliases.map((x) => foldText(x)));
        const mined = dedupeCi((draft?.aliases?.decisions ?? [])
          .filter((/** @type {any} */ d) => d?.personId === personId && typeof d.token === 'string'
            && (d.accepted === true || (Number(d.precision) >= 0.45 && Number(d.lift) >= 1.5 && Number(d.authors) >= 3)))
          .map((/** @type {any} */ d) => String(d.token)))
          .filter((t) => !aliasKeys.has(foldText(t)) && T.isCleanExample(t, denylist)).slice(0, PARAMS.mined);
        const nicknames = {
          discord: discord.slice(0, PARAMS.nicknames), aliases,
          usedByOthers: [...byOthers].sort((p, q) => q[1].length - p[1].length || (p[0] < q[0] ? -1 : 1))
            .map(([al, who]) => `« ${al} » (${who.join(', ')})`),
          mined,
        };
        /** @type {DossierData['reacted']} */
        const reacted = [];
        for (const r of reactedStmt.all(personId, PARAMS.minReactions)) {
          if (reacted.length >= PARAMS.reacted) break;
          if (r.conv_id !== null && sensitive.has(Number(r.conv_id))) continue;
          const text = String(r.text ?? '').trim();
          const content = analyzeTurn(asTurn(text, r.media_json ? JSON.parse(String(r.media_json)) : []), lex).content.trim();
          if (content.length < 3 || text.length > 200 || !T.isCleanExample(text, denylist)) continue;
          reacted.push({ when: String(r.paris_date), channel: channelNames.get(String(r.channel_id)) ?? '?', text, reactions: Number(r.n_reactions) });
        }

        // themes to exclude
        const flags = [...a.flags].sort((p, q) => q[1] - p[1]).map(([cat, n]) => ({ cat, n, perK: perK(n, a.n) }));
        const sensitiveConvs = [...a.convs].filter((c) => sensitive.has(c)).length;
        const topicsT = T.TOPICS.map((topic) => {
          const n = a.topics.get(topic) ?? 0;
          const own = perK(n, a.n);
          const srv = perK(server.topics.get(topic) ?? 0, server.n);
          return {
            topic, n, perK: own, serverPerK: srv, lift: srv > 0 ? own / srv : 0,
            entries: /** @type {[string, number][]} */ ([...(a.topicEntries.get(topic) ?? new Map())].sort((p, q) => q[1] - p[1]).slice(0, 5)),
          };
        });
        const leg = legacyDigest(legacyOf(personaId), denylist);
        /** @type {string[]} */
        const items = [];
        for (const f of flags) items.push(`${T.FLAG_LABELS[f.cat] ?? f.cat} : ${D.fmtInt(f.n)} message(s)`);
        if (sensitiveConvs) items.push(`conversations sensibles : ${D.fmtInt(sensitiveConvs)}`);
        for (const t of topicsT) {
          if (t.n >= 5 && t.lift >= 1) items.push(`sujet privé « ${T.TOPIC_LABELS[t.topic]} » plus présent chez ${pronoun === 'elle' ? 'elle' : 'lui'} que sur le serveur (×${D.fmtNum(t.lift, 2)})`);
        }
        const legacyThemes = [...leg.themes].sort((p, q) => q[1] - p[1]).map(([l, n]) => `${l}${n > 1 ? ` (×${n})` : ''}`);
        for (const l of legacyThemes) items.push(`ancienne personnalité v1 : ${l}`);

        const pf = facts[personaId];
        const factLines = [`Pronom : « ${pronoun} » ; prénom à employer : ${firstName}.`, ...(pf?.notes ?? []).map((n) => `Fait établi : ${n}`)];

        /** @type {DossierData} */
        const data = {
          personaId, personId, firstName, pronoun, aliases, trainEnd, writtenFrom, facts: factLines, people: peopleTable,
          statsLines: D.statsLines(stats, { pronoun, years, channels, trainMessages: a.n }),
          styleCard: D.renderStyleCard(stats, lx), terms, tics, variants: D.variantLines(stats),
          relations, topics: topicsOut, eras, pins: myPins, pinsOther: pins.length - myPins.length, phrases: myPhrases, nicknames, reacted,
          themes: { messages: a.n, flags, sensitiveConvs, convs: a.convs.size, topics: topicsT, legacy: legacyThemes, items },
          legacy: leg.legacy,
        };
        const md = D.renderDossier(data);
        const dir = path.join(outDir, personaId);
        fs.mkdirSync(dir, { recursive: true });
        writeFileAtomic(path.join(dir, 'dossier.md'), md);
        const bytes = Buffer.byteLength(md, 'utf8');
        const lore = {
          pins: myPins.length, phrases: myPhrases.length,
          nicknames: discord.length + aliases.length + byOthers.size + mined.length, reacted: reacted.length,
        };
        const counts = {
          bytes, dyads: relations.length, exchanges: exchangeCount, topics: topicsOut.length, eras: eras.length,
          lore: { ...lore, total: lore.pins + lore.phrases + lore.nicknames + lore.reacted }, flaggedThemes: items.length,
          legacy: leg.legacy !== null, writtenFrom: months[0] ?? null,
        };
        writeFileAtomic(path.join(dir, 'dossier.json'), `${JSON.stringify({ version: 1, personaId, personId, ...counts }, null, 2)}\n`);
        hashes.push(sha1(md));
        summary[personaId] = counts;
        log.info('dossier écrit', { persona: personaId, bytes, dyads: relations.length, exchanges: exchangeCount, lore: counts.lore.total, flaggedThemes: items.length });
      }

      // ── server files
      const serverMd = D.renderServer({
        trainEnd, people: peopleTable, pinsDropped, phrases: serverPhrases,
        pins: pins.map((p) => ({ when: p.when, channel: p.channel, author: p.author, text: p.text, reactions: p.reactions })),
      });
      writeFileAtomic(path.join(outDir, '_serveur.md'), serverMd);
      writeFileAtomic(path.join(outDir, '_consignes.md'), D.renderConsignes({ trainEnd }));
      hashes.push(sha1(serverMd));
      summary._serveur = { messages: server.n, sensitiveConvs: sensitive.size, pins: pins.length, pinsDropped, phrases: serverPhrases.length, phraseCandidates: phrases.length };
    } catch (e) {
      fs.rmSync(outDir, { recursive: true, force: true });
      throw e;
    } finally {
      db.close();
      for (const d of evalDbs.values()) d?.close();
    }

    // swap the new dossiers in
    fs.rmSync(B.inputsDir, { recursive: true, force: true });
    fs.renameSync(outDir, B.inputsDir);
    for (const { personaId } of personas) outputs[personaId] = path.join(B.inputsDir, personaId, 'dossier.md');
    outputs._serveur = path.join(B.inputsDir, '_serveur.md');
    outputs._consignes = path.join(B.inputsDir, '_consignes.md');
    return { outputs, outputHash: hashJson(hashes), summary: { trainEnd, personas: summary } };
  }

  /**
   * Short exchanges from one eval index: units answering `interlocutor`, cleaned and spread over the years.
   * @param {Db} idx
   * @param {string} interlocutor  personId answered
   * @param {string} seed
   * @param {{ replier: string, answered: string, denylist: Denylist|null }} who
   * @returns {Exchange[]}
   */
  function exchangesFrom(idx, interlocutor, seed, who) {
    const rows = idx.all(`SELECT id, conv_id, channel_id, ts, was_addressed, ctx_type, ctx_render, target_json FROM units
      WHERE kind = 'reply' AND interlocutor = ? AND length(target_json) <= 800 AND length(ctx_render) <= 2000`, interlocutor);
    /** @type {{ id: number, ts: number, pri: number, h: number, channel: string, ctx: string[], reply: string[] }[]} */
    const cands = [];
    for (const u of rows) {
      const reply = /** @type {string[]} */ (JSON.parse(String(u.target_json))).filter((l) => !GIF_LINE.test(l));
      if (!reply.length || reply.length > PARAMS.replyMaxLines || reply.join(' ').length > PARAMS.replyMaxChars) continue;
      const ctx = String(u.ctx_render ?? '').split('\n').filter((l) => l.trim() && !/^—.*—$/.test(l.trim())).slice(-PARAMS.ctxLines).map(D.stripViewer);
      if (!ctx.length || ctx.some((l) => l.length > PARAMS.ctxLineMax)) continue;
      const addressed = Number(u.was_addressed) === 1 || u.ctx_type === 'question_to_me' || u.ctx_type === 'addressed';
      cands.push({ id: Number(u.id), ts: Number(u.ts), pri: addressed ? 0 : 1, h: hash32(`ex:${seed}:${interlocutor}:${u.id}`), channel: String(u.channel_id), ctx, reply });
    }
    cands.sort((p, q) => p.pri - q.pri || p.h - q.h || p.id - q.id);
    /** @type {typeof cands} */
    const clean = [];
    for (const c of cands) {
      if (clean.length >= 40) break;
      if (T.isCleanExample([...c.ctx, ...c.reply].join('\n'), who.denylist)) clean.push(c);
    }
    return D.pickSpread(clean, PARAMS.exchanges, (c) => D.ymOfTs(c.ts).slice(0, 4)).map((c) => ({
      channel: channelNameOf(idx, c.channel), ym: D.ymOfTs(c.ts), from: who.answered, to: who.replier, ctx: c.ctx, reply: c.reply,
    }));
  }

  /** @type {WeakMap<Db, Record<string, string>>} */
  const namesByDb = new WeakMap();
  /** @param {Db} idx @param {string} channelId */
  function channelNameOf(idx, channelId) {
    let m = namesByDb.get(idx);
    if (!m) {
      const raw = idx.get("SELECT v FROM meta WHERE k = 'channel_names'")?.v;
      try {
        m = raw ? JSON.parse(String(raw)) : {};
      } catch {
        m = {};
      }
      namesByDb.set(idx, /** @type {Record<string, string>} */ (m));
    }
    return /** @type {Record<string, string>} */ (m)[channelId] ?? '?';
  }

  return { id: '13', title: 'dossiers', fingerprint, run, PARAMS };
}

/** Case-insensitive dedupe, first spelling kept. @param {readonly string[]} xs */
function dedupeCi(xs) {
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const x of xs) {
    const k = String(x).toLowerCase().trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(String(x).trim());
  }
  return out;
}

const step = makeStep();
module.exports = { ...step, makeStep, legacyDigest, nameWords, PARAMS };

if (require.main === module) cli(step);
