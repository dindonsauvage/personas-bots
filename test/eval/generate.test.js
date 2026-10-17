'use strict';
/** WP15 teacher-forced generation (eval/generate.js) on the SYNTHETIC data, with the stub LLM (no key, no network). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generate, parseArgs, evalConfig } = require('../../eval/generate');
const { replyLine, readRun } = require('../../eval/common');
const { People } = require('../../src/core/people');
const { hash32 } = require('../../src/core/rng');
const { isEmoteOnly } = require('../../src/post/text');
const { replyStyleOf } = require('../../src/post/forms');
const { buildEvalData, readCases, MARKS } = require('./wp15-helpers');

/** @typedef {import('../../eval/common').Triple} Triple */

/** @type {Awaited<ReturnType<typeof buildEvalData>>} */
let D;
test.before(async () => {
  D = await buildEvalData('pb-wp15-gen-');
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

/** @param {Partial<ReturnType<typeof parseArgs>>} o */
const args = (o) => ({
  ...parseArgs(['--name', 'essai']), data: D.dataDir, llm: /** @type {const} */ ('stub'), personas: 'exemple,autre', logLevel: /** @type {const} */ ('error'), ...o,
});

test('parseArgs: defaults, validation', () => {
  const a = parseArgs(['--name', 'x', '--per-persona', '30']);
  assert.equal(a.split, 'test');
  assert.equal(a.perPersona, 30);
  assert.equal(a.llm, 'cache', 'no network by default');
  assert.throws(() => parseArgs([]), /--name/);
  assert.throws(() => parseArgs(['--name', 'x', '--llm', 'gpt']), /--llm/);
  assert.throws(() => parseArgs(['--name', 'x', '--per-persona', 'abc']), /nombre/);
  assert.throws(() => parseArgs(['--name', 'x', '--bidule']), /inconnue/);
});

test('replyLine: a generated part as sent → the real-reply line form', () => {
  const people = People.load({ version: 1, persons: [{ personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: ['100000000000000012'], aliases: [], personaId: null }], thirdPartyBotIds: [], legacyPersonaBotIds: [] }, []);
  assert.equal(replyLine('<@100000000000000012> regarde <:pepe:123456789012345678>', people), '@Alex regarde :pepe:');
  assert.equal(replyLine('https://tenor.com/view/chat-qui-danse-gif-555', people), '[gif: chat qui danse]');
  assert.equal(replyLine('mdr https://example.com/x', people), 'mdr');
});

test('generate: one triple per case, from the real prefix, the persona\'s human as "(toi)" and the others as humans', async () => {
  /** @type {{ persona: string, user: string, seed: number }[]} */
  const prompts = [];
  const r = await generate(args({ name: 'gen-a' }), {
    stub: {
      responder: (/** @type {any} */ req) => {
        const sys = String(req.messages[0]?.content ?? '');
        prompts.push({ persona: /Tu es Camille/.test(sys) ? 'exemple' : 'autre', user: String(req.messages.at(-1)?.content ?? ''), seed: req.seed });
        return { choices: ['ouais grave', 'jsp', '[rien]'] };
      },
    },
  });
  const { run, triples } = readRun(r.dir);
  const order = run.personas.map((/** @type {any} */ p) => p.id);
  assert.deepEqual([...order].sort(), ['autre', 'exemple']);
  /** @type {any[]} */
  const cases = order.flatMap((/** @type {string} */ p) => readCases(D.dataDir, p)).filter((/** @type {any} */ c) => c.split === 'test');
  assert.equal(triples.length, cases.length);
  assert.deepEqual(triples.map((t) => t.caseId), cases.map((c) => c.caseId), 'case order kept (persona, then rank)');
  for (const t of triples) {
    const c = cases.find((x) => x.caseId === t.caseId);
    assert.deepEqual(t.real, c.realReply);
    assert.deepEqual(t.contextIds, c.contextMsgIds);
    assert.ok(['speak', 'silence', 'react'].includes(t.generated.kind), t.generated.kind);
    assert.ok(t.plan && typeof t.plan.bucket === 'string');
    // the A11.1 draw is recorded (REPORT2 §4e): a boolean with the fixture index, never missing
    assert.equal(typeof t.plan.emoteOnly, 'boolean');
    assert.ok(t.cost && t.cost.calls >= 1 && t.cost.usd >= 0);
    assert.ok(t.scores && Array.isArray(t.scores.post));
    // G7 repair 1: the recorded laugh is the one the pipeline enforced (after the composer's balance)
    const style = t.generated.kind === 'speak' ? replyStyleOf(t.generated.lines ?? []) : null;
    if (style?.text) assert.equal(style.laugh, t.plan.laugh, t.caseId);
  }
  assert.ok(triples.some((t) => t.generated.kind === 'speak' && ['ouais grave', 'jsp'].includes(t.generated.lines?.[0] ?? '')));
  assert.equal(run.counts.cases, triples.length);
  assert.equal(run.llm, 'stub');
  // the answer is never in its own prompt (each case's call carries its own random_seed); the persona's own past lines
  // are "(toi)", the other persona human is not a bot
  const all = prompts.map((p) => p.user).join('\n');
  /** @param {Triple} t */
  const promptsOf = (t) => prompts.filter((p) => p.seed === hash32(`42|${t.caseId}`) % 2_147_483_647);
  for (const t of triples) assert.ok(promptsOf(t).length >= 1, 'each case made its call');
  // one of Camille's answers of the marked exchange is a case (A11.6: not both, the later one shows the earlier one)
  /** @type {string[]} */
  const answers = [MARKS.unique, MARKS.banter];
  const marked = /** @type {Triple} */ (triples.find((t) => answers.includes(t.real.join('\n'))));
  const asked = marked.real.join('\n') === MARKS.unique ? MARKS.question : MARKS.followUp;
  assert.ok(promptsOf(marked).every((p) => p.user.includes(asked) && !p.user.includes(marked.real.join('\n'))),
    'the case is composed from the prefix that stops before the answer');
  assert.ok(promptsOf(marked).every((p) => p.persona === 'exemple'));
  assert.ok(prompts.filter((p) => p.persona === 'exemple').some((p) => p.user.includes('Camille (toi)')));
  assert.ok(!all.includes('(bot)'), 'no human of the prefix is shown as a bot');
  assert.ok(!all.includes('(le vrai)'), 'the twin is away: his past lines are the persona\'s own');
});

test('generate: resumable (done cases are kept), --fresh starts over, --oracle-plan copies the real length', async () => {
  let calls = 0;
  // G10: answers whose first word the synthetic persons never open with (no opener quota: step 05's openers), all distinct
  const WORDS = ['tabouret', 'marmotte', 'citrouille', 'parapluie', 'locomotive', 'chaussette', 'pastèque', 'kangourou', 'trombone', 'escargot'];
  const stub = { responder: () => { calls++; return { choices: [WORDS[calls % WORDS.length]] }; } };
  const g1 = await generate(args({ name: 'gen-b', perPersona: 2 }), { stub });
  const first = calls;
  assert.ok(first > 0);
  assert.equal(g1.run.sessions.length, 1);
  assert.ok(g1.run.cost.requestsAllSessions > 0);
  const g2 = await generate(args({ name: 'gen-b', perPersona: 2, llm: 'cache' }), { stub });
  assert.equal(calls, first, 'nothing left to compose');
  // a replay that composes nothing keeps the first session's provenance and cost
  assert.equal(g2.run.llm, 'stub');
  assert.deepEqual(g2.run.sessions, g1.run.sessions);
  assert.equal(g2.run.cost.requestsAllSessions, g1.run.cost.requestsAllSessions);
  assert.equal(g2.run.createdAt, g1.run.createdAt);
  const g3 = await generate(args({ name: 'gen-b', perPersona: 3 }), { stub });
  assert.equal(g3.run.sessions.length, 2, 'more cases: a second session');
  const r = await generate(args({ name: 'gen-b', perPersona: 2, fresh: true, oraclePlan: true }), { stub });
  assert.ok(calls > first);
  const { triples } = readRun(r.dir);
  assert.equal(triples.length, 4);
  for (const t of triples) {
    assert.equal(t.plan?.oracle, true);
    assert.equal(t.plan?.bucket, t.bucket);
    assert.equal(t.plan?.parts, Math.min(4, t.real.length));
    // and the real reply's form
    assert.equal(t.plan?.gifOk, t.real.some((l) => /^\[gif: /.test(l)));
    assert.equal(t.plan?.emoteOnly, isEmoteOnly(t.real));
    // G7 repair 1: no balance under --oracle-plan (the real reply's laugh is the plan)
    assert.equal(t.plan?.laugh, replyStyleOf(t.real)?.laugh ?? false);
    assert.equal(t.plan?.drawn, undefined);
  }
  assert.ok(!fs.existsSync(path.join(r.dir, 'triples.partial.jsonl')));
});

test('--set: config-level ablations (validated, recorded), and a run folder is not resumed with other parameters', async () => {
  const a = parseArgs(['--name', 'x', '--set', 'retrieval.situational=0', '--set', 'retrieval.anchors=0']);
  assert.deepEqual(a.set, ['retrieval.situational=0', 'retrieval.anchors=0']);
  assert.deepEqual(parseArgs(['--name', 'x']).set, []);
  const g = evalConfig(null, D.dataDir, ['retrieval.situational=0', 'generation.n=1', 'llm.routes.reply.model=ministral-8b-latest']);
  assert.equal(g.retrieval.situational, 0);
  assert.equal(g.generation.n, 1);
  assert.equal(g.llm.routes.reply.model, 'ministral-8b-latest', 'a bare string value');
  assert.throws(() => evalConfig(null, D.dataDir, ['llm.routes.reply.model=modele-sans-prix']), /prix/);
  assert.throws(() => evalConfig(null, D.dataDir, ['retrieval.situationel=0']), /clé inconnue/);
  assert.throws(() => evalConfig(null, D.dataDir, ['retrieval.situational=-1']));
  assert.throws(() => evalConfig(null, D.dataDir, ['retrieval']), /chemin=valeur/);
  // the safety floor, paths and provider URLs are not ablation knobs
  for (const k of ['safety.moderation={}', 'paths.denylist="x.json"', 'llm.providers.mistral.baseUrl="http://127.0.0.1:1"', 'llm.budget.dailyUsd=100', 'modes.default="x"',
    'llm.providers.mistral.capabilities.moderation=false']) {
    assert.throws(() => evalConfig(null, D.dataDir, [k]), /non modifiable/, k);
  }
  assert.equal(evalConfig(null, D.dataDir, ['llm.providers.mistral.capabilities.n=false']).llm.providers.mistral.capabilities.n, false);

  const stub = { responder: () => ({ choices: ['ok'] }) };
  const base = await generate(args({ name: 'gen-set-base', perPersona: 2 }), { stub });
  const none = await generate(args({
    name: 'gen-set', perPersona: 2, set: ['retrieval.situational=0', 'retrieval.lowDataSituational=0', 'retrieval.anchors=0'],
  }), { stub });
  const shots = (/** @type {string} */ dir) => readRun(dir).triples.map((t) => /** @type {any} */ (t.scores)?.prompt?.shots ?? 0);
  assert.ok(shots(base.dir).some((n) => n > 0), 'the baseline has shots');
  assert.ok(shots(none.dir).every((n) => n === 0), 'no shot at all with the ablation');
  assert.deepEqual(none.run.overrides, ['retrieval.situational=0', 'retrieval.lowDataSituational=0', 'retrieval.anchors=0']);
  await assert.rejects(generate(args({ name: 'gen-set', perPersona: 2 }), { stub }), /autres paramètres/);
  await generate(args({ name: 'gen-set', perPersona: 2, fresh: true }), { stub });
});

test('generate: an LLM failure is a silence, never a crash; --llm live refuses to run under node --test', async () => {
  const r = await generate(args({ name: 'gen-c', perPersona: 1 }), { stub: { responder: () => ({ error: { status: 400 } }) } });
  const { triples } = readRun(r.dir);
  assert.ok(triples.every((t) => t.generated.kind === 'silence' && /^llm:/.test(String(t.generated.reason))));
  await assert.rejects(generate(args({ name: 'gen-d', llm: 'live', perPersona: 1 })), /pas d'accès réseau/);
});

test('A11.1: each case sees the persona\'s lines generated for its earlier cases as ownOutputs (case order)', async () => {
  const line = 'ce boss abuse';
  const r = await generate(args({ name: 'gen-own' }), { stub: { responder: () => ({ choices: [line] }) } });
  const { triples } = readRun(r.dir);
  for (const p of ['exemple', 'autre']) {
    const mine = triples.filter((t) => t.personaId === p);
    assert.ok(mine.length > 1);
    // the first case says it; every later case of the same persona would repeat it → rejected, then silence or (G9) one
    // of the person's short replies (the composer's last resort)
    assert.equal(mine.filter((t) => t.generated.kind === 'speak' && !t.scores?.fallbackShort).length, 1, p);
    assert.ok(mine.every((t) => t.generated.kind !== 'speak' || !t.scores?.fallbackShort || (t.generated.lines ?? []).join(' ').split(/\s+/).length <= 5), 'a short reply (its variants spelled out by the idiolect)');
  }
  const { ownOutputsBefore } = require('../../eval/generate');
  /** @type {any[]} */
  const cases = [{ caseId: 'a', personaId: 'x' }, { caseId: 'b', personaId: 'y' }, { caseId: 'c', personaId: 'x' }, { caseId: 'd', personaId: 'x' }];
  /** @type {Map<string, any>} */
  const done = new Map([
    ['a', { generated: { kind: 'speak', lines: ['l1', 'l2'] } }], ['b', { generated: { kind: 'speak', lines: ['autre'] } }],
    ['c', { generated: { kind: 'silence', reason: 'rien' } }],
  ]);
  assert.deepEqual(ownOutputsBefore(cases, done, cases[3]), ['l1', 'l2'], 'same persona, earlier cases only, oldest first');
  assert.deepEqual(ownOutputsBefore(cases, done, cases[0]), []);
  // G7: the same replies as messages per reply (the multi-message quota)
  const { ownReplyPartsBefore } = require('../../eval/generate');
  assert.deepEqual(ownReplyPartsBefore(cases, done, cases[3]), [2]);
  assert.deepEqual(ownReplyPartsBefore(cases, done, cases[0]), []);
});
