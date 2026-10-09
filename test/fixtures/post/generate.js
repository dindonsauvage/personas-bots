#!/usr/bin/env node
'use strict';
/**
 * SYNTHETIC fixtures of the post-processing tests (fictional person "camille"), rebuilt from corpus.json and
 * test/fixtures/synthetic.js:
 *   stats.json, lexicon.json, gifs.json, person.charlm.json.gz, server.charlm.json.gz
 * The char LMs are trained with src/post/score.js trainCharLm; the person LM's mu/sd are measured on the
 * `personDev` messages, as the pipeline does on dev replies.
 * Run: node test/fixtures/post/generate.js
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const S = require('../synthetic');
const { trainCharLm, meanLogRatio } = require('../../../src/post/score');

/** @typedef {import('../../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../../src/types').Lexicon} Lexicon */
/** @typedef {import('../../../src/types').GifBank} GifBank */
/** @typedef {import('../../../src/types').CharLm} CharLm */

const DIR = __dirname;

/** @returns {{ person: string[], personDev: string[], server: string[] }} */
function readCorpus() {
  return JSON.parse(fs.readFileSync(path.join(DIR, 'corpus.json'), 'utf8'));
}

/** @param {number} x */
const round6 = (x) => Math.round(x * 1e6) / 1e6;

/** @returns {PersonStats} */
function makeStats() {
  const s = S.makePersonStats('camille');
  s.length.words = [1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 5, 5, 6, 7, 8, 9, 11, 13, 15, 20, 40];
  s.length.chars = s.length.words.map((w) => w * 5);
  s.length.p99Tokens = 40;
  s.casing = { lowerStart: 0.9, allCapsMsg: 0.02 };
  s.punct = { endPeriod: 0.05, endQuestionGivenQ: 0.5, spaceBeforeQ: 0.3, multiExcl: 0.01, ellipsis: 0.03, curlyApostrophe: 0 };
  s.accentOmission = 0.2;
  s.negationNeKeep = 0.05;
  s.variants = {
    'je sais pas': { jsp: 0.8, 'je sais pas': 0.18, 'chais pas': 0.02 },
    "c'est": { "c'est": 0.6, c: 0.4 },
    ouais: { ouais: 0.9, oui: 0.1 },
  };
  s.laughs = { rate: 0.25, forms: { mdr: 0.55, ptdr: 0.35, MDRRR: 0.1 }, allCapsShare: 0.1 };
  s.emoji = { rate: 0.06, p95PerMsg: 1, repertoire: [{ key: '😂', p: 0.6 }, { key: '💀', p: 0.3 }, { key: ':pepe_triste:', p: 0.1 }] };
  s.mentionRate = 0.03;
  s.rates = { ...s.rates, gif: 0.02, selfCorrection: 0.02 };
  return s;
}

/** @returns {Lexicon} */
function makeLexicon() {
  return {
    personId: 'camille',
    terms: [{ t: 'jsp', z: 7.1 }, { t: 'zinzin', z: 6.4 }, { t: 'frr', z: 5.9 }, { t: 'ptdr', z: 4.2 }, { t: 'grave', z: 3.3 }],
    tics: [
      { id: 'zinzin', regex: '\\bzinzin\\b', ratePerMsg: 0.08 },
      { id: 'frr', regex: '\\bfrr\\b', ratePerMsg: 0.1 },
    ],
  };
}

/** @returns {GifBank} */
function makeGifs() {
  const checkedAt = '2026-10-01T00:00:00.000Z';
  return {
    version: 1,
    personaId: 'exemple',
    gifs: [
      { url: 'https://tenor.com/view/chat-qui-danse-gif-1001', slug: 'chat qui danse', tokens: ['chat', 'danse'], uses: 5, alive: true, checkedAt },
      { url: 'https://tenor.com/view/chat-triste-gif-1002', slug: 'chat triste', tokens: ['chat', 'triste'], uses: 1, alive: true, checkedAt },
      { url: 'https://tenor.com/view/chien-triste-gif-1003', slug: 'chien triste', tokens: ['chien', 'triste'], uses: 9, alive: true, checkedAt },
      { url: 'https://tenor.com/view/chat-mort-gif-1004', slug: 'chat mort de rire', tokens: ['chat', 'mort', 'rire'], uses: 40, alive: false, checkedAt },
    ],
  };
}

/** @returns {{ person: CharLm, server: CharLm }} */
function makeCharLms() {
  const corpus = readCorpus();
  const server = trainCharLm([...corpus.server, ...corpus.person], { minCharCount: 1 });
  const person = trainCharLm(corpus.person, { minCharCount: 1 });
  const ratios = corpus.personDev.map((t) => meanLogRatio(t, person, server));
  const mu = ratios.reduce((a, b) => a + b, 0) / ratios.length;
  const sd = Math.sqrt(ratios.reduce((a, b) => a + (b - mu) ** 2, 0) / ratios.length);
  person.mu = round6(mu);
  person.sd = round6(Math.max(sd, 1e-3));
  return { person, server };
}

function build() {
  const lms = makeCharLms();
  return { stats: makeStats(), lexicon: makeLexicon(), gifs: makeGifs(), personLm: lms.person, serverLm: lms.server };
}

/** @param {string} file @param {unknown} value */
function writeJson(file, value) {
  fs.writeFileSync(path.join(DIR, file), JSON.stringify(value, null, 2) + '\n');
}

function generate() {
  const f = build();
  writeJson('stats.json', f.stats);
  writeJson('lexicon.json', f.lexicon);
  writeJson('gifs.json', f.gifs);
  fs.writeFileSync(path.join(DIR, 'person.charlm.json.gz'), zlib.gzipSync(JSON.stringify(f.personLm)));
  fs.writeFileSync(path.join(DIR, 'server.charlm.json.gz'), zlib.gzipSync(JSON.stringify(f.serverLm)));
}

if (require.main === module) {
  generate();
  console.log('fixtures post régénérées');
}

module.exports = { build, readCorpus };
