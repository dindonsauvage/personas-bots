#!/usr/bin/env node
'use strict';
/**
 * Live smoke test of the LLM gateway against Mistral (WP3, AMENDMENTS A1). Spends well under $0.01.
 *   0. per-model quotas: one 1-token chat per candidate model (Mistral rate limits are per model; a model can
 *      answer 429 with x-ratelimit-limit-req-minute = 0); the first one that answers becomes the "cheap" model;
 *   1. a tiny chat on that model (route cheap);
 *   2. a chat on the reply route (mistral-large-2512): a 403 tier_not_allowed must switch to the fallback model,
 *      warn once, and the next reply call must go straight to the fallback;
 *   3. the same prompt with n = 1 then n = 2, to see whether n is honoured and how usage counts it;
 *   4. one embedding batch; 5. one moderation call (category names).
 * Key: env MISTRAL_API_KEY, else `mistralApiKey` of the live v1 <data>/config.json. The key is never printed:
 * the output holds status codes, model ids, usage numbers, field names, error types and the few-word answers
 * to the fixed prompts below.
 * Usage: node --disable-warning=ExperimentalWarning scripts/smoke-llm.js [--data <dir>] [--model <id>]
 */
const fs = require('node:fs');
const path = require('node:path');
const { GlobalConfigSchema } = require('../src/data/schemas');
const { makeSecrets, readJson } = require('../src/config/load');
const { createLogger } = require('../src/obs/log');
const { LlmClient } = require('../src/llm/client');

/** Chat models tried in step 0, in order of preference (all priced in DEFAULT_PRICES). */
const CANDIDATES = ['mistral-small-latest', 'ministral-14b-latest', 'ministral-8b-latest', 'mistral-medium-latest'];
const PRIMARY_REPLY = 'mistral-large-2512';

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} dataDir
 * @returns {{ key: string|null, source: string }}
 */
function resolveKey(env, dataDir) {
  if (env.MISTRAL_API_KEY) return { key: env.MISTRAL_API_KEY, source: 'env MISTRAL_API_KEY' };
  const file = path.join(dataDir, 'config.json');
  if (!fs.existsSync(file)) return { key: null, source: 'aucune' };
  const raw = /** @type {Record<string, unknown>} */ (readJson(file, 'config.json'));
  const key = typeof raw?.mistralApiKey === 'string' && raw.mistralApiKey ? raw.mistralApiKey : null;
  return { key, source: key ? 'data/config.json (mistralApiKey v1)' : 'aucune' };
}

/**
 * @typedef {object} Exchange
 * @property {string} path
 * @property {number} status
 * @property {string|null} reqModel
 * @property {number|null} reqN
 * @property {string|null} servedModel
 * @property {unknown} usage  raw usage object (numbers)
 * @property {number|null} choices
 * @property {unknown[]} finish
 * @property {string[]} contentKinds  "string" or the chunk types of each choice
 * @property {{ type: unknown, code: unknown }|null} error
 * @property {Record<string, string>} rateHeaders
 */

/**
 * fetch wrapper that keeps a key-free summary of every exchange.
 * @param {Exchange[]} out
 * @returns {typeof globalThis.fetch}
 */
function recordingFetch(out) {
  return async (url, init) => {
    const res = await fetch(url, init);
    const text = await res.clone().text();
    /** @type {any} */
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const reqBody = JSON.parse(String(init?.body ?? '{}'));
    /** @type {Record<string, string>} */
    const rateHeaders = {};
    for (const [k, v] of res.headers) if (/ratelimit|retry-after/i.test(k)) rateHeaders[k] = v;
    const choices = Array.isArray(json?.choices) ? json.choices : null;
    out.push({
      path: new URL(String(url)).pathname,
      status: res.status,
      reqModel: reqBody.model ?? null,
      reqN: reqBody.n ?? null,
      servedModel: typeof json?.model === 'string' ? json.model : null,
      usage: json?.usage ?? null,
      choices: choices ? choices.length : null,
      finish: choices ? choices.map((/** @type {any} */ c) => c.finish_reason) : [],
      contentKinds: choices
        ? choices.map((/** @type {any} */ c) => (Array.isArray(c.message?.content)
          ? c.message.content.map((/** @type {any} */ k) => k.type).join('+')
          : typeof c.message?.content))
        : [],
      error: res.ok ? null : { type: json?.type ?? json?.error?.type ?? null, code: json?.code ?? json?.error?.code ?? null },
      rateHeaders,
    });
    return res;
  };
}

/** @param {ArrayLike<number>} a @param {ArrayLike<number>} b */
function cosine(a, b) {
  let s = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return s / Math.sqrt(na * nb);
}

/** @param {string} s */
const short = (s) => (s.length > 60 ? `${s.slice(0, 60)}…` : s);

/**
 * `global.llm` for the smoke: one retry only and a lenient breaker (the smoke probes the API; the retry and
 * breaker logic have unit tests), a tiny budget, `cheapModel` on the cheap route and as the reply fallback.
 * @param {string} cheapModel
 * @param {number} retries
 */
function smokeCfg(cheapModel, retries) {
  const route = (/** @type {string} */ model, /** @type {string|null} */ fallbackModel = null) => ({ provider: 'mistral', model, fallbackModel });
  return GlobalConfigSchema.parse({
    version: 2,
    llm: {
      cache: 'off', rps: 1, retries, breaker: { failures: 50 }, budget: { dailyUsd: 0.05 },
      routes: { cheap: route(cheapModel), reply: route(PRIMARY_REPLY, cheapModel) },
    },
  }).llm;
}

async function main() {
  const argv = process.argv.slice(2);
  /** @param {string} flag */
  const opt = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] ?? null : null;
  };
  const dataDir = path.resolve(opt('--data') ?? path.join(__dirname, '..', 'data'));
  const { key, source } = resolveKey(process.env, dataDir);
  if (!key) {
    console.error('clé Mistral introuvable (MISTRAL_API_KEY ou data/config.json) : test live ignoré');
    process.exitCode = 2;
    return;
  }
  const secrets = makeSecrets(new Map([['mistral', key]]), new Map());
  /** @type {string[]} */
  const logLines = [];
  const log = createLogger({ level: 'info', sink: (line) => logLines.push(line) });
  /** @type {Exchange[]} */
  const exchanges = [];
  /** @type {import('../src/llm/types').UsageRecord[]} */
  const usage = [];
  /** @param {string} cheapModel @param {number} retries */
  const makeClient = (cheapModel, retries) => new LlmClient({
    cfg: smokeCfg(cheapModel, retries), secrets, log, fetch: recordingFetch(exchanges), cache: null, onUsage: (r) => usage.push(r),
  });

  /** @type {Record<string, unknown>} */
  const report = { keySource: source };
  /** @type {string[]} */
  const failures = [];
  /** @param {string} name @param {() => Promise<unknown>} fn */
  const step = async (name, fn) => {
    const from = exchanges.length;
    try {
      report[name] = { ok: true, ...(/** @type {object} */ (await fn())) };
    } catch (e) {
      const err = /** @type {any} */ (e);
      report[name] = { ok: false, error: { name: err?.name, kind: err?.kind, status: err?.status, type: err?.type, code: err?.code } };
      failures.push(name);
    }
    /** @type {any} */ (report[name]).http = exchanges.slice(from);
  };
  const ask = [{ role: /** @type {const} */ ('user'), content: 'Réponds uniquement par le mot : ok' }];

  let cheapModel = opt('--model');
  await step('0_quotas', async () => {
    const probe = makeClient(CANDIDATES[0], 0);
    /** @type {Record<string, unknown>} */
    const perModel = {};
    for (const model of cheapModel ? [cheapModel] : CANDIDATES) {
      const from = exchanges.length;
      let ok = false;
      try {
        await probe.chat({ purpose: 'smoke', route: 'cheap', model, messages: ask, maxTokens: 1, temperature: 0 });
        ok = true;
      } catch {
        ok = false;
      }
      const x = exchanges[from];
      perModel[model] = { ok, status: x?.status ?? null, error: x?.error ?? null, limits: x?.rateHeaders ?? {} };
      if (ok) {
        cheapModel = model;
        break;
      }
    }
    return { perModel, chosen: cheapModel };
  });
  const chosen = cheapModel ?? CANDIDATES[0];
  const client = makeClient(chosen, 1);

  await step('1_cheap', async () => {
    const r = await client.chat({ purpose: 'smoke', route: 'cheap', messages: ask, maxTokens: 5, temperature: 0 });
    return { answer: short(r.choices[0]), finish: r.finish, usage: r.usage, usd: r.usd, model: r.model, ms: r.ms };
  });

  // The A1 switch is judged on the requests actually sent, so it is verified even if the fallback model fails.
  await step('2_large_fallback', async () => {
    const tryReply = async () => {
      try {
        const r = await client.chat({ purpose: 'smoke', route: 'reply', messages: ask, maxTokens: 5, temperature: 0 });
        return { ok: true, model: r.model, fallback: r.fallback, answer: short(r.choices[0]), usd: r.usd };
      } catch (e) {
        const err = /** @type {any} */ (e);
        return { ok: false, kind: err?.kind, status: err?.status };
      }
    };
    const from1 = exchanges.length;
    const first = await tryReply();
    const firstRequests = exchanges.slice(from1).map((x) => `${x.reqModel} → ${x.status}`);
    const from2 = exchanges.length;
    const second = await tryReply();
    const secondModels = exchanges.slice(from2).map((x) => x.reqModel);
    const tierWarnings = logLines.filter((l) => / WARN /.test(l) && /tier_not_allowed/.test(l)).length;
    const switched = exchanges[from1]?.reqModel === PRIMARY_REPLY && exchanges[from1]?.status === 403
      && exchanges[from1]?.error?.type === 'tier_not_allowed' && exchanges[from1 + 1]?.reqModel === chosen;
    const remembered = secondModels.length > 0 && secondModels.every((m) => m === chosen);
    const verified = switched && remembered && tierWarnings === 1 && client.modelFor('reply') === chosen;
    if (!verified) failures.push('2_large_fallback (bascule A1 non vérifiée)');
    else if (!first.ok || !second.ok) failures.push('2_large_fallback (bascule vérifiée, mais le modèle de repli n’a pas répondu)');
    return { verified, switched, remembered, tierWarnings, fallbackAnswered: first.ok && second.ok, first, second, firstRequests, secondModels };
  });

  const copy = [{ role: /** @type {const} */ ('user'), content: 'Recopie exactement cette phrase et rien d’autre : un deux trois quatre cinq' }];
  await step('3_n', async () => {
    const one = await client.chat({ purpose: 'smoke', route: 'cheap', messages: copy, maxTokens: 30, temperature: 0.3 });
    const two = await client.chat({ purpose: 'smoke', route: 'cheap', messages: copy, maxTokens: 30, temperature: 0.3, n: 2 });
    return {
      model: two.model,
      n1: { choices: one.choices.map(short), usage: one.usage, usd: one.usd },
      n2: { choices: two.choices.map(short), usage: two.usage, usd: two.usd },
      nHonoured: two.choices.length === 2,
      promptCountedOnce: two.usage.in === one.usage.in,
      completionSummed: two.usage.out >= 1.5 * one.usage.out,
    };
  });

  await step('4_embed', async () => {
    const v = await client.embed(['Salut, ça va ?', 'Bonjour, comment ça va ?', 'La recette des crêpes au sarrasin']);
    return {
      count: v.length, dim: v[0].length,
      cosSimilar: Math.round(cosine(v[0], v[1]) * 1000) / 1000, cosOther: Math.round(cosine(v[0], v[2]) * 1000) / 1000,
    };
  });

  await step('5_moderation', async () => {
    const [scores] = await client.moderate(['Il fait beau aujourd’hui, on se fait une partie ce soir ?']);
    return { categories: Object.keys(scores), maxScore: Math.max(...Object.values(scores)) };
  });

  const zeroQuota = [...new Set(exchanges
    .filter((x) => x.status === 429 && x.rateHeaders['x-ratelimit-limit-req-minute'] === '0')
    .map((x) => x.reqModel))];
  report.diagnosis = zeroQuota.length
    ? `quota de requêtes nul (HTTP 429, x-ratelimit-limit-req-minute = 0) pour : ${zeroQuota.join(', ')}`
    : null;
  report.budget = client.budget();
  report.usage = usage.map((u) => ({ kind: u.kind, model: u.model, status: u.status, in: u.inTok, out: u.outTok, cached: u.cachedTok, usd: u.usd, attempts: u.attempts, fallback: u.fallback }));
  report.totalUsd = usage.reduce((s, u) => s + u.usd, 0);
  report.log = logLines.map((l) => l.replace(/^\S+ /, ''));
  report.failures = failures;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (failures.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`smoke-llm : ${e instanceof Error ? `${e.name}: ${e.message}` : 'erreur'}`);
    process.exitCode = 1;
  });
}

module.exports = { resolveKey, recordingFetch, smokeCfg, CANDIDATES };
