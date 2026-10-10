'use strict';
/**
 * Shared helpers of pipeline steps 06–11 (WP8): output paths, the personas of people.json, the pipeline profile
 * config (data/config-pipeline.json, AMENDMENTS A1-bis) and the channel-kind rules (A8.6).
 * The WP8 helper modules live in scripts/pipeline/persona/, not in lib/: lib/ files are part of the code hash of
 * steps 00–05 (common.baseSources), and a change here must not re-run them.
 */
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists } = require('../lib/common');
const { DEFAULT_CHANNEL_KINDS, compileChannelKinds } = require('../../../src/core/channelKinds');

/** @typedef {import('../../../src/core/channelKinds').ChannelKindRule} ChannelKindRule */

/**
 * Files of steps 06–11, relative to the data dir.
 * @param {string} dataDir
 */
function wp8Paths(dataDir) {
  const p = (/** @type {string[]} */ ...segs) => path.join(dataDir, ...segs);
  return {
    statsDir: p('stats'),
    serverLm: p('stats', '_server.charlm.json.gz'),
    indexDir: p('index'),
    evalIndexDir: p('index', 'eval'),
    gifsDir: p('gifs'),
    embedStore: p('cache', 'embed', 'mistral-embed.sqlite'),
    lexiconsDir: p('lexicons'),
    assistantese: p('lexicons', 'assistantese.local.json'),
    denylist: p('safety', 'denylist.json'),
    pipelineConfig: p('config-pipeline.json'),
    pipelineConfigExample: p('config-pipeline.json.example'),
    v1Config: p('config.json'),
    deployTar: p('deploy.tar'),
  };
}

/** @param {string} dataDir @param {string} personId */
const lexiconFile = (dataDir, personId) => path.join(dataDir, 'stats', `${personId}.lexicon.json`);
/** @param {string} dataDir @param {string} personId */
const charLmFile = (dataDir, personId) => path.join(dataDir, 'stats', `${personId}.charlm.json.gz`);
/** @param {string} dataDir @param {string} personaId @param {'prod'|'eval'} variant */
const indexFile = (dataDir, personaId, variant) => (variant === 'eval'
  ? path.join(dataDir, 'index', 'eval', `${personaId}.sqlite`)
  : path.join(dataDir, 'index', `${personaId}.sqlite`));
/** @param {string} dataDir @param {string} personaId */
const gifFile = (dataDir, personaId) => path.join(dataDir, 'gifs', `${personaId}.json`);

/**
 * The persona ↔ person links of people.json, sorted by persona id.
 * @param {any} peopleJson
 * @returns {{ personaId: string, personId: string }[]}
 */
function personasOf(peopleJson) {
  /** @type {{ personaId: string, personId: string }[]} */
  const out = [];
  for (const p of peopleJson?.persons ?? []) {
    if (typeof p.personaId === 'string' && p.personaId) out.push({ personaId: p.personaId, personId: String(p.personId) });
  }
  return out.sort((a, b) => (a.personaId < b.personaId ? -1 : 1));
}

/**
 * The pipeline profile (data/config-pipeline.json), raw. `create`: copy it from its committed .example when missing.
 * @param {string} dataDir
 * @param {{ create?: boolean }} [o]
 * @returns {{ raw: any, file: string|null, created: boolean }}
 */
function pipelineConfig(dataDir, o = {}) {
  const P = wp8Paths(dataDir);
  let created = false;
  if (!fs.existsSync(P.pipelineConfig) && o.create && fs.existsSync(P.pipelineConfigExample)) {
    fs.copyFileSync(P.pipelineConfigExample, P.pipelineConfig);
    created = true;
  }
  if (fs.existsSync(P.pipelineConfig)) return { raw: readJsonIfExists(P.pipelineConfig), file: P.pipelineConfig, created };
  if (fs.existsSync(P.pipelineConfigExample)) return { raw: readJsonIfExists(P.pipelineConfigExample), file: P.pipelineConfigExample, created };
  return { raw: null, file: null, created };
}

/**
 * Channel-kind rules (A8.6): `channelKinds` of a raw config, else the generic defaults of core/channelKinds.
 * Each rule is validated (kind and regex), naming its index only.
 * @param {any} raw a config file (raw JSON) or null
 * @returns {readonly ChannelKindRule[]}
 */
function channelKindRules(raw) {
  const rules = Array.isArray(raw?.channelKinds) ? raw.channelKinds : null;
  if (!rules) return DEFAULT_CHANNEL_KINDS;
  /** @type {ChannelKindRule[]} */
  const out = rules.map((/** @type {any} */ r) => ({ pattern: String(r?.pattern ?? ''), kind: r?.kind }));
  compileChannelKinds(out);
  return out;
}

/**
 * The channel-kind rules the index must share with the live Director (A8.6 "same mapping offline and live"): the
 * live bot reads `channelKinds` from data/config.json (the default profile), so that file wins; then the pipeline
 * profile; then the generic defaults (also the live default when config.json has none). Only `channelKinds` is read
 * from config.json (it also holds the v1 key: nothing else is kept, nothing is logged).
 * @param {string} dataDir
 * @returns {{ rules: readonly ChannelKindRule[], source: 'config.json'|'config-pipeline.json'|'défauts' }}
 */
function channelKindSource(dataDir) {
  const live = readJsonIfExists(wp8Paths(dataDir).v1Config);
  if (Array.isArray(live?.channelKinds)) return { rules: channelKindRules({ channelKinds: live.channelKinds }), source: 'config.json' };
  const prof = pipelineConfig(dataDir).raw;
  if (Array.isArray(prof?.channelKinds)) return { rules: channelKindRules(prof), source: 'config-pipeline.json' };
  return { rules: DEFAULT_CHANNEL_KINDS, source: 'défauts' };
}

/**
 * Steps that reach the network (08 Mistral, 09 Mistral, 11 GIF HEAD) refuse to under `node --test` (which sets
 * NODE_TEST_CONTEXT in every test process): tests inject their own fakes through `runWith`.
 * @param {string} step
 */
function assertNetworkAllowed(step) {
  if (process.env.NODE_TEST_CONTEXT) throw new Error(`étape ${step} : pas d'accès réseau pendant les tests (injectez un faux client)`);
}

/**
 * Mistral key: env MISTRAL_API_KEY, else the live v1 `mistralApiKey` of <data>/config.json. Never printed or logged.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} dataDir
 * @returns {{ key: string|null, source: string }}
 */
function resolveMistralKey(env, dataDir) {
  if (env.MISTRAL_API_KEY) return { key: env.MISTRAL_API_KEY, source: 'env MISTRAL_API_KEY' };
  const raw = readJsonIfExists(wp8Paths(dataDir).v1Config);
  const key = typeof raw?.mistralApiKey === 'string' && raw.mistralApiKey ? raw.mistralApiKey : null;
  return { key, source: key ? 'data/config.json (mistralApiKey)' : 'aucune' };
}

module.exports = {
  wp8Paths, lexiconFile, charLmFile, indexFile, gifFile, personasOf, pipelineConfig, channelKindRules, channelKindSource,
  resolveMistralKey, assertNetworkAllowed,
};
