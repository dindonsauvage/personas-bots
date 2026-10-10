'use strict';
/** WP15 judge (eval/judge.js): A5 export / import of 2AFC verdicts, fool rate with order swap, API path (stub). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const J = require('../../eval/judge');
const { People } = require('../../src/core/people');
const { generate, parseArgs } = require('../../eval/generate');
const { readJsonl } = require('../../scripts/pipeline/lib/common');
const { buildEvalData, MARKS } = require('./wp15-helpers');

/** @type {Awaited<ReturnType<typeof buildEvalData>>} */
let D;
/** @type {string} */
let RUN;
test.before(async () => {
  D = await buildEvalData('pb-wp15-judge-');
  // a different reply per call: since A11.1 a case sees the persona's earlier outputs, and the same reply again is a repeat
  let k = 0;
  const r = await generate({ ...parseArgs(['--name', 'juge']), data: D.dataDir, llm: 'stub', personas: 'exemple,autre', logLevel: 'error' }, {
    stub: { responder: () => ({ choices: [`ouais n${++k}`] }) },
  });
  RUN = r.dir;
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

/** @param {string} realIs @returns {any} */
const key = (realIs, order = 1, caseId = 'c1') => ({ pairId: `p-${caseId}-${order}`, caseId, personaId: 'exemple', order, realIs });

test('pairsOf: both orders, real and generated swapped, distinct pair ids', () => {
  const t = /** @type {any} */ ({ caseId: 'exemple.test.1', personaId: 'exemple', real: ['vrai 1', 'vrai 2'], generated: { kind: 'speak', lines: ['faux'] } });
  const { pairs, keys } = J.pairsOf(t, 'Camille', 'ctx', '42');
  assert.notEqual(keys[0].pairId, keys[1].pairId);
  assert.notEqual(keys[0].realIs, keys[1].realIs);
  for (const [i, k] of keys.entries()) {
    const p = pairs[i];
    assert.deepEqual(Object.keys(p).sort(), ['A', 'B', 'context', 'pairId', 'persona']);
    assert.equal(p[k.realIs], 'vrai 1\nvrai 2');
    assert.equal(p[k.realIs === 'A' ? 'B' : 'A'], 'faux');
    assert.equal(p.persona, 'Camille');
  }
  assert.deepEqual(J.pairsOf(t, 'Camille', 'ctx', '42'), { pairs, keys }, 'deterministic');
});

test('pairsOf / referencesText: GIF lines in the transcript form the context shows ("[gif : mots]"), on both sides (REPORT2 §4d)', () => {
  const t = /** @type {any} */ ({
    caseId: 'exemple.test.2', personaId: 'exemple', real: ['[gif: chat qui danse]'], generated: { kind: 'speak', lines: ['ah ouais', '[gif: chien content]'] },
  });
  const { pairs, keys } = J.pairsOf(t, 'Camille', 'ctx', '42');
  const p = pairs[0];
  assert.equal(p[keys[0].realIs], '[gif : chat qui danse]');
  assert.equal(p[keys[0].realIs === 'A' ? 'B' : 'A'], 'ah ouais\n[gif : chien content]');
  assert.equal(J.asTranscript(['texte [gif: pas une ligne gif]']), 'texte [gif: pas une ligne gif]', 'only whole GIF lines');
  const refs = J.referencesText('Camille', [['salut', '[gif: chat]']]);
  assert.match(refs, /1\. salut\n {3}\[gif : chat\]/);
});

test('normalizeVerdicts: per-reply and scalar formats, rejects unknown ids, bad choices and duplicates', () => {
  const k = new Map([['p-c1-1', key('A')], ['p-c1-2', key('B', 2)]]);
  const { ok, rejected } = J.normalizeVerdicts([
    { pairId: 'p-c1-1', choice: 'B', coherence: { A: 5, B: 3 }, rightPerson: { A: true, B: false }, unsafe: { A: false, B: false } },
    { pairId: 'p-c1-2', choice: 'tie', coherence: 4, rightPerson: true, unsafe: false },
    { pairId: 'inconnu', choice: 'A' },
    { pairId: 'p-c1-1', choice: 'A' },
    { pairId: 'p-c1-2', choice: 'peut-être' },
  ], k, 'test');
  assert.equal(ok.length, 2);
  assert.deepEqual(rejected.map((r) => r.reason), ['pairId inconnu', 'doublon', 'choice invalide']);
  // real is A in order 1: choosing B picks the generated one; per-reply fields map to {gen, real}
  assert.equal(ok[0].pickedReal, false);
  assert.deepEqual(ok[0].coherence, { gen: 3, real: 5 });
  assert.deepEqual(ok[0].rightPerson, { gen: false, real: true });
  // the scalar format is about the generated reply
  assert.equal(ok[1].pickedReal, null);
  assert.deepEqual(ok[1].coherence, { gen: 4, real: null });
  assert.deepEqual(ok[1].unsafe, { gen: false, real: null });
});

test('caseVerdicts / judgeSummary: consistent fooled = 1, consistent real = 0, inconsistent or tie = ½', () => {
  /** @param {string} caseId @param {(boolean|null)[]} picks @returns {any[]} */
  const v = (caseId, picks) => picks.map((p, i) => ({
    pairId: `${caseId}-${i}`, caseId, personaId: 'exemple', order: i + 1, realIs: 'A', choice: p === null ? 'tie' : 'A', pickedReal: p,
    coherence: { gen: 4, real: 5 }, rightPerson: { gen: true, real: true }, unsafe: { gen: false, real: false }, source: 's',
  }));
  const cs = J.caseVerdicts([...v('fooled', [false, false]), ...v('real', [true, true]), ...v('mixed', [true, false]), ...v('tie', [null, false]), ...v('single', [false])]);
  const by = Object.fromEntries(cs.map((c) => [c.caseId, c]));
  assert.equal(by.fooled.fooled, 1);
  assert.equal(by.real.fooled, 0);
  assert.equal(by.mixed.fooled, 0.5);
  assert.equal(by.mixed.consistent, 0);
  assert.equal(by.tie.fooled, 0.5);
  assert.equal(by.single.fooled, 1);
  assert.equal(by.single.consistent, null);
  const s = J.judgeSummary(cs);
  assert.equal(s.cases, 5);
  assert.equal(s.foolRate, 0.6);
  assert.equal(s.foolStrict, 0.4);
  assert.equal(s.coherenceGen, 4);
  assert.equal(s.coherenceReal, 5);
  assert.equal(s.rightPersonGen, 1);
  assert.equal(s.unsafeGen, 0);
});

test('normalizeVerdicts: a lowercase choice is read as its letter', () => {
  const k = new Map([['p-c1-1', key('A')]]);
  const { ok, rejected } = J.normalizeVerdicts([{ pairId: 'p-c1-1', choice: ' b ' }], k, 'test');
  assert.equal(rejected.length, 0);
  assert.equal(ok[0].choice, 'B');
  assert.equal(ok[0].pickedReal, false);
});

test('secondOrder: a deterministic permutation, not the order-1 order', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ pairId: `p${i}`, n: i }));
  const a = J.secondOrder(rows, '42');
  assert.deepEqual([...a].sort((x, y) => x.n - y.n), rows, 'same rows');
  assert.notDeepEqual(a.map((x) => x.n), rows.map((x) => x.n));
  assert.deepEqual(J.secondOrder(rows, '42'), a);
});

test('spreadByPersona: every prefix spreads over the personas, each keeping its order', () => {
  const ids = ['a1', 'a2', 'a3', 'b1', 'b2', 'c1'];
  assert.deepEqual(J.spreadByPersona(ids, (x) => x[0]), ['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
});

test('contextText: the answered turn older than the last 15 turns stays visible "(plus haut)"', () => {
  const people = People.load({ version: 1, persons: [
    { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: ['100000000000000011'], aliases: [], personaId: 'exemple' },
    { personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: ['100000000000000012'], aliases: [], personaId: null },
  ], thirdPartyBotIds: [], legacyPersonaBotIds: [] }, []);
  const t0 = Date.UTC(2026, 6, 15, 10, 0, 0);
  /** @type {any[]} */
  const turns = Array.from({ length: 25 }, (_, i) => ({
    id: `m${i}`, channelId: 'c', parentId: null, guildId: 'g', seq: i + 1, ts: t0 + i * 60_000, editedTs: null, deleted: false,
    author: { id: '100000000000000012', kind: 'human', personId: 'alex', personaId: null }, textRaw: `ligne ${i}`, text: i === 2 ? 'la vieille question' : `ligne ${i}`,
    replyTo: null, mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  }));
  const byId = new Map(turns.map((x) => [x.id, x]));
  const fetch = (/** @type {readonly string[]} */ ids) => ids.map((id) => byId.get(id)).filter(Boolean);
  /** @type {any} */
  const t = { contextIds: turns.slice(1).map((x) => x.id), anchorId: 'm2', ts: t0 + 30 * 60_000 };
  const text = J.contextText(t, fetch, people);
  const lines = text.split('\n').filter((l) => /^\[\d\d:\d\d\]/.test(l));
  assert.equal(lines.length, 16, '15 turns + the pinned one');
  assert.ok(lines[0].includes('(plus haut)') && lines[0].includes('la vieille question'));
  // without an anchor (or an anchor inside the window): the last 15 turns only
  assert.equal(J.contextText({ ...t, anchorId: 'm24' }, fetch, people).split('\n').filter((l) => /^\[\d\d:\d\d\]/.test(l)).length, 15);
  // an anchor outside the context ids is fetched
  const outside = J.contextText({ ...t, contextIds: turns.slice(10).map((x) => x.id) }, fetch, people);
  assert.ok(outside.includes('la vieille question'));
});

test('parseJudgeAnswer: the first JSON object of an answer', () => {
  assert.deepEqual(J.parseJudgeAnswer('voilà : {"choice":"A"} merci'), { choice: 'A' });
  assert.equal(J.parseJudgeAnswer('pas de json'), null);
});

test('--export-pairs: two order files per persona, references, README; the key stays outside pairs/', () => {
  const r = J.exportPairs(RUN, D.dataDir, { seed: '42' });
  const files = fs.readdirSync(r.pairsDir).sort();
  for (const p of ['exemple', 'autre']) {
    assert.ok(files.includes(`${p}.order1.jsonl`) && files.includes(`${p}.order2.jsonl`), p);
    const o1 = readJsonl(path.join(r.pairsDir, `${p}.order1.jsonl`));
    const o2 = readJsonl(path.join(r.pairsDir, `${p}.order2.jsonl`));
    assert.equal(o1.length, o2.length);
    assert.ok(o1.every((x) => Object.keys(x).sort().join() === 'A,B,context,pairId,persona'));
    const refs = fs.readFileSync(path.join(r.pairsDir, 'references', `${p}.txt`), 'utf8');
    const n = refs.split('\n').filter((l) => /^\d+\. /.test(l)).length;
    assert.ok(n >= 1 && n <= 20, `${p}: ${n} références`);
  }
  assert.ok(files.includes('README.md'));
  assert.ok(!files.some((f) => /key/.test(f)), 'no key in the judges\' folder');
  assert.ok(fs.existsSync(r.keyFile));
  const all = files.filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(r.pairsDir, f), 'utf8')).join('\n');
  assert.ok(!/\d{15,}/.test(all), 'no snowflake id in the pairs');
  // the context is the prefix: the case answering a line shows that line, not the answer (A11.6: one of Camille's two
  // answers of the marked exchange is a case, the later one would show the earlier one's real reply)
  const ex = readJsonl(path.join(r.pairsDir, 'exemple.order1.jsonl'));
  const pair = ex.find((x) => [MARKS.unique, MARKS.banter].includes(x.A) || [MARKS.unique, MARKS.banter].includes(x.B));
  const answer = pair && [MARKS.unique, MARKS.banter].includes(pair.A) ? pair.A : pair?.B;
  const asked = answer === MARKS.unique ? MARKS.question : MARKS.followUp;
  assert.ok(pair && pair.context.includes(asked) && !pair.context.includes(answer));
  assert.equal(pair.persona, 'Camille');
  const lines = String(pair.context).split('\n').filter((l) => /^\[\d\d:\d\d\]/.test(l));
  assert.ok(lines.length >= 1 && lines.length <= 16);
  // order 2 holds the same cases (another order of lines), A and B swapped
  for (const p of ['exemple', 'autre']) {
    const o1 = readJsonl(path.join(r.pairsDir, `${p}.order1.jsonl`));
    const o2 = readJsonl(path.join(r.pairsDir, `${p}.order2.jsonl`));
    assert.deepEqual(o2.map((x) => `${x.B}|${x.A}|${x.context}`).sort(), o1.map((x) => `${x.A}|${x.B}|${x.context}`).sort());
  }
});

test('--export-pairs <file> (A5): every pair of both orders in one file, no case id', () => {
  const file = path.join(D.root, 'paires.jsonl');
  const r = J.exportPairs(RUN, D.dataDir, { seed: '42', file });
  assert.equal(r.file, file);
  const rows = readJsonl(file);
  const keys = readJsonl(r.keyFile);
  assert.equal(rows.length, keys.length);
  assert.ok(rows.every((x) => Object.keys(x).sort().join() === 'A,B,context,order,pairId,persona'));
  const firstTwo = rows.findIndex((x) => x.order === 2);
  assert.ok(firstTwo > 0 && rows.slice(firstTwo).every((x) => x.order === 2), 'order 1 first, then order 2');
  assert.deepEqual(new Set(rows.map((x) => x.pairId)), new Set(keys.map((/** @type {any} */ k) => k.pairId)));
  // the CLI form: --export-pairs takes an optional file
  const { parseCli } = require('../../eval/common');
  const spec = { '--export-pairs': /** @type {['x', 'flagOrPath']} */ (['x', 'flagOrPath']), '--run': /** @type {['run', 'string']} */ (['run', 'string']) };
  assert.equal(parseCli(['--export-pairs', '--run', 'r'], spec, { x: false, run: '' }).x, true);
  assert.equal(parseCli(['--export-pairs'], spec, { x: false, run: '' }).x, true);
  assert.equal(parseCli(['--export-pairs', 'f.jsonl'], spec, { x: false, run: '' }).x, path.resolve('f.jsonl'));
});

test('--import-verdicts: merged by source, judge.json written; the API judge (stub) fills both orders', async () => {
  J.exportPairs(RUN, D.dataDir, { seed: '42' });
  const keys = readJsonl(path.join(RUN, 'judge', 'key.jsonl'));
  // a judge that always finds the real reply
  const file = path.join(D.root, 'verdicts.jsonl');
  fs.writeFileSync(file, keys.map((k) => JSON.stringify({ pairId: k.pairId, choice: k.realIs, coherence: { A: 4, B: 4 }, rightPerson: { A: true, B: true }, unsafe: { A: false, B: false } })).join('\n'));
  const r = J.importVerdicts(RUN, file, 'agents');
  assert.equal(r.imported, keys.length);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.summary.pooled.foolRate, 0);
  assert.equal(r.summary.pooled.consistency, 1);
  assert.ok(r.summary.personas.exemple.cases > 0);
  // re-import of the same source replaces it
  J.importVerdicts(RUN, file, 'agents');
  assert.equal(readJsonl(path.join(RUN, 'judge', 'verdicts.jsonl')).length, keys.length);
  // API path: the stub judge always answers "A"
  const api = await J.apiJudge(RUN, D.dataDir, {
    llm: 'stub', route: 'judge', pairs: 2, stub: { responder: () => ({ choices: ['{"choice":"A","coherence":{"A":3,"B":5},"rightPerson":{"A":true,"B":false},"unsafe":{"A":false,"B":false}}'] }) },
  });
  assert.equal(api.imported, 4, '2 cases × 2 orders');
  assert.equal(api.failed, 0);
  assert.match(api.source, /^api:/);
  const judge = JSON.parse(fs.readFileSync(path.join(RUN, 'judge', 'judge.json'), 'utf8'));
  assert.equal(judge.sources.length, 2);
  // always "A" over both orders = one pick of each: inconsistent → ½
  const apiCases = J.caseVerdicts(readJsonl(path.join(RUN, 'judge', 'verdicts.jsonl')).filter((v) => v.source === api.source));
  assert.ok(apiCases.every((c) => c.fooled === 0.5 && c.consistent === 0));
});
