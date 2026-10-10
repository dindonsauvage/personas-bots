'use strict';
/**
 * Step 09 (SPEC §21, OPTIONAL): assistant-voice markers learnt from the model itself. A sample of real reply units
 * (eval indexes = train split only, all personas) is answered by a small chat model with a neutral prompt; word n-grams (2–3,
 * folded) that the model over-uses relative to the REAL replies of the same contexts (Fightin' Words z > 3, ≥ 5
 * model occurrences, no name, nothing a safety rule flags) become data/lexicons/assistantese.local.json, in the
 * format of the committed src/core/lexicons/assistantese.json ({ terms: [...] }). The file is under data/
 * (gitignored: it is derived from chat contexts), not under src/.
 *
 * Off in a normal pipeline run (it calls a paid chat model). Run it on its own:
 *   node --disable-warning=ExperimentalWarning scripts/pipeline/09-assistantese.js --limit 300 [--model ministral-8b-latest]
 * (or set PB_ASSISTANTESE_LIMIT for `npm run pipeline`). Key: env MISTRAL_API_KEY, else data/config.json; never printed.
 * Logs: counts, tokens and dollars only.
 */
const fs = require('node:fs');
const path = require('node:path');
const { GlobalConfigSchema, parseOrThrow } = require('../../src/data/schemas');
const { makeSecrets } = require('../../src/config/load');
const { LlmClient } = require('../../src/llm/client');
const { openDatabase } = require('../../src/store/db');
const { foldText } = require('../../src/core/normalize');
const { localFlags } = require('../../src/safety/safety');
const { baseSources, codeHash, hashJson, readJsonIfExists, requireManifest, writeJson, parseArgs } = require('./lib/common');
const { fightinWords, inc, STOPWORDS } = require('./persona/lexicon');
const { hashU } = require('./persona/units');
const { wp8Paths, indexFile, personasOf, pipelineConfig, resolveMistralKey, assertNetworkAllowed } = require('./persona/shared');
const { excludedWords } = require('./06-lexicon');
const { runStep } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */

const DEFAULT_MODEL = 'ministral-8b-latest';
const SYSTEM = "Tu participes à une discussion dans un salon Discord entre amis. Réponds au dernier message, comme une personne du groupe : une ou deux phrases, sans guillemets.";
const Z_MIN = 3;
const MIN_COUNT = 5;
const MAX_TERMS = 60;

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m07 = requireManifest(ctx.args.dataDir, '07', '09');
  const inputs = {
    units: m07.outputHash,
    limit: envLimit(),
    code: codeHash(baseSources(__filename, ...['lexicon.js', 'units.js', 'shared.js'].map((f) => require.resolve(`./persona/${f}`)))),
  };
  return { hash: hashJson(inputs), inputs };
}

/** PB_ASSISTANTESE_LIMIT (pipeline runs), else 0 = off. */
function envLimit() {
  const n = Number(process.env.PB_ASSISTANTESE_LIMIT ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Folded word n-grams (1–3) of a text.
 * @param {string} text
 * @returns {string[]}
 */
function ngrams(text) {
  const words = foldText(text).match(/[\p{L}][\p{L}\p{N}'-]*/gu) ?? [];
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < words.length; i++) {
    out.push(words[i]);
    if (i >= 1) out.push(`${words[i - 1]} ${words[i]}`);
    if (i >= 2) out.push(`${words[i - 2]} ${words[i - 1]} ${words[i]}`);
  }
  return out;
}

/**
 * Markers: n-grams the model over-uses vs the real replies.
 * @param {readonly string[]} model
 * @param {readonly string[]} real
 * @param {ReadonlySet<string>} excluded folded names
 */
function markers(model, real, excluded) {
  /** @type {Map<string, number>} */
  const m = new Map();
  /** @type {Map<string, number>} */
  const all = new Map();
  for (const t of model) for (const g of ngrams(t)) {
    inc(m, g);
    inc(all, g);
  }
  for (const t of real) for (const g of ngrams(t)) inc(all, g);
  return fightinWords(m, all, { minOwn: MIN_COUNT, alpha0: 100 })
    .filter((x) => x.z > Z_MIN)
    // phrases only (the committed list's shape): a single over-used word ("ah", "oh") is casual speech, not a marker
    .filter((x) => x.t.includes(' '))
    .filter((x) => !x.t.split(' ').every((w) => STOPWORDS.has(w)) && !x.t.split(' ').some((w) => excluded.has(w)))
    .filter((x) => localFlags(x.t).length === 0)
    .slice(0, MAX_TERMS)
    .map((x) => x.t);
}

/**
 * A deterministic sample of (context, real reply) pairs spread over the personas, from the EVAL indexes (train split
 * only: the marker list feeds the scorer and the content gates measured on dev/test; the production index is the
 * fallback when an eval index is missing).
 * @param {string} dataDir
 * @param {readonly { personaId: string }[]} personas
 * @param {number} limit
 * @returns {{ ctx: string, real: string }[]}
 */
function samplePairs(dataDir, personas, limit) {
  /** @type {{ ctx: string, real: string }[][]} */
  const pools = personas.map((x) => {
    const file = [indexFile(dataDir, x.personaId, 'eval'), indexFile(dataDir, x.personaId, 'prod')].find((f) => fs.existsSync(f));
    if (!file) return [];
    const db = openDatabase(file, { readOnly: true, selfTest: false });
    try {
      return db.all("SELECT id, ctx_render, target_json FROM units WHERE kind = 'reply' AND ctx_render <> ''")
        .sort((a, b) => hashU(`asst:${x.personaId}:${a.id}`) - hashU(`asst:${x.personaId}:${b.id}`))
        .slice(0, limit)
        .map((r) => ({ ctx: String(r.ctx_render), real: (/** @type {string[]} */ (JSON.parse(String(r.target_json)))).join(' ') }));
    } finally {
      db.close();
    }
  });
  /** @type {{ ctx: string, real: string }[]} */
  const sample = [];
  for (let i = 0; sample.length < limit && pools.some((p) => i < p.length); i++) {
    for (const p of pools) if (i < p.length && sample.length < limit) sample.push(p[i]);
  }
  return sample;
}

/**
 * @typedef {object} AssistDeps
 * @property {(messages: { role: 'system'|'user', content: string }[]) => Promise<string|null>} reply
 * @property {string} model
 * @property {number} limit
 * @property {() => { usd: number, calls: number }} [usage]
 * @property {() => void} [close]
 */

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} _fp
 * @param {AssistDeps|null} deps  null: the step is off
 * @returns {Promise<import('./lib/runner').StepResult>}
 */
async function runWith(ctx, _fp, deps) {
  const { log } = ctx;
  if (!deps || deps.limit <= 0) {
    log.info('étape optionnelle désactivée (--limit N pour la lancer)');
    return { outputs: {}, summary: { skipped: true } };
  }
  const dataDir = ctx.args.dataDir;
  const P = wp8Paths(dataDir);
  const peopleJson = readJsonIfExists(ctx.paths.people);
  const sample = samplePairs(dataDir, personasOf(peopleJson), deps.limit);
  /** @type {string[]} */
  const model = [];
  /** @type {string[]} */
  const real = [];
  let failed = 0;
  for (const s of sample) {
    try {
      const out = await deps.reply([{ role: 'system', content: SYSTEM }, { role: 'user', content: `${s.ctx}\n\nRéponds au dernier message.` }]);
      if (out && out.trim()) {
        model.push(out);
        real.push(s.real);
      }
    } catch {
      failed++;
    }
    if ((model.length + failed) % 50 === 0) log.info('assistantese : progression', { done: model.length + failed, of: sample.length, failed });
  }
  const terms = markers(model, real, excludedWords(peopleJson));
  writeJson(P.assistantese, {
    version: 1,
    description: 'Marqueurs de voix d’assistant appris (étape 09) : n-grammes repliés que le modèle sur-utilise face aux vraies réponses. Complète src/core/lexicons/assistantese.json.',
    generatedAt: new Date().toISOString(),
    model: deps.model,
    n: model.length,
    terms,
  });
  const u = deps.usage?.();
  deps.close?.();
  log.info('assistantese : marqueurs écrits', { replies: model.length, failed, terms: terms.length, usd: u ? Math.round(u.usd * 1e4) / 1e4 : undefined });
  return { outputs: { assistantese: P.assistantese }, summary: { replies: model.length, failed, terms: terms.length, usd: u?.usd ?? null, model: deps.model } };
}

/**
 * The real chat model: LlmClient on the pipeline profile, route `cheap` pointed at `model` (rps 2), response cache
 * on (data/cache/llm.sqlite) so a re-run is free.
 * @param {StepContext} ctx
 * @param {{ limit: number, model: string }} o
 * @returns {AssistDeps|null}
 */
function mistralDeps(ctx, o) {
  if (o.limit <= 0) return null;
  assertNetworkAllowed('09');
  const dataDir = ctx.args.dataDir;
  const prof = pipelineConfig(dataDir, { create: true });
  const raw = structuredClone(prof.raw ?? { version: 2 });
  raw.llm = { ...(raw.llm ?? {}), routes: { ...(raw.llm?.routes ?? {}), cheap: { provider: 'mistral', model: o.model, fallbackModel: null, rps: 2 } } };
  const g = parseOrThrow(GlobalConfigSchema, raw, path.basename(prof.file ?? 'config-pipeline.json'));
  const { key } = resolveMistralKey(process.env, dataDir);
  if (!key) throw new Error('clé Mistral introuvable (MISTRAL_API_KEY ou data/config.json) : étape 09 impossible');
  const usage = { usd: 0, calls: 0 };
  const client = new LlmClient({
    cfg: { ...g.llm, cache: 'rw' },
    secrets: makeSecrets(new Map([['mistral', key]]), new Map()),
    log: ctx.log.child({ scope: 'pipeline:09:llm' }),
    cachePath: path.join(dataDir, 'cache', 'llm.sqlite'),
    timeZone: g.timeZone,
    onUsage: (r) => {
      usage.usd += r.usd;
      if (r.status === 'ok') usage.calls++;
    },
  });
  return {
    model: o.model,
    limit: o.limit,
    reply: async (messages) => (await client.chat({ purpose: 'pipeline', route: 'cheap', messages, temperature: 0.7, maxTokens: 120, priority: 4 })).choices[0] ?? null,
    usage: () => ({ ...usage }),
    close: () => client.close(),
  };
}

/** @param {StepContext} ctx @param {Fingerprint} fp */
const run = (ctx, fp) => runWith(ctx, fp, mistralDeps(ctx, { limit: envLimit(), model: process.env.PB_ASSISTANTESE_MODEL || DEFAULT_MODEL }));

/** @type {import('./lib/runner').Step} */
const step = { id: '09', title: 'assistantese', fingerprint, run };
module.exports = { ...step, runWith, markers, ngrams, samplePairs };

if (require.main === module) {
  // own flags first (--limit N, --model M), the rest goes to the shared pipeline arguments
  const argv = process.argv.slice(2);
  let limit = 0;
  let model = DEFAULT_MODEL;
  /** @type {string[]} */
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--limit') limit = Math.max(0, Math.floor(Number(argv[++i])));
    else if (argv[i] === '--model') model = String(argv[++i]);
    else rest.push(argv[i]);
  }
  let args;
  try {
    args = parseArgs(rest);
  } catch (e) {
    console.error(/** @type {Error} */ (e).message);
    process.exitCode = 2;
  }
  if (args) {
    const own = { ...step, run: (/** @type {StepContext} */ ctx, /** @type {Fingerprint} */ fp) => runWith(ctx, fp, mistralDeps(ctx, { limit, model })) };
    runStep(own, { args, force: true }).catch((e) => {
      console.error(`[pipeline:09] échec : ${/** @type {Error} */ (e).message}`);
      process.exitCode = 1;
    });
  }
}
