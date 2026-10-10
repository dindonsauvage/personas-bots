'use strict';
/**
 * Step 11 (SPEC §11.4, §21): data/gifs/<personaId>.json, the persona's own GIF bank (port of validate-gifs.js).
 * - GIF page links (tenor, giphy, klipy) the person posted in the mined channels (NSFW and command channels are
 *   out), canonical URL, `uses` = how many of the person's messages carry it;
 * - `slug` = the link's words as the transcript shows them (core/normalize linkPlaceholder), `tokens` = post/gifs
 *   gifTokens of the slug; a GIF without words can never match a `[gif: …]` request and is left out, so is a GIF
 *   whose words a safety rule flags or that holds a private term of data/safety/denylist.json;
 * - `alive`: HEAD, 20 in flight, 8 s timeout, 429/5xx retried (lib/gifbank checkUrl). An unknown answer keeps the
 *   previous bank's verdict for that URL, else counts as dead (only alive GIFs are ever sent).
 * Logs: counts only.
 */
const fs = require('node:fs');
const { GifBankSchema, parseOrThrow } = require('../../src/data/schemas');
const { localFlags } = require('../../src/safety/safety');
const { baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, writeJson } = require('./lib/common');
const { openCorpus, getMeta } = require('./lib/corpus');
const G = require('./persona/gifbank');
const { wp8Paths, gifFile, personasOf, assertNetworkAllowed } = require('./persona/shared');
const { safetySources } = require('./06-lexicon');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').GifBank} GifBank */

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m04 = requireManifest(ctx.args.dataDir, '04', '11');
  const inputs = {
    corpus: m04.outputHash,
    people: hashFile(ctx.paths.people),
    denylist: hashFile(wp8Paths(ctx.args.dataDir).denylist),
    code: codeHash(baseSources(__filename, require.resolve('./persona/gifbank'), require.resolve('./persona/shared'),
      require.resolve('../../src/post/gifs'), ...safetySources())),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * @typedef {object} GifDeps
 * @property {typeof globalThis.fetch} fetch
 * @property {number} [concurrency]
 * @property {number} [timeoutMs]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => Date} [now]
 */

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} fp
 * @param {GifDeps} deps
 */
async function runWith(ctx, fp, deps) {
  const { log } = ctx;
  const dataDir = ctx.args.dataDir;
  const P = wp8Paths(dataDir);
  const personas = personasOf(readJsonIfExists(ctx.paths.people));
  /** @type {Map<string, Map<string, number>>} personaId → url → uses */
  const uses = new Map(personas.map((x) => [x.personaId, new Map()]));
  const db = openCorpus(ctx.paths.corpus, { readOnly: true });
  try {
    if (getMeta(db, 'step04') !== getMeta(db, 'epoch')) throw new Error('l\'étape 04 n\'a pas tourné sur ce corpus : relancez-la');
    const stmt = db.prepare(`SELECT m.text_raw FROM messages m JOIN channels c ON c.id = m.channel_id
      WHERE m.person_id = ? AND m.author_kind = 'human' AND c.mined = 1
        AND (m.text_raw LIKE '%tenor.c%' OR m.text_raw LIKE '%giphy.com%' OR m.text_raw LIKE '%klipy.com%')`);
    for (const { personaId, personId } of personas) {
      const m = /** @type {Map<string, number>} */ (uses.get(personaId));
      for (const r of /** @type {Iterable<Record<string, any>>} */ (stmt.iterate(personId))) {
        for (const url of new Set(G.gifUrls(String(r.text_raw ?? '')))) m.set(url, (m.get(url) ?? 0) + 1);
      }
    }
  } finally {
    db.close();
  }

  // words, safety (generic rules and the private terms of data/safety/denylist.json), then liveness of every
  // distinct URL once
  const denylist = readJsonIfExists(P.denylist);
  const flagOpts = denylist ? { denylist } : {};
  /** @type {Map<string, { slug: string, tokens: string[] }>} */
  const info = new Map();
  let noWords = 0;
  let unsafe = 0;
  for (const m of uses.values()) {
    for (const url of m.keys()) {
      if (info.has(url)) continue;
      const slug = G.gifSlug(url);
      const tokens = G.gifTokens(slug);
      const flagged = tokens.length > 0 && localFlags(slug, flagOpts).length > 0;
      if (!tokens.length) noWords++;
      else if (flagged) unsafe++;
      info.set(url, { slug, tokens: tokens.length && !flagged ? tokens : [] });
    }
  }
  const urls = [...info].filter(([, v]) => v.tokens.length > 0).map(([u]) => u).sort();
  /** @type {Map<string, boolean>} previous verdicts (an unknown answer keeps them) */
  const previous = new Map();
  for (const { personaId } of personas) {
    for (const g of readJsonIfExists(gifFile(dataDir, personaId))?.gifs ?? []) previous.set(String(g.url), Boolean(g.alive));
  }
  const t0 = Date.now();
  let checked = 0;
  const results = await G.mapPool(urls, deps.concurrency ?? G.CONCURRENCY, async (url) => {
    const r = await G.checkUrl(url, { fetch: deps.fetch, timeoutMs: deps.timeoutMs, ...(deps.sleep ? { sleep: deps.sleep } : {}) });
    if (++checked % 500 === 0) log.info('GIF : vérification', { checked, of: urls.length, s: Math.round((Date.now() - t0) / 1000) });
    return r;
  });
  /** @type {Map<string, boolean>} */
  const alive = new Map();
  let unknown = 0;
  urls.forEach((u, i) => {
    const a = results[i].alive;
    if (a === null) unknown++;
    alive.set(u, a ?? previous.get(u) ?? false);
  });

  const checkedAt = (deps.now?.() ?? new Date()).toISOString();
  /** @type {Record<string, string>} */
  const outputs = {};
  /** @type {string[]} */
  const hashes = [];
  /** @type {Record<string, { gifs: number, alive: number }>} */
  const perPersona = {};
  fs.mkdirSync(P.gifsDir, { recursive: true });
  for (const { personaId } of personas) {
    const m = /** @type {Map<string, number>} */ (uses.get(personaId));
    const gifs = [...m].filter(([u]) => alive.has(u))
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([url, n]) => {
        const v = /** @type {{ slug: string, tokens: string[] }} */ (info.get(url));
        return { url, slug: v.slug, tokens: v.tokens, uses: n, alive: /** @type {boolean} */ (alive.get(url)), checkedAt };
      });
    /** @type {GifBank} */
    const bank = parseOrThrow(GifBankSchema, { version: 1, personaId, gifs }, `gifs/${personaId}.json`);
    const file = gifFile(dataDir, personaId);
    writeJson(file, bank);
    outputs[personaId] = file;
    hashes.push(hashJson(gifs.map((g) => [g.url, g.uses, g.alive])));
    perPersona[personaId] = { gifs: gifs.length, alive: gifs.filter((g) => g.alive).length };
  }
  log.info('GIF : banques écrites', { urls: urls.length, unknown, noWords, unsafe, s: Math.round((Date.now() - t0) / 1000) });
  return { outputs, outputHash: hashJson(hashes), summary: { urls: urls.length, unknown, noWords, unsafe, personas: perPersona } };
}

/** @param {StepContext} ctx @param {Fingerprint} fp */
const run = (ctx, fp) => {
  assertNetworkAllowed('11');
  return runWith(ctx, fp, { fetch: globalThis.fetch });
};

/** @type {import('./lib/runner').Step} */
const step = { id: '11', title: 'gifs', fingerprint, run };
module.exports = { ...step, runWith };

if (require.main === module) cli(step);
