#!/usr/bin/env node
'use strict';
/**
 * Content-evaluation smoke (SPEC §22.2 `npm run eval:smoke`, AMENDMENTS A9.7): teacher-forced generation of the first
 * N test cases of every persona (step 12 orders them so that this prefix is a stratified sample), then style,
 * attribution (the model is trained first when absent: free, local), the A5 judge export for the Claude judges, and
 * the report (without judge verdicts until they are imported).
 *
 *   npm run eval:smoke -- [--name smoke-<date>] [--per-persona 30] [--llm cache|live|stub] [--personas all|a,b]
 *                         [--config <file>] [--set a.b=value]... [--seed 42] [--data <dir>] [--concurrency 3] [--retrain]
 *                         [--log-level warn]
 *
 * Default `--llm cache` (record/replay, read-only: no key, no network, CI-safe; a cache miss is a failed case).
 * The first real run is `--llm live` (Mistral, whatever the reply route answers: A9.7). Then:
 *   judges → node eval/judge.js --run <name> --import-verdicts <verdicts.jsonl> → node eval/report.js --run <name>
 */
const fs = require('node:fs');
const path = require('node:path');
const { generate } = require('./generate');
const { styleMetrics, personaRefs } = require('./style');
const { trainModel, loadModel, scoreRun, modelDir } = require('./attribution');
const { exportPairs, writeSummary } = require('./judge');
const { buildReport, renderHtml } = require('./report');
const { DEFAULT_DATA_DIR, runDirOf, readRun, writeJsonFile, parseCli, runCli, personaOrder } = require('./common');

/**
 * @param {readonly string[]} argv
 * @param {{ out?: (l: string) => void, stub?: any, env?: NodeJS.ProcessEnv }} [o]
 */
async function smoke(argv, o = {}) {
  const out = o.out ?? ((/** @type {string} */ l) => process.stdout.write(`${l}\n`));
  const a = parseCli(argv, {
    '--name': ['name', 'string'], '--per-persona': ['perPersona', 'int'], '--llm': ['llm', 'string'], '--personas': ['personas', 'string'],
    '--config': ['config', 'path'], '--seed': ['seed', 'string'], '--data': ['data', 'path'], '--concurrency': ['concurrency', 'int'],
    '--retrain': ['retrain', 'flag'], '--log-level': ['logLevel', 'string'], '--set': ['set', 'list'],
  }, {
    name: `smoke-${new Date().toISOString().slice(0, 10)}`, perPersona: 30, llm: 'cache', personas: 'all', config: /** @type {string|null} */ (null),
    seed: '42', data: DEFAULT_DATA_DIR, concurrency: 3, retrain: false, logLevel: 'warn', set: /** @type {string[]} */ ([]),
  });
  if (!['live', 'cache', 'stub'].includes(a.llm)) throw new Error(`--llm : live, cache ou stub (${a.llm})`);
  if (!['error', 'warn', 'info', 'debug'].includes(a.logLevel)) throw new Error(`--log-level : ${a.logLevel}`);
  const gen = await generate({
    name: a.name, data: a.data, split: 'test', perPersona: a.perPersona, personas: a.personas, llm: /** @type {any} */ (a.llm),
    config: a.config, seed: a.seed, oraclePlan: false, concurrency: Math.max(1, a.concurrency), fresh: false, logLevel: /** @type {any} */ (a.logLevel),
    set: a.set,
  }, { out, stub: o.stub, env: o.env });
  const dir = runDirOf(a.data, a.name);
  const { run, triples } = readRun(dir);
  const order = personaOrder(run, triples);
  const errors = triples.filter((t) => t.generated.kind === 'error' || (t.generated.kind === 'silence' && /^llm:/.test(String(t.generated.reason)))).length;
  if (errors > triples.length / 2) out(`attention : ${errors}/${triples.length} cas sans réponse du LLM (cache vide ? relancez avec --llm live)`);

  const style = styleMetrics(triples, { refs: (p, personId) => personaRefs(a.data, p, personId), order });
  writeJsonFile(path.join(dir, 'style.json'), style);
  out(`style : ${style.pooled.spoken} réponses, JSD moyenne ${style.pooled.meanDivergence ?? '-'}, tics ${style.pooled.ticRatio ?? '-'}, copies ${style.pooled.copies}`);

  if (a.retrain || !fs.existsSync(path.join(modelDir(a.data), 'model.json'))) trainModel({ data: a.data, perClass: 20000, epochs: 6, seed: a.seed, out });
  const { model, meta } = loadModel(modelDir(a.data));
  const attr = scoreRun(triples, model, meta, order);
  writeJsonFile(path.join(dir, 'attribution.json'), attr);
  out(`attribution : généré ${attr.pooled.genAcc ?? '-'}, réel ${attr.pooled.realAcc ?? '-'}, plafond ${attr.pooled.ceiling ?? '-'}`);

  const ex = exportPairs(dir, a.data, { seed: a.seed, out });
  if (fs.existsSync(path.join(dir, 'judge', 'verdicts.jsonl'))) writeSummary(dir, run, triples);
  const report = buildReport(dir, { dataDir: a.data, seed: a.seed });
  writeJsonFile(path.join(dir, 'report.json'), report);
  fs.writeFileSync(path.join(dir, 'report.html'), renderHtml(report));
  out(`smoke terminé : ${dir} (rapport sans verdicts tant qu'ils ne sont pas importés : node eval/judge.js --run ${a.name} --import-verdicts <fichier>)`);
  return { dir, run: gen.run, style, attribution: attr, export: ex, report };
}

/** @param {readonly string[]} argv */
async function main(argv) {
  await smoke(argv);
  return 0;
}

module.exports = { smoke, main };

runCli(module, main);
