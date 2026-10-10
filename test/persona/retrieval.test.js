'use strict';
/** WP12: retrieval over the synthetic §20 index (SPEC §11): FTS5 + int8 cosine + MMR + anchors, BM25-only fallback. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { Retriever, keyText, ftsQuery, quantize, ctxMatch, DEFAULT_CFG, W, SHINGLE_CACHE_MAX } = require('../../src/persona/retrieval');
const { openDatabase } = require('../../src/store/db');
const { hashEmbedding } = require('../../src/llm/providers/stub');
const { copyKey } = require('../../src/post/anticopy');
const { makeRng } = require('../../src/core/rng');
const { buildIndex, makePeople } = require('../fixtures/persona/generate');
const { UNITS } = require('../fixtures/persona/units');
const { sharedIndex, liveScene, makePlan, NOW, SPAM, IDS } = require('./helpers');

/** @typedef {import('../../src/persona/retrieval').RetrievalQuery} RetrievalQuery */

const embed = async (/** @type {string} */ t) => hashEmbedding(t, 1024);

function open(cfg = {}) {
  return Retriever.open(openDatabase(sharedIndex(), { readOnly: true }), { cfg: { lowDataUnits: 10, ...cfg } });
}

/**
 * The query of the live scene (Alex asks Camille about osu).
 * @param {Partial<RetrievalQuery>} [o]
 * @returns {RetrievalQuery}
 */
function query(o = {}) {
  const people = makePeople();
  const { turns } = liveScene(people);
  return {
    keyText: keyText(turns, (t) => people.authorLabel(t.author, null)),
    ctxLast: turns[turns.length - 1].text,
    plan: makePlan(),
    anchorAuthor: { personId: 'alex', userId: IDS.alex },
    channelKind: SPAM.kind,
    now: NOW,
    rng: makeRng('retrieval-test'),
    personaId: 'exemple',
    channelId: SPAM.id,
    liveConvId: 42,
    ...o,
  };
}

test('open: units, int8 vectors (1024 B each), meta channel names', (t) => {
  const r = open();
  t.after(() => r.close());
  assert.equal(r.size, UNITS.length);
  assert.equal(r.dim, 1024);
  assert.equal(r.units.filter((u) => u.vec >= 0).length, UNITS.length);
  assert.equal(r.channelNames[SPAM.id], 'spam-test');
  assert.equal(r.threshold, null);
});

test('search: 2 anchors first, then 6 situational by ascending score; ≤ 1 unit per conversation; replies only', async (t) => {
  const r = open();
  t.after(() => r.close());
  const shots = await r.search(query(), embed);
  assert.equal(shots.length, 8);
  assert.deepEqual(shots.map((s) => s.isAnchor), [true, true, false, false, false, false, false, false]);
  const situ = shots.slice(2);
  for (let i = 1; i < situ.length; i++) assert.ok(situ[i - 1].score <= situ[i].score, 'ascending, best last');
  const convs = shots.map((s) => s.convId);
  assert.equal(new Set(convs).size, convs.length, 'one shot per corpus conversation, anchors included');
  assert.ok(!shots.some((s) => s.unitId === 26), 'unit 26 shares the conversation of anchor 2');
  assert.ok(shots.every((s) => r.byId.get(s.unitId)?.kind === 'reply'));
  // the best shot: a question to Camille by Alex (interlocutor + ctxType + shared words; the osu ones are anchors)
  const best = situ[situ.length - 1];
  assert.match(best.ctxRender, /camille/);
  assert.equal(best.interlocutor, 'alex');
  assert.equal(best.ctxType, 'question_to_me');
  assert.ok(shots.slice(0, 2).every((s) => /osu/.test(s.ctxRender)));
  assert.ok(shots.every((s) => s.ctxRender.length > 0 && s.target.length > 0));
  assert.equal(shots[0].channelName !== null, true);
});

test('search: with < lowDataUnits units, 8 situational (SPEC §11.3)', async (t) => {
  const r = open({ lowDataUnits: 3000 });
  t.after(() => r.close());
  const shots = await r.search(query(), embed);
  assert.equal(shots.filter((s) => !s.isAnchor).length, 8);
});

test('search: anchors are stable within a live conversation and match bucket/ctxType first', async (t) => {
  const r = open();
  t.after(() => r.close());
  const first = await r.search(query(), embed);
  const a1 = first.filter((s) => s.isAnchor).map((s) => s.unitId);
  // same conversation, another burst: the same anchors (they never depend on the query text)
  const second = await r.search(query({ ctxLast: 'mon chat', keyText: 'Sam : mon chat' }), embed);
  assert.deepEqual(second.filter((s) => s.isAnchor).map((s) => s.unitId), a1);
  const anchors = a1.map((id) => /** @type {any} */ (r.byId.get(id)));
  assert.ok(anchors.every((u) => u.isAnchor));
  // tiers: bucket and ctxType (anchors 2 and 19 here), then bucket, then ctxType, then any anchor
  assert.deepEqual(anchors.map((u) => [u.bucket, u.ctxType]), [['S', 'question_to_me'], ['S', 'question_to_me']]);
  assert.ok(first.filter((s) => !s.isAnchor).every((s) => !a1.includes(s.unitId)), 'situational shots exclude the anchors');
  // a 3rd anchor would come from the next tier (bucket S only)
  const three = Retriever.open(openDatabase(sharedIndex(), { readOnly: true }), { cfg: { lowDataUnits: 10, anchors: 3 } });
  t.after(() => three.close());
  const a3 = (await three.search(query(), embed)).filter((s) => s.isAnchor).map((s) => /** @type {any} */ (three.byId.get(s.unitId)));
  assert.equal(a3.length, 3);
  assert.equal(a3[2].bucket, 'S');
  // another conversation may draw others, deterministically
  const other = (await r.search(query({ liveConvId: 43 }), embed)).filter((s) => s.isAnchor).map((s) => s.unitId);
  const again = (await r.search(query({ liveConvId: 43 }), embed)).filter((s) => s.isAnchor).map((s) => s.unitId);
  assert.deepEqual(other, again);
});

test('A11.4: situational shots preferably of the same ctxType (½ credit between questions), MMR λ 0.6, anchors follow the rng', async (t) => {
  assert.equal(DEFAULT_CFG.mmrLambda, 0.6);
  assert.equal(W.ctxType, 0.15);
  assert.equal(ctxMatch('banter', 'banter'), 1);
  assert.equal(ctxMatch('group_q', 'question_to_me'), 0.5);
  assert.equal(ctxMatch('question_to_me', 'group_q'), 0.5);
  assert.equal(ctxMatch('statement', 'question_to_me'), 0);
  const r = open();
  t.after(() => r.close());
  const situ = (await r.search(query(), embed)).filter((s) => !s.isAnchor);
  const questions = situ.filter((s) => ctxMatch(s.ctxType, 'question_to_me') > 0).length;
  // a question gets answers to questions (5 of 6 on the fixture)
  assert.ok(questions >= situ.length - 1, `${questions}/${situ.length}`);
  // the call's rng draws the anchors: another rng (another claim) may draw others, the same rng the same ones
  const anchorsOf = async (/** @type {string} */ seed) => (await r.search(query({ rng: makeRng(seed) }), embed)).filter((s) => s.isAnchor).map((s) => s.unitId);
  assert.deepEqual(await anchorsOf('claim-1'), await anchorsOf('claim-1'));
  const draws = new Set();
  for (let i = 0; i < 8; i++) draws.add(JSON.stringify(await anchorsOf(`claim-${i}`)));
  assert.ok(draws.size > 1);
});

test('search: embedding failure or absence → BM25 only, still shots', async (t) => {
  const r = open();
  t.after(() => r.close());
  const failing = await r.search(query(), async () => { throw new Error('429'); });
  const none = await r.search(query(), null);
  assert.deepEqual(failing.map((s) => s.unitId), none.map((s) => s.unitId));
  assert.ok(none.filter((s) => !s.isAnchor).length >= 1);
  const best = none[none.length - 1];
  assert.match(best.ctxRender.split('\n').at(-1) ?? '', /osu|nouveau|camille|penses|quoi/, 'the best BM25 shot shares a word with the live turn');
  // wrong dimension = no dense key
  const short = await r.search(query(), async () => new Float32Array(8));
  assert.deepEqual(short.map((s) => s.unitId), none.map((s) => s.unitId));
});

test('search without vectors: a live turn made only of very common words still gets its BM25 matches (LEFT review)', async (t) => {
  const db = /** @type {import('../../src/store/db').Db} */ (buildIndex(':memory:'));
  db.exec('DELETE FROM vecs');
  const target = UNITS.find((u) => u.kind === 'reply' && !u.anchor);
  assert.ok(target);
  db.run("UPDATE units SET ctx_last = 'ptdr ouais' WHERE id = ?", target.id);
  db.exec("INSERT INTO units_fts(units_fts) VALUES ('rebuild')");
  const r = Retriever.open(db, { cfg: { lowDataUnits: 10 } });
  t.after(() => r.close());
  const bm = r._bm25('PTDR ouais', 'reply');
  assert.ok(bm.has(target.id), 'the unit whose context is "ptdr ouais" is a BM25 candidate');
  assert.equal(Math.max(...bm.values()), bm.get(target.id), 'and the best one');
  const shots = await r.search(query({ keyText: 'Alex : ptdr ouais', ctxLast: 'ptdr ouais', now: Date.parse('2030-01-01') }), null);
  assert.ok(shots.some((s) => s.unitId === target.id && !s.isAnchor), 'it reaches the shots');
});

test('search: no shared word and no vector → most recent units of the same context type', async (t) => {
  const r = open();
  t.after(() => r.close());
  const shots = await r.search(query({ keyText: '', ctxLast: '???' }), null);
  assert.ok(shots.length > 0);
});

test('search: penalties — the live corpus conversation (eval), < 7 days, and near-copies of own outputs', async (t) => {
  const r = open();
  t.after(() => r.close());
  const base = await r.search(query(), embed);
  const best = base[base.length - 1];
  const excluded = await r.search(query({ excludeConvIds: [/** @type {number} */ (best.convId)] }), embed);
  assert.ok(!excluded.some((s) => s.unitId === best.unitId), 'unit of the excluded conversation dropped');
  const recent = await r.search(query({ now: /** @type {any} */ (r.byId.get(best.unitId)).ts + 86_400_000 }), embed);
  const scored = recent.find((s) => s.unitId === best.unitId);
  assert.ok(!scored || scored.score < best.score - 0.5, 'a unit < 7 days old is pushed down');
  const copied = await r.search(query({ ownOutputs: [best.target.join(' ')] }), embed);
  assert.ok(!copied.some((s) => s.unitId === best.unitId), 'a unit the bot already said is pushed out');
});

test('search: mode retrieval filter and tag boosts; opener units for initiative', async (t) => {
  const r = open();
  t.after(() => r.close());
  const filtered = await r.search(query({ filter: (u) => u.ctxType !== 'question_to_me' }), embed);
  assert.ok(filtered.every((s) => s.ctxType !== 'question_to_me'));
  const openers = await r.search(query({ kind: 'opener', plan: makePlan({ ctxType: 'opener', bucket: 'S' }) }), embed);
  assert.ok(openers.length > 0 && openers.every((s) => r.byId.get(s.unitId)?.kind === 'opener'));

  // boostTags (§18 entraide/bagarre): a tagged unit that shares a word with the query rises to the top
  const tagged = UNITS.map((u) => (u.id === 12 ? { ...u, tags: ['help'] } : u));
  const db = /** @type {import('../../src/store/db').Db} */ (buildIndex(':memory:', { units: tagged }));
  const rt = Retriever.open(db, { cfg: { lowDataUnits: 10 } });
  t.after(() => rt.close());
  assert.deepEqual(rt.byId.get(12)?.tags, ['help']);
  const plain = await rt.search(query({ ctxLast: 'il pleut encore et je sais pas quoi faire' }), embed);
  const boosted = await rt.search(query({ ctxLast: 'il pleut encore et je sais pas quoi faire', boostTags: { help: 5 } }), embed);
  assert.equal(boosted[boosted.length - 1].unitId, 12);
  assert.ok((plain.find((s) => s.unitId === 12)?.score ?? -Infinity) < boosted[boosted.length - 1].score);
});

test('the target shingle cache is bounded (long uptime on a 20k-unit index), and results do not depend on it', async (t) => {
  const r = open();
  t.after(() => r.close());
  assert.equal(r.shingleCacheMax, SHINGLE_CACHE_MAX);
  const full = await r.search(query(), embed);
  assert.ok(r._shingles.size > 5);
  r.shingleCacheMax = 5;
  r._shingles.clear();
  const small = await r.search(query(), embed);
  assert.ok(r._shingles.size <= 5, `${r._shingles.size} sets kept`);
  assert.deepEqual(small.map((s) => [s.unitId, s.score]), full.map((s) => [s.unitId, s.score]));
});

test('copyset: has(copyKey(real reply ≥ 25 chars))', (t) => {
  const r = open();
  t.after(() => r.close());
  const long = UNITS.flatMap((u) => u.target).find((l) => l.length >= 25);
  assert.ok(long);
  assert.equal(r.copyset.has(copyKey(long)), true);
  assert.equal(r.copyset.has(copyKey('une phrase que personne n a jamais écrite ici')), false);
});

test('an index without vectors or meta still works (BM25 only)', async () => {
  const db = /** @type {import('../../src/store/db').Db} */ (buildIndex(':memory:'));
  db.exec('DELETE FROM vecs; DROP TABLE meta; DROP TABLE copyset');
  const r = Retriever.open(db, { cfg: { lowDataUnits: 10 } });
  assert.equal(r.dim, 0);
  const shots = await r.search(query(), embed);
  assert.ok(shots.length >= 3);
  assert.equal(r.copyset.has('x'), false);
  r.close();
});

test('keyText: last 3 rendered turns, the last one again; ftsQuery; quantize', () => {
  const people = makePeople();
  const { turns } = liveScene(people);
  const k = keyText(turns, (t) => people.authorLabel(t.author, null));
  assert.equal(k, [
    "Sam : pas encore c'est trop dur",
    'Camille (bot) : ptdr',
    "Alex : camille t'en penses quoi du nouveau osu ?",
    "Alex : camille t'en penses quoi du nouveau osu ?",
  ].join('\n'));
  assert.equal(ftsQuery("Ça t'a plu ? « OSU » osu"), '"plu" OR "osu"', 'very common words are left out');
  assert.equal(ftsQuery('? !'), '');
  assert.equal(ftsQuery('mdr ouais de ouf'), '"ouf"');
  assert.equal(ftsQuery("c'est pas faux mdr"), '"faux"');
  assert.equal(ftsQuery('ptdr oui'), '"ptdr" OR "oui"', 'only common words: they are all kept (LEFT review)');
  const { scale, v } = quantize([0.5, -1, 0.25]);
  assert.equal(v[1], -127);
  assert.ok(Math.abs(v[0] * scale - 0.5) < 0.01);
});
