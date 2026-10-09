'use strict';
/**
 * Loads the SYNTHETIC post-processing fixtures (see generate.js) and builds a default PostContext for tests.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { makeRng } = require('../../../src/core/rng');

/** @typedef {import('../../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../../src/types').Lexicon} Lexicon */
/** @typedef {import('../../../src/types').GifBank} GifBank */
/** @typedef {import('../../../src/types').CharLm} CharLm */
/** @typedef {import('../../../src/types').Plan} Plan */
/** @typedef {import('../../../src/post/pipeline').PostContext} PostContext */

const DIR = __dirname;

/** @param {string} file */
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
/** @param {string} file */
const readGz = (file) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DIR, file))).toString('utf8'));

/**
 * Fresh copies on every call, so a test may mutate them.
 * @returns {{ stats: PersonStats, lexicon: Lexicon, gifs: GifBank, personLm: CharLm, serverLm: CharLm }}
 */
function loadFixtures() {
  return {
    stats: readJson('stats.json'),
    lexicon: readJson('lexicon.json'),
    gifs: readJson('gifs.json'),
    personLm: readGz('person.charlm.json.gz'),
    serverLm: readGz('server.charlm.json.gz'),
  };
}

/** @type {ReturnType<typeof loadFixtures>|null} */
let cached = null;
/** Shared read-only copy (do not mutate). */
function fixtures() {
  cached ??= loadFixtures();
  return cached;
}

/**
 * @param {Partial<Plan>} [o]
 * @returns {Plan}
 */
function makePlan(o = {}) {
  return {
    ctxType: 'statement', bucket: 'S', parts: 1, laugh: false, gifOk: false, reasonText: 'tu rebondis si t’as un truc à dire',
    twin: 'AWAY', noCommit: false, estChars: 28, ...o,
  };
}

/**
 * Default context: fixtures, plan S/1 part, seeded rng, permissive safety, no moderation.
 * @param {Partial<PostContext>} [o]
 * @returns {PostContext}
 */
function makeCtx(o = {}) {
  const f = fixtures();
  return {
    stats: f.stats,
    lexicon: f.lexicon,
    charLm: f.personLm,
    serverLm: f.serverLm,
    plan: makePlan(),
    rng: makeRng('post-test'),
    firstName: 'Camille',
    labels: ['Alex', 'Sam', 'Kim'],
    reactClass: 'laugh',
    checkLocal: () => ({ ok: true }),
    moderate: null,
    gifs: f.gifs,
    ...o,
  };
}

module.exports = { loadFixtures, fixtures, makePlan, makeCtx };
