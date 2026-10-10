#!/usr/bin/env node
'use strict';
/**
 * Offline pipeline driver (SPEC §21):
 *   npm run pipeline -- --export "<dossier json>" [--from NN] [--only NN] [--force] [--strict] [--data <dir>]
 * Steps are the files scripts/pipeline/NN-*.js, run in order. A step whose inputs (upstream outputs, input files,
 * code) did not change since its manifest (data/.manifests/NN.json) is skipped; --from / --only / --force re-run
 * the selected steps anyway. Logs carry ids and counts only.
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, stepLogger } = require('./lib/common');
const { runStep, stepIdOfFile } = require('./lib/runner');

/** @typedef {import('./lib/runner').Step} Step */

/**
 * Step modules found next to this file, ordered by id.
 * @param {string} [dir]
 * @returns {Step[]}
 */
function discoverSteps(dir = __dirname) {
  return fs.readdirSync(dir)
    .filter((f) => stepIdOfFile(f) !== null)
    .sort()
    .map((f) => /** @type {Step} */ (require(path.join(dir, f))));
}

/**
 * @param {readonly string[]} argv
 * @param {{ steps?: Step[], sink?: (line: string, level: string) => void }} [o]
 * @returns {Promise<{ ran: string[], skipped: string[] }>}
 */
async function main(argv, o = {}) {
  const args = parseArgs(argv);
  const all = o.steps ?? discoverSteps();
  const selected = all.filter((s) => (args.only ? s.id === args.only : args.from ? s.id >= args.from : true));
  if (selected.length === 0) throw new Error(`aucune étape ne correspond (--from ${args.from ?? '—'} / --only ${args.only ?? '—'})`);
  const forced = args.force || args.only !== null || args.from !== null;
  /** @type {string[]} */
  const ran = [];
  /** @type {string[]} */
  const skipped = [];
  for (const step of selected) {
    const log = stepLogger(step.id, { quiet: args.quiet, ...(o.sink ? { sink: o.sink } : {}) });
    const res = await runStep(step, { args, log, force: forced });
    (res.skipped ? skipped : ran).push(step.id);
  }
  return { ran, skipped };
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    ({ ran, skipped }) => console.log(`pipeline terminé : étapes lancées ${ran.join(', ') || 'aucune'} ; à jour ${skipped.join(', ') || 'aucune'}`),
    (e) => {
      console.error(`pipeline : échec : ${/** @type {Error} */ (e).message}`);
      process.exitCode = 1;
    },
  );
}

module.exports = { main, discoverSteps };
