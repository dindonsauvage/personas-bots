'use strict';
/**
 * The real check happens at `npm run check-types`: each pair below only compiles if the hand-written
 * typedef in src/types.js and the type inferred from its zod schema are mutually assignable.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../../src/data/schemas');

/**
 * @template A, B
 * @typedef {[(a: A) => B, (b: B) => A]} Same
 */

/** @type {Same<import('../../src/types').Turn, import('zod').output<typeof S.TurnSchema>>} */
const turn = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').Person, import('zod').output<typeof S.PersonSchema>>} */
const person = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').PeopleFile, import('zod').output<typeof S.PeopleFileSchema>>} */
const people = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').PersonStats, import('zod').output<typeof S.PersonStatsSchema>>} */
const personStats = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').GlobalStats, import('zod').output<typeof S.GlobalStatsSchema>>} */
const globalStats = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').Lexicon, import('zod').output<typeof S.LexiconSchema>>} */
const lexicon = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').CharLm, import('zod').output<typeof S.CharLmSchema>>} */
const charLm = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').TurnTakingModel, import('zod').output<typeof S.TurnTakingModelSchema>>} */
const model = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').GifBank, import('zod').output<typeof S.GifBankSchema>>} */
const gifBank = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').Denylist, import('zod').output<typeof S.DenylistSchema>>} */
const denylist = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').Split, import('zod').output<typeof S.SplitSchema>>} */
const split = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').EvalCase, import('zod').output<typeof S.EvalCaseSchema>>} */
const evalCase = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').BibleFrontmatter, import('zod').output<typeof S.BibleFrontmatterSchema>>} */
const bibleFront = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').Bucket, import('zod').output<typeof S.BucketSchema>>} */
const bucket = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').CtxType, import('zod').output<typeof S.CtxTypeSchema>>} */
const ctxType = [(a) => a, (b) => b];
/** @type {Same<import('../../src/types').ReactClass, import('zod').output<typeof S.ReactClassSchema>>} */
const reactClass = [(a) => a, (b) => b];

test('typedefs and zod schemas are kept identical (checked by tsc)', () => {
  const pairs = [turn, person, people, personStats, globalStats, lexicon, charLm, model, gifBank, denylist, split, evalCase,
    bibleFront, bucket, ctxType, reactClass];
  assert.equal(pairs.length, 16);
  assert.deepEqual(S.BucketSchema.options, ['XS', 'S', 'M', 'L', 'XL']);
});
