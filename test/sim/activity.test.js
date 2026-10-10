'use strict';
/**
 * A11.7 in the simulator (synthetic corpus of ./helpers.js: Camille, Alex, Sam, Léa): the run's global config comes
 * from <data>/config.json (v1 with v2 sections, or v2) unless --config, its personaScales reach the personas; closed
 * --swap ("no twin present") runs each conversation once per persona that took part in it; --initiative is accepted;
 * eval/turns.js reports the per-persona shares and volumes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('../../sim/run');
const { runClosed } = require('../../sim/closed');
const { simGlobalConfig, simConfigFile, simPersonaConfigs } = require('../../sim/corpus');
const { runMetrics, formatRunMetrics, aggregateClosed, closedMetrics } = require('../../eval/turns');
const { makeDataDir } = require('./helpers');

/** @param {string} f */
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('sim config: <data>/config.json by default (a v1 file with v2 sections works), --config - = the defaults', () => {
  const data = makeDataDir();
  assert.equal(simConfigFile({ config: null, data }), null, 'no config.json: defaults');
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    timeZone: 'Europe/Paris', botChainMax: 3, personaScales: { exemple: { speak: 0, initiative: 2 } }, turnTaking: { caps: { personaPerHour: 20 } },
  }));
  const file = simConfigFile({ config: null, data });
  assert.equal(file, path.join(data, 'config.json'));
  assert.equal(simConfigFile({ config: '-', data }), null);
  const g = simGlobalConfig(file, { dryRun: false });
  assert.equal(g.turnTaking.caps.personaPerHour, 20);
  assert.equal(g.initiative.enabled, false, 'closed runs: no initiative unless asked');
  assert.equal(simGlobalConfig(file, { dryRun: false, initiative: true }).initiative.enabled, true);
  assert.deepEqual(g.ignoreChannels, []);
  const cfgs = simPersonaConfigs([{ personaId: 'exemple', personId: 'camille', userIds: ['1'] }, { personaId: 'autre', personId: 'alex', userIds: ['2'] }], 'eval', g);
  assert.equal(cfgs[0].scales.speak, 0);
  assert.equal(cfgs[0].scales.initiative, 2);
  assert.equal(cfgs[1].scales.speak, 1);
  assert.equal(parseArgs(['--mode', 'closed', '--config', '-']).config, '-');
  assert.throws(() => parseArgs(['--mode', 'shadow', '--channels', 'x', '--swap']), /closed uniquement/);
});

test('closed --swap: one run per conversation and persona that took part in it; scales and config recorded', async () => {
  const data = makeDataDir();
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ version: 2, personaScales: { autre: { speak: 2 } } }));
  const out = path.join(data, 'sim', 'runs', 'swap-test');
  const a = parseArgs(['--mode', 'closed', '--data', data, '--seed-from', '1', '--prefix', '6', '--hours', '1', '--compose', 'placeholder',
    '--runs', '1', '--seed', 't', '--out', out, '--log-level', 'error', '--swap', '--initiative']);
  const r = await runClosed(a);
  const runs = readJson(path.join(out, 'runs.json'));
  assert.equal(runs.swap, true);
  // conversation 1: Camille, Alex and Sam (personas exemple, autre, tiers) all took part
  assert.deepEqual(r.runs.map((x) => x.dir).sort(), ['run-001-autre', 'run-001-exemple', 'run-001-tiers']);
  for (const x of r.runs) {
    const run = readJson(path.join(out, x.dir, 'run.json'));
    assert.equal(run.personas.length, 1, 'one bot per swap run');
    assert.equal(run.swap, true);
    assert.equal(run.initiative, true);
    assert.equal(run.config, 'config.json');
    if (run.personas[0].id === 'autre') assert.equal(run.scales.autre.speak, 2);
  }
  const m = runMetrics(out);
  assert.equal(m.closed.swap, true);
  assert.equal(m.closed.personaShare.min, null, 'no share gate on swap runs');
  assert.equal(m.closed.gates.personaShare, null);
});

test('eval/turns closed: per-persona shares and the ≥ 4 % gate; volume per persona and with / without other humans', () => {
  const run = { startTs: 0, endTs: 10_000, personaIds: ['exemple', 'autre', 'tiers'], hours: 1, maxChain: 4, maxBotMsgsWithoutHuman: 6 };
  /** @param {string} a @param {number} ts @param {string} id */
  const t = (a, ts, id) => ({ id, ch: 'c', ts, a, sp: 1, rt: null });
  const turns = [t('u', 1, 'h1'), t('p:exemple', 2, 'b1'), t('u', 3, 'h2'), t('p:exemple', 4, 'b2'), t('u', 5, 'h3'), t('p:autre', 6, 'b3')];
  const withHumans = closedMetrics(run, turns, [], [], { realPersonaMsgs: 4, byPersona: { exemple: 3, autre: 1 }, otherHumanMsgs: 3 });
  const without = closedMetrics(run, [t('p:exemple', 2, 'b9')], [], [], { realPersonaMsgs: 10, byPersona: { tiers: 10 }, otherHumanMsgs: 0 });
  assert.deepEqual(withHumans.byPersona, { exemple: 2, autre: 1, tiers: 0 });
  assert.deepEqual(/** @type {any} */ (withHumans.volume).byPersona.exemple, { bot: 2, real: 3 });
  const agg = aggregateClosed([withHumans, without]);
  assert.equal(agg.personaShare.byPersona.exemple.share, 0.75);
  assert.equal(agg.personaShare.byPersona.tiers.share, 0);
  assert.equal(agg.personaShare.min, 0);
  assert.equal(agg.gates.personaShare, false);
  assert.deepEqual(/** @type {any} */ (agg.volume).withOtherHumans, { runs: 1, bot: 3, real: 4, ratio: 0.75 });
  assert.deepEqual(/** @type {any} */ (agg.volume).withoutOtherHumans, { runs: 1, bot: 1, real: 10, ratio: 0.1 });
  assert.deepEqual(/** @type {any} */ (agg.volume).byPersona.tiers, { bot: 0, real: 10, ratio: 0 });
  const text = formatRunMetrics({ mode: 'closed', closed: agg });
  assert.match(text, /part de chaque persona/);
  assert.match(text, /avec d'autres humains/);
  const even = aggregateClosed([closedMetrics(run, [t('p:exemple', 1, 'a'), t('p:autre', 2, 'b'), t('p:tiers', 3, 'c')], [], [], null)]);
  assert.equal(even.gates.personaShare, true);
});

test('eval/turns closed: a sent opener starts a new episode (the Director resets its chain counters there); openers and reactions counted', () => {
  const run = { startTs: 0, endTs: 100_000, personaIds: ['exemple', 'autre'], hours: 48, maxChain: 4, maxBotMsgsWithoutHuman: 3 };
  /** @param {string} a @param {number} ts @param {string} id */
  const t = (a, ts, id) => ({ id, ch: 'c', ts, a, sp: 1, rt: null });
  // no human after the prefix: 3 bot messages, then an opener and 2 replies to it
  const turns = [t('p:exemple', 1, 'b1'), t('p:autre', 2, 'b2'), t('p:exemple', 3, 'b3'), t('p:autre', 50_000, 'o1'), t('p:exemple', 50_010, 'b4'), t('p:autre', 50_020, 'b5')];
  /** @type {any[]} */
  const claims = [{ id: 'c9', p: 'autre', ch: 'c', kind: 'initiative', cond: 'cold', L: 0, createdAt: 49_000, sendAt: 50_000, state: 'sent', reason: null, parts: 1, trace: 't9', anchor: null, sent: [50_000], ids: ['o1'] }];
  const m = closedMetrics(run, turns, [], claims, null, [{ p: 'exemple' }, { p: 'exemple' }]);
  assert.equal(m.violations.botMsgsSent, 0, '3 + 3: two episodes within the cap');
  assert.equal(closedMetrics(run, turns, [], [], null).violations.botMsgsSent, 1, 'without the opener claim: one episode of 6');
  const agg = aggregateClosed([m]);
  assert.deepEqual(agg.openers, { total: 1, byPersona: { autre: 1 }, perDay: 0.5 });
  assert.deepEqual(agg.reactions, { runs: 1, byPersona: { exemple: 2 } });
  assert.match(formatRunMetrics({ mode: 'closed', closed: agg }), /initiatives envoyées : 1/);
});
