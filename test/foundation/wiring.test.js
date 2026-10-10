'use strict';
/**
 * G2 wire-up (src/main.js): the full graph config → store → People → LlmClient → PersonaRuntimes → Memory → Director →
 * Transport, for the `discord` (gateway, never connected here) and `sim` transports, and `node . --dry-boot`.
 * Synthetic fixture data only (test/fixtures/data); no Discord, no network, no environment variable.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main, createApp, dryBoot, createRecordingTransport, DRY_BOOT_DIR } = require('../../src/main');
const { openMemoryStore } = require('../../src/store/db');
const { loadConfig } = require('../../src/config/load');
const { createLogger } = require('../../src/obs/log');
const { VirtualClock } = require('../../src/core/clock');
const { makeRng } = require('../../src/core/rng');
const { createStubProvider } = require('../../src/llm/providers/stub');
const { compose } = require('../../src/persona/composer');
const { samplePlan } = require('../../src/persona/planner');
const { MODE_OVERRIDE_KEY } = require('../../src/discord/admin');

const V2_DIR = path.join(__dirname, '..', 'fixtures', 'data');
const T0 = Date.UTC(2026, 9, 9, 18, 30);

/** @param {string} dir @returns {string[]} every file under dir, relative, sorted */
function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} rel */
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) walk(r);
      else out.push(r);
    }
  };
  walk('');
  return out.sort();
}

function captureLog() {
  /** @type {{ line: string, level: string }[]} */
  const lines = [];
  return { lines, logSink: (/** @type {string} */ line, /** @type {string} */ level) => void lines.push({ line, level }) };
}

/**
 * The fixture graph with an in-memory store and stub LLM providers; the gateway's client factory refuses to connect.
 * @param {'discord'|'sim'} transport
 */
function fixtureApp(transport) {
  const clock = new VirtualClock(T0);
  const config = loadConfig(null, V2_DIR, { env: {} });
  const { lines, logSink } = captureLog();
  const log = createLogger({ level: 'debug', sink: logSink, now: () => clock.now() });
  const providers = { mistral: createStubProvider({ name: 'mistral', clock }) };
  const app = createApp({
    config, dataDir: V2_DIR, log, clock, rng: makeRng('wiring'), transport,
    inject: {
      store: openMemoryStore(), llmProviders: providers, llmCache: null,
      createClient: () => {
        throw new Error('aucune connexion Discord en test');
      },
    },
  });
  return { app, clock, config, lines };
}

test('discord graph: gateway as transport, composer/planner/memory/mode overrides wired, nothing connected', async (t) => {
  const { app, lines } = fixtureApp('discord');
  t.after(() => app.stop());
  const director = await app.director();
  const gw = app.transport();
  assert.equal(director.transport, gw);
  assert.equal(typeof gw.start, 'function', 'the Discord gateway');
  assert.equal(director.channelInfoFn, gw.channelInfo, 'channel names come from the Discord cache');
  assert.equal(director.composeFn, compose);
  assert.equal(director.samplePlan, samplePlan);
  assert.equal(director.memory, app.memory());
  assert.equal(app.memory().transcripts, director.transcripts, 'memory reads the Director’s TranscriptStore');
  assert.equal(director.globalStats, app.globalStats());
  assert.ok(director.globalStats, '_global.json of the fixture is loaded');
  assert.equal(director.model.fallback, true, 'no fitted model yet: fallback prior');
  assert.deepEqual([...director.personas.keys()], ['exemple']);
  assert.equal(app.denylist(), null);
  assert.equal(gw.status().clients, 0, 'no client before start()');

  // `pb mode` overrides written by the admin are read live
  const until = T0 + 3_600_000;
  app.store().kv.set(MODE_OVERRIDE_KEY, [{ mode: 'realistic', personaId: 'exemple', channel: null, until }]);
  assert.deepEqual(director.modeOverrides(), [{ mode: 'realistic', personaId: 'exemple', channel: null, until }]);

  // §13.2: a budget level change goes to the control channel through the gateway
  /** @type {unknown[]} */
  const announced = [];
  gw.announceBudget = async (/** @type {unknown} */ ev) => {
    announced.push(ev);
    return true;
  };
  const ev = { level: /** @type {const} */ (1), prev: /** @type {const} */ (0), usdToday: 1.3, dailyUsd: 1.5, day: '2026-10-09' };
  app.llm()._announceLevel(ev);
  assert.deepEqual(announced, [ev]);
  assert.ok(lines.every((l) => !/aucune connexion/.test(l.line)));
});

test('sim graph: the placeholder transport records sends (until WP11), no echo', async (t) => {
  const { app } = fixtureApp('sim');
  t.after(() => app.stop());
  const director = await app.director();
  const sim = app.transport();
  assert.equal(director.transport, sim);
  assert.ok(Array.isArray(sim.sent));
  assert.equal(director.channelInfoFn, null, 'no channel names from a sim transport');
});

test('createRecordingTransport: sends get increasing snowflake ids; reads are empty', async () => {
  const clock = new VirtualClock(T0);
  const sim = createRecordingTransport({ clock, log: createLogger({ sink: () => {} }) });
  const a = await sim.send('exemple', '1', { content: 'salut', mentionUserIds: [], replyPing: false, nonce: 'c1.0' });
  await clock.advanceBy(1000);
  const b = await sim.send('exemple', '1', { content: 'ça va', replyTo: a.id, mentionUserIds: [], replyPing: false, nonce: 'c1.1' });
  assert.ok(BigInt(b.id) > BigInt(a.id));
  assert.deepEqual(sim.sent.map((s) => [s.nonce, s.replyTo, s.ts]), [['c1.0', null, T0], ['c1.1', a.id, T0 + 1000]]);
  assert.equal(await sim.fetchMessage('1', a.id), null);
  assert.deepEqual(await sim.fetchHistory('1', { limit: 10 }), []);
  assert.equal(sim.guildEmojis().size, 0);
});

test('a persona whose files do not load is left out and logged; none loading stops the start', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-wiring-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(V2_DIR, dir, { recursive: true });
  fs.rmSync(path.join(dir, 'bibles'), { recursive: true });
  const clock = new VirtualClock(T0);
  const { lines, logSink } = captureLog();
  const app = createApp({
    config: loadConfig(null, dir, { env: {} }), dataDir: dir, log: createLogger({ sink: logSink }), clock, rng: makeRng(1), transport: 'sim',
    inject: { store: openMemoryStore(), llmCache: null },
  });
  await assert.rejects(app.start(), /aucune persona activée n’a pu être chargée/);
  assert.ok(lines.some((l) => l.level === 'error' && /persona non chargée .*persona=exemple .*ENOENT/.test(l.line)));
  assert.ok(lines.every((l) => !/arrêt incomplet/.test(l.line)), 'what failed to build is not stopped again');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['config.json', 'identity', 'personas', 'stats'], 'nothing written in the data dir');
});

test('--dry-boot: full graph on the fixtures, one tick, the claim runs to its end through the sim transport', async () => {
  const before = listFiles(DRY_BOOT_DIR);
  const { lines, logSink } = captureLog();
  const summary = await dryBoot({ logSink });
  assert.deepEqual(summary.personas, ['exemple']);
  assert.ok(summary.claims.length >= 1, 'the bot was pinged: the tick plans a claim');
  assert.equal(summary.tick.claims, summary.claims.length);
  for (const c of summary.claims) assert.ok(['sent', 'cancelled', 'failed'].includes(c.state), c.state);
  assert.ok((summary.llmCalls.moderate ?? 0) >= 1, 'incoming moderation went through the stub LLM');
  assert.ok((summary.llmCalls.chat ?? 0) >= 1, 'the claim was composed by the stub LLM');
  assert.ok(summary.sent >= summary.claims.filter((c) => c.state === 'sent').length);
  assert.deepEqual(listFiles(DRY_BOOT_DIR), before, 'nothing written next to the fixtures (in-memory store, no cache)');
  assert.ok(lines.every((l) => !/tu joues ce soir/.test(l.line)), 'no message text in the logs');
  assert.ok(lines.every((l) => l.level !== 'error'), lines.filter((l) => l.level === 'error').map((l) => l.line).join('\n'));
  assert.match(lines.at(-1)?.line ?? '', /dry-boot terminé personas=1 claims=\d+ /);
});

test('--dry-boot --dry-run: the claim is composed, nothing reaches the transport', async () => {
  const summary = await dryBoot({ logSink: () => {}, dryRun: true });
  assert.ok((summary.llmCalls.chat ?? 0) >= 1);
  assert.equal(summary.sent, 0);
});

test('main --dry-boot ignores the environment (tokens, PB_DRY_RUN) and resolves (exit 0)', async () => {
  const { lines, logSink } = captureLog();
  await main(['--dry-boot'], { env: { DISCORD_TOKEN_EXEMPLE: 'faux', PB_DRY_RUN: '1' }, logSink });
  assert.match(lines.at(-1)?.line ?? '', /dry-boot terminé/);
  assert.ok(lines.some((l) => /persona activée sans token Discord/.test(l.line)), 'the token in env was not read');
});

test('A8.11: main --dry-boot with PB_DATA_DIR runs on that dir: personas with a confirmed identity loaded for the trial, a missing bible replaced in memory', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-dryboot-real-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(V2_DIR, dir, { recursive: true });
  // as on the real data dir before WP16/H3: the persona is disabled and its bible is not written yet
  fs.rmSync(path.join(dir, 'bibles'), { recursive: true });
  const personaFile = path.join(dir, 'personas', 'exemple.json');
  fs.writeFileSync(personaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(personaFile, 'utf8')), enabled: false }));
  const before = listFiles(dir);
  const { lines, logSink } = captureLog();
  await main(['--dry-boot'], { env: { PB_DATA_DIR: dir, DISCORD_TOKEN_EXEMPLE: 'faux', MISTRAL_API_KEY: 'faux' }, logSink });
  assert.ok(lines.some((l) => l.level === 'warn' && /dry-boot sur des données réelles .*forTrial=1/.test(l.line)));
  assert.ok(lines.some((l) => l.level === 'warn' && /bible absente .*persona=exemple/.test(l.line)));
  assert.match(lines.at(-1)?.line ?? '', /dry-boot terminé personas=1 claims=\d+ .*notLoaded=0/);
  assert.ok(lines.every((l) => !/faux/.test(l.line)), 'no secret from the environment');
  assert.ok(lines.every((l) => l.level !== 'error'), lines.filter((l) => l.level === 'error').map((l) => l.line).join('\n'));
  assert.deepEqual(listFiles(dir), before, 'nothing written in the data dir');

  await assert.rejects(main(['--dry-boot'], { env: { PB_DATA_DIR: path.join(dir, 'nulle-part') }, logSink }), /config\.json introuvable dans PB_DATA_DIR/);
});
