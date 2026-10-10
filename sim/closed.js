'use strict';
/**
 * Closed mode (SPEC §22.1): a run seeded with the prefix of a real conversation, then the bots live on their own. The
 * persona humans of the prefix are replayed as their personas (teacher forced: real lines, the bots' own past), the
 * non-persona humans go on verbatim at their real times (open loop, `--humans nonpersona`) or are gone
 * (`--humans none`: a bot room, the loop / repetition / drift stress test). Our bots' sends come back through the sim
 * transport, so chains, caps, bot share and staleness all play out. `--runs N` repeats with other seeds and
 * conversations (the go-live gate asks for 50 runs without a cap violation).
 *
 * Composition: `--compose real` (the persona runtimes: bibles, stats, indexes; LLM stub, cache or live) or
 * `--compose placeholder` (no text pipeline: dynamics only, before the bibles exist).
 */
const path = require('node:path');
const fs = require('node:fs');
const { PersonaRuntime } = require('../src/persona/persona');
const { compose: realCompose } = require('../src/persona/composer');
const { samplePlan } = require('../src/persona/planner');
/** The injected file loader of src/main.js (A7.2), required only when personas load their full runtime. @param {string} dataDir */
const createDataLoader = (dataDir) => require('../src/main').createDataLoader(dataDir);
const { createLogger } = require('../src/obs/log');
const { isSpeech } = require('../src/core/scene');
const { makeRng } = require('../src/core/rng');
const { createEngine, placeholderComposer, simSecrets } = require('./engine');
const { openSimCorpus, selectPersonas, simPersonaConfigs, makeRelabel, loadRunData, simGlobalConfig } = require('./corpus');
const { RunRecorder, runDir } = require('./record');

/** @typedef {import('../src/types').Turn} Turn */
/** @typedef {import('./run').SimArgs} SimArgs */

const BURST_GAP_MS = 60_000;

/**
 * @param {SimArgs} a
 * @param {{ out?: (line: string) => void, env?: NodeJS.ProcessEnv }} [o]
 */
async function runClosed(a, { out = () => {}, env = process.env } = {}) {
  const data = loadRunData(a.data);
  const corpus = openSimCorpus(a.data);
  const dir = runDir(a.data, 'closed', a.out);
  try {
    const personas = selectPersonas(data.peopleFile, a.personas);
    const personaIds = new Set(personas.map((p) => p.personaId));
    const personaCfgs = simPersonaConfigs(personas, a.index);
    const global = simGlobalConfig(a.config, { dryRun: false });
    const relabel = makeRelabel(personas);
    const log = createLogger({ level: a.logLevel, sink: (line) => process.stderr.write(`${line}\n`) });
    const real = a.compose === 'real';
    const loader = real ? createDataLoader(a.data) : null;

    /** @type {number[]} */
    let convIds;
    if (!a.seedFrom || a.seedFrom === 'random') {
      const pool = corpus.conversations(a.split, a.prefix + 10);
      if (!pool.length) throw new Error(`aucune conversation de ${a.prefix + 10} messages ou plus dans le split ${a.split}`);
      const rng = makeRng(a.seed).fork('closed-convs');
      convIds = Array.from({ length: a.runs }, () => pool[Math.floor(rng.u() * pool.length)].id);
    } else {
      const given = a.seedFrom.split(',').map((s) => Number(s.trim())).filter((x) => Number.isFinite(x));
      if (!given.length) throw new Error('--seed-from : identifiant de conversation attendu');
      convIds = Array.from({ length: a.runs }, (_, k) => given[k % given.length]);
    }

    /** @type {any[]} */
    const runs = [];
    for (let k = 0; k < convIds.length; k++) {
      const convId = convIds[k];
      const turns = corpus.conversation(convId).map(relabel);
      const speechIdx = turns.map((t, i) => (isSpeech(t) && (t.author.kind === 'human' || t.teacherForced) ? i : -1)).filter((i) => i >= 0);
      if (speechIdx.length < 2) throw new Error(`conversation ${convId} : trop courte`);
      const cut = speechIdx[Math.min(a.prefix, speechIdx.length) - 1];
      // the prefix's last burst is delivered live (it ticks); everything before it is history
      let lastStart = cut;
      while (lastStart > 0 && turns[lastStart - 1].author.id === turns[cut].author.id && turns[cut].ts - turns[lastStart - 1].ts <= BURST_GAP_MS * 3) lastStart--;
      const history = turns.slice(0, lastStart);
      const seedBurst = turns.slice(lastStart, cut + 1);
      const after = turns.slice(cut + 1).filter((t) => a.humans === 'nonpersona' && t.author.kind === 'human' && isSpeech(t));
      const channel = corpus.channels.get(turns[0].channelId);
      if (!channel) throw new Error(`conversation ${convId} : salon inconnu`);
      const startTs = seedBurst[0].ts;
      const endTs = turns[cut].ts + a.hours * 3_600_000;
      const engine = await createEngine({
        global, personaCfgs, peopleFile: data.peopleFile, start: startTs - 1, seed: `${a.seed}|${k}`, llm: a.llm,
        cachePath: path.join(a.data, global.paths.llmCache), secrets: a.llm === 'stub' ? null : simSecrets(global, a.data, env),
        compose: real ? /** @type {any} */ (realCompose) : placeholderComposer(), samplePlan: /** @type {any} */ (samplePlan),
        model: data.model, globalStats: data.globalStats, log, echo: true, guildId: corpus.guildId,
        setupPeople: (people) => corpus.rememberNames(people),
        personas: async (people) => {
          if (real && loader) {
            const opts = { log: log.child({ scope: 'persona' }), retrieval: global.retrieval, paths: { globalStats: global.paths.globalStats, denylist: global.paths.denylist } };
            return Promise.all(personaCfgs.map((cfg) => PersonaRuntime.load(cfg, loader, people, opts)));
          }
          return personaCfgs.map((cfg) => ({
            id: cfg.id, personId: cfg.personId, stats: data.stats(/** @type {string} */ (cfg.personId)), lexicon: data.lexicon(/** @type {string} */ (cfg.personId)), cfg,
          }));
        },
      });
      const { director, driver, store } = engine;
      const parent = channel.parentId ? corpus.channels.get(channel.parentId) : null;
      director.registerChannel({ id: channel.id, name: channel.name, parentId: channel.parentId, parentName: parent?.name ?? null, isThread: channel.isThread });
      const recorder = new RunRecorder(director, { channels: new Set([channel.id]) });
      await director.start();
      for (const t of history) recorder.addTurn(t);
      if (history.length) await director.bootstrap(channel.id, history);
      for (const t of [...seedBurst, ...after]) {
        if (t.ts > endTs) break;
        await driver.advanceTo(t.ts);
        await director.onEvent({ type: 'message', turn: t });
      }
      await driver.advanceTo(endTs);
      await director.stop();
      const sub = path.join(dir, `run-${String(k + 1).padStart(3, '0')}`);
      const run = recorder.write(sub, store, {
        mode: 'closed', convId, channel: channel.id, startTs: turns[cut].ts, endTs, hours: a.hours, humans: a.humans, prefix: a.prefix,
        personas: personas.map((p) => ({ id: p.personaId, personId: p.personId })), personaIds: [...personaIds], seed: `${a.seed}|${k}`,
        llm: a.llm, compose: a.compose, maxChain: global.turnTaking.botChain.maxChain,
        maxBotMsgsWithoutHuman: global.turnTaking.botChain.maxBotMsgsWithoutHuman, caps: global.turnTaking.caps,
        model: data.model ? 'ajusté' : 'a-priori (FALLBACK_MODEL)',
      });
      runs.push({ dir: path.basename(sub), convId, counts: run.counts });
      out(`closed ${k + 1}/${convIds.length} : ${run.counts.turns} tours, ${run.counts.ticks} ticks, ${run.counts.claims} claims`);
      await engine.close();
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'runs.json'), `${JSON.stringify({ version: 1, mode: 'closed', runs }, null, 2)}\n`);
    return { dir, runs };
  } finally {
    corpus.close();
  }
}

module.exports = { runClosed };
