'use strict';
/**
 * WP8 steps 06 (lexicon, char LMs), 07 (retrieval indexes) and 08 (embeddings, stub embedder) on the SYNTHETIC export.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { LexiconSchema, CharLmSchema } = require('../../src/data/schemas');
const { openDatabase } = require('../../src/store/db');
const { Retriever, keyText } = require('../../src/persona/retrieval');
const { copyKey } = require('../../src/post/anticopy');
const { makeRng } = require('../../src/core/rng');
const { hashEmbedding } = require('../../src/llm/providers/stub');
const { lmZ } = require('../../src/post/score');
const step08 = require('../../scripts/pipeline/08-embed');
const L = require('../../scripts/pipeline/persona/lexicon');
const Un = require('../../scripts/pipeline/persona/units');
const { batches } = require('../../scripts/pipeline/persona/embedstore');
const { buildData, stepCtx, LINES } = require('./wp8-helpers');

/** @type {Awaited<ReturnType<typeof buildData>>} */
let D;
test.before(async () => {
  D = await buildData('pb-wp8-index-');
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

/** @param {string} rel */
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(D.dataDir, rel), 'utf8'));
/** @param {string} rel */
const readGz = (rel) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(D.dataDir, rel))).toString('utf8'));
/** @param {string} rel @param {string} sql @param {...any} params @returns {any[]} */
function q(rel, sql, ...params) {
  const db = new DatabaseSync(path.join(D.dataDir, rel), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

// ───────────────────────────── 06 ─────────────────────────────

test('06: schema-valid lexicons, char LMs (person + server) with mu/sd from dev replies', () => {
  for (const p of ['camille', 'alex']) {
    const lex = LexiconSchema.parse(readJson(`stats/${p}.lexicon.json`));
    assert.equal(lex.personId, p);
    assert.ok(lex.terms.length > 0 && lex.terms.length <= 300);
    assert.ok(lex.terms.every((t, i, a) => i === 0 || a[i - 1].z >= t.z), 'terms sorted by z');
    const lm = CharLmSchema.parse(readGz(`stats/${p}.charlm.json.gz`));
    assert.equal(lm.order, 4);
    assert.ok(Number.isFinite(lm.mu) && lm.sd > 0);
  }
  const server = CharLmSchema.parse(readGz('stats/_server.charlm.json.gz'));
  assert.equal(server.mu, 0);
  const cam = readGz('stats/camille.charlm.json.gz');
  const alex = readGz('stats/alex.charlm.json.gz');
  // camille's own style scores higher under her LM than alex's formal style does
  assert.ok(lmZ(['mdr non', 'ptdr t\'es nul'], cam, server) > lmZ(['Oui je pense.', 'C\'est pas faux.'], cam, server));
  assert.ok(lmZ(['Oui je pense.'], alex, server) > lmZ(['ptdr'], alex, server));
});

test('06: raw variant shares include the canonical form\'s own share', () => {
  const lex = readJson('stats/alex.lexicon.json');
  // alex writes "Je ne sais pas." (canonical) — the shares carry it
  assert.ok(lex.variants['je ne sais pas']?.['je ne sais pas'] > 0, JSON.stringify(lex.variants));
  for (const [canon, dist] of Object.entries(lex.variants)) {
    const sum = Object.values(/** @type {Record<string, number>} */ (dist)).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 0.01, canon);
  }
});

test('06: Fightin\' Words — an over-used term gets a high z, a shared one ~0', () => {
  const own = new Map([['wesh', 40], ['le', 100]]);
  const all = new Map([['wesh', 45], ['le', 1000]]);
  const z = L.fightinWords(own, all, { minOwn: 1 });
  assert.equal(z[0].t, 'wesh');
  assert.ok(z[0].z > 4 && z[1].z < z[0].z);
  assert.ok(Math.abs(L.logOddsZ(10, 100, 1000, 10000)) < 0.5, 'same rate as the server');
});

test('06: tics — surface spelling as id, a "gi" regex (no \\p{}) matching every spelling, verbal tics only', () => {
  const ev = new Map([['puree', L.newEvidence()], ['valo', L.newEvidence()]]);
  for (let i = 0; i < 30; i++) {
    const where = { conv: `c${i}`, month: `2025-${String((i % 12) + 1).padStart(2, '0')}` };
    L.addTicEvidence(ev, i % 3 ? 'Purée c’est chaud' : 'puree', where);
    L.addTicEvidence(ev, 'on fait une valo ce soir', where);
  }
  const tics = L.pickTics([{ t: 'puree', z: 9 }, { t: 'valo', z: 8 }], ev, { activeMonths: 12 });
  assert.deepEqual(tics.map((t) => t.key), ['puree'], 'a mid-sentence topic word is not a tic');
  const re = new RegExp(tics[0].regex, 'gi');
  assert.equal(tics[0].id, 'purée', 'most frequent surface spelling, accents kept');
  for (const s of ['Purée bon', 'puree', 'bah PURÉE']) assert.ok(new RegExp(tics[0].regex, 'gi').test(s), s);
  assert.ok(!re.test('apurée'), 'whole words only');
  assert.ok(!/\\p\{/.test(tics[0].regex));
  assert.equal(L.ticEligible('mdr', { isLaugh: (t) => t === 'mdr', excluded: new Set() }), false);
  assert.equal(L.ticEligible('je', { isLaugh: () => false, excluded: new Set() }), false);
  assert.equal(L.ticEligible('camille', { isLaugh: () => false, excluded: new Set(['camille']) }), false);
  const bi = L.ticRegex(["de ouf"]);
  assert.ok(new RegExp(bi, 'gi').test("c'était de ouf"));
  assert.ok(new RegExp(bi, 'gi').test('De, ouf !'));
});

test('06: spam-like messages are recognized', () => {
  assert.ok(L.isDegenerate(Array(40).fill('lol').join(' ')));
  assert.ok(!L.isDegenerate('une phrase normale avec des mots différents'));
  assert.ok(L.isDegenerate('x'.repeat(2000)));
});

// ───────────────────────────── 07 ─────────────────────────────

const PROD = 'index/exemple.sqlite';
const EVAL = 'index/eval/exemple.sqlite';

test('07: production and eval indexes for every persona of people.json', () => {
  for (const f of [PROD, EVAL, 'index/autre.sqlite', 'index/eval/autre.sqlite']) assert.ok(fs.existsSync(path.join(D.dataDir, f)), f);
  const n = q(PROD, 'SELECT count(*) AS n FROM units')[0].n;
  assert.ok(n > 30, `units: ${n}`);
  const kinds = q(PROD, 'SELECT kind, count(*) AS n FROM units GROUP BY kind').map((r) => r.kind).sort();
  assert.deepEqual(kinds, ['opener', 'reply']);
  assert.deepEqual(q(PROD, 'PRAGMA journal_mode').map((r) => r.journal_mode), ['delete'], 'single-file index');
  const meta = Object.fromEntries(q(PROD, 'SELECT k, v FROM meta').map((r) => [r.k, r.v]));
  assert.equal(meta.persona_id, 'exemple');
  assert.equal(meta.person_id, 'camille');
  assert.equal(Number(meta.units), n);
  assert.ok(Object.keys(JSON.parse(meta.channel_names)).length >= 1);
});

test('07: the eval index holds train units only; production keeps every split', () => {
  const ev = q(EVAL, 'SELECT DISTINCT split FROM units').map((r) => r.split);
  assert.deepEqual(ev, ['train']);
  const prod = q(PROD, 'SELECT DISTINCT split FROM units').map((r) => r.split).sort();
  assert.ok(prod.includes('test'), prod.join(','));
});

test('07: units — target, context render, neutral key, FTS on the answered turn, metadata', () => {
  const rows = q(PROD, "SELECT * FROM units WHERE kind = 'reply'");
  for (const r of rows) {
    const target = JSON.parse(r.target_json);
    assert.ok(Array.isArray(target) && target.length >= 1 && target.length <= 4);
    assert.ok(r.parts === target.length);
    assert.match(r.bucket, /^(XS|S|M|L|XL)$/);
    assert.ok(r.typicality >= 0 && r.typicality <= 100);
    assert.ok(r.ctx_render.length > 0 && r.ctx_neutral.length > 0 && r.ctx_last.length > 0);
    assert.ok(['general', 'spam', 'thread'].includes(r.channel_kind), r.channel_kind);
    assert.equal(r.tags, '[]');
  }
  // the "cam, …" vocatives are answered: addressed units with alex/sam/lea as interlocutors
  assert.ok(rows.some((r) => r.was_addressed === 1 && ['question_to_me', 'addressed'].includes(r.ctx_type)));
  assert.ok(rows.some((r) => r.interlocutor === 'alex'));
  assert.ok(rows.some((r) => /\(toi\)/.test(r.ctx_render)), 'the persona\'s own earlier turns render as « (toi) »');
  assert.ok(rows.every((r) => !/\(toi\)/.test(r.ctx_neutral)), 'the dense key uses neutral labels');
  const fts = q(PROD, `SELECT count(*) AS n FROM units_fts WHERE units_fts MATCH '"film"'`)[0].n;
  assert.ok(fts >= 1, 'the long message unit answers "Tu as vu le film hier ?"');
  const gif = rows.filter((r) => JSON.parse(r.target_json).some((/** @type {string} */ l) => l.startsWith('[gif: ')));
  assert.ok(gif.length >= 1, 'a GIF-only reply becomes the [gif: …] grammar slot');
  assert.ok(gif.every((r) => JSON.parse(r.target_json).every((/** @type {string} */ l) => !l.includes('tenor.com'))));
});

test('07: session-level exclusion — no unit from the conversation with a self-harm phrase', () => {
  const all = q(PROD, 'SELECT ctx_render, ctx_neutral, target_json FROM units');
  for (const r of all) {
    assert.ok(!r.ctx_render.includes('disparaître') && !r.target_json.includes('disparaître'));
    assert.ok(!r.ctx_render.includes(LINES.sensitiveReply));
    assert.ok(!r.target_json.includes('ouais pas de souci'), 'the later exchange of the same conversation is out too');
  }
  const m = readJson('.manifests/07.json');
  assert.ok(m.summary.personas.exemple.excluded['conversation-sensible'] >= 1, JSON.stringify(m.summary.personas.exemple.excluded));
});

test('07: copyset holds copyKey of the real ≥ 25-char messages (eval: train only)', () => {
  const h = copyKey(LINES.long);
  assert.equal(q(PROD, 'SELECT count(*) AS n FROM copyset WHERE h = ?', h)[0].n, 1);
  const split = q('corpus/corpus.sqlite', 'SELECT split FROM messages WHERE id = ?', D.extra.longId)[0].split;
  assert.equal(q(EVAL, 'SELECT count(*) AS n FROM copyset WHERE h = ?', h)[0].n, split === 'train' ? 1 : 0, `split ${split}`);
  assert.ok(q(PROD, 'SELECT count(*) AS n FROM copyset')[0].n >= q(EVAL, 'SELECT count(*) AS n FROM copyset')[0].n);
});

test('07: anchors — in the [40, 80] typicality band', () => {
  const a = q(PROD, 'SELECT typicality FROM units WHERE is_anchor = 1');
  assert.ok(a.length >= 1);
  for (const r of a) assert.ok(r.typicality >= 40 && r.typicality <= 80, String(r.typicality));
});

test('07: helpers — recency-weighted sample keeps the recent units, percentiles, anchors spread over cells', () => {
  const now = Date.UTC(2026, 9, 1);
  const items = Array.from({ length: 2000 }, (_, i) => ({ key: `m${i}`, ts: now - i * 2 * 86_400_000 }));
  const kept = Un.sampleByRecency(items, 500, now);
  assert.equal(kept.length, 500);
  const medianAge = kept.map((k) => (now - k.ts) / 86_400_000).sort((a, b) => a - b)[250];
  assert.ok(medianAge < 1500, `median age ${medianAge} d`);
  assert.deepEqual(Un.sampleByRecency(items, 500, now), kept, 'deterministic');
  assert.deepEqual(Un.percentileRanks([3, 1, 2, 2]), [100, 0, 50, 50]);
  const units = Array.from({ length: 1000 }, (_, i) => ({ key: `u${i}`, kind: 'reply', ctxType: i % 2 ? 'banter' : 'statement', bucket: 'S', pct: i / 10 }));
  const an = Un.pickAnchors(units);
  assert.ok(an.size >= 280 && an.size <= 320, String(an.size));
  for (const i of an) assert.ok(units[i].pct >= 40 && units[i].pct <= 80);
  assert.equal(Un.targetLine(/** @type {any} */ ({ text: '[gif : chat qui danse]', media: [{ kind: 'gif', label: '[gif : chat qui danse]' }] })), '[gif: chat qui danse]');
  assert.equal(Un.targetLine(/** @type {any} */ ({ text: '[image]', media: [{ kind: 'image', label: '[image]' }] })), '');
  assert.ok(Un.thinTarget(['']) && Un.thinTarget(['a']) && !Un.thinTarget(['ok']) && !Un.thinTarget(['[gif: chat]']));
});

test('07: the retriever opens the index and returns shots (BM25 only before step 08)', async () => {
  const db = openDatabase(path.join(D.dataDir, PROD), { readOnly: true });
  try {
    const r = Retriever.open(db);
    assert.ok(r.size > 30);
    assert.equal(r.dim, 0);
    const shots = await r.search({
      keyText: 'Alex : tu viens ?', ctxLast: 'cam, tu viens ?', plan: { ctxType: 'question_to_me', bucket: 'XS' }, now: Date.UTC(2026, 9, 9),
      rng: makeRng('t'), personaId: 'exemple', channelId: 'x', liveConvId: 1,
    }, null);
    assert.ok(shots.length >= 2);
    assert.ok(shots.some((s) => s.isAnchor));
  } finally {
    db.close();
  }
});

// ───────────────────────────── 08 ─────────────────────────────

/**
 * Stub embedder (the stub provider's hashed embedding), recording batch sizes.
 * @param {{ failOn?: (call: number, texts: string[]) => any }} [o]
 */
function stubDeps(o = {}) {
  /** @type {number[]} */
  const sizes = [];
  let calls = 0;
  return {
    sizes,
    get calls() {
      return calls;
    },
    deps: {
      model: 'mistral-embed',
      concurrency: 2,
      sleep: async () => {},
      embed: async (/** @type {string[]} */ texts) => {
        calls++;
        const err = o.failOn?.(calls, texts);
        if (err) throw err;
        sizes.push(texts.length);
        return texts.map((t) => hashEmbedding(t, 1024));
      },
    },
  };
}

/** @param {string} rel */
const counts = (rel) => q(rel, `SELECT (SELECT count(*) FROM units WHERE ctx_neutral <> '') AS keyed, (SELECT count(*) FROM vecs) AS vecs`)[0];

test('08: interrupted run (fatal error) → the next run embeds only what is missing; batches ≤ 64; 400 batches split', async () => {
  const step = require('../../scripts/pipeline/08-embed');
  const ctx = stepCtx(D.dataDir, '08', D.sink);
  const fp = step.fingerprint(ctx);
  // 1st run: dies (auth) at the 3rd call
  const s1 = stubDeps({ failOn: (n) => (n >= 3 ? Object.assign(new Error('x'), { kind: 'auth' }) : null) });
  await assert.rejects(step08.runWith(ctx, fp, s1.deps), /relancez l'étape 08/);
  const after1 = counts(PROD);
  assert.ok(after1.vecs > 0 && after1.vecs < after1.keyed, `partial: ${JSON.stringify(after1)}`);
  // 2nd run: one text makes its batch fail with 400 → split down to that text, which is skipped
  const poison = q(PROD, "SELECT ctx_neutral FROM units WHERE ctx_neutral <> '' ORDER BY id DESC LIMIT 1")[0].ctx_neutral;
  const s2 = stubDeps({ failOn: (_n, texts) => (texts.includes(poison) ? Object.assign(new Error('x'), { kind: 'bad_request' }) : null) });
  const res = await step08.runWith(ctx, fp, s2.deps);
  assert.ok(s2.sizes.every((n) => n <= 64));
  assert.equal(res.summary.failedTexts, 1);
  const embeddedTexts = s1.sizes.reduce((a, b) => a + b, 0) + s2.sizes.reduce((a, b) => a + b, 0);
  const distinct = new Set(q(PROD, "SELECT ctx_neutral FROM units WHERE ctx_neutral <> ''").map((r) => r.ctx_neutral)
    .concat(q(EVAL, "SELECT ctx_neutral FROM units WHERE ctx_neutral <> ''").map((r) => r.ctx_neutral))
    .concat(q('index/autre.sqlite', "SELECT ctx_neutral FROM units WHERE ctx_neutral <> ''").map((r) => r.ctx_neutral))
    .concat(q('index/eval/autre.sqlite', "SELECT ctx_neutral FROM units WHERE ctx_neutral <> ''").map((r) => r.ctx_neutral)));
  assert.equal(embeddedTexts, distinct.size - 1, 'each distinct key text embedded once, across runs and indexes');
  const c = counts(PROD);
  const poisoned = q(PROD, 'SELECT count(*) AS n FROM units WHERE ctx_neutral = ?', poison)[0].n;
  assert.equal(c.vecs, c.keyed - poisoned);
  // 3rd run: nothing left but the poison text, nothing paid twice
  const s3 = stubDeps();
  await step08.runWith(ctx, fp, s3.deps);
  assert.equal(s3.sizes.reduce((a, b) => a + b, 0), 1, 'only the skipped text is retried');
  assert.equal(counts(PROD).vecs, counts(PROD).keyed);
});

test('08: vectors are the int8 quantization of the key text\'s embedding; the retriever uses them', async () => {
  const row = q(PROD, 'SELECT u.ctx_neutral, v.scale, v.v FROM units u JOIN vecs v ON v.id = u.id LIMIT 1')[0];
  assert.equal(row.v.byteLength, 1024);
  const ref = hashEmbedding(row.ctx_neutral, 1024);
  const v = new Int8Array(row.v.buffer, row.v.byteOffset, row.v.byteLength);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < 1024; i++) {
    dot += v[i] * ref[i];
    na += v[i] * v[i];
    nb += ref[i] * ref[i];
  }
  assert.ok(dot / Math.sqrt(na * nb) > 0.99);
  const db = openDatabase(path.join(D.dataDir, PROD), { readOnly: true });
  try {
    const r = Retriever.open(db);
    assert.equal(r.dim, 1024);
    const meta = Object.fromEntries(db.all('SELECT k, v FROM meta').map((x) => [x.k, x.v]));
    assert.equal(meta.embed_model, 'mistral-embed');
    assert.equal(meta.embed_dim, '1024');
    const shots = await r.search({
      keyText: row.ctx_neutral, ctxLast: 'x', plan: { ctxType: 'statement', bucket: 'S' }, now: Date.UTC(2026, 9, 9),
      rng: makeRng('t'), personaId: 'exemple', channelId: 'x', liveConvId: 2,
    }, async (t) => hashEmbedding(t, 1024));
    assert.ok(shots.length >= 2);
  } finally {
    db.close();
  }
  assert.deepEqual(q(PROD, 'PRAGMA journal_mode').map((r) => r.journal_mode), ['delete']);
});

test('08: batching helper — ≤ 64 texts and a token budget', () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ text: i === 5 ? 'x'.repeat(40_000) : 'abc' }));
  const b = batches(items, { max: 64, maxTokens: 12_000 });
  assert.ok(b.every((x) => x.length <= 64));
  assert.equal(b.flat().length, 200);
  assert.deepEqual(b.flat().map((x) => x.text), items.map((x) => x.text), 'order kept');
  assert.ok(b.some((x) => x.length === 1 && x[0].text.length === 40_000), 'an over-budget text goes alone');
});

test('07: ctx_neutral is persona/retrieval keyText of the rendered context (the live query\'s form)', () => {
  const r = q(PROD, "SELECT ctx_neutral FROM units WHERE kind = 'reply' LIMIT 20");
  for (const x of r) {
    const lines = x.ctx_neutral.split('\n');
    assert.equal(lines[lines.length - 1], lines[lines.length - 2], 'last line repeated');
    assert.ok(lines.length <= 4);
  }
  assert.equal(typeof keyText, 'function');
});

test('09 (optional): off by default; with a (stub) model, the over-used n-grams become data/lexicons/assistantese.local.json', async () => {
  const step09 = require('../../scripts/pipeline/09-assistantese');
  const ctx = stepCtx(D.dataDir, '09', D.sink);
  const off = await step09.runWith(ctx, { hash: 'x', inputs: {} }, null);
  assert.equal(off.summary.skipped, true);
  assert.ok(!fs.existsSync(path.join(D.dataDir, 'lexicons', 'assistantese.local.json')));
  let calls = 0;
  const res = await step09.runWith(ctx, { hash: 'x', inputs: {} }, {
    model: 'stub', limit: 200,
    reply: async () => {
      calls++;
      return calls % 2 ? "N'hésite pas à me dire, c'est une excellente question !" : 'Excellente question, je te recommande de réessayer.';
    },
  });
  assert.ok(calls > 100 && calls <= 200, String(calls));
  const out = readJson('lexicons/assistantese.local.json');
  assert.ok(Array.isArray(out.terms) && out.terms.includes('excellente question'), JSON.stringify(out.terms));
  assert.ok(!out.terms.some((/** @type {string} */ t) => t.includes('camille')));
  assert.equal(res.summary.replies, calls);
  assert.deepEqual(step09.ngrams("N'hésite pas"), ["n'hesite", 'pas', "n'hesite pas"]);
});

test('logs carry counts and ids, never message text', () => {
  const joined = D.lines.join('\n');
  for (const t of [LINES.long, LINES.sensitive, LINES.sensitiveReply, ...D.exp.texts]) assert.ok(!joined.includes(t), t.slice(0, 10));
});
