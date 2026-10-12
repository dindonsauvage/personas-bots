#!/usr/bin/env node
'use strict';
/**
 * Formula miner (G8 B; G7 FIX7A's scratch miner made generic): which patterns do a run's generated lines over-play
 * against each person's TRAIN messages? Candidates for data/lexicon/formulas.json (pipeline step 15's quota).
 *
 *   node eval/mine.js --run <name>[,<name>...] [--data <dir>] [--out <file>] [--min-count 3] [--min-convs 3] [--ratio 2]
 *       → <out> (default data/eval/mined/<first run>.json)
 *
 * Runs of the DEV split only (G7 review: formulas chosen on a TEST run's outputs tune the bots on the test; a TEST run
 * is refused). Features of a generated line (GIF slots skipped), scene tokens without punctuation:
 * - `open1|w`, `open2|w w`: the first one / two tokens;
 * - `ng1..3|…`: word n-grams (persons' names and all-stopword n-grams left out), `laugh|…` (a laugh token, repeats
 *   folded), `emoji|…`;
 * - `class|opener:<class>` (G8 B, G7 REPORT §6.4: one bot opened 14 lines in 100 with an infinitive, its person about
 *   none — no word list sees that): the first token's form class — `infinitive` (the step-15 `{INF}` pattern),
 *   `participle` (-é, -ée, -és, -ées), `gerund` (-ant), `adverb` (-ment); each comes with the pattern to paste.
 * A feature is a candidate when it holds in ≥ min-count generated lines of ≥ min-convs conversations and its rate is
 * above ratio × the person's TRAIN rate (step 15's selection: humans, mined channels, no command, content without media
 * placeholders). The output holds the features (generated n-grams: data, gitignored) with counts and rates; the console
 * prints counts only, never a feature's text.
 */
const fs = require('node:fs');
const path = require('node:path');
const { analyzeTurn, compileLexicons } = require('../src/core/scene');
const { isGifSlot } = require('../src/post/text');
const { openCorpus } = require('../scripts/pipeline/lib/corpus');
const { readJsonIfExists } = require('../scripts/pipeline/lib/common');
const { STOPWORDS, isDegenerate } = require('../scripts/pipeline/persona/lexicon');
const { INFINITIVE_SRC, tolerant } = require('../scripts/pipeline/persona/formulas');
const { DEFAULT_DATA_DIR, runDirOf, readRun, writeJsonFile, parseCli, runCli, isSpoken, round } = require('./common');

/** @typedef {import('./common').Triple} Triple */

/**
 * The opener classes: name → [the folded-token test, the formulas.json pattern of an `opener` formula].
 * @type {Readonly<Record<string, [RegExp, string]>>}
 */
const OPENER_CLASSES = Object.freeze({
  infinitive: [new RegExp(`^${tolerant(INFINITIVE_SRC)}$`, 'i'), '{INF}'],
  participle: [/^[a-zà-ÿ]{2,}(?:é|ée|és|ées)$/i, '[a-z\\u00e0-\\u00ff]{2,}(?:é|ée|és|ées)'],
  gerund: [/^[a-zà-ÿ]{3,}ant$/i, '[a-z\\u00e0-\\u00ff]{3,}ant'],
  adverb: [/^[a-zà-ÿ]{3,}ment$/i, '[a-z\\u00e0-\\u00ff]{3,}ment'],
});

/**
 * The names of people.json (first names, aliases, person ids), folded: never a feature (a name is a person's, and
 * "a name in front" is a formula of its own).
 * @param {any} people
 */
function namesOf(people) {
  const out = new Set();
  const fold = (/** @type {unknown} */ s) => String(s ?? '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().trim();
  for (const p of people?.persons ?? []) {
    out.add(fold(p.firstName));
    out.add(fold(p.personId));
    for (const a of p.aliases ?? []) out.add(fold(a?.a));
  }
  out.delete('');
  return out;
}

/**
 * Features of one line's tokens (see the header).
 * @param {readonly { t: string, k: string }[]} tokens  scene tokens without punctuation
 * @param {{ names: Set<string>, laughToken: (t: string) => boolean }} o
 * @returns {Set<string>}
 */
function lineFeatures(tokens, o) {
  /** @type {Set<string>} */
  const f = new Set();
  const w = tokens.map((t) => t.t);
  if (w.length) {
    f.add(`open1|${w[0]}`);
    // G8 review: a person's name is no form class (a first name in -er / -ir is not an infinitive)
    for (const [name, [re]] of Object.entries(OPENER_CLASSES)) if (tokens[0].k !== 'emoji' && !o.names.has(w[0]) && re.test(w[0])) f.add(`class|opener:${name}`);
  }
  if (w.length >= 2) f.add(`open2|${w[0]} ${w[1]}`);
  for (let n = 1; n <= 3; n++) {
    for (let i = 0; i + n <= tokens.length; i++) {
      const g = tokens.slice(i, i + n);
      const words = g.map((t) => t.t);
      if (g.some((t) => t.k === 'emoji')) {
        if (n === 1) f.add(`emoji|${words[0]}`);
        continue;
      }
      if (words.some((x) => o.names.has(x))) continue;
      if (words.every((x) => STOPWORDS.has(x))) continue;
      if (n === 1 && o.laughToken(words[0])) {
        f.add(`laugh|${words[0].replace(/(.)\1+/gu, '$1')}`);
        continue;
      }
      f.add(`ng${n}|${words.join(' ')}`);
    }
  }
  return f;
}

/**
 * The tokens of a text (scene analysis, punctuation dropped).
 * @param {string} text @param {any} lex @param {readonly any[]} [media]
 */
function tokensOf(text, lex, media = []) {
  const info = analyzeTurn(/** @type {any} */ ({ text, media }), lex);
  return { content: info.content.trim(), tokens: info.tokens.filter((t) => t.k !== 'punct').map((t) => ({ t: t.t, k: t.k })), all: info.tokens };
}

/**
 * Candidates of one person: the generated lines' features vs the person's TRAIN messages.
 * @param {readonly Triple[]} triples  the person's cases (DEV)
 * @param {Iterable<string>} realTexts  the person's TRAIN message contents
 * @param {{ names: Set<string>, lex: any, minCount: number, minConvs: number, ratio: number }} o
 */
function minePerson(triples, realTexts, o) {
  /** @type {Map<string, number>} */
  const genCount = new Map();
  /** @type {Map<string, Set<string>>} */
  const genConvs = new Map();
  let genLines = 0;
  const opts = { names: o.names, laughToken: o.lex.laughToken };
  for (const t of triples) {
    if (!isSpoken(t)) continue;
    for (const line of /** @type {string[]} */ (t.generated.lines)) {
      if (isGifSlot(line) || !line.trim()) continue;
      genLines++;
      for (const k of lineFeatures(tokensOf(line, o.lex).tokens, opts)) {
        genCount.set(k, (genCount.get(k) ?? 0) + 1);
        const s = genConvs.get(k) ?? new Set();
        s.add(String(t.convId));
        genConvs.set(k, s);
      }
    }
  }
  const want = new Set([...genCount].filter(([k, n]) => n >= o.minCount && /** @type {Set<string>} */ (genConvs.get(k)).size >= o.minConvs).map(([k]) => k));
  /** @type {Map<string, number>} */
  const realCount = new Map([...want].map((k) => [k, 0]));
  let realMsgs = 0;
  for (const text of realTexts) {
    const { content, tokens } = tokensOf(text, o.lex);
    if (!content) continue;
    realMsgs++;
    for (const k of lineFeatures(tokens, opts)) if (want.has(k)) realCount.set(k, /** @type {number} */ (realCount.get(k)) + 1);
  }
  const rows = [...want].map((k) => {
    const g = /** @type {number} */ (genCount.get(k)) / Math.max(1, genLines);
    const r = /** @type {number} */ (realCount.get(k)) / Math.max(1, realMsgs);
    const cls = k.startsWith('class|opener:') ? OPENER_CLASSES[k.slice('class|opener:'.length)] : null;
    return {
      feature: k, gen: genCount.get(k), convs: /** @type {Set<string>} */ (genConvs.get(k)).size,
      genPer100: round(g * 100, 2), realPer100: round(r * 100, 3), ratio: r > 0 ? round(g / r, 1) : null,
      ...(cls ? { kind: 'opener', pattern: cls[1] } : {}),
    };
  }).filter((x) => x.ratio === null || x.ratio > o.ratio)
    .sort((a, b) => Number(b.feature.startsWith('class|')) - Number(a.feature.startsWith('class|')) || /** @type {number} */ (b.gen) - /** @type {number} */ (a.gen));
  return { genLines, realMsgs, rows };
}

/**
 * The TRAIN message contents of each person (step 15's selection).
 * @param {string} dataDir @param {readonly string[]} persons
 * @returns {Map<string, string[]>}
 */
function trainTexts(dataDir, persons) {
  /** @type {Map<string, string[]>} */
  const out = new Map(persons.map((p) => [p, []]));
  if (!persons.length) return out;
  const lex = compileLexicons(null);
  const db = openCorpus(path.join(dataDir, 'corpus', 'corpus.sqlite'), { readOnly: true });
  try {
    const stmt = db.prepare(`SELECT m.person_id, m.text, m.media_json FROM messages m JOIN channels c ON c.id = m.channel_id
      WHERE m.author_kind = 'human' AND m.is_command = 0 AND m.burst_id IS NOT NULL AND c.mined = 1 AND m.split = 'train'
      AND m.person_id IN (${persons.map(() => '?').join(', ')})`);
    for (const r of /** @type {Iterable<Record<string, any>>} */ (stmt.iterate(...persons))) {
      const info = analyzeTurn(/** @type {any} */ ({ text: String(r.text ?? ''), media: r.media_json ? JSON.parse(r.media_json) : [] }), lex);
      const content = info.content.trim();
      if (!content || isDegenerate(content, info.tokens)) continue;
      out.get(String(r.person_id))?.push(content);
    }
  } finally {
    db.close();
  }
  return out;
}

/** @param {readonly string[]} argv */
async function main(argv) {
  const a = parseCli(argv, {
    '--run': ['run', 'string'], '--data': ['data', 'path'], '--out': ['out', 'string'], '--min-count': ['minCount', 'int'],
    '--min-convs': ['minConvs', 'int'], '--ratio': ['ratio', 'string'],
  }, { run: '', data: DEFAULT_DATA_DIR, out: '', minCount: 3, minConvs: 3, ratio: '2' });
  if (!a.run) throw new Error('usage : node eval/mine.js --run <nom>[,<nom>...] [--out <fichier>]');
  const names = a.run.split(',').map((s) => s.trim()).filter(Boolean);
  /** @type {Triple[]} */
  const triples = [];
  for (const n of names) {
    const { run, triples: ts } = readRun(runDirOf(a.data, n));
    if (run?.split !== 'dev' || ts.some((t) => t.split !== 'dev')) throw new Error(`${n} : seuls les runs DEV sont minés (hygiène du TEST)`);
    triples.push(...ts);
  }
  const people = readJsonIfExists(path.join(a.data, 'identity', 'people.json'));
  const lex = compileLexicons(null);
  const persons = [...new Set(triples.map((t) => t.personId))];
  const real = trainTexts(a.data, persons);
  /** @type {Record<string, ReturnType<typeof minePerson>>} */
  const out = {};
  const say = (/** @type {string} */ l) => process.stdout.write(`${l}\n`);
  for (const p of persons) {
    out[p] = minePerson(triples.filter((t) => t.personId === p), /** @type {string[]} */ (real.get(p)), {
      names: namesOf(people), lex, minCount: a.minCount, minConvs: a.minConvs, ratio: Number(a.ratio),
    });
    say(`  ${p.padEnd(10)} lignes générées ${out[p].genLines} · messages réels ${out[p].realMsgs} · candidats ${out[p].rows.length} (classes ${out[p].rows.filter((r) => r.feature.startsWith('class|')).length})`);
  }
  const file = a.out || path.join(a.data, 'eval', 'mined', `${names[0]}.json`);
  writeJsonFile(file, { version: 1, runs: names, params: { minCount: a.minCount, minConvs: a.minConvs, ratio: Number(a.ratio) }, persons: out });
  say(`minage : ${triples.length} cas, ${persons.length} personnes → ${file}`);
  return 0;
}

module.exports = { lineFeatures, minePerson, namesOf, tokensOf, OPENER_CLASSES, main };

runCli(module, main);
