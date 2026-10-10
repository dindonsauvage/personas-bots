'use strict';
/**
 * AMENDMENTS A8 on the Director side: channel kinds (A8.6, core/channelKinds.js), the per-claim budget of persona
 * LLM calls (A8.4) and the mode precedence (A8.1). Synthetic world of ./helpers.js (Camille, Alex, Sam, Léa).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, stubComposer, U, CH, CH2, S, MIN } = require('./helpers');
const { channelKindOf, compileChannelKinds, DEFAULT_CHANNEL_KINDS, CHANNEL_KINDS } = require('../../src/core/channelKinds');
const { resolveModeA8, MAX_PERSONA_CALLS } = require('../../src/core/director');
const { createModeRegistry } = require('../../src/modes');
const { GlobalConfigSchema } = require('../../src/data/schemas');

test('channelKindOf (A8.6): the first matching rule on the own name; no match → thread for a thread, else general', () => {
  /** @type {[string, boolean, string][]} */
  const cases = [
    ['spam-de-bots', false, 'spam'],
    ['Spam-Images', false, 'spam'], // first rule wins
    ['vocal-du-soir', false, 'voice'],
    ['poubelle-images-videos', false, 'media'],
    ['la-playlist', false, 'media'],
    ['cours-de-maths', false, 'study'],
    ['révisions', false, 'study'],
    ['jeux-video', false, 'gaming'],
    ['quiz-du-jeudi', false, 'general'],
    ['blabla', false, 'general'],
    ['blabla', true, 'thread'],
    ['spam-fil', true, 'spam'],
  ];
  for (const [name, isThread, kind] of cases) assert.equal(channelKindOf({ name, isThread }), kind, name);
  assert.equal(channelKindOf(null), 'general');
  assert.equal(channelKindOf({ name: null, isThread: true }), 'thread');
  assert.deepEqual([...CHANNEL_KINDS], ['spam', 'gaming', 'media', 'study', 'general', 'voice', 'thread']);
});

test('channelKinds config: ordered custom rules, compiled once; invalid kinds or regexes are rejected', () => {
  const rules = [{ pattern: 'bot', kind: /** @type {const} */ ('gaming') }, { pattern: 'spam', kind: /** @type {const} */ ('spam') }];
  assert.equal(channelKindOf({ name: 'spam-de-bots' }, rules), 'gaming');
  assert.equal(compileChannelKinds(rules), compileChannelKinds(rules), 'cached per array');
  assert.equal(channelKindOf({ name: 'spam-de-bots' }, compileChannelKinds(rules)), 'gaming', 'precompiled rules');
  assert.equal(channelKindOf({ name: 'spam' }, []), 'general');
  const g = GlobalConfigSchema.parse({ version: 2 });
  assert.deepEqual(g.channelKinds, DEFAULT_CHANNEL_KINDS.map((r) => ({ ...r })));
  assert.throws(() => GlobalConfigSchema.parse({ version: 2, channelKinds: [{ pattern: 'x', kind: 'divers' }] }));
  assert.throws(() => GlobalConfigSchema.parse({ version: 2, channelKinds: [{ pattern: '(', kind: 'spam' }] }));
  assert.throws(() => compileChannelKinds(/** @type {any} */ ([{ pattern: 'x', kind: 'divers' }])), /inconnu/);
});

test('A8.6: compose gets the kind of the live channel (config channelKinds)', async () => {
  /** @type {(string|undefined)[]} */
  const kinds = [];
  const composer = stubComposer({ partsFor: (_c, ctx) => { kinds.push(ctx.channel.kind); return [{ text: 'ouais' }]; } });
  const w = makeWorld({ composer });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) salut', { mentions: [U.botExemple] }), () => kinds.length > 0);
  assert.equal(kinds[0], 'spam', '"spam-de-bots" with the default rules');

  const kinds2 = /** @type {(string|undefined)[]} */ ([]);
  const w2 = makeWorld({
    config: { channelKinds: [{ pattern: 'de-bots', kind: 'gaming' }] },
    composer: stubComposer({ partsFor: (_c, ctx) => { kinds2.push(ctx.channel.kind); return [{ text: 'ouais' }]; } }),
  });
  await w2.repeatUntil(() => w2.say('alex', '@Camille (bot) salut', { mentions: [U.botExemple] }), () => kinds2.length > 0);
  assert.equal(kinds2[0], 'gaming');
});

/**
 * A composer that reports `calls` persona calls per composition and records the budget it was given.
 * @param {number[]} callsPerCompose
 * @param {number} [delayMs]
 */
function budgetComposer(callsPerCompose, delayMs = 5 * S) {
  /** @type {{ regen: number, max: number }[]} */
  const seen = [];
  /** @type {import('../../src/core/director').ComposeFn} */
  const compose = async (claim, ctx) => {
    const i = seen.length;
    seen.push({ regen: claim.regen, max: ctx.maxPersonaCalls });
    await ctx.clock.sleep(delayMs);
    return /** @type {any} */ ({
      kind: 'speak', parts: [{ text: 'grave', mentionIds: [], replyTo: null, typingMs: 0, gapMs: 0 }], candidateScore: 1,
      meta: { calls: callsPerCompose[Math.min(i, callsPerCompose.length - 1)] },
    });
  };
  return { compose, calls: [], seen };
}

test('A8.4: a compose that already used 2 persona calls (its own regeneration) leaves no S1 regeneration', async () => {
  assert.equal(MAX_PERSONA_CALLS, 2);
  const composer = budgetComposer([2]);
  const w = makeWorld({ composer });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) t’as vu ça ?', { mentions: [U.botExemple] }), () => composer.seen.length === 1);
  const first = /** @type {any} */ (w.director.claims.activeFor('exemple'));
  await w.advance(2 * S);
  // §9.3 rule 2 at S1 would regenerate; the budget is spent: the claim is dropped and a fresh tick plans a new claim
  await w.say('lea', '@Camille (bot) réponds-moi aussi', { mentions: [U.botExemple] });
  await w.advance(5 * MIN);
  assert.deepEqual(composer.seen[0], { regen: 0, max: 2 });
  assert.ok(composer.seen.every((s) => s.regen === 0), 'no regeneration of a claim');
  assert.equal(w.store.claims.get(first.id)?.state, 'cancelled');
  assert.equal(w.store.claims.get(first.id)?.reason, 'readdressed');
});

test('A8.4: after a one-call compose, the S1 regeneration gets the one call left', async () => {
  const composer = budgetComposer([1]);
  const w = makeWorld({ composer });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) t’as vu ça ?', { mentions: [U.botExemple] }), () => composer.seen.length === 1);
  await w.advance(2 * S);
  await w.say('lea', '@Camille (bot) réponds-moi aussi', { mentions: [U.botExemple] });
  await w.advance(5 * MIN);
  assert.deepEqual(composer.seen.slice(0, 2), [{ regen: 0, max: 2 }, { regen: 1, max: 1 }]);
  assert.equal(w.sent.filter((s) => s.personaId === 'exemple').length, 1);
});

test('A8.1: a `pb mode` override wins over modes.byChannel and the persona mode, which win over the default', () => {
  const registry = createModeRegistry([{ id: 'entraide' }, { id: 'bagarre' }]);
  const cfg = { modes: { default: 'realistic', byChannel: { 'aide|help': 'entraide' } }, personas: [{ id: 'exemple', mode: 'bagarre' }, { id: 'autre', mode: null }] };
  /** @param {string} ch @param {string} p @param {import('../../src/modes').ModeOverride[]} [ov] @param {number} [now] */
  const id = (ch, p, ov = [], now = 500) => resolveModeA8(ch, p, cfg, ov, { registry, now, channelId: '9' }).id;
  assert.equal(id('aide-maths', 'exemple'), 'entraide', 'byChannel over the persona mode');
  assert.equal(id('spam', 'exemple'), 'bagarre', 'persona mode over the default');
  assert.equal(id('spam', 'autre'), 'realistic');
  const ov = [{ mode: 'realistic', personaId: 'exemple', channel: null, until: 1000 }];
  assert.equal(id('aide-maths', 'exemple', ov), 'realistic', 'the admin override wins over byChannel');
  assert.equal(id('spam', 'exemple', ov), 'realistic', 'and over the persona mode');
  assert.equal(id('spam', 'exemple', ov, 2000), 'bagarre', 'expired');
  assert.equal(id('spam', 'autre', [{ mode: 'bagarre', channel: '9' }]), 'bagarre', 'a channel override (by id)');
  assert.equal(id('spam', 'exemple', [{ mode: 'inconnu' }]), 'bagarre', 'an unregistered override is ignored');
});

test('A8.9 (LEFT review): a summary pass in flight takes no further channel once the Director is stopped', async () => {
  for (const kind of ['summarizeDue', 'maybeSummarize']) {
    const w = makeWorld();
    /** @type {string[]} */
    const seen = [];
    /** @type {() => void} */
    let release = () => {};
    const wait = () => new Promise((r) => { release = () => r(undefined); });
    /** @type {any} */ (w.director).memory = kind === 'summarizeDue'
      ? { summarizeDue: async (/** @type {Iterable<string>} */ ids) => { for (const id of ids) { seen.push(id); await wait(); } } }
      : { maybeSummarize: async (/** @type {string} */ id) => { seen.push(id); await wait(); } };
    await w.director.start();
    await w.say('lea', 'salut');
    await w.say('alex', 'yo', { channelId: CH2 });
    await w.advance(61 * S);
    assert.equal(seen.length, 1, `${kind}: the pass is on its first channel`);
    await w.director.stop();
    release();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    assert.equal(seen.length, 1, `${kind}: no channel after stop`);
  }
});

test('A8.1 on the Director: a live `pb mode` override reaches modeFor', async () => {
  const w = makeWorld();
  /** @type {any} */ (w.director).modeOverrides = () => [{ mode: 'realistic', personaId: 'exemple', channel: null, until: null }];
  assert.equal(w.director.modeFor('exemple', CH, w.clock.now()).id, 'realistic');
});
