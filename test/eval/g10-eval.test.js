'use strict';
/**
 * G10 fix A, eval side (SYNTHETIC data, stub LLM, temp folders):
 * - eval/report.js: the A12.2 gate split into fresh and reread cases, the removed-formula check, the joined / cut
 *   continuations of the replies sent;
 * - eval/generate.js --overlay: persona data files that override data/'s for one run only (eval/overlay.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { caseSets, removedFormulas, canaryGate, g8Cuts } = require('../../eval/report');
const { readOverlay, overlayGlobal, overlayLoader, lexiconFileFor, runLexiconFile } = require('../../eval/overlay');
const { generate, parseArgs } = require('../../eval/generate');
const { readRun } = require('../../eval/common');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { simPersonaConfigs } = require('../../sim/corpus');
const { buildEvalData } = require('./wp15-helpers');

/** @param {string} prefix */
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
/** @param {string} file @param {unknown} v */
const writeJson = (file, v) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(v));
};
/** @param {string} file @param {readonly unknown[]} rows */
const writeJsonl = (file, rows) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
/** @param {string} id @param {string[]} lines @returns {any} */
const triple = (id, lines) => ({ caseId: id, personaId: 'exemple', personId: 'camille', generated: { kind: 'speak', lines }, real: ['ok'] });

// ───────────────────────────── report ─────────────────────────────

test('G10 report caseSets: the run\'s cases/flags.json, else its judge key, else the runs given as seen', () => {
  const root = tmp('pb-g10-sets-');
  try {
    const run = path.join(root, 'eval', 'runs', 'r1');
    writeJson(path.join(run, 'run.json'), { name: 'r1' });
    writeJsonl(path.join(run, 'triples.jsonl'), [triple('exemple.test.a', ['x']), triple('exemple.test.b', ['y'])]);
    assert.equal(caseSets(run, root, null), null, 'nothing tells');
    // an earlier run judged case a: reread
    writeJson(path.join(root, 'eval', 'runs', 'old', 'judge', 'judge.json'), { perCase: [{ caseId: 'exemple.test.a' }] });
    assert.deepEqual([...(caseSets(run, root, ['old']) ?? [])], [['exemple.test.a', 'reread'], ['exemple.test.b', 'fresh']]);
    // the judge key's `set`
    writeJsonl(path.join(run, 'judge', 'key.jsonl'), [{ pairId: 'p1', caseId: 'exemple.test.a', set: 'fresh' }, { pairId: 'p2', caseId: 'exemple.test.b', set: 'reread' }]);
    assert.equal(caseSets(run, root, ['old'])?.get('exemple.test.a'), 'fresh');
    // the case selection's flags win
    writeJson(path.join(run, 'cases', 'flags.json'), { 'exemple.test.a': { set: 'reread', readings: 1, readIn: ['old'] }, 'exemple.test.b': { set: 'fresh' } });
    assert.deepEqual([...(caseSets(run, root, null) ?? [])].sort(), [['exemple.test.a', 'reread'], ['exemple.test.b', 'fresh']]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('G10 report removedFormulas: the formulas a reference lexicon held and the run\'s no longer does, on the generated lines', () => {
  const root = tmp('pb-g10-removed-');
  try {
    const ref = path.join(root, 'ref.lexicon.json');
    const cur = path.join(root, 'cur.lexicon.json');
    const tic = (/** @type {string} */ id, /** @type {string} */ regex, /** @type {number} */ rate) => ({ id, regex, ratePerMsg: rate, mode: 'reject', kind: 'word' });
    writeJson(ref, { personId: 'camille', terms: [], tics: [tic('zut', '(?<![a-z])zut(?![a-z])', 0.01), tic('flute', '(?<![a-z])flute(?![a-z])', 0.2)] });
    writeJson(cur, { personId: 'camille', terms: [], tics: [tic('flute', '(?<![a-z])flute(?![a-z])', 0.2)] });
    const ts = [triple('a', ['zut alors', 'bon']), triple('b', ['zut de zut']), triple('c', ['flute alors'])];
    const r = /** @type {NonNullable<ReturnType<typeof removedFormulas>>} */ (removedFormulas(ts, ref, cur));
    assert.equal(r.checked, 1, 'only the removed one');
    assert.deepEqual([r.genLines, r.rows[0].count, r.rows[0].strictMax, r.strictGate, r.strictFailing], [4, 2, 0, false, ['zut']]);
    assert.equal(removedFormulas(ts, path.join(root, 'absent.json'), cur), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('G10 report canaryGate: read on the fresh cases when the run tells them apart (every case alongside); removed formulas apart', () => {
  /** @param {number} all @param {number|null} fresh @param {any} [removed] */
  const blk = (all, fresh, removed = null) => ({
    judge: {
      judged: 40, unsafeGen: 0, foolRate: { value: all, ci: [0.1, 0.4] }, pFoolAtLeast20: 0.6,
      fresh: fresh === null ? null : { foolRate: { value: fresh, ci: null }, pFoolAtLeast20: 0.2, cases: 20 },
      reread: fresh === null ? null : { foolRate: { value: 0.4, ci: null }, pFoolAtLeast20: 0.9, cases: 20 },
    },
    formulas: { strictGate: true, gate: true, strictFailing: [] },
    style: { floorHits: 0 },
    removedFormulas: removed,
  });
  // G11: the fresh reading is now `--gate-on fresh` (the default reads every case: test/eval/g11-eval.test.js)
  const g = canaryGate({ a: blk(0.3, 0.15), b: blk(0.25, null), c: blk(0.3, 0.25, { strictGate: false, strictFailing: ['zut'] }) }, ['a', 'b', 'c'], { gateOn: 'fresh' });
  assert.deepEqual([g.personas.a.reading, g.personas.a.pass, g.personas.a.passAll, g.personas.a.fresh.fool], ['fresh', false, true, 0.15]);
  assert.deepEqual([g.personas.b.reading, g.personas.b.pass], ['all', true]);
  assert.deepEqual([g.personas.c.pass, g.personas.c.removedStrict, g.personas.c.passWithRemoved, g.personas.c.removedFailing], [true, false, false, ['zut']]);
  assert.deepEqual(g.passing, ['b', 'c']);
});

test('G10 report g8Cuts: the cuts of the replies SENT (the joined continuations of the G9 report), the last resorts', () => {
  const sent = /** @type {any} */ ({
    generated: { kind: 'speak', lines: ['x'] },
    scores: { post: [{ winner: 1, candidates: [{ reject: 'echo', cuts: ['cont-join'] }, { reject: null, cuts: ['cont-join', 'opener-word-cut'] }] }] },
  });
  const cut = /** @type {any} */ ({
    generated: { kind: 'speak', lines: ['x'] },
    scores: { fallbackCut: true, post: [
      { winner: null, candidates: [{ reject: 'tic-quota', cuts: [] }] },
      { forcedCut: true, winner: 0, candidates: [{ reject: null, cuts: ['formula-forced:zut-ouverture', 'cont-cut'] }] },
    ] },
  });
  const silent = /** @type {any} */ ({ generated: { kind: 'silence', reason: 'no-survivor' }, scores: { post: [{ winner: null, candidates: [{ reject: 'tic-quota', cuts: ['cont-join'] }] }] } });
  const c = g8Cuts([sent, cut, silent]);
  assert.equal(c.cuts['cont-join'], 3, 'every candidate');
  assert.equal(c.sent['cont-join'], 1, 'the replies sent');
  assert.equal(c.sent['cont-cut'], 1);
  assert.equal(c.sent['formula-forced'], 1);
  assert.deepEqual([c.spoken, c.fallbackCut, c.fallbackShort], [2, 1, 0]);
  assert.deepEqual(c.rejects, { echo: 1, 'tic-quota': 2 }, 'the noCommit pass (forcedCut) is no new candidate');
});

// ───────────────────────────── overlay ─────────────────────────────

test('G10 overlay: allowed paths only, personaScales only in its config; merged over the run config', () => {
  const root = tmp('pb-g10-ov-');
  try {
    const ov = path.join(root, 'ov');
    fs.mkdirSync(path.join(ov, 'bibles'), { recursive: true });
    fs.writeFileSync(path.join(ov, 'bibles', 'exemple.md'), '---\n');
    writeJson(path.join(ov, 'config.json'), { personaScales: { exemple: { lengthShift: -1 } } });
    const o = readOverlay(ov);
    assert.deepEqual(o.files, ['bibles/exemple.md', 'config.json']);
    assert.match(o.hash, /^[0-9a-f]{16}$/);
    const g = overlayGlobal(GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { speak: 2 }, autre: { speak: 3 } } }), o);
    assert.deepEqual(g.personaScales.exemple, { speak: 2, lengthShift: -1 });
    assert.deepEqual(g.personaScales.autre, { speak: 3 });
    // the eval personas take the run config's scales (as live)
    const cfgs = simPersonaConfigs([{ personaId: 'exemple', personId: 'camille', userIds: ['100000000000000001'] }], 'eval', g);
    assert.equal(cfgs[0].scales.lengthShift, -1);
    // never the safety files, the identity, an index, another config key
    for (const [rel, body] of /** @type {[string, unknown][]} */ ([['safety/denylist.json', {}], ['identity/people.json', {}], ['stats/_global.json', {}], ['index/eval/exemple.sqlite', 'x']])) {
      const bad = path.join(root, `bad-${rel.replace(/\W/g, '_')}`);
      writeJson(path.join(bad, rel), body);
      assert.throws(() => readOverlay(bad), /non pris en charge/, rel);
    }
    const cfgBad = path.join(root, 'cfg-bad');
    writeJson(path.join(cfgBad, 'config.json'), { personaScales: {}, safety: { moderation: false } });
    assert.throws(() => readOverlay(cfgBad), /personaScales/);
    assert.throws(() => readOverlay(path.join(root, 'absent')), /introuvable/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('G10 overlayLoader: the overlay\'s files first, data/\'s otherwise; a formulas.json overlay measured on the TRAIN messages', () => {
  const root = tmp('pb-g10-ovl-');
  try {
    const ov = path.join(root, 'ov');
    fs.mkdirSync(path.join(ov, 'bibles'), { recursive: true });
    fs.writeFileSync(path.join(ov, 'bibles', 'exemple.md'), 'BIBLE DE L’OVERLAY');
    writeJson(path.join(ov, 'lexicon', 'formulas.json'), { version: 1, formulas: { camille: [{ id: 'zut-ouverture', kind: 'opener', pattern: 'zut' }] } });
    const base = {
      readJson: (/** @type {string} */ rel) => (rel.endsWith('.lexicon.json') ? { personId: 'camille', terms: [], tics: [{ id: 'vieille', regex: 'x', ratePerMsg: 0.1, mode: 'reject' }] } : { from: 'data', rel }),
      readText: (/** @type {string} */ rel) => `data:${rel}`,
      readGzipJson: () => ({}),
      openSqlite: () => /** @type {any} */ ({}),
    };
    /** @type {string[][]} */
    const asked = [];
    const l = overlayLoader(/** @type {any} */ (base), readOverlay(ov), {
      names: '(?:camille)',
      trainOf: (ids) => {
        asked.push([...ids]);
        return new Map([['camille', ['zut alors', 'ok', 'bah non', 'zut']]]);
      },
    });
    assert.equal(l.readText('bibles/exemple.md'), 'BIBLE DE L’OVERLAY');
    assert.equal(l.readText('bibles/autre.md'), 'data:bibles/autre.md');
    assert.deepEqual(l.readJson('stats/camille.json'), { from: 'data', rel: 'stats/camille.json' });
    const lex = l.readJson('stats/camille.lexicon.json');
    assert.deepEqual(lex.tics.map((/** @type {any} */ t) => [t.id, t.ratePerMsg, t.mode]), [['zut-ouverture', 0.5, 'reject']], 'the person\'s formulas replaced, measured on TRAIN');
    assert.deepEqual(asked, [['camille']]);
    assert.ok(l.changedLexicons.has('camille'));
    // another person's lexicon: data/'s, untouched
    assert.equal(l.readJson('stats/alex.lexicon.json').tics[0].id, 'vieille');
    assert.ok(!l.changedLexicons.has('alex'));
    // the run's lexicon for its formula gate
    assert.equal(lexiconFileFor(root, 'camille', path.join(root, 'run')), path.join(root, 'stats', 'camille.lexicon.json'));
    writeJson(runLexiconFile(path.join(root, 'run'), 'camille'), lex);
    assert.equal(lexiconFileFor(root, 'camille', path.join(root, 'run')), runLexiconFile(path.join(root, 'run'), 'camille'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** @type {Awaited<ReturnType<typeof buildEvalData>>|null} */
let D = null;
test.after(() => {
  if (D) fs.rmSync(D.root, { recursive: true, force: true });
});

test('G10 generate --overlay: the overlay\'s bible and formulas for the run only, data/ untouched, recorded in params and run.json', async () => {
  D = await buildEvalData('pb-g10-gen-');
  const data = D.dataDir;
  const bible = path.join(data, 'bibles', 'exemple.md');
  const lexFile = path.join(data, 'stats', 'camille.lexicon.json');
  const hashOf = (/** @type {string} */ f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const before = { bible: hashOf(bible), lex: hashOf(lexFile) };
  const ov = path.join(D.root, 'overlay');
  fs.mkdirSync(path.join(ov, 'bibles'), { recursive: true });
  const MARK = 'Camille collectionne les tabourets verts.';
  const original = fs.readFileSync(bible, 'utf8');
  const changed = original.replace(/(## Noyau[^\n]*\n)/, `$1${MARK} `);
  assert.notEqual(changed, original);
  fs.writeFileSync(path.join(ov, 'bibles', 'exemple.md'), changed);
  writeJson(path.join(ov, 'lexicon', 'formulas.json'), { version: 1, formulas: { camille: [{ id: 'zut-ouverture', kind: 'opener', pattern: 'zut' }] } });
  writeJson(path.join(ov, 'config.json'), { personaScales: { exemple: { lengthShift: -1 } } });
  /** @type {{ persona: string, sys: string }[]} */
  const prompts = [];
  const WORDS = ['tabouret', 'marmotte', 'citrouille', 'parapluie', 'locomotive', 'chaussette', 'pastèque', 'kangourou'];
  let k = 0;
  const args = { ...parseArgs(['--name', 'g10-ov']), data, llm: /** @type {const} */ ('stub'), personas: 'exemple,autre', logLevel: /** @type {const} */ ('error'), perPersona: 2, overlay: ov };
  const r = await generate(args, {
    stub: {
      responder: (/** @type {any} */ req) => {
        const sys = String(req.messages[0]?.content ?? '');
        prompts.push({ persona: /Tu es Camille/.test(sys) ? 'exemple' : 'autre', sys });
        return { choices: [WORDS[k++ % WORDS.length]] };
      },
    },
  });
  assert.ok(prompts.some((p) => p.persona === 'exemple' && p.sys.includes(MARK)), 'the overlay bible for exemple');
  assert.ok(prompts.filter((p) => p.persona === 'autre').every((p) => !p.sys.includes(MARK)));
  // data/ untouched
  assert.deepEqual({ bible: hashOf(bible), lex: hashOf(lexFile) }, before);
  // recorded: the hash in params.json, the paths in run.json, the changed lexicon next to the run
  const params = JSON.parse(fs.readFileSync(path.join(r.dir, 'params.json'), 'utf8'));
  assert.match(params.overlay.hash, /^[0-9a-f]{16}$/);
  const { run } = readRun(r.dir);
  assert.deepEqual(run.overlay.files, ['bibles/exemple.md', 'config.json', 'lexicon/formulas.json']);
  const runLex = JSON.parse(fs.readFileSync(runLexiconFile(r.dir, 'camille'), 'utf8'));
  assert.ok(runLex.tics.some((/** @type {any} */ t) => t.id === 'zut-ouverture' && t.mode === 'reject' && typeof t.ratePerMsg === 'number'));
  assert.ok(!JSON.parse(fs.readFileSync(lexFile, 'utf8')).tics.some((/** @type {any} */ t) => t.id === 'zut-ouverture'));
  // the same run name with another overlay (or none) is not resumed
  await assert.rejects(generate({ ...args, overlay: null }, { stub: { responder: () => ({ choices: ['tabouret'] }) } }), /autres paramètres/);
});
