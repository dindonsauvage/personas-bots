'use strict';
/**
 * sim/engine.js and the scenario DSL of sim/scenario.js: the virtual-time driver (live mode waits for LLM calls in
 * flight), the placeholder composer, the API key lookup (never printed), paths, values and assertions, the chain
 * property. Synthetic data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VirtualClock } = require('../../src/core/clock');
const { makeRng } = require('../../src/core/rng');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { SimDriver, placeholderComposer, simSecrets } = require('../../sim/engine');
const S = require('../../sim/scenario');

const T0 = Date.UTC(2026, 9, 5, 19, 0, 0);

test('driver: advanceTo fires the timers in order; until stops as soon as the condition holds', async () => {
  const clock = new VirtualClock(T0);
  const d = new SimDriver(clock);
  /** @type {number[]} */
  const fired = [];
  clock.setTimeout(() => fired.push(2), 2000);
  clock.setTimeout(() => fired.push(1), 1000);
  await d.advanceTo(T0 + 1500);
  assert.deepEqual(fired, [1]);
  assert.equal(clock.now(), T0 + 1500);
  clock.setTimeout(() => fired.push(3), 10_000);
  assert.equal(await d.until(() => fired.length === 2, 60_000), true);
  assert.equal(clock.now(), T0 + 2000, 'stopped at the timer that made it true');
  assert.equal(await d.until(() => fired.length === 9, 5000), false);
  assert.equal(clock.now(), T0 + 7000);
});

test('driver (live): virtual time waits for the LLM calls in flight', async () => {
  const clock = new VirtualClock(T0);
  let inflight = 1;
  const d = new SimDriver(clock, { live: true, inflight: () => inflight, pollMs: 5 });
  let done = false;
  clock.setTimeout(() => {
    done = true;
  }, 1000);
  setTimeout(() => {
    inflight = 0;
  }, 30);
  const before = Date.now();
  await d.advanceTo(T0 + 2000);
  assert.ok(Date.now() - before >= 20, 'it waited (real time) for the call to finish');
  assert.equal(done, true);
});

test('placeholder composer: plan.parts parts of about estChars/parts characters, optional [rien]', async () => {
  const compose = placeholderComposer();
  const claim = /** @type {any} */ ({ id: 'c1', plan: { parts: 3, estChars: 30 } });
  const r = /** @type {any} */ (await compose(claim, /** @type {any} */ ({ rng: makeRng('x') })));
  assert.equal(r.kind, 'speak');
  assert.deepEqual(r.parts.map((/** @type {any} */ p) => p.text.length), [10, 10, 10]);
  const quiet = placeholderComposer({ silenceRate: 1 });
  assert.deepEqual(await quiet(claim, /** @type {any} */ ({ rng: makeRng('x') })), { kind: 'silence', reason: 'rien' });
});

test('API key: environment first, else the v1 config of the data dir; never in the printed object', () => {
  const global = GlobalConfigSchema.parse({ version: 2 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-wp11-key-'));
  try {
    assert.equal(simSecrets(global, dir, {}).llmKey('mistral'), null);
    assert.equal(simSecrets(global, dir, { MISTRAL_API_KEY: 'cle-env-factice' }).llmKey('mistral'), 'cle-env-factice');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ mistralApiKey: 'cle-v1-factice' }));
    const s = simSecrets(global, dir, {});
    assert.equal(s.llmKey('mistral'), 'cle-v1-factice');
    assert.ok(!JSON.stringify(s).includes('factice'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scenario DSL: durations, paths, references, operators, count/where, if/then', () => {
  assert.equal(S.duration('4s'), 4000);
  assert.equal(S.duration('2m'), 120_000);
  assert.equal(S.duration('1h'), 3_600_000);
  assert.equal(S.duration(250), 250);
  assert.throws(() => S.duration('bientôt'), /durée invalide/);
  const facts = { sent: [{ personaId: 'a', ts: 5 }, { personaId: 'b', ts: 9 }], t: { m: 3 }, x: { 'persona:a': 2 }, cfg: { k: 4 } };
  assert.equal(S.getPath(facts, 'sent[1].personaId'), 'b');
  assert.equal(S.getPath(facts, 'sent[-1].ts'), 9);
  assert.equal(S.getPath(facts, 'sent.length'), 2);
  assert.equal(S.getPath(facts, 'x.persona:a'), 2);
  assert.equal(S.getPath(facts, 'nope.deeper'), undefined);
  const msgs = new Map([['m', /** @type {any} */ ({ id: '123' })]]);
  assert.equal(S.resolveValue('@m', facts, msgs), '123');
  assert.equal(S.resolveValue({ add: ['$t.m', 2] }, facts, msgs), 5);
  assert.equal(S.resolveValue({ mul: [0.5, '$cfg.k'] }, facts, msgs), 2);
  /** @param {any} a */
  const ok = (a) => S.evaluate(a, facts, msgs).every((r) => r.ok);
  assert.equal(ok({ path: 'sent.length', eq: 2 }), true);
  assert.equal(ok({ path: 'sent[0].ts', lte: '$t.m' }), false);
  assert.equal(ok({ path: 'sent[0].personaId', in: ['a', 'z'] }), true);
  assert.equal(ok({ path: 'sent[0].personaId', match: '^A$' }), true, 'case-insensitive');
  assert.equal(ok({ path: 'nope', absent: true }), true);
  assert.equal(ok({ count: { of: 'sent', where: { ts: { gt: 6 } } }, eq: 1 }), true);
  assert.equal(ok({ count: { of: 'sent', where: { personaId: 'a' } }, eq: 1 }), true);
  assert.equal(ok({ if: { path: 'sent.length', eq: 3 }, then: [{ path: 'sent.length', eq: 99 }] }), true, 'not applicable');
  assert.equal(ok({ if: { path: 'sent.length', eq: 2 }, then: [{ path: 'sent.length', eq: 99 }] }), false);
  const [fail] = S.evaluate({ path: 'sent.length', eq: 3, note: 'n' }, facts, msgs);
  assert.deepEqual(fail, { ok: false, what: 'sent.length', actual: 2, expected: 3, op: 'eq', note: 'n' });
});

test('chain property: no chain beyond maxChain, no claim once maxBotMsgsWithoutHuman bot messages followed a human', () => {
  const eager = S.chainProperty({ ticks: 2000, seed: 'test-eager', rho: 1, gamma: 1 });
  assert.equal(eager.ticks, 2000);
  assert.ok(eager.longestChain <= eager.maxChain);
  assert.ok(eager.capHits > 0);
  assert.equal(eager.plannedAtMaxBotMsgs, 0);
  const defaults = S.chainProperty({ ticks: 2000, seed: 'test-defaults' });
  assert.ok(defaults.longestChain <= defaults.maxChain);
});

test('a failing scenario reports what failed, with the step', async () => {
  const r = await S.runScenario({
    id: 'x', seed: 'x', steps: [{ say: 'alex', text: 'bon', as: 'm1' }, { advance: '1m' }, { check: [{ path: 'sent.length', eq: 5 }] }],
    assert: [{ path: 'tick.m1.burst', eq: ['@m1'] }, { path: 'ticks.length', eq: 7 }],
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.failures.map((f) => f.what), ['étape 3 : sent.length', 'ticks.length']);
  assert.equal(r.checks, 2);
  assert.match(S.formatResult({ ...r, file: 'x.json' }), /ticks\.length eq 7 \(obtenu 1\)/);
  const unknown = await S.runScenario({ id: 'y', steps: [{ fly: true }] });
  assert.match(unknown.failures[0].what, /étape inconnue/);
});
