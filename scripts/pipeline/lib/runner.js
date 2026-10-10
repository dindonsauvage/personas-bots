'use strict';
/**
 * Step runner: freshness check against the step's manifest, run, manifest write. Used by run.js and by each step
 * file run on its own (`node scripts/pipeline/01-ingest.js --export "<dir>"`).
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, paths, stepLogger, isFresh, writeManifest, readManifest, manifestFile, hashJson, rel } = require('./common');

/** @typedef {import('./common').PipelineArgs} PipelineArgs */
/** @typedef {import('./common').Paths} Paths */
/** @typedef {import('../../../src/types').Logger} Logger */

/**
 * @typedef {object} StepContext
 * @property {PipelineArgs} args
 * @property {Paths} paths
 * @property {Logger} log
 */

/**
 * @typedef {object} Fingerprint
 * @property {string} hash  input hash: upstream output hashes, input files, options, code
 * @property {Record<string, unknown>} inputs  what went into it (shown in the manifest)
 */

/**
 * @typedef {object} StepResult
 * @property {Record<string, string>} outputs  name → absolute path of each output (must exist afterwards)
 * @property {Record<string, unknown>} summary  counts only, never message text
 * @property {string} [outputHash]  content hash downstream steps depend on (default: derived from the input hash).
 *   A step that rebuilds or clears what later steps wrote into the corpus (01 rebuilds it, 03 drops the split
 *   columns of convs/bursts) returns a fresh value at every run, so that those later steps run again.
 */

/**
 * @typedef {object} Step
 * @property {string} id  "00" … "14"
 * @property {string} title
 * @property {(ctx: StepContext) => Fingerprint} fingerprint
 * @property {(ctx: StepContext, fp: Fingerprint) => Promise<StepResult>} run
 */

/**
 * @param {Step} step
 * @param {{ args: PipelineArgs, log?: Logger, force?: boolean }} o
 * @returns {Promise<{ skipped: boolean, manifest: import('./common').Manifest|null }>}
 */
async function runStep(step, o) {
  const log = o.log ?? stepLogger(step.id, { quiet: o.args.quiet });
  const ctx = { args: o.args, paths: paths(o.args.dataDir), log };
  const fp = step.fingerprint(ctx);
  if (!o.force && isFresh(o.args.dataDir, step.id, fp.hash)) {
    log.info('à jour, étape sautée', { step: step.id, title: step.title });
    return { skipped: true, manifest: readManifest(o.args.dataDir, step.id) };
  }
  const t0 = Date.now();
  log.info('début', { step: step.id, title: step.title });
  // Steps 02–04 rewrite the corpus in place: a run that fails half-way must not leave a manifest saying "fresh".
  fs.rmSync(manifestFile(o.args.dataDir, step.id), { force: true });
  const res = await step.run(ctx, fp);
  const durationMs = Date.now() - t0;
  const manifest = writeManifest(o.args.dataDir, {
    step: step.id,
    inputHash: fp.hash,
    outputHash: res.outputHash ?? hashJson({ step: step.id, input: fp.hash }),
    inputs: fp.inputs,
    outputs: Object.fromEntries(Object.entries(res.outputs).map(([k, f]) => [k, rel(o.args.dataDir, f)])),
    summary: res.summary,
    durationMs,
  });
  log.info('fin', { step: step.id, s: Math.round(durationMs / 100) / 10 });
  return { skipped: false, manifest };
}

/**
 * `node scripts/pipeline/NN-x.js [args]`: runs that step only (always, like --only).
 * @param {Step} step
 */
function cli(step) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(/** @type {Error} */ (e).message);
    process.exitCode = 2;
    return;
  }
  runStep(step, { args, force: true }).catch((e) => {
    console.error(`[pipeline:${step.id}] échec : ${/** @type {Error} */ (e).message}`);
    process.exitCode = 1;
  });
}

/** @param {string} file a step file name @returns {string|null} its id */
function stepIdOfFile(file) {
  return /^(\d\d)-[\w-]+\.js$/.exec(path.basename(file))?.[1] ?? null;
}

module.exports = { runStep, cli, stepIdOfFile };
