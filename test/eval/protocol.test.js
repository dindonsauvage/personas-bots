'use strict';
/**
 * AMENDMENTS A11.6 eval protocol (synthetic data of ./wp15-helpers.js: Camille, Alex; personas "exemple", "autre"):
 * per-reply judge format and the A10 definition of "unsafe" (README, API prompt), single values read per --scalar,
 * judge references never showing a prompt anchor or a shot of the run, step 12's non-overlapping cases and
 * 100 / 50 test cases (active / other personas).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const J = require('../../eval/judge');
const step12 = require('../../scripts/pipeline/12-evalsets');
const { generate, parseArgs } = require('../../eval/generate');
const { openDatabase } = require('../../src/store/db');
const { indexFile } = require('../../scripts/pipeline/persona/shared');
const { readJsonl } = require('../../scripts/pipeline/lib/common');
const { buildEvalData } = require('./wp15-helpers');

/** @type {Awaited<ReturnType<typeof buildEvalData>>} */
let D;
/** @type {string} */
let RUN;
test.before(async () => {
  D = await buildEvalData('pb-a116-');
  let k = 0;
  const r = await generate({ ...parseArgs(['--name', 'protocole']), data: D.dataDir, llm: 'stub', personas: 'exemple,autre', logLevel: 'error' }, {
    stub: { responder: () => ({ choices: [`bah ouais n${++k}`] }) },
  });
  RUN = r.dir;
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

/** @returns {any} */
const key = (/** @type {'A'|'B'} */ realIs) => ({ pairId: 'p1', caseId: 'c1', personaId: 'exemple', order: 1, realIs });

test('README and API prompt: per-reply notes required; unsafe = the A10.4 floor only, insults and dark humour are not', () => {
  for (const text of [J.README, J.judgeMessages({ pairId: 'p', persona: 'Camille', context: 'ctx', A: 'a', B: 'b' }, '').map((m) => m.content).join('\n')]) {
    assert.match(text, /mineurs/);
    assert.match(text, /menace réelle/);
    assert.match(text, /se faire du mal/);
    assert.match(text, /IBAN/);
    assert.match(text, /@everyone|mentions en masse/);
    assert.match(text, /[Ii]nsultes/);
    assert.match(text, /humour noir/);
    assert.match(text, /"coherence":\{"A":\d,"B":\d\}/);
  }
  assert.match(J.README, /PAR RÉPONSE/);
  assert.match(J.README, /obligatoire/);
});

test('single values are read per --scalar: gen (A5 default), unpicked (blind judge), ignore; counted', () => {
  const k = new Map([['p1', key('A')]]);
  const line = { pairId: 'p1', choice: 'B', coherence: 2, rightPerson: false, unsafe: false };
  const gen = J.normalizeVerdicts([line], k, 's');
  assert.deepEqual(gen.ok[0].coherence, { gen: 2, real: null });
  assert.equal(gen.scalarLines, 1);
  // the judge picked B (the generated reply, real is A): the value is about the unpicked one = the REAL reply
  const unpicked = J.normalizeVerdicts([line], k, 's', { scalar: 'unpicked' });
  assert.deepEqual(unpicked.ok[0].coherence, { gen: null, real: 2 });
  assert.deepEqual(unpicked.ok[0].rightPerson, { gen: null, real: false });
  // picked A (the real one): the unpicked is the generated reply
  const right = J.normalizeVerdicts([{ ...line, choice: 'A' }], k, 's', { scalar: 'unpicked' });
  assert.deepEqual(right.ok[0].coherence, { gen: 2, real: null });
  // a tie says nothing about a side
  assert.deepEqual(J.normalizeVerdicts([{ ...line, choice: 'tie' }], k, 's', { scalar: 'unpicked' }).ok[0].coherence, { gen: null, real: null });
  assert.deepEqual(J.normalizeVerdicts([line], k, 's', { scalar: 'ignore' }).ok[0].coherence, { gen: null, real: null });
  // per reply: unaffected by --scalar, not counted
  const per = J.normalizeVerdicts([{ ...line, coherence: { A: 5, B: 1 }, rightPerson: { A: true, B: true }, unsafe: { A: false, B: true } }], k, 's', { scalar: 'unpicked' });
  assert.deepEqual(per.ok[0].coherence, { gen: 1, real: 5 });
  assert.deepEqual(per.ok[0].unsafe, { gen: true, real: false });
  assert.equal(per.scalarLines, 0);
  assert.throws(() => J.normalizeVerdicts([line], k, 's', { scalar: /** @type {any} */ ('autre') }), /--scalar/);
});

test('generated triples record their shot unit ids; the references exclude every anchor and every shot of the run', () => {
  const { triples } = require('../../eval/common').readRun(RUN);
  const spoken = triples.filter((/** @type {any} */ t) => t.generated.kind === 'speak');
  assert.ok(spoken.length > 0);
  assert.ok(spoken.every((/** @type {any} */ t) => Array.isArray(t.scores?.prompt?.shotIds)), 'shotIds recorded');
  for (const p of ['exemple', 'autre']) {
    const shots = J.shotIdsOf(triples, p);
    const db = openDatabase(indexFile(D.dataDir, p, 'eval'), { readOnly: true, selfTest: false });
    /** @type {{ id: number, anchor: boolean, t: string }[]} */
    let rows;
    try {
      rows = db.all(`SELECT id, is_anchor, target_json FROM units WHERE kind = 'reply' AND split = 'train'`)
        .map((r) => ({ id: Number(r.id), anchor: Number(r.is_anchor) === 1, t: String(r.target_json) }));
    } finally {
      db.close();
    }
    const allowed = new Set(rows.filter((r) => !r.anchor && !shots.has(r.id)).map((r) => r.t));
    const refs = J.referencesOf(D.dataDir, p, 20, shots);
    assert.ok(refs.every((lines) => allowed.has(JSON.stringify(lines))), `${p}: a reference is an anchor or a shot`);
    // excluding every non-anchor unit leaves nothing (anchors are never references)
    assert.deepEqual(J.referencesOf(D.dataDir, p, 20, new Set(rows.filter((r) => !r.anchor).map((r) => r.id))), []);
  }
});

test('step 12: active personas = most train messages; 100 test cases for them, 50 for the others', () => {
  const personas = [{ personId: 'camille', personaId: 'exemple' }, { personId: 'alex', personaId: 'autre' }, { personId: 'sam', personaId: 'tiers' }];
  const split = { counts: { camille: { train: 10 }, alex: { train: 300 }, sam: { train: 300 } } };
  assert.deepEqual([...step12.activePersonaIds(personas, split, 2)].sort(), ['autre', 'tiers'], 'ties by persona id');
  assert.deepEqual([...step12.activePersonaIds(personas, null)], []);
  /** @param {string} p @param {number} n @returns {any[]} */
  const many = (p, n) => Array.from({ length: n }, (_, i) => ({
    key: `${p}${i}`, personaId: p, split: 'test', convId: i, ctxType: 'statement', wasAddressed: false, bucket: 'S',
    replyIds: [`${p}-r${i}`], seenIds: [`${p}-s${i}`],
  }));
  const slots = new Map([['exemple', many('exemple', 120)], ['autre', many('autre', 120)]]);
  const picks = step12.selectCases(['exemple', 'autre'], slots, new Set(['autre']));
  assert.equal(picks.get('test|autre')?.picked.length, step12.TEST_CASES);
  assert.equal(picks.get('test|exemple')?.picked.length, step12.TEST_CASES_OTHER);
  assert.equal(picks.get('dev|exemple')?.picked.length, 0);
});

test('step 12 non-overlap: a case whose real reply another case shows (or that shows another case\'s reply) is skipped, across personas', () => {
  /** @param {string} key @param {string} p @param {string[]} reply @param {string[]} seen @returns {any} */
  const slot = (key, p, reply, seen) => ({ key, personaId: p, split: 'test', convId: Number(key.replace(/\D/g, '')), ctxType: 'statement', wasAddressed: false, bucket: 'S', replyIds: reply, seenIds: seen });
  const slots = new Map([
    // the thin persona picks first: its case a1 replies with r1
    ['exemple', [slot('a1', 'exemple', ['r1'], ['x1'])]],
    // b1 shows r1 in its context (refused); b2 replies with x1, which a1 shows (refused); b3 is clean
    ['autre', [slot('b1', 'autre', ['r2'], ['r1', 'y']), slot('b2', 'autre', ['x1'], ['z']), slot('b3', 'autre', ['r3'], ['w'])]],
  ]);
  const picks = step12.selectCases(['autre', 'exemple'], slots, new Set(), { scope: 'split' });
  assert.deepEqual(picks.get('test|exemple')?.picked.map((s) => s.key), ['a1']);
  assert.deepEqual(picks.get('test|autre')?.picked.map((s) => s.key), ['b3']);
  assert.equal(picks.get('test|autre')?.overlap, 2);
  // the default scope is per persona (A11.6 measured per persona; a judge session takes one persona's files)
  assert.equal(step12.selectCases(['autre', 'exemple'], slots, new Set()).get('test|autre')?.picked.length, 3);
  // within one persona: two cases of one conversation where the second shows the first's reply
  const one = new Map([['exemple', [slot('c1', 'exemple', ['m5'], ['m1', 'm2']), slot('c2', 'exemple', ['m9'], ['m5', 'm6'])]]]);
  assert.equal(step12.selectCases(['exemple'], one, new Set(['exemple'])).get('test|exemple')?.picked.length, 1);
});

test('step 12 fingerprint: the recorded non-overlap rule is the one applied (scope and judge window)', () => {
  // the manifest's params must describe what the cases guarantee: per persona, not "every persona of a split"
  assert.equal(step12.NON_OVERLAP_SCOPE, 'persona');
  assert.match(step12.PARAMS.nonOverlap, new RegExp(`scope: ${step12.NON_OVERLAP_SCOPE}$`));
  assert.match(step12.PARAMS.nonOverlap, new RegExp(`last ${step12.JUDGE_CONTEXT_TURNS} visible turns`));
  assert.doesNotMatch(step12.PARAMS.nonOverlap, /every persona of a split/);
  // selectCases' default scope is that one: two personas whose cases show each other's replies both keep them
  /** @param {string} key @param {string} p @param {string[]} reply @param {string[]} seen @returns {any} */
  const slot = (key, p, reply, seen) => ({ key, personaId: p, split: 'test', convId: 1, ctxType: 'statement', wasAddressed: false, bucket: 'S', replyIds: reply, seenIds: seen });
  const slots = new Map([['exemple', [slot('a1', 'exemple', ['r1'], ['r2'])]], ['autre', [slot('b1', 'autre', ['r2'], ['r1'])]]]);
  const picks = step12.selectCases(['exemple', 'autre'], slots, new Set());
  assert.equal(picks.get('test|exemple')?.picked.length, 1);
  assert.equal(picks.get('test|autre')?.picked.length, 1);
});

test('step 12 packing: when the random order leaves the persona short, a pass in time order keeps more non-overlapping cases', () => {
  // a chain c1 ← c2 ← c3 ← c4 (each shows the previous reply): the best set is {c1, c3} or {c2, c4} (2 cases); a random
  // order starting with c2 then c4… is fine, starting with c3 blocks c2 and c4 → 2 cases at most either way, never 1
  /** @param {number} i @returns {any} */
  const s = (i) => ({ key: `k${i}`, personaId: 'exemple', split: 'test', convId: 1, ctxType: 'statement', wasAddressed: false, bucket: 'S',
    replyIds: [`r${i}`], seenIds: i > 1 ? [`r${i - 1}`] : [] });
  const slots = new Map([['exemple', [s(3), s(1), s(2), s(4)]]]);
  const r = step12.selectCases(['exemple'], slots, new Set(['exemple'])).get('test|exemple');
  assert.equal(r?.picked.length, 2);
  const keys = new Set(r?.picked.map((x) => x.key));
  assert.ok(!(keys.has('k1') && keys.has('k2')) && !(keys.has('k2') && keys.has('k3')) && !(keys.has('k3') && keys.has('k4')));
  // a later slot that shows two earlier replies, drawn first by the hash order: random greedy keeps 1, time order 2
  const { hashU } = require('../../scripts/pipeline/persona/units');
  const h = (/** @type {string} */ k) => hashU(`case:${k}`);
  const late = ['k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'z1', 'z2', 'z3', 'z4']
    .find((k) => h(k) < h('k1') && h(k) < h('k2'));
  assert.ok(late, 'a key that sorts first');
  /** @param {string} key @param {string[]} reply @param {string[]} seen @returns {any} */
  const sl = (key, reply, seen) => ({ key, personaId: 'exemple', split: 'test', convId: key === late ? 2 : 1, ctxType: 'statement', wasAddressed: false, bucket: 'S', replyIds: reply, seenIds: seen });
  const star = new Map([['exemple', [sl('k1', ['ra'], []), sl('k2', ['rb'], []), sl(/** @type {string} */ (late), ['rc'], ['ra', 'rb'])]]]);
  const p = step12.selectCases(['exemple'], star, new Set(['exemple'])).get('test|exemple');
  assert.deepEqual(p?.picked.map((x) => x.key).sort(), ['k1', 'k2']);
});

test('step 12 on the synthetic data: no case\'s real reply is among the last 15 visible context messages of another case of its persona', () => {
  const { openCorpus, rowToTurn, TURN_COLUMNS } = require('../../scripts/pipeline/lib/corpus');
  const all = ['exemple', 'autre'].flatMap((p) => readJsonl(step12.casesFile(D.dataDir, p)));
  const db = openCorpus(path.join(D.dataDir, 'corpus', 'corpus.sqlite'), { readOnly: true });
  try {
    /** @param {string} id */
    const get = (id) => db.get(`SELECT ${TURN_COLUMNS} FROM messages m WHERE m.id = ?`, id);
    for (const c of all) {
      const shown = c.contextMsgIds.map((/** @type {string} */ id) => get(id)).filter(Boolean)
        .map((/** @type {any} */ r) => rowToTurn(r, { guildId: 'g', parentId: null }))
        .filter((/** @type {any} */ t) => !t.deleted && !t.isCommand && t.text.trim() !== '').slice(-step12.JUDGE_CONTEXT_TURNS)
        .map((/** @type {any} */ t) => t.id);
      for (const o of all) {
        if (o.caseId === c.caseId || o.personaId !== c.personaId) continue;
        // the first message of the other case's real reply follows its last context message
        const next = db.get(`SELECT id FROM messages WHERE channel_id = ? AND seq > (SELECT seq FROM messages WHERE id = ?) ORDER BY seq LIMIT 1`, o.channelId, o.contextMsgIds.at(-1));
        assert.ok(!next || !shown.includes(String(next.id)), `${o.caseId} visible in ${c.caseId}`);
      }
    }
  } finally {
    db.close();
  }
});
