'use strict';
/**
 * WP8 step 11 (GIF banks, fake fetch: no network) on the SYNTHETIC export, and scripts/pack-deploy.js (data:pack)
 * on a synthetic data dir.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { GifBankSchema } = require('../../src/data/schemas');
const step11 = require('../../scripts/pipeline/11-gifs');
const G = require('../../scripts/pipeline/persona/gifbank');
const { pack, selectFiles, header, personaPersons } = require('../../scripts/pack-deploy');
const { buildData, stepCtx, LINES } = require('./wp8-helpers');
const { tempDir } = require('./helpers');

/** @type {Awaited<ReturnType<typeof buildData>>} */
let D;
test.before(async () => {
  D = await buildData('pb-wp8-gifs-', { upTo: '05' });
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

/**
 * Fake fetch: status per URL substring, a 429 first for some, a hang (until aborted) for others; records in-flight.
 * @param {Record<string, number|'hang'|'429then200'>} plan
 */
function fakeFetch(plan) {
  const seen = { calls: 0, maxInFlight: 0, methods: /** @type {string[]} */ ([]) };
  let inFlight = 0;
  /** @type {Map<string, number>} */
  const tries = new Map();
  /** @type {typeof globalThis.fetch} */
  const fetch = async (input, init) => {
    const url = String(input);
    seen.calls++;
    seen.methods.push(String(init?.method));
    inFlight++;
    seen.maxInFlight = Math.max(seen.maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 5));
      const key = Object.keys(plan).find((k) => url.includes(k));
      const p = key ? plan[key] : 404;
      if (p === 'hang') {
        await new Promise((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('timeout')), { once: true }));
      }
      const n = (tries.get(url) ?? 0) + 1;
      tries.set(url, n);
      const status = p === '429then200' ? (n === 1 ? 429 : 200) : /** @type {number} */ (p);
      return new Response(null, { status });
    } finally {
      inFlight--;
    }
  };
  return { fetch, seen };
}

test('11: GIF banks — own links in mined channels, uses, slug tokens, liveness with retries and timeouts', async () => {
  const ctx = stepCtx(D.dataDir, '11', D.sink);
  const fp = step11.fingerprint(ctx);
  const { fetch, seen } = fakeFetch({ 'chat-qui-danse': 200, 'chien-content': '429then200', 'crying-cat': 'hang' });
  const res = await step11.runWith(ctx, fp, { fetch, concurrency: 2, timeoutMs: 50, sleep: async () => {} });
  assert.ok(seen.maxInFlight <= 2, `in flight ${seen.maxInFlight}`);
  assert.ok(seen.methods.every((m) => m === 'HEAD'));
  const bank = GifBankSchema.parse(JSON.parse(fs.readFileSync(path.join(D.dataDir, 'gifs', 'exemple.json'), 'utf8')));
  const byUrl = Object.fromEntries(bank.gifs.map((g) => [g.url, g]));
  const dance = byUrl[LINES.gifUrl];
  assert.ok(dance, JSON.stringify(Object.keys(byUrl)));
  assert.equal(dance.uses, 2);
  assert.equal(dance.alive, true);
  assert.deepEqual(dance.tokens, ['chat', 'danse']);
  assert.equal(dance.slug, 'chat qui danse');
  assert.equal(byUrl[LINES.gifUrl2]?.alive, true, 'a 429 is retried');
  assert.ok(bank.gifs.every((g, i, a) => i === 0 || a[i - 1].uses >= g.uses), 'most used first');
  const cry = bank.gifs.find((g) => g.url.includes('crying-cat'));
  if (cry) assert.equal(cry.alive, false, 'a timeout with no previous verdict counts as dead');
  assert.ok(res.summary.unknown >= 0);
  // autre (alex) also gets a bank file, possibly empty
  assert.ok(fs.existsSync(path.join(D.dataDir, 'gifs', 'autre.json')));
  // a second run where the check times out keeps the previous verdict
  const again = fakeFetch({ 'chat-qui-danse': 'hang', 'chien-content': 'hang', 'crying-cat': 'hang' });
  await step11.runWith(ctx, fp, { fetch: again.fetch, concurrency: 4, timeoutMs: 20, sleep: async () => {} });
  const bank2 = JSON.parse(fs.readFileSync(path.join(D.dataDir, 'gifs', 'exemple.json'), 'utf8'));
  assert.equal(bank2.gifs.find((/** @type {any} */ g) => g.url === LINES.gifUrl).alive, true);
});

test('08/11: the real (network) runs refuse to start under node --test', async () => {
  const ctx = stepCtx(D.dataDir, '11', D.sink);
  await assert.rejects(async () => step11.run(ctx, { hash: 'x', inputs: {} }), /pas d'accès réseau/);
  const step08 = require('../../scripts/pipeline/08-embed');
  await assert.rejects(async () => step08.run(stepCtx(D.dataDir, '08'), { hash: 'x', inputs: {} }), /pas d'accès réseau/);
});

test('11: checkUrl — 405 falls back to GET, 3xx is alive, 4xx dead, 5xx/network retried then unknown', async () => {
  /** @param {(method: string, n: number) => number|Error} plan */
  const fake = (plan) => {
    /** @type {string[]} */
    const methods = [];
    /** @type {typeof globalThis.fetch} */
    const fetch = async (_u, init) => {
      const m = String(init?.method);
      methods.push(m);
      const r = plan(m, methods.length);
      if (r instanceof Error) throw r;
      return new Response(null, { status: r });
    };
    return { fetch, methods };
  };
  const sleep = async () => {};
  const a = fake((m) => (m === 'HEAD' ? 405 : 200));
  assert.deepEqual(await G.checkUrl('https://tenor.com/view/x-gif-1', { fetch: a.fetch, sleep }), { alive: true, status: 200 });
  assert.deepEqual(a.methods, ['HEAD', 'GET']);
  const b = fake(() => 301);
  assert.equal((await G.checkUrl('https://tenor.com/view/x-gif-1', { fetch: b.fetch, sleep })).alive, true);
  const c = fake(() => 404);
  assert.deepEqual(await G.checkUrl('https://tenor.com/view/x-gif-1', { fetch: c.fetch, sleep }), { alive: false, status: 404 });
  assert.equal(c.methods.length, 1, 'a 404 is final');
  const d = fake(() => 503);
  assert.deepEqual(await G.checkUrl('https://tenor.com/view/x-gif-1', { fetch: d.fetch, sleep, retries: 2 }), { alive: null, status: 503 });
  assert.equal(d.methods.length, 3);
  const e = fake((_m, n) => (n < 3 ? new Error('réseau') : 200));
  assert.equal((await G.checkUrl('https://tenor.com/view/x-gif-1', { fetch: e.fetch, sleep, retries: 2 })).alive, true);
});

test('11: helpers — GIF links of a text, canonical form, slug words', () => {
  assert.deepEqual(G.gifUrls('regarde https://tenor.com/view/chat-gif-12?x=1 et https://example.com/a.gif'), ['https://tenor.com/view/chat-gif-12']);
  assert.deepEqual(G.gifUrls('https://www.giphy.com/gifs/chien-content-abcDEF123).'), ['https://giphy.com/gifs/chien-content-abcDEF123']);
  assert.equal(G.gifSlug('https://tenor.com/view/crying-cat-gif-123'), 'crying cat');
  assert.equal(G.gifSlug('https://media.giphy.com/media/abc/giphy.gif'), '');
});

// ───────────────────────────── data:pack ─────────────────────────────

/**
 * Minimal tar reader (ustar): name → { size, type, data }, checksums verified.
 * @param {Buffer} buf
 */
function readTar(buf) {
  /** @type {Map<string, { type: string, data: Buffer }>} */
  const out = new Map();
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (/** @type {number} */ a, /** @type {number} */ b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    assert.equal(parseInt(str(148, 156).trim(), 8), sum, 'header checksum');
    assert.equal(str(257, 263), 'ustar');
    const prefix = str(345, 500);
    const name = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100);
    const size = parseInt(str(124, 136), 8);
    const type = str(156, 157);
    out.set(name, { type, data: buf.subarray(off + 512, off + 512 + size) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

test('data:pack — only the deployable files, complete SQLite files, a manifest, valid ustar', () => {
  const root = tempDir('pb-pack-');
  try {
    const data = path.join(root, 'data');
    /** @param {string} rel @param {string} content */
    const w = (rel, content) => {
      fs.mkdirSync(path.dirname(path.join(data, rel)), { recursive: true });
      fs.writeFileSync(path.join(data, rel), content);
    };
    const keep = ['config.json', 'config-pipeline.json', 'personas/exemple.json', 'identity/people.json', 'stats/camille.json',
      'stats/camille.charlm.json.gz', 'gifs/exemple.json', 'bibles/exemple.md', 'safety/denylist.json', 'models/turntaking.json'];
    const skip = ['config.json.example', 'personas/exemple.json.example', 'identity/confirmed.json', 'identity/message_overrides.jsonl',
      'corpus/corpus.sqlite', 'eval/split.json', 'cache/embed/x.sqlite', 'state/runtime.sqlite', '.manifests/07.json',
      'bibles/_inputs/exemple/notes.md', 'index/eval/exemple.sqlite', 'lexicons/assistantese.local.json', 'sim/x.json'];
    for (const f of [...keep, ...skip]) w(f, `{"f":"${f}"}`);
    // a production index left in WAL mode by a writer that stopped (its -wal holds rows the main file lacks)
    fs.mkdirSync(path.join(data, 'index'), { recursive: true });
    const idx = path.join(data, 'index', 'exemple.sqlite');
    const src = path.join(root, 'src.sqlite');
    const db = new DatabaseSync(src);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA wal_autocheckpoint = 0');
    db.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1), (2), (3);');
    db.exec('INSERT INTO t VALUES (4)');
    fs.copyFileSync(src, idx);
    fs.copyFileSync(`${src}-wal`, `${idx}-wal`);
    db.close();
    assert.ok(fs.statSync(`${idx}-wal`).size > 0);
    const sel = selectFiles(data).map((f) => f.rel);
    assert.deepEqual(sel.sort(), [...keep, 'index/exemple.sqlite'].sort(), 'no -wal, no eval index, no corpus…');

    const res = pack({ dataDir: data });
    assert.equal(res.files, keep.length + 1);
    assert.ok(!fs.existsSync(`${idx}-wal`) || fs.statSync(`${idx}-wal`).size === 0, 'WAL folded back');
    const tar = readTar(fs.readFileSync(path.join(data, 'deploy.tar')));
    const files = [...tar].filter(([, e]) => e.type === '0').map(([n]) => n).sort();
    assert.deepEqual(files, [...keep, 'index/exemple.sqlite', '.deploy-manifest.json'].sort());
    assert.ok(tar.has('index/') && tar.get('index/')?.type === '5', 'directory entries');
    for (const f of keep) assert.equal(tar.get(f)?.data.toString(), `{"f":"${f}"}`);
    const packedDb = /** @type {{ data: Buffer }} */ (tar.get('index/exemple.sqlite')).data;
    const copy = path.join(root, 'copy.sqlite');
    fs.writeFileSync(copy, packedDb);
    const c = new DatabaseSync(copy, { readOnly: true });
    try {
      assert.equal(/** @type {any} */ (c.prepare('SELECT count(*) AS n FROM t').get()).n, 4, 'the WAL rows are in the packed file');
    } finally {
      c.close();
    }
    const manifest = JSON.parse(/** @type {{ data: Buffer }} */ (tar.get('.deploy-manifest.json')).data.toString());
    assert.equal(manifest.files.length, keep.length + 1);
    assert.ok(res.warnings.some((x) => x.includes('stats/_global.json')));
    // long paths go through the ustar prefix
    const long = header(`${'d'.repeat(120)}/fichier.json`, { size: 1, mtime: 0 });
    assert.equal(long.subarray(345, 465).toString().replace(/\0.*$/s, ''), 'd'.repeat(120));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('data:pack — per-person stats only for the persons who have a bot (shared _* files always)', () => {
  const root = tempDir('pb-pack-min-');
  try {
    const data = path.join(root, 'data');
    /** @param {string} rel @param {string} content */
    const w = (rel, content) => {
      fs.mkdirSync(path.dirname(path.join(data, rel)), { recursive: true });
      fs.writeFileSync(path.join(data, rel), content);
    };
    w('identity/people.json', JSON.stringify({ version: 1, persons: [
      { personId: 'camille', personaId: 'exemple' }, { personId: 'sam', personaId: null }, { personId: 'lea' },
    ] }));
    for (const p of ['camille', 'sam', 'lea']) for (const ext of ['json', 'lexicon.json', 'charlm.json.gz']) w(`stats/${p}.${ext}`, '{}');
    for (const f of ['stats/_global.json', 'stats/_server.charlm.json.gz', 'stats/_report.md']) w(f, '{}');
    assert.deepEqual([...(personaPersons(data) ?? [])], ['camille']);
    const stats = selectFiles(data).filter((f) => f.group === 'stats').map((f) => f.rel).sort();
    assert.deepEqual(stats, ['stats/_global.json', 'stats/_report.md', 'stats/_server.charlm.json.gz',
      'stats/camille.charlm.json.gz', 'stats/camille.json', 'stats/camille.lexicon.json']);
    // no readable people.json: nothing is filtered
    w('identity/people.json', 'pas du json');
    assert.equal(personaPersons(data), null);
    assert.equal(selectFiles(data).filter((f) => f.group === 'stats').length, 12);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
