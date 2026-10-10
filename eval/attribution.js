#!/usr/bin/env node
'use strict';
/**
 * Attribution metric (SPEC §22.2): who wrote this reply? A multinomial logistic regression over hashed (2^20) word
 * 1–2-grams and char 2–5-grams, classes = the persons that have a persona plus "other" (the other known humans),
 * trained on TRAIN-split bursts. It deliberately uses other features than the composer's char-4 LM scorer (Goodhart
 * guard). The score of a persona is its generated replies' top-1 accuracy ÷ the accuracy on its real held-out
 * replies (the ceiling, TEST split); gate (§22.3): ≥ 70 % of the ceiling for the active personas. Pooled, the ceiling is
 * the persona ceilings weighed by spoken cases (`pooledCeiling`), not the balanced accuracy over every class.
 *
 *   node eval/attribution.js --train [--data <dir>] [--per-class 20000] [--epochs 6] [--seed 42]
 *       → data/eval/attribution/model.json (classes, counts, dev and held-out accuracies) + model.bin.gz (weights)
 *   node eval/attribution.js --run <dir|name> [--data <dir>]            → <run>/attribution.json
 *
 * Training: class-balanced (each class weighs the same), at most `--per-class` bursts per class (deterministic hash
 * order), SGD on the softmax loss with a decaying step; the epoch with the best balanced accuracy on DEV bursts is
 * kept. A burst is read as its reply lines (steps 07/12 targetLine: no media placeholders, GIF-only → "[gif: …]",
 * ≤ 4 messages), the same form as the cases' real and generated replies. Console: counts and accuracies only.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { makeRng } = require('../src/core/rng');
const { openCorpus } = require('../scripts/pipeline/lib/corpus');
const { readJsonIfExists, sha1 } = require('../scripts/pipeline/lib/common');
const U = require('../scripts/pipeline/persona/units');
const { personasOf } = require('../scripts/pipeline/persona/shared');
const {
  DEFAULT_DATA_DIR, runDirOf, readRun, writeJsonFile, parseCli, runCli, isSpoken, round, mean, personaOrder,
} = require('./common');

/** @typedef {import('./common').Triple} Triple */

const BITS = 20;
const DIM = 1 << BITS;
const OTHER = 'other';
const HOLDOUT_MAX = 2000;
const DEV_MAX = 600;

/** @param {string} dataDir */
const modelDir = (dataDir) => path.join(dataDir, 'eval', 'attribution');

// ───────────────────────────── features ─────────────────────────────

/**
 * FNV-1a 32-bit of a string, to a bucket of the hashed space.
 * @param {string} s
 */
function bucket(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) & (DIM - 1);
}

/**
 * Sparse feature vector of a reply: word unigrams and bigrams (lowercased, accents and punctuation tokens kept),
 * char 2–5-grams of the raw text (case kept), log-scaled counts, L2-normalized.
 * @param {readonly string[]} lines
 * @returns {{ idx: Int32Array, val: Float32Array }}
 */
function features(lines) {
  /** @type {Map<number, number>} */
  const counts = new Map();
  /** @param {string} k */
  const add = (k) => {
    const b = bucket(k);
    counts.set(b, (counts.get(b) ?? 0) + 1);
  };
  for (const line of lines) {
    const toks = ['<s>', ...(line.toLowerCase().match(/[\p{L}\p{N}']+|[^\s\p{L}\p{N}]/gu) ?? []), '</s>'];
    for (let i = 1; i < toks.length - 1; i++) add(`w:${toks[i]}`);
    for (let i = 0; i + 1 < toks.length; i++) add(`b:${toks[i]} ${toks[i + 1]}`);
    const s = ` ${line} `;
    for (let n = 2; n <= 5; n++) for (let i = 0; i + n <= s.length; i++) add(`c${n}:${s.slice(i, i + n)}`);
  }
  const idx = new Int32Array(counts.size);
  const val = new Float32Array(counts.size);
  let k = 0;
  let norm = 0;
  for (const [b, c] of counts) {
    idx[k] = b;
    const v = 1 + Math.log(c);
    val[k] = v;
    norm += v * v;
    k++;
  }
  const inv = norm > 0 ? 1 / Math.sqrt(norm) : 0;
  for (let i = 0; i < val.length; i++) val[i] *= inv;
  return { idx, val };
}

// ───────────────────────────── model ─────────────────────────────

/**
 * @typedef {object} AttributionModel
 * @property {string[]} classes  personIds of the persona persons, then "other"
 * @property {Float32Array} W  DIM × K, row-major by feature
 * @property {Float32Array} b  K
 */

/**
 * Class probabilities of a reply.
 * @param {AttributionModel} m @param {readonly string[]} lines
 * @returns {Float64Array}
 */
function predict(m, lines) {
  const K = m.classes.length;
  const { idx, val } = features(lines);
  const z = new Float64Array(K);
  for (let k = 0; k < K; k++) z[k] = m.b[k];
  for (let i = 0; i < idx.length; i++) {
    const o = idx[i] * K;
    const v = val[i];
    for (let k = 0; k < K; k++) z[k] += v * m.W[o + k];
  }
  return softmax(z);
}

/** @param {Float64Array} z */
function softmax(z) {
  let mx = -Infinity;
  for (const x of z) if (x > mx) mx = x;
  let s = 0;
  for (let k = 0; k < z.length; k++) {
    z[k] = Math.exp(z[k] - mx);
    s += z[k];
  }
  for (let k = 0; k < z.length; k++) z[k] /= s;
  return z;
}

/** @param {Float64Array} p */
function argmax(p) {
  let best = 0;
  for (let k = 1; k < p.length; k++) if (p[k] > p[best]) best = k;
  return best;
}

/**
 * Class-balanced SGD on the softmax loss. `examples` are [lines, class index]; the best epoch on `dev` (balanced
 * accuracy) is kept.
 * @param {readonly [string[], number][]} examples
 * @param {string[]} classes
 * @param {{ epochs?: number, lr?: number, seed?: string, dev?: readonly [string[], number][], log?: (line: string) => void }} [o]
 * @returns {{ model: AttributionModel, history: { epoch: number, devBalancedAcc: number|null }[], bestEpoch: number }}
 */
function train(examples, classes, o = {}) {
  const K = classes.length;
  const epochs = o.epochs ?? 6;
  const lr0 = o.lr ?? 0.4;
  const rng = makeRng(o.seed ?? 'attribution');
  const counts = new Array(K).fill(0);
  for (const [, y] of examples) counts[y]++;
  const present = counts.filter((n) => n > 0).length;
  const cw = counts.map((n) => (n > 0 ? examples.length / (present * n) : 0));
  /** @type {AttributionModel} */
  const m = { classes, W: new Float32Array(DIM * K), b: new Float32Array(K) };
  /** @type {AttributionModel|null} */
  let best = null;
  let bestScore = -1;
  let bestEpoch = 0;
  /** @type {{ epoch: number, devBalancedAcc: number|null }[]} */
  const history = [];
  const order = examples.map((_, i) => i);
  const z = new Float64Array(K);
  for (let e = 1; e <= epochs; e++) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rng.u() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const lr = lr0 / (1 + 0.5 * (e - 1));
    for (const i of order) {
      const [lines, y] = examples[i];
      const { idx, val } = features(lines);
      for (let k = 0; k < K; k++) z[k] = m.b[k];
      for (let a = 0; a < idx.length; a++) {
        const off = idx[a] * K;
        const v = val[a];
        for (let k = 0; k < K; k++) z[k] += v * m.W[off + k];
      }
      softmax(z);
      const w = cw[y] * lr;
      for (let k = 0; k < K; k++) {
        const g = (z[k] - (k === y ? 1 : 0)) * w;
        if (g === 0) continue;
        m.b[k] -= g;
        for (let a = 0; a < idx.length; a++) m.W[idx[a] * K + k] -= g * val[a];
      }
    }
    const devAcc = o.dev?.length ? balancedAccuracy(m, o.dev).balanced : null;
    history.push({ epoch: e, devBalancedAcc: round(devAcc) });
    o.log?.(`attribution : époque ${e}/${epochs}, dev équilibrée ${round(devAcc) ?? '-'}`);
    if (devAcc === null) {
      bestEpoch = e;
    } else if (devAcc > bestScore) {
      bestScore = devAcc;
      bestEpoch = e;
      best = e === epochs ? m : { classes, W: m.W.slice(), b: m.b.slice() };
    }
  }
  return { model: best ?? m, history, bestEpoch };
}

/**
 * Per-class top-1 accuracy and their mean (balanced accuracy).
 * @param {AttributionModel} m @param {readonly [string[], number][]} data
 */
function balancedAccuracy(m, data) {
  const K = m.classes.length;
  const n = new Array(K).fill(0);
  const hit = new Array(K).fill(0);
  for (const [lines, y] of data) {
    n[y]++;
    if (argmax(predict(m, lines)) === y) hit[y]++;
  }
  /** @type {Record<string, { n: number, acc: number|null }>} */
  const perClass = {};
  for (let k = 0; k < K; k++) perClass[m.classes[k]] = { n: n[k], acc: n[k] ? round(hit[k] / n[k]) : null };
  const accs = n.map((x, k) => (x ? hit[k] / x : null)).filter((x) => x !== null);
  return { perClass, balanced: accs.length ? /** @type {number} */ (mean(/** @type {number[]} */ (accs))) : null };
}

/** @param {AttributionModel} m @param {string} dir @param {Record<string, unknown>} meta */
function saveModel(m, dir, meta) {
  fs.mkdirSync(dir, { recursive: true });
  const buf = Buffer.concat([Buffer.from(m.W.buffer, m.W.byteOffset, m.W.byteLength), Buffer.from(m.b.buffer, m.b.byteOffset, m.b.byteLength)]);
  const gz = zlib.gzipSync(buf, { level: 1 });
  const tmp = path.join(dir, `model.bin.gz.tmp-${process.pid}`);
  fs.writeFileSync(tmp, gz);
  fs.renameSync(tmp, path.join(dir, 'model.bin.gz'));
  writeJsonFile(path.join(dir, 'model.json'), { version: 1, bits: BITS, classes: m.classes, weightsSha1: sha1(gz), ...meta });
}

/** @param {string} dir @returns {{ model: AttributionModel, meta: any }} */
function loadModel(dir) {
  const meta = readJsonIfExists(path.join(dir, 'model.json'));
  const bin = path.join(dir, 'model.bin.gz');
  if (!meta || !fs.existsSync(bin)) throw new Error(`modèle d'attribution absent (${dir}) : lancez node eval/attribution.js --train`);
  if (meta.bits !== BITS) throw new Error('modèle d\'attribution d\'une autre taille : relancez --train');
  const raw = zlib.gunzipSync(fs.readFileSync(bin));
  const K = meta.classes.length;
  const all = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  if (all.length !== DIM * K + K) throw new Error('model.bin.gz : taille inattendue');
  return { model: { classes: meta.classes, W: all.subarray(0, DIM * K), b: all.subarray(DIM * K) }, meta };
}

// ───────────────────────────── corpus ─────────────────────────────

/**
 * Reply-form bursts of the mined channels, by split, labelled with their class.
 * @param {string} dataDir
 * @param {string[]} classes
 * @returns {{ train: [string[], number][], dev: [string[], number][], test: [string[], number][] }}
 */
function corpusBursts(dataDir, classes) {
  const cls = new Map(classes.map((c, i) => [c, i]));
  const other = /** @type {number} */ (cls.get(OTHER));
  const db = openCorpus(path.join(dataDir, 'corpus', 'corpus.sqlite'), { readOnly: true });
  /** @type {{ train: [string[], number][], dev: [string[], number][], test: [string[], number][] }} */
  const out = { train: [], dev: [], test: [] };
  try {
    let cur = /** @type {{ id: number, y: number, split: string, turns: any[] }|null} */ (null);
    const flush = () => {
      if (!cur) return;
      const lines = U.targetLines(cur.turns);
      if (!U.thinTarget(lines) && (cur.split === 'train' || cur.split === 'dev' || cur.split === 'test')) {
        out[/** @type {'train'|'dev'|'test'} */ (cur.split)].push([lines, cur.y]);
      }
      cur = null;
    };
    for (const r of /** @type {Iterable<Record<string, any>>} */ (db.prepare(`SELECT m.burst_id, m.text, m.media_json, b.person_id, b.split
        FROM messages m JOIN bursts b ON b.id = m.burst_id JOIN channels c ON c.id = m.channel_id
        WHERE c.mined = 1 AND m.author_kind = 'human' AND b.person_id IS NOT NULL ORDER BY m.burst_id, m.seq`).iterate())) {
      const id = Number(r.burst_id);
      if (!cur || cur.id !== id) {
        flush();
        cur = { id, y: cls.get(String(r.person_id)) ?? other, split: String(r.split), turns: [] };
      }
      cur.turns.push({ text: String(r.text ?? ''), media: r.media_json ? JSON.parse(r.media_json) : [], deleted: false, isCommand: false });
    }
    flush();
  } finally {
    db.close();
  }
  return out;
}

/**
 * At most `max` examples per class, in a deterministic hash order of their text.
 * @param {readonly [string[], number][]} data @param {number} max @param {string} salt
 */
function capPerClass(data, max, salt) {
  /** @type {Map<number, { k: number, e: [string[], number] }[]>} */
  const by = new Map();
  for (const e of data) {
    const l = by.get(e[1]) ?? [];
    l.push({ k: U.hashU(`${salt}:${e[0].join('\n')}`), e });
    by.set(e[1], l);
  }
  /** @type {[string[], number][]} */
  const out = [];
  for (const l of by.values()) out.push(...l.sort((a, b) => a.k - b.k).slice(0, max).map((x) => x.e));
  return out;
}

/**
 * Trains and saves the model.
 * @param {{ data: string, perClass: number, epochs: number, seed: string, out?: (line: string) => void }} o
 */
function trainModel(o) {
  const out = o.out ?? (() => {});
  const people = readJsonIfExists(path.join(o.data, 'identity', 'people.json'));
  if (!people) throw new Error('identity/people.json absent');
  const classes = [...new Set(personasOf(people).map((p) => p.personId))].sort();
  classes.push(OTHER);
  const t0 = Date.now();
  const all = corpusBursts(o.data, classes);
  const trainSet = capPerClass(all.train, o.perClass, 'train');
  const dev = capPerClass(all.dev, DEV_MAX, 'dev');
  const holdout = capPerClass(all.test, HOLDOUT_MAX, 'test');
  out(`attribution : ${trainSet.length} rafales d'entraînement (${all.train.length} disponibles), ${dev.length} dev, ${holdout.length} test, ${classes.length} classes`);
  const { model, history, bestEpoch } = train(trainSet, classes, { epochs: o.epochs, seed: o.seed, dev, log: out });
  const devAcc = balancedAccuracy(model, dev);
  const testAcc = balancedAccuracy(model, holdout);
  /** @type {Record<string, number>} */
  const trainCounts = {};
  for (const [, y] of trainSet) trainCounts[classes[y]] = (trainCounts[classes[y]] ?? 0) + 1;
  const meta = {
    trainedAt: new Date().toISOString(),
    split: { train: 'train', model: 'dev (meilleure époque)', ceiling: 'test' },
    perClass: o.perClass,
    epochs: o.epochs,
    bestEpoch,
    seed: o.seed,
    trainCounts,
    history,
    dev: { balanced: round(devAcc.balanced), perClass: devAcc.perClass },
    /** the ceiling of §22.2: accuracy on each class's real held-out (test split) replies */
    holdout: { balanced: round(testAcc.balanced), perClass: testAcc.perClass },
    durationMs: Date.now() - t0,
  };
  saveModel(model, modelDir(o.data), meta);
  out(`attribution : dev équilibrée ${meta.dev.balanced}, test équilibrée ${meta.holdout.balanced} (époque ${bestEpoch}), ${Math.round(meta.durationMs / 1000)} s`);
  return meta;
}

// ───────────────────────────── run scoring ─────────────────────────────

/**
 * Attribution of a run's real and generated replies.
 * @param {readonly Triple[]} triples
 * @param {AttributionModel} model
 * @param {any} meta  model.json
 * @param {string[]} [order]
 */
function scoreRun(triples, model, meta, order) {
  const cls = new Map(model.classes.map((c, i) => [c, i]));
  /** @type {{ caseId: string, personaId: string, real: { pred: string, p: number }, gen: { pred: string, p: number }|null }[]} */
  const perCase = [];
  for (const t of triples) {
    const y = cls.get(t.personId);
    if (y === undefined) continue;
    const pr = predict(model, t.real);
    const real = { pred: model.classes[argmax(pr)], p: /** @type {number} */ (round(pr[y])) };
    let gen = null;
    if (isSpoken(t)) {
      const pg = predict(model, /** @type {string[]} */ (t.generated.lines));
      gen = { pred: model.classes[argmax(pg)], p: /** @type {number} */ (round(pg[y])) };
    }
    perCase.push({ caseId: t.caseId, personaId: t.personaId, real, gen });
  }
  /** @type {Record<string, string>} */
  const personOf = Object.fromEntries(triples.map((t) => [t.personaId, t.personId]));
  /** @type {Record<string, any>} */
  const personas = {};
  const ids = order ?? [...new Set(perCase.map((c) => c.personaId))];
  for (const p of ids) {
    const cs = perCase.filter((c) => c.personaId === p);
    if (cs.length) personas[p] = summarize(cs, personOf, meta.holdout?.perClass?.[personOf[p]]?.acc ?? null);
  }
  const all = summarize(perCase, personOf, pooledCeiling(personas));
  return { version: 1, model: { classes: model.classes, weightsSha1: meta.weightsSha1, holdoutBalanced: meta.holdout?.balanced ?? null }, personas, pooled: all, perCase };
}

/**
 * Ceiling of the pooled cases: the persona ceilings weighed like the pooled generated accuracy (by spoken cases), so
 * the pooled ratio compares like with like. The model's balanced held-out accuracy is not that ceiling: it gives every
 * class the same weight, "other" included, which no case belongs to.
 * @param {Record<string, { spoken: number, ceiling: number|null }>} personas
 */
function pooledCeiling(personas) {
  let w = 0;
  let s = 0;
  for (const x of Object.values(personas)) {
    if (x.ceiling === null || x.ceiling === undefined || !(x.spoken > 0)) continue;
    w += x.spoken;
    s += x.spoken * x.ceiling;
  }
  return w > 0 ? round(s / w) : null;
}

/**
 * @param {readonly { personaId: string, real: { pred: string, p: number }, gen: { pred: string, p: number }|null }[]} cs
 * @param {Record<string, string>} personOf  persona id → its person (the right answer)
 * @param {number|null} ceiling  held-out accuracy of the person (pooled: the balanced one)
 */
function summarize(cs, personOf, ceiling) {
  const spoken = cs.filter((c) => c.gen !== null);
  const hitGen = spoken.filter((c) => c.gen && c.gen.pred === personOf[c.personaId]).length;
  const hitReal = cs.filter((c) => c.real.pred === personOf[c.personaId]).length;
  const hitRealSpoken = spoken.filter((c) => c.real.pred === personOf[c.personaId]).length;
  const genAcc = spoken.length ? hitGen / spoken.length : null;
  /** @type {Record<string, number>} */
  const genPredicted = {};
  for (const c of spoken) if (c.gen) genPredicted[c.gen.pred] = (genPredicted[c.gen.pred] ?? 0) + 1;
  return {
    cases: cs.length,
    spoken: spoken.length,
    genAcc: round(genAcc),
    realAcc: round(cs.length ? hitReal / cs.length : null),
    realAccSpoken: round(spoken.length ? hitRealSpoken / spoken.length : null),
    ceiling,
    ratio: genAcc !== null && ceiling ? round(genAcc / ceiling) : null,
    ratioPaired: genAcc !== null && hitRealSpoken ? round(hitGen / hitRealSpoken) : null,
    meanPGen: round(mean(spoken.map((c) => /** @type {{ p: number }} */ (c.gen).p))),
    meanPReal: round(mean(cs.map((c) => c.real.p))),
    genPredicted,
  };
}

/** @param {readonly string[]} argv */
async function main(argv) {
  const a = parseCli(argv, {
    '--train': ['train', 'flag'], '--run': ['run', 'string'], '--data': ['data', 'path'], '--per-class': ['perClass', 'int'],
    '--epochs': ['epochs', 'int'], '--seed': ['seed', 'string'],
  }, { train: false, run: '', data: DEFAULT_DATA_DIR, perClass: 20000, epochs: 6, seed: '42' });
  if (!a.train && !a.run) throw new Error('usage : node eval/attribution.js --train | --run <dossier|nom>');
  const say = (/** @type {string} */ l) => process.stdout.write(`${l}\n`);
  if (a.train) trainModel({ data: a.data, perClass: a.perClass, epochs: a.epochs, seed: a.seed, out: say });
  if (a.run) {
    const dir = runDirOf(a.data, a.run);
    const { run, triples } = readRun(dir);
    const { model, meta } = loadModel(modelDir(a.data));
    const r = scoreRun(triples, model, meta, personaOrder(run, triples));
    writeJsonFile(path.join(dir, 'attribution.json'), r);
    say(`attribution : ${r.pooled.spoken} réponses générées, exactitude ${r.pooled.genAcc ?? '-'} (réel ${r.pooled.realAcc ?? '-'})`);
    for (const [p, s] of Object.entries(r.personas)) {
      say(`  ${p.padEnd(12)} généré ${s.genAcc ?? '-'} · réel ${s.realAcc ?? '-'} · plafond ${s.ceiling ?? '-'} · ratio ${s.ratio ?? '-'} (n=${s.spoken})`);
    }
  }
  return 0;
}

module.exports = {
  features, bucket, predict, train, balancedAccuracy, saveModel, loadModel, corpusBursts, capPerClass, trainModel, scoreRun, summarize,
  pooledCeiling, modelDir, DIM, OTHER, main,
};

runCli(module, main);
