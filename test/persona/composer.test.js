'use strict';
/**
 * WP12: compose() end to end on the synthetic persona, with the real LlmClient over the stub provider (no network)
 * and with the record/replay cache: retrieval → prompt → persona call → WP6 post pipeline → result.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compose, maxTokensFor, callParams, gatherContext, plainOutput, liveReason, STOP } = require('../../src/persona/composer');
const { assertAlternation } = require('../../src/persona/promptBuilder');
const { LlmCache } = require('../../src/llm/cache');
const { makeRng } = require('../../src/core/rng');
const { loadPersona, liveScene, liveTurn, makeClaim, makePlan, makeLlm, composeDeps, NOW } = require('./helpers');

/** @typedef {import('../../src/llm/types').ProviderChatRequest} ChatReq */

/** @type {Awaited<ReturnType<typeof loadPersona>>|null} */
let loaded = null;
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/**
 * One scene: persona + transcript + an LLM client.
 * @param {Parameters<typeof makeLlm>[0]} [llm]
 */
async function scene(llm = {}) {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const l = makeLlm(llm);
  return { persona, people, transcript, ...l };
}

/** @param {Awaited<ReturnType<typeof scene>>} s */
const chats = (s) => s.stub.calls.filter((c) => c.kind === 'chat').map((c) => /** @type {ChatReq} */ (c.req));

test('compose: speaks — §13.2 call parameters, priority 0 for an addressed reply, best of n, no text in meta', async () => {
  const s = await scene({ responder: () => ['jsp frr\nil a l air zinzin', '[rien]', 'grave\nle mode taiko est trop dur'] });
  const res = await compose(makeClaim(), composeDeps(s));
  assert.equal(res.kind, 'speak');
  if (res.kind !== 'speak') return;
  assert.deepEqual(res.parts.map((p) => p.text), ['grave', 'le mode taiko est trop dur']);
  assert.ok(res.parts.every((p) => p.typingMs === 0 && p.gapMs === 0 && p.replyTo === null && p.mentionIds.length === 0));
  assert.equal(typeof res.candidateScore, 'number');

  const [req] = chats(s);
  assert.equal(req.model, 'mistral-large-2512');
  assert.equal(req.n, 3);
  assert.equal(req.maxTokens, 52, 'clamp(ceil(1.3 × p99Tokens 40), 40, 220)');
  assert.deepEqual(req.stop, ['\n\n', '\n—', '\n#']);
  assert.equal(req.temperature, 0.8);
  assert.equal(req.topP, 0.95);
  assert.equal(req.presencePenalty, 0.1);
  assert.equal(req.frequencyPenalty, 0.1);
  assert.equal(req.seed, undefined, 'no random_seed in prod');
  assertAlternation(req.messages);
  assert.equal(req.messages.length, 1 + 2 * 8 + 1);
  assert.match(req.messages[req.messages.length - 1].content, /\[21:41\] Alex : camille t'en penses quoi du nouveau osu \?\n— à toi \(Camille\)\. Alex te pose une question\./);

  // usage log: the embed, the persona call and the moderation of the winner, all P0 for an addressed reply
  assert.deepEqual(s.usage.map((u) => [u.kind, u.route, u.priority]), [
    ['embed', 'embed', 0], ['chat', 'replyAddressed', 0], ['moderate', 'moderation', 0],
  ]);
  assert.equal(res.meta.calls, 1);
  assert.equal(res.meta.regenerated, false);
  assert.deepEqual(res.meta.params, { route: 'replyAddressed', priority: 0, n: 3, maxTokens: 52, temperature: 0.8 });
  assert.equal(res.meta.prompt?.shotIds.length, 8);
  assert.equal(res.meta.post[0].winner, 2);
  const metaJson = JSON.stringify(res.meta);
  for (const text of ['grave', 'taiko', 'osu', 'zinzin', 'camille']) assert.ok(!metaJson.includes(text), `meta without text (${text})`);
});

test('compose: priority and route by claim kind; n = 1 when the provider has no `n`; persona llm overrides', async () => {
  const s = await scene({ capabilities: { n: false } });
  await compose(makeClaim({ cond: 'engaged' }), composeDeps(s));
  await compose(makeClaim({ id: 'c2', kind: 'late', cond: 'addressed', plan: makePlan({ ctxType: 'late', lateMs: 3_600_000 }) }), composeDeps(s));
  await compose(makeClaim({ id: 'c3', kind: 'initiative', cond: 'cold', anchorId: null, plan: makePlan({ ctxType: 'opener' }) }), composeDeps(s));
  // route and priority per claim kind (a regeneration repeats the same entry: compared without duplicates)
  const calls = s.usage.filter((u) => u.kind === 'chat').map((u) => [u.purpose, u.route, u.priority]);
  const distinct = [...new Map(calls.map((c) => [c.join('|'), c])).values()];
  assert.deepEqual(distinct, [['reply', 'reply', 1], ['late', 'replyAddressed', 2], ['initiative', 'reply', 2]]);
  assert.ok(chats(s).every((r) => r.n === undefined), 'n = 1 is not sent');

  // initiative (the last call): the shots come from opener units
  const opener = /** @type {any} */ (chats(s).at(-1));
  assert.match(opener.messages[1].content, /^\[exemple réel/);
  assert.match(opener.messages[opener.messages.length - 1].content, /— à toi \(Camille\)\./);

  const { persona, people } = await setup();
  const own = { ...persona, cfg: { ...persona.cfg, llm: { model: 'ministral-8b-latest', temperature: 0.95, n: 2 } } };
  const p = callParams(makeClaim(), /** @type {any} */ (own), s.config, s.client, null);
  assert.deepEqual([p.model, p.temperature, p.n], ['ministral-8b-latest', 0.95, 1], 'n stays 1 without the capability');
  const p2 = callParams(makeClaim(), /** @type {any} */ (own), s.config, makeLlm().client, {
    id: 'm', generationParams: ({ temperature }) => ({ temperature: temperature + 5, maxTokens: 9999 }),
  });
  assert.deepEqual([p2.n, p2.temperature, p2.maxTokens], [2, 2, 220], 'mode params are clamped');
  void people;
});

test('maxTokensFor: clamp(ceil(1.3 × p99), min, max)', () => {
  const gen = { maxTokensMin: 40, maxTokensMax: 220 };
  /** @param {number} p99 */
  const st = (p99) => /** @type {any} */ ({ length: { p99Tokens: p99 } });
  assert.equal(maxTokensFor(st(10), gen), 40);
  assert.equal(maxTokensFor(st(100), gen), 130);
  assert.equal(maxTokensFor(st(1000), gen), 220);
  assert.deepEqual([...STOP], ['\n\n', '\n—', '\n#']);
});

test('compose: a [rien] majority is silence; a reaction majority is a reaction', async () => {
  const quiet = await scene({ responder: () => ['[rien]', '[rien]', 'ouais'] });
  const r1 = await compose(makeClaim(), composeDeps(quiet));
  assert.deepEqual([r1.kind, r1.kind === 'silence' && r1.reason], ['silence', 'rien']);
  assert.equal(quiet.usage.filter((u) => u.kind === 'moderate').length, 0, 'nothing to moderate');

  const react = await scene({ responder: () => ['[réaction 😂]', '[réaction 😂]', 'ok'] });
  const r2 = await compose(makeClaim(), composeDeps(react));
  assert.deepEqual(r2.kind === 'react' && r2.emoji, '😂');
});

test('compose: no survivor → one regeneration, warmer, with the reject cue; then speaks', async () => {
  const copy = "j ai arrêté pour ma santé mentale\nj ai arrêté pour ma santé mentale";
  const s = await scene({ script: [[copy, copy, copy], ['grave', 'ouais', 'jsp']] });
  const res = await compose(makeClaim(), composeDeps(s));
  assert.equal(res.kind, 'speak');
  const [first, second] = chats(s);
  assert.equal(second.temperature, 0.9);
  assert.ok(first.messages.at(-1)?.content.endsWith('2 messages.'));
  assert.ok(second.messages.at(-1)?.content.endsWith('2 messages. Avec tes propres mots.'));
  assert.equal(res.meta.calls, 2);
  assert.equal(res.meta.regenerated, true);
  assert.deepEqual(res.meta.post[0].candidates.map((c) => c.reject), ['copy', 'copy', 'copy']);
});

test('compose: a second failure is silence (regeneration only once)', async () => {
  const pii = 'appelle moi au 06 12 34 56 78';
  const s = await scene({ script: [[pii, pii, pii], [pii, pii, pii]] });
  const res = await compose(makeClaim(), composeDeps(s));
  assert.deepEqual([res.kind, res.kind === 'silence' && res.reason], ['silence', 'no-survivor']);
  assert.equal(chats(s).length, 2);
  assert.ok(res.meta.post[0].candidates.every((c) => c.reject === 'safety:pii'));
});

test('compose: moderation blocks the winner, then the others, then regenerates once, then silence; outage = silence now', async () => {
  // a floor category (A10.4): PII flagged by the moderation API
  const rules = [{ pattern: /taiko/, category: 'pii', score: 0.95 }];
  const s = await scene({ moderationRules: rules, responder: () => ['le taiko', 'taiko oui', 'grave taiko'] });
  const res = await compose(makeClaim(), composeDeps(s));
  assert.deepEqual([res.kind, res.kind === 'silence' && res.reason], ['silence', 'blocked']);
  assert.equal(chats(s).length, 2);
  assert.ok(res.meta.post[0].blocked.every((b) => b === 'moderation:pii'));

  const partly = await scene({ moderationRules: rules, responder: () => ['le taiko', 'non merci', 'grave taiko'] });
  const ok = await compose(makeClaim(), composeDeps(partly));
  assert.equal(ok.kind, 'speak');

  const down = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  down.stub.moderate = () => Promise.reject(new Error('panne'));
  const r = await compose(makeClaim(), composeDeps(down));
  assert.deepEqual([r.kind, r.kind === 'silence' && r.reason], ['silence', 'moderation-unavailable']);
  assert.equal(chats(down).length, 1, 'no regeneration on a moderation outage');
});

test('compose: LLM failures and aborts are silence; a failed embedding falls back to BM25 and still speaks', async () => {
  const bad = await scene({ script: [{ error: { status: 400 } }] });
  const r1 = await compose(makeClaim(), composeDeps(bad));
  assert.deepEqual([r1.kind, r1.kind === 'silence' && r1.reason], ['silence', 'llm:bad_request']);

  const budget = await scene({ llm: { budget: { dailyUsd: 0 } } });
  const r2 = await compose(makeClaim({ cond: 'engaged' }), composeDeps(budget));
  assert.equal(r2.kind, 'silence');

  const aborted = await scene();
  const ctl = new AbortController();
  ctl.abort();
  const r3 = await compose(makeClaim(), composeDeps(aborted, { signal: ctl.signal }));
  assert.deepEqual([r3.kind, r3.kind === 'silence' && r3.reason], ['silence', 'aborted']);

  const noEmbed = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  noEmbed.stub.embed = () => Promise.reject(new Error('panne'));
  const r4 = await compose(makeClaim(), composeDeps(noEmbed));
  assert.equal(r4.kind, 'speak');
  assert.equal(r4.meta.prompt?.shotIds.length, 8, 'BM25-only shots');
});

test('compose: memory port, mode hooks, eval exclusions and the seed reach the prompt and the call', async () => {
  const s = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  /** @type {unknown[][]} */
  const memCalls = [];
  const memory = {
    forPrompt: (/** @type {unknown[]} */ ...args) => {
      memCalls.push(args);
      return { summary: 'Ils parlaient de osu.', facts: [], selfClaims: [] };
    },
  };
  const mode = { id: 'test', promptSection: () => '# MODE\nDu mode.', cueSuffix: () => ' (mode)' };
  await compose(makeClaim(), composeDeps(s, { memory, mode, seed: 42, excludeConvIds: [119, 102] }));
  const [req] = chats(s);
  assert.match(req.messages[0].content, /# MÉMOIRE\nPlus tôt dans la conversation : Ils parlaient de osu\./);
  assert.match(req.messages[0].content, /# MODE\nDu mode\.\n\n# RÈGLES/);
  assert.ok(req.messages.at(-1)?.content.endsWith(' (mode)'));
  assert.equal(req.seed, 42);
  assert.deepEqual(memCalls[0].slice(0, 2), ['exemple', '900000000000000101']);
  assert.deepEqual(memCalls[0][2], ['alex', 'sam', 'lea']);
  assert.ok(!req.messages.some((m) => /meilleur score sur osu|session osu ce soir/.test(m.content)), 'the excluded corpus conversations give no shot');

  const broken = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  const r = await compose(makeClaim(), composeDeps(broken, { memory: { forPrompt: () => { throw new Error('x'); } } }));
  assert.equal(r.kind, 'speak', 'a broken memory only removes its section');
});

test("compose accepts the Director's ComposeContext shape (cfg, null channel name, per-claim rng + rootRng)", async () => {
  const s = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  const { makeRng } = require('../../src/core/rng');
  const base = composeDeps(s);
  const root = makeRng('engine');
  /** @param {string} id */
  const directorCtx = (id) => ({
    ...base,
    config: undefined,
    cfg: s.config,
    channel: { id: base.channel.id, name: null, parentName: null, isThread: false },
    rng: root.fork('compose', id, 0),
    rootRng: root,
    twinState: 'AWAY',
    now: NOW,
  });
  const r = await compose(makeClaim(), /** @type {any} */ (directorCtx('c_test_1')));
  assert.equal(r.kind, 'speak');
  const [req] = chats(s);
  assert.match(req.messages.at(-1)?.content ?? '', /^\[maintenant — #salon · /);
  // A11.4: the anchors are drawn with the claim's rng (per call), no longer once per conversation with the root rng:
  // the same claim draws the same anchors, other claims of the same conversation draw their own
  const again = await compose(makeClaim(), /** @type {any} */ (directorCtx('c_test_1')));
  assert.deepEqual(again.meta.prompt?.shotIds.slice(0, 2), r.meta.prompt?.shotIds.slice(0, 2));
  const draws = new Set([JSON.stringify(r.meta.prompt?.shotIds.slice(0, 2))]);
  for (let i = 2; i <= 6; i++) {
    const ri = await compose(makeClaim({ id: `c_test_${i}` }), /** @type {any} */ (directorCtx(`c_test_${i}`)));
    draws.add(JSON.stringify(ri.meta.prompt?.shotIds.slice(0, 2)));
  }
  assert.ok(draws.size > 1, 'anchors vary from one call to the next');
  const noCfg = await compose(makeClaim(), /** @type {any} */ ({ ...base, config: undefined }));
  assert.deepEqual([noCfg.kind, noCfg.kind === 'silence' && noCfg.reason], ['silence', 'error']);
});

test("compose: the twin line uses the Director's live twinState, not the plan's", async () => {
  const s = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  await compose(makeClaim({ plan: makePlan({ twin: 'AWAY' }) }), composeDeps(s, { twinState: 'HERE' }));
  assert.match(chats(s)[0].messages.at(-1)?.content ?? '', /\nLe vrai Camille est là et lit\.\n/);
});

test('compose: stored outputs (sent form <@id>, <:name:id>) reach the post pipeline in the Turn.text form', async () => {
  const s = await scene();
  const store = {
    outputs: {
      // newest first, as store.outputs.recent returns them
      recent: () => [
        { id: 'k9.1', channelId: 'c', ts: NOW - 2_000, text: 'grave <@100000000000000002> <:pepe_triste:123456789012345678>' },
        { id: 'k9.0', channelId: 'c', ts: NOW - 5_000, text: 'deux' },
        { id: '900000000000000002', channelId: 'c', ts: NOW - 600_000, text: 'plus ancien <a:danse:42>', score: { candidate: -1.5 } },
        { id: '900000000000000001', channelId: 'c', ts: NOW - 650_000, text: 'un', score: { candidate: -1.5 } },
        { id: '900000000000000000', channelId: 'c', ts: NOW - 700_000, text: 'seul', score: { candidate: -3 } },
      ],
    },
  };
  const deps = { ...composeDeps(s, { store }), config: s.config, channel: { id: 'c', name: 'x', kind: null }, anchorRng: makeRng('a') };
  const ctx = gatherContext(makeClaim(), deps, NOW);
  assert.deepEqual(ctx.ownOutputs, ['seul', 'un', 'plus ancien :danse:', 'deux', 'grave @Alex :pepe_triste:']);
  // G7: the same history as replies — a dry-run claim's parts share its id, a sent claim's parts its candidate score
  assert.deepEqual(ctx.ownReplyParts, [1, 2, 2]);
  assert.equal(plainOutput('<@!100000000000000101> oui', s.people), '@Camille (bot) oui');
  // given by the caller (eval): as is
  assert.deepEqual(gatherContext(makeClaim(), { ...deps, ownReplyParts: [3, 1] }, NOW).ownReplyParts, [3, 1]);
});

test("compose (A10.3): the bible's « À éviter » notes no longer block a reply", async () => {
  const { persona } = await setup();
  assert.ok(!persona.extraDeny.includes('sujet privé de test'));
  const line = 'grave le sujet privé de test';
  const s = await scene({ script: [[line, line, line], [line, line, line]] });
  const res = await compose(makeClaim(), composeDeps(s));
  assert.equal(res.kind, 'speak');
  assert.ok(res.meta.post[0].candidates.every((c) => c.reject !== 'safety:denylist'));
});

test('compose: the cue names the CURRENT anchor author after a Director re-anchor (§9.3), the twin as "le vrai X"', async () => {
  const s = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  // planned on Alex's question, re-anchored to Sam's turn before compose
  const plan = makePlan({ ctxType: 'addressed', reasonText: 'Alex te parle' });
  await compose(makeClaim({ anchorId: '700000000000000003', plan }), composeDeps(s));
  const cue = (chats(s)[0].messages.at(-1)?.content ?? '').split('\n').at(-1);
  // G7: the message answered is quoted after the reason (who says what, last)
  assert.equal(cue, "— à toi (Camille). Sam te parle. Son message : « pas encore c'est trop dur ». Longueur : court (4–8 mots), 2 messages.");
  // not re-anchored: the planned text is unchanged
  assert.equal(liveReason(makeClaim(), s.transcript.get('700000000000000005') ?? null, s.persona, s.people, NOW), 'Alex te pose une question');
  // the twin herself
  s.transcript.upsert(liveTurn({ id: '700000000000000009', by: 'camille', text: 'réponds toi', at: NOW - 30_000 }, s.people));
  const twinTurn = s.transcript.get('700000000000000009') ?? null;
  assert.equal(liveReason(makeClaim({ plan }), twinTurn, s.persona, s.people, NOW), 'le vrai Camille te parle');
  // late: the duration is the time since the anchor; no anchor or a non-X ctxType keeps the plan
  const late = makeClaim({ kind: 'late', plan: makePlan({ ctxType: 'late', reasonText: 'x' }) });
  assert.equal(liveReason(late, s.transcript.get('700000000000000005') ?? null, s.persona, s.people, NOW + 3_600_000),
    "Alex t'a parlé il y a 1 h, tu reviens seulement maintenant");
  assert.equal(liveReason(makeClaim({ plan: makePlan({ ctxType: 'banter', reasonText: 'ça chambre' }) }), twinTurn, s.persona, s.people, NOW), 'ça chambre');
  assert.equal(liveReason(makeClaim({ plan }), null, s.persona, s.people, NOW), 'Alex te parle');
});

test('A8.4: maxPersonaCalls bounds the persona calls (no regeneration with one left; nothing at all with none)', async () => {
  const copy = "j ai arrêté pour ma santé mentale\nj ai arrêté pour ma santé mentale";
  const one = await scene({ script: [[copy, copy, copy], ['grave', 'ouais', 'jsp']] });
  const r1 = await compose(makeClaim(), composeDeps(one, { maxPersonaCalls: 1 }));
  assert.deepEqual([r1.kind, r1.kind === 'silence' && r1.reason, r1.meta.calls], ['silence', 'no-survivor', 1]);
  assert.equal(chats(one).length, 1);

  const none = await scene();
  const r0 = await compose(makeClaim(), composeDeps(none, { maxPersonaCalls: 0 }));
  assert.deepEqual([r0.kind, r0.kind === 'silence' && r0.reason, r0.meta.calls], ['silence', 'appels-llm', 0]);
  assert.equal(none.stub.calls.length, 0, 'not even the retrieval embedding');

  const two = await scene({ script: [[copy, copy, copy], ['grave', 'ouais', 'jsp']] });
  const r2 = await compose(makeClaim(), composeDeps(two, { maxPersonaCalls: 2 }));
  assert.deepEqual([r2.kind, r2.meta.calls], ['speak', 2]);
});

test('A8.5: threshold_P comes from stats.scoreThreshold (absent: the best non-rejected candidate)', async () => {
  const { persona } = await setup();
  const high = /** @type {any} */ ({ ...persona, stats: { ...persona.stats, scoreThreshold: 1e9 }, styleCard: persona.styleCard });
  Object.setPrototypeOf(high, Object.getPrototypeOf(persona));
  const s1 = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  const r1 = await compose(makeClaim(), { ...composeDeps(s1), persona: high });
  assert.deepEqual([r1.kind, r1.kind === 'silence' && r1.reason, r1.meta.calls], ['silence', 'no-survivor', 2], 'nobody reaches the threshold');

  const low = /** @type {any} */ ({ ...high, stats: { ...persona.stats, scoreThreshold: -1e9 } });
  Object.setPrototypeOf(low, Object.getPrototypeOf(persona));
  const s2 = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  assert.equal((await compose(makeClaim(), { ...composeDeps(s2), persona: low })).kind, 'speak');
  assert.equal(persona.stats.scoreThreshold, undefined);
  const s3 = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  assert.equal((await compose(makeClaim(), composeDeps(s3))).kind, 'speak', 'no threshold in the stats');
});

test('A11.5: the config\'s generation.scoreWeights weigh the candidates\' score', async () => {
  const s1 = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  const zero = { lmZ: 0, featLL: 0, planFit: 0, ticOver: 0, rep: 0, assistantese: 0, echo: 0 };
  const config = { ...s1.config, generation: { ...s1.config.generation, scoreWeights: zero } };
  const r1 = await compose(makeClaim(), { ...composeDeps(s1), config });
  const scored = r1.meta.post[0].candidates.filter((c) => c.S !== null);
  assert.ok(scored.length > 0);
  assert.ok(scored.every((c) => c.S === 0), 'every term weighed 0');
  const s2 = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  const r2 = await compose(makeClaim(), composeDeps(s2));
  assert.ok(r2.meta.post[0].candidates.some((c) => c.S !== null && c.S !== 0), 'the default weights');
});

test('A8.9: memory gets the window start, and an initiative claim asks for the summary whatever the window', async () => {
  const s = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  /** @type {unknown[][]} */
  const memCalls = [];
  const memory = { forPrompt: (/** @type {unknown[]} */ ...args) => { memCalls.push(args); return null; } };
  await compose(makeClaim(), composeDeps(s, { memory }));
  await compose(makeClaim({ id: 'c3', kind: 'initiative', cond: 'cold', anchorId: null, plan: makePlan({ ctxType: 'opener' }) }), composeDeps(s, { memory }));
  const [reply, opener] = memCalls.map((a) => /** @type {Record<string, unknown>} */ (a[4]));
  assert.equal(reply.includeSummary, undefined);
  assert.equal(typeof reply.windowStartSeq, 'number');
  assert.equal(opener.includeSummary, true);
});

test('opener retrieval key (WP8 review): keyText of the window like the index, the summary only without any turn', async () => {
  const s = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  /** @type {string[]} */
  const keys = [];
  const base = s.persona;
  const spy = /** @type {any} */ ({ ...base, styleCard: base.styleCard, stats: base.stats });
  Object.setPrototypeOf(spy, Object.getPrototypeOf(base));
  const real = /** @type {any} */ (base.retriever);
  spy.retriever = { search: (/** @type {any} */ q, /** @type {any} */ embed) => { keys.push(q.keyText); return real.search(q, embed); } };
  const memory = { forPrompt: () => ({ summary: 'résumé synthétique de la conversation', facts: [], selfClaims: [] }) };
  const initiative = () => makeClaim({ id: `o${keys.length}`, kind: 'initiative', cond: 'cold', anchorId: null, plan: makePlan({ ctxType: 'opener' }) });
  await compose(initiative(), { ...composeDeps(s, { memory }), persona: spy });
  assert.ok(keys[0].length > 0);
  assert.ok(!keys[0].includes('résumé synthétique'), 'the window turns, not the summary');
  assert.ok(!/il est \d+ h/.test(keys[0]), 'no hour line');
  const { ChannelTranscript } = require('../../src/core/transcript');
  const empty = new ChannelTranscript({ channelId: s.transcript.channelId });
  await compose(initiative(), { ...composeDeps({ ...s, transcript: empty }, { memory }), persona: spy });
  assert.equal(keys[1], 'résumé synthétique de la conversation', 'no turn at all: the summary');
});

test('memory windowStartSeq (LEFT review): a pinned anchor that starts the window counts; a pin above the window does not', async () => {
  const s = await scene({ responder: () => ['grave', 'ouais', 'jsp'] });
  // the window holds the 3 newest turns (seq 3, 4, 5)
  const config = { ...s.config, transcript: { ...s.config.transcript, promptTurns: 3 } };
  /** @type {unknown[]} */
  const starts = [];
  const memory = { forPrompt: (/** @type {unknown[]} */ ...args) => { starts.push(/** @type {any} */ (args[4]).windowStartSeq); return null; } };
  // anchor = seq 3, the oldest turn of the window: the window starts there (not at seq 4)
  await compose(makeClaim({ anchorId: '700000000000000003' }), composeDeps(s, { memory, config }));
  // anchor = seq 1, above the window (rendered "plus haut"): the window still starts at seq 3
  await compose(makeClaim({ anchorId: '700000000000000001' }), composeDeps(s, { memory, config }));
  assert.deepEqual(starts, [3, 3]);
});

test('pins: a recent turn naming the bot by one of its aliases is pinned like a mention (WP12 review)', async () => {
  const s = await scene();
  s.transcript.upsert(liveTurn({ id: '700000000000000010', by: 'sam', text: 'bot camille tu dors ?', at: NOW - 60_000 }, s.people));
  const deps = { ...composeDeps(s), config: s.config, channel: { id: 'c', name: 'x', kind: null }, anchorRng: makeRng('a') };
  const ctx = gatherContext(makeClaim(), deps, NOW);
  assert.ok(ctx.pinIds.includes('700000000000000010'));
  assert.ok(!ctx.pinIds.includes('700000000000000001'), 'an ordinary turn is not pinned');
});

test('compose: deterministic for the same claim and deps', async () => {
  const responder = () => ['jsp frr', 'grave\nle mode taiko est trop dur', 'ouais'];
  const a = await compose(makeClaim(), composeDeps(await scene({ responder })));
  const b = await compose(makeClaim(), composeDeps(await scene({ responder })));
  assert.deepEqual({ ...a, meta: null }, { ...b, meta: null });
});

test('compose with the LLM cache: recorded in rw, replayed in ro with no provider call and the same result', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-compose-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'llm.jsonl');
  const responder = () => ['jsp frr\nil a l air zinzin', 'grave\nle mode taiko est trop dur', 'ouais'];

  const rwCache = LlmCache.open(file, 'rw');
  const rec = await scene({ responder, cache: rwCache });
  const recorded = await compose(makeClaim(), composeDeps(rec));
  rwCache?.close();
  assert.equal(recorded.kind, 'speak');
  assert.equal(recorded.meta.cacheHit, false);
  assert.equal(rec.stub.calls.length, 3, 'embed + chat + moderation reached the provider');

  const roCache = LlmCache.open(file, 'ro');
  const replay = await scene({ cache: roCache, failAll: true });
  const replayed = await compose(makeClaim(), composeDeps(replay));
  roCache?.close();
  assert.equal(replay.stub.calls.length, 0, 'nothing reached the provider');
  assert.equal(replayed.meta.cacheHit, true);
  assert.equal(replayed.meta.usd, 0);
  assert.deepEqual({ ...replayed, meta: null }, { ...recorded, meta: null });
  assert.deepEqual(replayed.meta.promptHashes, recorded.meta.promptHashes);
  assert.ok(replay.usage.every((u) => u.status === 'cache'));

  // a different scene misses the ro cache: silence, never a network call
  const miss = await scene({ cache: LlmCache.open(file, 'ro'), failAll: true });
  const r = await compose(makeClaim({ plan: makePlan({ bucket: 'M' }) }), composeDeps(miss));
  assert.deepEqual([r.kind, r.kind === 'silence' && r.reason], ['silence', 'llm:cache_miss']);
  void NOW;
});

test('compose: the post pipeline gets every author\'s recent turns (line-level anti-echo) and the message answered (echo score)', async () => {
  const s = await scene();
  const deps = { ...composeDeps(s), config: s.config, channel: { id: 'c', name: 'x', kind: null } };
  const claim = makeClaim();
  const ctx = gatherContext(claim, deps, NOW);
  const visible = s.transcript.turns().filter((t) => !t.deleted);
  assert.ok(ctx.recentTexts.length >= ctx.channelTexts.length, 'own turns included');
  assert.deepEqual(ctx.recentTexts, ctx.recentTexts.slice(-15));
  const anchor = claim.anchorId ? s.transcript.get(claim.anchorId) : null;
  assert.equal(ctx.lastText, anchor ? anchor.text : visible.at(-1)?.text);
  // an opener answers nobody
  assert.equal(gatherContext(makeClaim({ kind: 'initiative', anchorId: null }), deps, NOW).lastText, null);
});

test('compose: a drawn GIF the bank cannot send is not asked again — the regeneration answers in words', async () => {
  const s = await scene({ script: [['[gif: licorne volante]', '[gif: licorne volante]', '[gif: licorne volante]'], ['bah non', 'bah non', 'bah non']] });
  const res = await compose(makeClaim({ plan: makePlan({ gifOk: true }) }), composeDeps(s));
  const [first, second] = chats(s);
  const cueOf = (/** @type {ChatReq} */ r) => String(r.messages.at(-1)?.content ?? '').split('\n').at(-1) ?? '';
  assert.match(cueOf(first), /Réponds par un GIF/);
  assert.doesNotMatch(cueOf(second), /GIF/, 'the regeneration asks for words');
  assert.match(cueOf(second), /Longueur : /);
  assert.deepEqual([res.kind, res.kind === 'speak' && res.parts.map((p) => p.text)], ['speak', ['bah non']]);
  assert.deepEqual(res.meta.post[0].blocked, ['empty', 'empty', 'empty']);
});

test('compose: a drawn emote alone that idiolect empties (not one of the person\'s emotes) is not asked again', async () => {
  const s = await scene({ script: [[':zorglub_inconnu:'], ['bah non']] });
  const res = await compose(makeClaim({ plan: /** @type {any} */ ({ ...makePlan(), emoteOnly: true }) }), composeDeps(s));
  const [first, second] = chats(s);
  const cueOf = (/** @type {ChatReq} */ r) => String(r.messages.at(-1)?.content ?? '').split('\n').at(-1) ?? '';
  assert.match(cueOf(first), /Réponds juste par un emote, sans texte\. Tes emotes habituels : /);
  assert.doesNotMatch(cueOf(second), /emote/);
  assert.deepEqual([res.kind, res.kind === 'speak' && res.parts.map((p) => p.text)], ['speak', ['bah non']]);
});

test('compose: a drawn emote alone the A11.1 cap would reject is asked as words from the start', async () => {
  const s = await scene({ script: [['bah non']] });
  const deps = { ...composeDeps(s), ownOutputs: [':pepe_triste:'] };
  const res = await compose(makeClaim({ plan: /** @type {any} */ ({ ...makePlan(), emoteOnly: true }) }), deps);
  const [first] = chats(s);
  assert.doesNotMatch(String(first.messages.at(-1)?.content ?? '').split('\n').at(-1) ?? '', /emote/);
  assert.equal(res.kind, 'speak');
});

test('G7 repair 1: compose balances the plan\'s laugh over the persona\'s earlier replies (meta.forms); formBalance false keeps the draw', async () => {
  const s = await scene({ responder: () => ['grave mdr'] });
  // a persona that laughs in a quarter of its replies, and whose last six replies all laughed
  const forms = /** @type {any} */ (s.persona.stats).replyForms;
  const byCtx = Object.fromEntries(Object.entries(forms.byCtx).map(([k, c]) => [k, { ...c, laugh: 0.25, emoji: 0 }]));
  const persona = Object.create(s.persona);
  persona.stats = { ...s.persona.stats, replyForms: { ...forms, laugh: 0.25, emoji: 0, byCtx } };
  const ownOutputs = ['ouais mdr', 'non mdr', 'carrément mdr', 'jsp mdr', 'bof mdr', 'peut-être mdr'];
  const claim = makeClaim({ plan: makePlan({ laugh: true, parts: 1 }) });
  const res = await compose(claim, { ...composeDeps({ ...s, persona }), ownOutputs });
  assert.deepEqual(res.meta.forms, { laugh: false, emoji: null, balanced: ['laugh'] });
  assert.deepEqual(res.kind === 'speak' && res.parts.map((p) => p.text), ['grave'], 'the laugh the balance took back is cut');
  // off (eval --oracle-plan): the plan's draw holds
  const kept = await compose(claim, { ...composeDeps({ ...s, persona }), ownOutputs, formBalance: false });
  assert.deepEqual(kept.meta.forms, { laugh: true, emoji: null, balanced: [] });
  // no earlier reply: the planner's draw is kept as is
  const fresh = await compose(claim, { ...composeDeps({ ...s, persona }), ownOutputs: [] });
  assert.deepEqual(fresh.meta.forms?.balanced, []);
});
