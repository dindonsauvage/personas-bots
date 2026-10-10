'use strict';
/**
 * Step 08 (SPEC §11.2, §21): the dense keys of the retrieval units. For every index of step 07 (production and
 * eval), each unit's `ctx_neutral` (persona/retrieval keyText) is embedded with the `embed` route (mistral-embed)
 * through the existing LlmClient, in batches of ≤ 64 texts, and stored as int8 (persona/retrieval quantize) in `vecs`.
 *
 * - Resumable and never paid twice: every vector also goes to data/cache/embed/mistral-embed.sqlite (by sha1 of model
 *   + text) as soon as its batch answers; a re-run (after a crash, a rebuilt index, `--from`) only embeds the texts
 *   the store lacks and fills `vecs` for the unit ids that have none.
 * - Rate: the LlmClient queue (route `embed` rps 0.9, per-model limits, global concurrency); a 400 batch is split in
 *   halves (a single text that still fails is skipped); throttling and 5xx are retried with a growing pause.
 * - Config: the pipeline profile data/config-pipeline.json (copied from its .example when missing, dailyUsd 10,
 *   AMENDMENTS A1-bis); the LLM response cache is not used (the store is the cache). Key: env MISTRAL_API_KEY, else
 *   data/config.json — never printed.
 * Logs and manifest: counts, tokens and dollars only.
 */
const fs = require('node:fs');
const path = require('node:path');
const { GlobalConfigSchema, parseOrThrow } = require('../../src/data/schemas');
const { makeSecrets } = require('../../src/config/load');
const { LlmClient } = require('../../src/llm/client');
const { openDatabase } = require('../../src/store/db');
const { quantize } = require('../../src/persona/retrieval');
const { baseSources, codeHash, hashJson, readJsonIfExists, requireManifest } = require('./lib/common');
const { EmbedStore, embedKey, batches, asBlob } = require('./persona/embedstore');
const { wp8Paths, indexFile, personasOf, pipelineConfig, resolveMistralKey, assertNetworkAllowed } = require('./persona/shared');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/store/db').Db} Db */

const BATCH = 64;
const BATCH_TOKENS = 12_000;
const MAX_ATTEMPTS = 8;
const FILL_EVERY = 25;
/** Errors no pause can fix: stop the step (it resumes where it stopped). */
const FATAL = new Set(['auth', 'config', 'budget', 'tier', 'quota', 'not_found', 'unsupported', 'aborted']);

/**
 * @typedef {object} EmbedDeps
 * @property {(texts: string[]) => Promise<ArrayLike<number>[]>} embed
 * @property {string} model
 * @property {number} [concurrency]  batches in flight (the client still spaces the calls)
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => { usd: number, inTok: number, calls: number }} [usage]
 * @property {() => void} [close]
 */

/** @param {StepContext} ctx */
function embedModel(ctx) {
  const raw = pipelineConfig(ctx.args.dataDir).raw;
  try {
    return GlobalConfigSchema.parse(raw ?? { version: 2 }).llm.routes.embed.model;
  } catch {
    return 'mistral-embed';
  }
}

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m07 = requireManifest(ctx.args.dataDir, '07', '08');
  const inputs = {
    units: m07.outputHash,
    model: embedModel(ctx),
    code: codeHash(baseSources(__filename, require.resolve('./persona/embedstore'), require.resolve('./persona/shared'),
      require.resolve('../../src/persona/retrieval'))),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * The real embedder: LlmClient on the pipeline profile, route `embed`, no response cache.
 * @param {StepContext} ctx
 * @returns {EmbedDeps}
 */
function mistralDeps(ctx) {
  assertNetworkAllowed('08');
  const dataDir = ctx.args.dataDir;
  const prof = pipelineConfig(dataDir, { create: true });
  if (prof.created) ctx.log.info('profil pipeline créé depuis son .example', { file: 'config-pipeline.json' });
  const g = parseOrThrow(GlobalConfigSchema, prof.raw ?? { version: 2 }, path.basename(prof.file ?? 'config-pipeline.json'));
  const { key, source } = resolveMistralKey(process.env, dataDir);
  if (!key) throw new Error('clé Mistral introuvable (MISTRAL_API_KEY ou data/config.json) : étape 08 impossible');
  ctx.log.info('embeddings : clé trouvée', { source, model: g.llm.routes.embed.model, dailyUsd: g.llm.budget.dailyUsd });
  const usage = { usd: 0, inTok: 0, calls: 0 };
  const client = new LlmClient({
    cfg: g.llm,
    secrets: makeSecrets(new Map([['mistral', key]]), new Map()),
    log: ctx.log.child({ scope: 'pipeline:08:llm' }),
    cache: null,
    timeZone: g.timeZone,
    onUsage: (r) => {
      if (r.status !== 'ok') return;
      usage.usd += r.usd;
      usage.inTok += r.inTok;
      usage.calls++;
    },
  });
  return {
    embed: (texts) => client.embed(texts, { purpose: 'pipeline', priority: 4 }),
    model: g.llm.routes.embed.model,
    // in flight: llm.concurrency of the profile (each call takes seconds: 3 in flight ≈ 0.6 calls/s, the queue still
    // caps at the route/model rps)
    concurrency: Math.max(1, Math.min(8, g.llm.concurrency)),
    usage: () => ({ ...usage }),
    close: () => client.close(),
  };
}

/**
 * @typedef {object} Pending  units of one index without a vector
 * @property {string} file
 * @property {Db} db
 * @property {{ id: number, h: string, text: string }[]} missing
 */

/**
 * Inserts the vectors the store has for the pending units of one index; returns how many were filled.
 * @param {Pending} p
 * @param {EmbedStore} store
 */
function fill(p, store) {
  let n = 0;
  /** @type {{ id: number, h: string, text: string }[]} */
  const left = [];
  p.db.tx(() => {
    const ins = p.db.prepare('INSERT OR REPLACE INTO vecs(id, scale, v) VALUES (?, ?, ?)');
    for (const m of p.missing) {
      const s = store.get(m.h);
      if (s) {
        ins.run(m.id, s.scale, s.v);
        n++;
      } else left.push(m);
    }
  });
  p.missing = left;
  return n;
}

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} fp
 * @param {EmbedDeps} deps
 */
async function runWith(ctx, fp, deps) {
  const { log } = ctx;
  const dataDir = ctx.args.dataDir;
  const P = wp8Paths(dataDir);
  const sleep = deps.sleep ?? ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
  const personas = personasOf(readJsonIfExists(ctx.paths.people));
  /** @type {{ personaId: string, variant: 'prod'|'eval', file: string }[]} */
  const targets = personas.flatMap((x) => /** @type {const} */ (['prod', 'eval']).map((variant) => ({
    personaId: x.personaId, variant, file: indexFile(dataDir, x.personaId, variant),
  }))).filter((t) => fs.existsSync(t.file));
  if (targets.length === 0) throw new Error('aucun index : relancez l\'étape 07');

  fs.mkdirSync(path.dirname(P.embedStore), { recursive: true });
  const store = EmbedStore.open(P.embedStore);
  /** @type {Pending[]} */
  const pending = [];
  const stats = { units: 0, alreadyEmbedded: 0, fromStore: 0, embedded: 0, failedTexts: 0, batches: 0, emptyKeys: 0 };
  try {
    /** @type {Map<string, string>} */
    const need = new Map();
    for (const t of targets) {
      const db = openDatabase(t.file, { selfTest: false });
      stats.units += Number(db.get('SELECT count(*) AS n FROM units')?.n ?? 0);
      stats.alreadyEmbedded += Number(db.get('SELECT count(*) AS n FROM vecs')?.n ?? 0);
      stats.emptyKeys += Number(db.get("SELECT count(*) AS n FROM units WHERE coalesce(ctx_neutral, '') = ''")?.n ?? 0);
      const missing = db.all(`SELECT u.id, u.ctx_neutral FROM units u LEFT JOIN vecs v ON v.id = u.id
        WHERE v.id IS NULL AND coalesce(u.ctx_neutral, '') <> '' ORDER BY u.id`)
        .map((r) => ({ id: Number(r.id), text: String(r.ctx_neutral), h: embedKey(deps.model, String(r.ctx_neutral)) }));
      const p = { file: t.file, db, missing };
      pending.push(p);
      stats.fromStore += fill(p, store);
      for (const m of p.missing) need.set(m.h, m.text);
    }
    const todo = batches([...need].map(([h, text]) => ({ h, text })), { max: BATCH, maxTokens: BATCH_TOKENS });
    log.info('embeddings : à faire', { indexes: targets.length, units: stats.units, fromStore: stats.fromStore, texts: need.size, batches: todo.length });

    const t0 = Date.now();
    let next = 0;
    let done = 0;
    /** @type {unknown} */
    let fatal = null;
    /** @param {{ h: string, text: string }[]} b @returns {Promise<void>} */
    const doBatch = async (b) => {
      for (let attempt = 1; ; attempt++) {
        if (fatal) return;
        try {
          const vecs = await deps.embed(b.map((x) => x.text));
          if (vecs.length !== b.length) throw Object.assign(new Error('réponse d’embeddings incomplète'), { kind: 'parse' });
          store.putMany(b.map((x, i) => ({ h: x.h, ...quantize(vecs[i]) })));
          stats.embedded += b.length;
          stats.batches++;
          return;
        } catch (e) {
          const kind = /** @type {any} */ (e)?.kind ?? 'unknown';
          if (kind === 'bad_request' && b.length > 1) {
            const mid = b.length >> 1;
            await doBatch(b.slice(0, mid));
            await doBatch(b.slice(mid));
            return;
          }
          if (kind === 'bad_request') {
            stats.failedTexts++;
            return;
          }
          if (FATAL.has(kind) || attempt >= MAX_ATTEMPTS) {
            fatal = e;
            return;
          }
          const pause = Math.min(120_000, 5_000 * 2 ** (attempt - 1));
          log.warn('embeddings : lot en échec, nouvel essai', { cause: kind, status: /** @type {any} */ (e)?.status ?? null, attempt, pauseMs: pause });
          await sleep(pause);
        }
      }
    };
    const worker = async () => {
      while (!fatal && next < todo.length) {
        const b = todo[next++];
        await doBatch(b);
        done++;
        if (done % FILL_EVERY === 0 || done === todo.length) {
          for (const p of pending) fill(p, store);
          const s = (Date.now() - t0) / 1000;
          const u = deps.usage?.();
          log.info('embeddings : progression', {
            batches: done, of: todo.length, texts: stats.embedded, s: Math.round(s),
            etaMin: Math.round(((todo.length - done) * (s / done)) / 60), usd: u ? Math.round(u.usd * 1e4) / 1e4 : undefined,
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, deps.concurrency ?? 1) }, worker));
    for (const p of pending) fill(p, store);
    if (fatal) {
      const e = /** @type {any} */ (fatal);
      throw new Error(`embeddings interrompus (${e?.kind ?? 'erreur'}${e?.status ? ` ${e.status}` : ''}) : relancez l'étape 08, elle reprend où elle s'est arrêtée`);
    }
  } finally {
    for (const p of pending) {
      try {
        const dim = p.db.get('SELECT length(v) AS d FROM vecs LIMIT 1')?.d ?? null;
        p.db.tx(() => {
          const up = p.db.prepare('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
          up.run('embed_model', deps.model);
          if (dim !== null) up.run('embed_dim', String(dim));
          up.run('vecs', String(p.db.get('SELECT count(*) AS n FROM vecs')?.n ?? 0));
        });
        p.db.checkpoint();
        p.db.get('PRAGMA journal_mode = DELETE');
      } finally {
        p.db.close();
      }
    }
    store.close();
    deps.close?.();
  }

  /** @type {Record<string, unknown>} */
  const perIndex = {};
  /** @type {string[]} */
  const hashes = [];
  for (const t of targets) {
    const db = openDatabase(t.file, { readOnly: true, selfTest: false });
    try {
      const units = Number(db.get('SELECT count(*) AS n FROM units')?.n ?? 0);
      const vecs = Number(db.get('SELECT count(*) AS n FROM vecs')?.n ?? 0);
      perIndex[`${t.personaId}.${t.variant}`] = { units, vecs };
      hashes.push(`${t.file}:${units}:${vecs}`);
    } finally {
      db.close();
    }
  }
  const u = deps.usage?.();
  return {
    outputs: { store: P.embedStore },
    outputHash: hashJson({ input: fp.hash, hashes }),
    summary: { ...stats, model: deps.model, usd: u ? Math.round(u.usd * 1e4) / 1e4 : null, inTokens: u?.inTok ?? null, calls: u?.calls ?? null, indexes: perIndex },
  };
}

/** @param {StepContext} ctx @param {Fingerprint} fp */
const run = (ctx, fp) => runWith(ctx, fp, mistralDeps(ctx));

/** @type {import('./lib/runner').Step} */
const step = { id: '08', title: 'embed', fingerprint, run };
module.exports = { ...step, runWith, fill, BATCH, asBlob };

if (require.main === module) cli(step);
