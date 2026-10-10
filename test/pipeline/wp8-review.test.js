'use strict';
/**
 * WP8 review fixes, on the SYNTHETIC export (fictional Camille, Alex, Sam; invented lines only):
 * - step 07: a red-line rule spanning the parts of one burst, or a context turn and the reply, excludes the unit (and,
 *   for a session flag, the whole conversation); an explicit reply to a bot's output is not a unit; a message
 *   without a split stays out of the eval index; a person without a char LM gets uniform typicality;
 * - channel kinds come from data/config.json first (the live Director's rules, A8.6);
 * - steps 06 and 11 apply data/safety/denylist.json (no private term among tics, terms or GIF words);
 * - step 09 samples its real replies from the eval (train-only) indexes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const step06 = require('../../scripts/pipeline/06-lexicon');
const step07 = require('../../scripts/pipeline/07-units');
const step09 = require('../../scripts/pipeline/09-assistantese');
const step11 = require('../../scripts/pipeline/11-gifs');
const { channelKindSource, personasOf } = require('../../scripts/pipeline/persona/shared');
const { DEFAULT_CHANNEL_KINDS } = require('../../src/core/channelKinds');
const { buildData, appendToGeneral, stepCtx, START, LINES, U, CH } = require('./wp8-helpers');
const { msg, tempDir, DAY, MIN } = require('./helpers');

/** Invented lines with a known fate (all in the train period). */
const R = Object.freeze({
  // a private two-word term split over the two parts of one burst: no single message carries it
  burst1: 'on parle du projet',
  burst2: 'zephyr demain ?',
  laterQ: 'on se fait une partie ?',
  laterA: 'carrément je suis chaud',
  // a phone number split between a context turn and the reply: neither message alone is PII
  phoneCtx: 'note le numero 06 12',
  phoneReply: "34 56 78 c'est bon",
  // an explicit reply to a legacy bot's output
  botText: 'texte du vieux bot',
  botReply: 'bien vu le vieux bot franchement',
  term: 'projet zephyr',
});

/** @param {string} jsonDir */
function augment(jsonDir) {
  const h = 3_600_000;
  const t1 = START + 12 * DAY + 14 * h;
  const t2 = START + 17 * DAY + 14 * h;
  const t3 = START + 22 * DAY + 14 * h;
  const bot = msg(U.oldbot, t3 + MIN, R.botText);
  const reply = msg(U.camille, t3 + 2 * MIN, R.botReply, { replyTo: bot.id });
  appendToGeneral(jsonDir, [
    msg(U.alex, t1, 'quoi de neuf ?'),
    msg(U.camille, t1 + MIN, R.burst1),
    msg(U.camille, t1 + MIN + 20_000, R.burst2),
    msg(U.alex, t1 + 3 * MIN, 'ok ça marche'),
    // 20 min later, same conversation: only the session-level propagation can exclude this exchange
    msg(U.alex, t1 + 23 * MIN, R.laterQ),
    msg(U.camille, t1 + 24 * MIN, R.laterA),
    msg(U.alex, t2, R.phoneCtx),
    msg(U.camille, t2 + MIN, R.phoneReply),
    msg(U.alex, t3, 'tu as vu ça ?'),
    bot,
    reply,
  ]);
}

/** @type {Awaited<ReturnType<typeof buildData>>} */
let D;
test.before(async () => {
  D = await buildData('pb-wp8-review-', {
    augment,
    prepare: (dataDir) => {
      fs.mkdirSync(path.join(dataDir, 'safety'), { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'safety', 'denylist.json'), JSON.stringify({ version: 1, global: [R.term], byPerson: {} }));
    },
  });
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

/** @param {string} rel @param {string} sql @param {...any} params @returns {any[]} */
function q(rel, sql, ...params) {
  const db = new DatabaseSync(path.join(D.dataDir, rel), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}
const PROD = 'index/exemple.sqlite';
const EVAL = 'index/eval/exemple.sqlite';
/** Every text a unit of an index shows (context render, key, BM25 key, reply). @param {string} rel */
const unitTexts = (rel) => q(rel, 'SELECT ctx_render, ctx_neutral, ctx_last, target_json FROM units')
  .map((r) => [r.ctx_render, r.ctx_neutral, r.ctx_last, r.target_json].join('\n'));
const manifest = () => JSON.parse(fs.readFileSync(path.join(D.dataDir, '.manifests', '07.json'), 'utf8'));

test('07: a private term split over the parts of one burst excludes the burst and its whole conversation', () => {
  for (const rel of [PROD, EVAL, 'index/autre.sqlite', 'index/eval/autre.sqlite']) {
    for (const t of unitTexts(rel)) {
      for (const line of [R.burst1, R.burst2, R.laterQ, R.laterA]) assert.ok(!t.includes(line), `${rel}: ${line.slice(0, 8)}`);
    }
  }
  const ex = manifest().summary.personas.exemple.excluded;
  assert.ok(ex['conversation-sensible'] >= 1, JSON.stringify(ex));
});

test('07: a rule spanning a context turn and the reply excludes the unit (drapeau-joint)', () => {
  for (const rel of [PROD, EVAL]) {
    assert.ok(!unitTexts(rel).some((t) => t.includes(R.phoneReply)), rel);
  }
  assert.ok(manifest().summary.personas.exemple.excluded['drapeau-joint'] >= 1);
});

test('07: an explicit reply to a bot\'s output is not a unit; the bot text is never a key', () => {
  for (const rel of [PROD, EVAL, 'index/autre.sqlite']) {
    for (const t of unitTexts(rel)) {
      assert.ok(!t.includes(R.botReply), rel);
      assert.ok(!t.includes(R.botText), rel);
    }
  }
  assert.ok(manifest().summary.personas.exemple.excluded['reponse-a-un-bot'] >= 1);
});

test('07: no unit text trips a local rule, alone or joined (denylist included)', () => {
  const { localFlags } = require('../../src/safety/safety');
  const denylist = JSON.parse(fs.readFileSync(path.join(D.dataDir, 'safety', 'denylist.json'), 'utf8'));
  for (const rel of [PROD, EVAL]) {
    for (const r of q(rel, 'SELECT target_json FROM units')) {
      assert.deepEqual(localFlags(JSON.parse(r.target_json).join('\n'), { denylist }), [], rel);
    }
  }
});

test('logs and manifests carry counts only', () => {
  const joined = [D.lines.join('\n'), JSON.stringify(manifest())].join('\n');
  for (const t of Object.values(R)) assert.ok(!joined.includes(t), t.slice(0, 8));
});

test('09: the real replies are sampled from the eval (train-only) indexes', () => {
  const personas = personasOf(JSON.parse(fs.readFileSync(path.join(D.dataDir, 'identity', 'people.json'), 'utf8')));
  const sample = step09.samplePairs(D.dataDir, personas, 10_000);
  assert.ok(sample.length > 20, String(sample.length));
  /** @type {Set<string>} */
  const evalReplies = new Set();
  for (const { personaId } of personas) {
    const rel = `index/eval/${personaId}.sqlite`;
    if (!fs.existsSync(path.join(D.dataDir, rel))) continue;
    for (const r of q(rel, "SELECT target_json FROM units WHERE kind = 'reply'")) evalReplies.add(JSON.parse(r.target_json).join(' '));
  }
  assert.ok(sample.every((s) => evalReplies.has(s.real)));
  const prodOnly = q(PROD, "SELECT count(*) AS n FROM units WHERE kind = 'reply' AND split <> 'train'")[0].n;
  assert.ok(prodOnly > 0, 'the production index does hold dev/test replies the sample must not see');
});

test('channel kinds: data/config.json (the live rules) wins over the pipeline profile and the defaults', () => {
  const dir = tempDir('pb-wp8-kinds-');
  try {
    assert.equal(channelKindSource(dir).source, 'défauts');
    assert.equal(channelKindSource(dir).rules, DEFAULT_CHANNEL_KINDS);
    fs.writeFileSync(path.join(dir, 'config-pipeline.json'), JSON.stringify({ version: 2, channelKinds: [{ pattern: 'fil', kind: 'study' }] }));
    assert.equal(channelKindSource(dir).source, 'config-pipeline.json');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 2, channelKinds: [{ pattern: 'g[ée]n[ée]ral', kind: 'gaming' }] }));
    const s = channelKindSource(dir);
    assert.equal(s.source, 'config.json');
    assert.deepEqual(s.rules, [{ pattern: 'g[ée]n[ée]ral', kind: 'gaming' }]);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 2, channelKinds: [{ pattern: '(', kind: 'gaming' }] }));
    assert.throws(() => channelKindSource(dir), /channelKinds\[0\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('07: the index uses data/config.json\'s channel kinds, and a change there re-runs the step', async () => {
  const ctx = stepCtx(D.dataDir, '07', D.sink);
  const fp1 = step07.fingerprint(ctx);
  const cfg = path.join(D.dataDir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ version: 2, channelKinds: [{ pattern: 'g[ée]n[ée]ral', kind: 'gaming' }] }));
  try {
    const fp2 = step07.fingerprint(ctx);
    assert.notEqual(fp2.hash, fp1.hash);
    await step07.run(ctx, fp2);
    // config.json's list replaces the defaults: général → gaming, the spam channel matches nothing → general
    const kindOf = (/** @type {string} */ ch) => q(PROD, 'SELECT DISTINCT channel_kind AS k FROM units WHERE channel_id = ?', ch).map((r) => r.k);
    assert.deepEqual(kindOf(CH.general), ['gaming']);
    assert.deepEqual(kindOf(CH.spam), ['general']);
  } finally {
    fs.rmSync(cfg, { force: true });
  }
});

test('07: a message without a split never reaches the eval index', async () => {
  const unit = q(EVAL, "SELECT ts, target_json FROM units WHERE kind = 'reply' ORDER BY id LIMIT 1")[0];
  const corpus = new DatabaseSync(path.join(D.dataDir, 'corpus', 'corpus.sqlite'));
  try {
    const n = corpus.prepare("UPDATE messages SET split = NULL WHERE ts = ? AND person_id = 'camille'").run(unit.ts).changes;
    assert.ok(Number(n) >= 1);
  } finally {
    corpus.close();
  }
  const ctx = stepCtx(D.dataDir, '07', D.sink);
  await step07.run(ctx, step07.fingerprint(ctx));
  assert.equal(q(EVAL, 'SELECT count(*) AS n FROM units WHERE ts = ?', unit.ts)[0].n, 0);
  assert.deepEqual(q(PROD, 'SELECT split FROM units WHERE ts = ?', unit.ts).map((r) => r.split), ['inconnu']);
});

test('07: a persona whose person has no char LM still gets its indexes (uniform typicality)', async () => {
  fs.rmSync(path.join(D.dataDir, 'stats', 'alex.charlm.json.gz'));
  /** @type {string[]} */
  const warns = [];
  const ctx = stepCtx(D.dataDir, '07', (line, level) => {
    if (level === 'warn') warns.push(line);
  });
  await step07.run(ctx, step07.fingerprint(ctx));
  const typ = q('index/autre.sqlite', 'SELECT DISTINCT typicality AS t FROM units').map((r) => r.t);
  assert.deepEqual(typ, [50]);
  assert.ok(q('index/autre.sqlite', 'SELECT count(*) AS n FROM units WHERE is_anchor = 1')[0].n > 0);
  assert.equal(warns.length, 1);
  assert.ok(!warns[0].includes('alex.charlm'), 'ids only');
});

test('06 and 11: no private term of the denylist among the tics, the terms or the GIF words', async () => {
  // a term the synthetic Camille over-uses, and a GIF word, become private terms
  const before = JSON.parse(fs.readFileSync(path.join(D.dataDir, 'stats', 'camille.lexicon.json'), 'utf8'));
  const word = before.terms.map((/** @type {{ t: string }} */ x) => x.t).find((/** @type {string} */ t) => /^[a-z]{3,}$/.test(t));
  assert.ok(word, 'a plain word among the terms');
  fs.writeFileSync(path.join(D.dataDir, 'safety', 'denylist.json'), JSON.stringify({ version: 1, global: [R.term, word, 'danse'], byPerson: {} }));
  assert.equal(step06.makeSafeTerm({ version: 1, global: [word], byPerson: {} })(word), false);
  assert.equal(step06.makeSafeTerm(null)(word), true);

  const ctx06 = stepCtx(D.dataDir, '06', D.sink);
  const fp06 = step06.fingerprint(ctx06);
  await step06.run(ctx06, fp06);
  const after = JSON.parse(fs.readFileSync(path.join(D.dataDir, 'stats', 'camille.lexicon.json'), 'utf8'));
  assert.ok(!after.terms.some((/** @type {{ t: string }} */ x) => x.t.split(' ').includes(word)), 'term filtered');
  assert.ok(!after.tics.some((/** @type {{ id: string }} */ x) => x.id.includes(word)), 'tic filtered');

  const ctx11 = stepCtx(D.dataDir, '11', D.sink);
  const fetch = /** @type {typeof globalThis.fetch} */ (async () => new Response(null, { status: 200 }));
  const res = await step11.runWith(ctx11, step11.fingerprint(ctx11), { fetch, concurrency: 2, timeoutMs: 50, sleep: async () => {} });
  const bank = JSON.parse(fs.readFileSync(path.join(D.dataDir, 'gifs', 'exemple.json'), 'utf8'));
  assert.ok(!bank.gifs.some((/** @type {{ url: string }} */ g) => g.url === LINES.gifUrl), 'the « danse » GIF is out');
  assert.ok(bank.gifs.some((/** @type {{ url: string }} */ g) => g.url === LINES.gifUrl2), 'the other GIF stays');
  assert.ok(res.summary.unsafe >= 1);
});

test('06/11: the denylist and the safety lexicons are in the fingerprints', () => {
  const file = path.join(D.dataDir, 'safety', 'denylist.json');
  const fp = () => [step06.fingerprint(stepCtx(D.dataDir, '06')).hash, step11.fingerprint(stepCtx(D.dataDir, '11')).hash];
  const a = fp();
  fs.writeFileSync(file, JSON.stringify({ version: 1, global: [R.term, 'autre chose'], byPerson: {} }));
  const b = fp();
  assert.notEqual(a[0], b[0]);
  assert.notEqual(a[1], b[1]);
  assert.ok(step11.fingerprint(stepCtx(D.dataDir, '11')).inputs.code);
});
