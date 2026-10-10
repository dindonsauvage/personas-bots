'use strict';
/**
 * Step 06 (SPEC §20, §21): for every person of people.json, from the TRAIN split of the mined channels:
 * - data/stats/<personId>.lexicon.json: top 300 distinctive terms (Fightin' Words vs the rest of the server: words,
 *   emojis and bigrams, the tokens core/features.js reads), tics (z > 4, ≥ 20 occurrences, verbal tics only, `id` =
 *   the surface spelling), raw variant shares per canonical form of core/lexicons/variants.json (canonical form
 *   included) — see lib/lexicon.js;
 * - data/stats/<personId>.charlm.json.gz: order-4 Witten–Bell char LM (src/post/score.js trainCharLm, pruned to 200k
 *   contexts), with mu/sd = mean and sd of the per-reply log-ratio person − server (post/score meanLogRatio) over the
 *   person's DEV replies (bursts, ≤ 4 parts), the exact quantity `lmZ` z-scores at generation time;
 * - data/stats/_server.charlm.json.gz: the same LM over every human of the server.
 * No term or tic is a phrase a safety rule flags or a private term of data/safety/denylist.json (the style card prints
 * the tics). Message text is a model input only: logs and the manifest carry counts.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { LexiconSchema, parseOrThrow } = require('../../src/data/schemas');
const { foldText } = require('../../src/core/normalize');
const { analyzeTurn, compileLexicons } = require('../../src/core/scene');
const { trainCharLm, meanLogRatio } = require('../../src/post/score');
const { LEXICONS } = require('../../src/core/lexicons');
const { localFlags } = require('../../src/safety/safety');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, writeJson, writeFileAtomic, progress, round, sha1,
} = require('./lib/common');
const { openCorpus, getMeta } = require('./lib/corpus');
const { variantHits } = require('./lib/style');
const L = require('./persona/lexicon');
const { wp8Paths, lexiconFile, charLmFile } = require('./persona/shared');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').CharLm} CharLm */
/** @typedef {import('../../src/types').Lexicon} Lexicon */

/** Persons with fewer train messages get no lexicon nor LM (nothing to measure). */
const MIN_MESSAGES = 50;
const MAX_CONTEXTS = 200_000;
const DEV_PARTS = 4;
const SD_FLOOR = 0.01;

/** The safety module and its committed lexicons (their verdicts filter the training messages). */
function safetySources() {
  const dir = path.join(__dirname, '..', '..', 'src', 'safety');
  return [path.join(dir, 'safety.js'), ...fs.readdirSync(path.join(dir, 'lexicons')).filter((f) => f.endsWith('.json')).sort()
    .map((f) => path.join(dir, 'lexicons', f))];
}

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m04 = requireManifest(ctx.args.dataDir, '04', '06');
  const inputs = {
    split: m04.outputHash,
    people: hashFile(ctx.paths.people),
    denylist: hashFile(wp8Paths(ctx.args.dataDir).denylist),
    params: { MIN_MESSAGES, MAX_CONTEXTS, DEV_PARTS, alpha0: L.ALPHA0, tic: L.TIC, degenerate: L.DEGENERATE },
    code: codeHash(baseSources(__filename, require.resolve('./persona/lexicon'), require.resolve('./persona/shared'),
      require.resolve('../../src/post/score'), ...safetySources())),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * Folded names that are never tics: first names, person ids, aliases and persona ids of people.json, plus every
 * spelling of core/lexicons/variants.json (the idiolect resamples those).
 * @param {any} peopleJson
 */
function excludedWords(peopleJson) {
  /** @type {Set<string>} */
  const out = new Set();
  /** @param {unknown} s */
  const add = (s) => {
    if (typeof s !== 'string') return;
    const f = foldText(s).trim();
    if (!f) return;
    out.add(f);
    for (const w of f.split(/[\s_.-]+/)) if (w.length >= 2) out.add(w);
  };
  for (const p of peopleJson?.persons ?? []) {
    add(p.firstName);
    add(p.personId);
    add(p.personaId);
    add(p.displayFallback);
    for (const a of p.aliases ?? []) add(a?.a);
  }
  for (const [canon, forms] of Object.entries(LEXICONS.variants.variants)) for (const f of [canon, ...forms]) add(f);
  // label words of mentions the text-without-mentions keeps ("@Deleted User" → "User")
  for (const w of ['deleted user', 'inconnu', 'bot']) add(w);
  return out;
}

/**
 * @typedef {object} PersonAcc
 * @property {string[]} texts  message contents (char LM, tic rates)
 * @property {{ text: string, conv: string, month: string }[]} msgs  for the tic evidence (text without mentions)
 * @property {Map<string, number>} uni
 * @property {Map<string, number>} bi
 * @property {Map<string, Map<string, number>>} variants
 * @property {Set<string>} months  "YYYY-MM" the person wrote in
 */

/** @returns {PersonAcc} */
function newAcc() {
  return { texts: [], msgs: [], uni: new Map(), bi: new Map(), variants: new Map(), months: new Set() };
}

/**
 * A term or tic that a safety rule flags (slur, minor, threat…, or a private term of data/safety/denylist.json: the
 * style card prints the tics) never goes into a lexicon.
 * @param {unknown} [denylist] data/safety/denylist.json, or null
 * @returns {(t: string) => boolean}
 */
const makeSafeTerm = (denylist) => (t) => localFlags(t.replace(/:/g, ' '), denylist ? { denylist: /** @type {any} */ (denylist) } : {}).length === 0;

/**
 * @param {StepContext} ctx
 */
async function run(ctx) {
  const { log } = ctx;
  const dataDir = ctx.args.dataDir;
  const P = wp8Paths(dataDir);
  const peopleJson = readJsonIfExists(ctx.paths.people);
  if (!peopleJson) throw new Error('identity/people.json absent : relancez l\'étape 02');
  /** @type {string[]} */
  const persons = (peopleJson.persons ?? []).map((/** @type {any} */ p) => String(p.personId)).sort();
  const excluded = excludedWords(peopleJson);
  const lex = compileLexicons(null);
  const safeTerm = makeSafeTerm(readJsonIfExists(P.denylist));

  const db = openCorpus(ctx.paths.corpus, { readOnly: true });
  /** @type {Map<string, PersonAcc>} */
  const accs = new Map(persons.map((p) => [p, newAcc()]));
  /** @type {string[]} */
  const serverTexts = [];
  /** @type {Map<string, number>} */
  const serverUni = new Map();
  /** @type {Map<string, number>} */
  const serverBi = new Map();
  /** @type {Map<string, string[][]>} person → dev replies (lines) */
  const dev = new Map(persons.map((p) => [p, []]));
  const skipped = { degenerate: 0, flagged: 0 };
  try {
    if (getMeta(db, 'step04') !== getMeta(db, 'epoch')) throw new Error('l\'étape 04 n\'a pas tourné sur ce corpus : relancez-la');
    const speech = `m.author_kind = 'human' AND m.is_command = 0 AND m.burst_id IS NOT NULL AND c.mined = 1`;
    const prog = progress(log, 'lexique : messages', 200_000);
    const stmt = db.prepare(`SELECT m.person_id, m.text, m.media_json, m.conv_id, m.paris_date FROM messages m
      JOIN channels c ON c.id = m.channel_id WHERE ${speech} AND m.split = 'train'`);
    for (const r of /** @type {Iterable<Record<string, any>>} */ (stmt.iterate())) {
      prog.tick();
      const media = r.media_json ? JSON.parse(r.media_json) : [];
      const info = analyzeTurn(/** @type {Turn} */ (/** @type {unknown} */ ({ text: String(r.text ?? ''), media })), lex);
      const content = info.content.trim();
      if (!content) continue;
      // red-line and spam messages teach nothing we want to imitate (slur floods would dominate an LM)
      if (L.isDegenerate(content, info.tokens)) {
        skipped.degenerate++;
        continue;
      }
      if (localFlags(content).length) {
        skipped.flagged++;
        continue;
      }
      serverTexts.push(content);
      const { uni, bi } = L.messageTerms(info.tokens);
      for (const t of uni) L.inc(serverUni, t);
      for (const t of bi) L.inc(serverBi, t);
      const acc = r.person_id ? accs.get(String(r.person_id)) : undefined;
      if (!acc) continue;
      acc.texts.push(content);
      const month = String(r.paris_date ?? '').slice(0, 7);
      acc.months.add(month);
      acc.msgs.push({ text: info.nameText, conv: String(r.conv_id ?? ''), month });
      for (const t of uni) L.inc(acc.uni, t);
      for (const t of bi) L.inc(acc.bi, t);
      for (const [canon, form] of variantHits(info.folded)) {
        let m = acc.variants.get(canon);
        if (!m) {
          m = new Map();
          acc.variants.set(canon, m);
        }
        L.inc(m, form);
      }
    }
    // dev replies (bursts) for mu/sd
    const devStmt = db.prepare(`SELECT m.person_id, m.burst_id, m.text, m.media_json FROM messages m
      JOIN channels c ON c.id = m.channel_id WHERE ${speech} AND m.split = 'dev' AND m.person_id IS NOT NULL
      ORDER BY m.burst_id, m.seq`);
    let cur = { burst: -1, person: '', lines: /** @type {string[]} */ ([]) };
    const flush = () => {
      if (cur.lines.length) dev.get(cur.person)?.push(cur.lines.slice(0, DEV_PARTS));
    };
    for (const r of /** @type {Iterable<Record<string, any>>} */ (devStmt.iterate())) {
      const b = Number(r.burst_id);
      if (b !== cur.burst) {
        flush();
        cur = { burst: b, person: String(r.person_id), lines: [] };
      }
      const media = r.media_json ? JSON.parse(r.media_json) : [];
      const info = analyzeTurn(/** @type {Turn} */ (/** @type {unknown} */ ({ text: String(r.text ?? ''), media })), lex);
      const content = info.content.trim();
      if (content && !L.isDegenerate(content, info.tokens) && localFlags(content).length === 0) cur.lines.push(content);
    }
    flush();
  } finally {
    db.close();
  }
  log.info('lexique : corpus lu', { messages: serverTexts.length, persons: persons.length, ...skipped });

  // ── server LM
  const t0 = Date.now();
  const serverLm = trainCharLm(serverTexts, { maxContexts: MAX_CONTEXTS });
  serverTexts.length = 0;
  const serverBuf = zlib.gzipSync(JSON.stringify(serverLm));
  writeFileAtomic(P.serverLm, serverBuf);
  log.info('LM serveur écrit', { contexts: Object.keys(serverLm.ctx).length, s: Math.round((Date.now() - t0) / 1000) });

  /** @type {Record<string, string>} */
  const outputs = { serverLm: P.serverLm };
  /** @type {string[]} */
  const hashes = [sha1(serverBuf)];
  /** @type {Record<string, unknown>} */
  const perPerson = {};
  for (const p of persons) {
    const acc = /** @type {PersonAcc} */ (accs.get(p));
    if (acc.texts.length < MIN_MESSAGES) {
      perPerson[p] = { messages: acc.texts.length, skipped: true };
      continue;
    }
    // terms: unigrams/emojis and bigrams are two token spaces, merged by z
    const scored = [...L.fightinWords(acc.uni, serverUni), ...L.fightinWords(acc.bi, serverBi)]
      .sort((a, b) => b.z - a.z || (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
    const terms = scored.filter((x) => x.z > 0 && safeTerm(x.t)).slice(0, L.TERMS_MAX).map((x) => ({ t: x.t, z: round(x.z, 3) }));
    const candidates = scored.filter((x) => x.z > L.TIC.zMin && x.n >= L.TIC.minCount
      && L.ticEligible(x.t, { isLaugh: lex.laughToken, excluded }) && safeTerm(x.t));
    /** @type {Map<string, import('./persona/lexicon').TicEvidence>} */
    const evidence = new Map(candidates.map((c) => [c.t, L.newEvidence()]));
    for (const m of acc.msgs) L.addTicEvidence(evidence, m.text, m);
    const picked = L.pickTics(candidates, evidence, { activeMonths: acc.months.size });
    const tics = picked.map((t) => ({ id: t.id, regex: t.regex, ratePerMsg: round(L.ticRate(t.regex, acc.texts), 5) }))
      .filter((t) => t.ratePerMsg > 0);
    const { variants, variantN } = L.variantShares(acc.variants);
    const lexicon = { personId: p, terms, tics, variants, variantN, messages: acc.texts.length };
    parseOrThrow(LexiconSchema, lexicon, `stats/${p}.lexicon.json`);
    const lexFile = lexiconFile(dataDir, p);
    hashes.push(writeJson(lexFile, lexicon));
    outputs[`${p}.lexicon`] = lexFile;

    // char LM, mu/sd on dev replies
    const t1 = Date.now();
    const lm = trainCharLm(acc.texts, { maxContexts: MAX_CONTEXTS });
    const devReplies = /** @type {string[][]} */ (dev.get(p));
    const ratios = devReplies.map((lines) => meanLogRatio(lines, lm, serverLm));
    const mu = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 0;
    const sd = ratios.length > 1 ? Math.sqrt(ratios.reduce((a, b) => a + (b - mu) ** 2, 0) / (ratios.length - 1)) : 1;
    lm.mu = round(mu, 6);
    lm.sd = round(Math.max(sd, SD_FLOOR), 6);
    const buf = zlib.gzipSync(JSON.stringify(lm));
    const lmFile = charLmFile(dataDir, p);
    writeFileAtomic(lmFile, buf);
    hashes.push(sha1(buf));
    outputs[`${p}.charlm`] = lmFile;
    perPerson[p] = {
      messages: acc.texts.length, terms: terms.length, tics: tics.length, variants: Object.keys(variants).length,
      devReplies: devReplies.length, mu: lm.mu, sd: lm.sd, contexts: Object.keys(lm.ctx).length,
      s: Math.round((Date.now() - t1) / 1000),
    };
    log.info('lexique et LM écrits', { person: p, ...(/** @type {object} */ (perPerson[p])) });
    acc.texts = [];
    acc.msgs = [];
  }
  return {
    outputs,
    outputHash: hashJson(hashes),
    summary: { serverContexts: Object.keys(serverLm.ctx).length, skippedMessages: skipped, persons: perPerson },
  };
}

/** @type {import('./lib/runner').Step} */
const step = { id: '06', title: 'lexicon', fingerprint, run };
module.exports = { ...step, excludedWords, safetySources, makeSafeTerm };

if (require.main === module) cli(step);
