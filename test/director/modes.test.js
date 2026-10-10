'use strict';
/** Mode hook (SPEC §18): resolution order, load-time invariants, runtime clamps. */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveMode, resolveModeId, validateMode, createModeRegistry, assertModeConfig, hazardMult, timingMult,
} = require('../../src/modes');
const realistic = require('../../src/modes/realistic');
const { createLogger } = require('../../src/obs/log');

const entraide = { id: 'entraide', promptSection: () => 'Ici on s’entraide.', timingMult: 1.5 };
const bagarre = { id: 'bagarre', adjustHazard: () => 1.3 };

test('realistic is the identity mode', () => {
  assert.deepEqual(Object.keys(realistic), ['id']);
  assert.equal(realistic.id, 'realistic');
  assert.equal(Object.isFrozen(realistic), true);
});

test('resolution order (A8.1): the admin override, then byChannel regex, then persona.mode, then the default', () => {
  const registry = createModeRegistry([entraide, bagarre]);
  const cfg = { modes: { default: 'realistic', byChannel: { 'aide|help': 'entraide' } }, personas: [{ id: 'exemple', mode: 'bagarre' }, { id: 'autre', mode: null }] };
  assert.equal(resolveModeId('entraide-maths', 'exemple', cfg), 'entraide');
  assert.equal(resolveModeId('spam', 'exemple', cfg), 'bagarre');
  assert.equal(resolveModeId('spam', 'autre', cfg), 'realistic');
  const overrides = [
    { mode: 'bagarre', channel: 'spam', until: 1000 },
    { mode: 'entraide', personaId: 'autre', channel: 'spam', until: null },
  ];
  assert.equal(resolveModeId('spam', 'autre', cfg, overrides, { now: 500 }), 'entraide', 'the most specific override');
  assert.equal(resolveModeId('spam', 'tiers', cfg, overrides, { now: 500 }), 'bagarre');
  assert.equal(resolveModeId('spam', 'tiers', cfg, overrides, { now: 2000 }), 'realistic', 'expired');
  assert.equal(resolveModeId('aide', 'autre', cfg, overrides, { now: 500 }), 'entraide');
  assert.equal(resolveMode('spam', 'exemple', cfg, [], { registry }), registry.get('bagarre'));
  assert.equal(resolveModeId('aide', 'exemple', cfg, [{ mode: 'realistic', personaId: 'exemple' }], { now: 500 }), 'realistic');
  assert.equal(resolveModeId('spam', 'exemple', cfg, [{ mode: 'realistic', personaId: 'exemple' }], { now: 500 }), 'realistic');
  // with a registry, an override naming an unregistered mode is skipped (the next source applies)
  assert.equal(resolveModeId('spam', 'exemple', cfg, [{ mode: 'inconnu' }], { now: 500, registry }), 'bagarre');
  assert.equal(resolveMode('spam', 'exemple', cfg, [{ mode: 'inconnu' }], { now: 500, registry }).id, 'bagarre');
});

test('an unknown mode id falls back to realistic with one warning', () => {
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ level: 'debug', sink: (l) => lines.push(l) });
  const cfg = { modes: { default: 'inconnu', byChannel: {} } };
  assert.equal(resolveMode('spam', 'exemple', cfg, [], { log }).id, 'realistic');
  assert.equal(resolveMode('spam', 'exemple', cfg, [], { log }).id, 'realistic');
  assert.equal(lines.length, 1);
  assert.throws(() => assertModeConfig(cfg), /mode inconnu/);
  assert.doesNotThrow(() => assertModeConfig({ modes: { default: 'realistic', byChannel: {} }, personas: [{ id: 'x', mode: null }] }));
});

test('load-time invariants: a mode can only add hooks, never carry caps, chain bounds or safety', () => {
  assert.throws(() => validateMode({ id: 'x', caps: { personaPerHour: 99 } }), /clé « caps » interdite/);
  assert.throws(() => validateMode({ id: 'x', botChain: { maxChain: 9 } }), /interdite/);
  assert.throws(() => validateMode({ id: 'x', safety: {} }), /interdite/);
  assert.throws(() => validateMode({ id: 'x', sections: ['A'] }), /interdite/);
  assert.throws(() => validateMode({ id: 'x', adjustHazard: 2 }), /fonction/);
  assert.throws(() => validateMode({ id: 'x', timingMult: -1 }), /timingMult/);
  assert.throws(() => validateMode({ id: 'x', retrieval: { boostTags: { help: 'beaucoup' } } }), /boostTags/);
  assert.throws(() => validateMode({ id: 'x', retrieval: { rerank: () => 0 } }), /retrieval\.rerank/);
  assert.throws(() => validateMode({ id: 'Bad Id' }), /id invalide/);
  assert.throws(() => createModeRegistry([{ id: 'realistic' }]), /deux fois/);
  const ok = validateMode({ id: 'ok', retrieval: { boostTags: { help: 1.5 }, filter: () => true }, timingMult: 3 });
  assert.equal(Object.isFrozen(ok), true);
});

test('runtime clamps: hazard multiplier [0.25, 4], timingMult [0.5, 2]', () => {
  assert.equal(hazardMult(undefined), 1);
  assert.equal(hazardMult(NaN), 1);
  assert.equal(hazardMult(10), 4);
  assert.equal(hazardMult(0), 0.25);
  assert.equal(hazardMult(1.3), 1.3);
  assert.equal(timingMult(realistic), 1);
  assert.equal(timingMult({ id: 'x', timingMult: 3 }), 2);
  assert.equal(timingMult({ id: 'x', timingMult: 0.1 }), 0.5);
  assert.equal(timingMult(null), 1);
});
