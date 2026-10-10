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
 *
 * `--swap` ("no twin present", A11.7): every conversation runs once per persona, with ONLY that persona's human
 * replaced by its bot; every other human, the other personas' humans included, goes on verbatim. The bot then speaks
 * where its twin really did, among the real others: its volume against its twin's is the turn-taking volume without
 * the bot↔bot chain caps that bound the all-bots runs (the persona humans' dialogues there can only be bot chains).
 * A persona only runs in the conversations its twin took part in (a twin who was never there cannot be absent).
 * `--initiative` (WP17): §16 on; the other channels' humans of the run window are replayed as presence ("a human
 * posted on the server ≤ 120 min").
 * The global config: `--config`, else `<data>/config.json` (live caps and personaScales), else the defaults.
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
const { openSimCorpus, selectPersonas, simPersonaConfigs, makeRelabel, loadRunData, simGlobalConfig, simConfigFile } = require('./corpus');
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
    const selected = selectPersonas(data.peopleFile, a.personas);
    const configFile = simConfigFile(a);
    const global = simGlobalConfig(configFile, { dryRun: false, initiative: a.initiative });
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

    // one job per conversation, or (--swap) one per conversation and persona: only that persona's human is replaced,
    // in the conversations he took part in (a twin who was never there cannot be absent from it, and his real
    // reference would be 0 by construction)
    /** @type {Map<number, Turn[]>} the conversations' turns, read once (the corpus has no conv_id index) */
    const convCache = new Map();
    /** @param {number} convId */
    const conversation = (convId) => {
      let c = convCache.get(convId);
      if (!c) convCache.set(convId, (c = corpus.conversation(convId)));
      return c;
    };
    let notThere = 0;
    const jobs = convIds.flatMap((convId, k) => {
      if (!a.swap) return [{ convId, k, personas: selected, tag: '' }];
      const speakers = new Set(conversation(convId).filter((t) => t.author.kind === 'human' && !t.isCommand).map((t) => t.author.personId));
      return selected.filter((p) => {
        const there = speakers.has(p.personId);
        if (!there) notThere++;
        return there;
      }).map((p) => ({ convId, k, personas: [p], tag: `-${p.personaId}` }));
    });
    /** @type {any[]} */
    const runs = [];
    for (let j = 0; j < jobs.length; j++) {
      const { convId, k, personas, tag } = jobs[j];
      const personaIds = new Set(personas.map((p) => p.personaId));
      const personaCfgs = simPersonaConfigs(personas, a.index, global);
      const relabel = makeRelabel(personas);
      const turns = (a.swap ? conversation(convId) : corpus.conversation(convId)).map(relabel);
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
      /** @type {{ ts: number, run?: Turn, act?: Turn }[]} */
      const events = [...seedBurst, ...after].filter((t) => t.ts <= endTs).map((t) => ({ ts: t.ts, run: t }));
      if (a.initiative) {
        // §16 "a human posted on the server ≤ 120 min": the other channels' humans → presence (ids and times only). A
        // replaced persona's human stays a human there (his bot's account is his own id in the sim: as a persona post
        // it would count as the bot's).
        for (const raw of corpus.between(startTs, endTs)) {
          if (raw.channelId !== channel.id && raw.author.kind === 'human' && !raw.deleted) events.push({ ts: raw.ts, act: raw });
        }
        events.sort((x, y) => x.ts - y.ts);
      }
      for (const e of events) {
        await driver.advanceTo(e.ts);
        if (e.run) await director.onEvent({ type: 'message', turn: e.run });
        else if (e.act) director.presence.onPost({ id: e.act.author.id, kind: 'human', personId: e.act.author.personId, personaId: null }, e.act.channelId, e.act.ts);
      }
      await driver.advanceTo(endTs);
      await director.stop();
      const sub = path.join(dir, `run-${String(k + 1).padStart(3, '0')}${tag}`);
      const run = recorder.write(sub, store, {
        mode: 'closed', convId, channel: channel.id, startTs: turns[cut].ts, endTs, hours: a.hours, humans: a.humans, prefix: a.prefix,
        personas: personas.map((p) => ({ id: p.personaId, personId: p.personId })), personaIds: [...personaIds], seed: `${a.seed}|${k}`,
        llm: a.llm, compose: a.compose, maxChain: global.turnTaking.botChain.maxChain,
        maxBotMsgsWithoutHuman: global.turnTaking.botChain.maxBotMsgsWithoutHuman, caps: global.turnTaking.caps,
        model: data.model ? 'ajusté' : 'a-priori (FALLBACK_MODEL)', swap: a.swap, initiative: a.initiative,
        config: configFile ? path.basename(configFile) : null,
        scales: Object.fromEntries(personaCfgs.map((c) => [c.id, { speak: c.scales.speak, initiative: c.scales.initiative, reactions: c.scales.reactions }])),
      });
      runs.push({ dir: path.basename(sub), convId, counts: run.counts });
      out(`closed ${j + 1}/${jobs.length} : ${run.counts.turns} tours, ${run.counts.ticks} ticks, ${run.counts.claims} claims`);
      await engine.close();
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'runs.json'), `${JSON.stringify({ version: 1, mode: 'closed', swap: a.swap, ...(a.swap ? { notThere } : {}), runs }, null, 2)}\n`);
    return { dir, runs };
  } finally {
    corpus.close();
  }
}

module.exports = { runClosed };
