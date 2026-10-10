'use strict';
/**
 * Step 04 (SPEC §0.2 C15, §20 Split): train / dev / test.
 * - time split by conversation start (Europe/Paris date): train ≤ 2026-06-30, test 2026-07-01 → end of export;
 * - dev = the train conversations with hash(convId) % 20 == 0;
 * - persons with a persona and fewer than 300 test-window messages (lowDataPersons) also hold out, across all time,
 *   their own messages of the conversations with hash'(convId) % 10 == 0, as test (also in dev conversations).
 *   hash' is independent of the dev hash (lib/segment holdoutHash), so the hold-out is 10 % of the conversations;
 * - writes `split` on convs, bursts and messages, and data/eval/split.json (counts per person, mined channels).
 */
const { SplitSchema, parseOrThrow } = require('../../src/data/schemas');
const { baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, writeJson } = require('./lib/common');
const { openCorpus, getMeta, setMeta } = require('./lib/corpus');
const { splitHash, holdoutHash } = require('./lib/segment');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */

const TRAIN_END = '2026-06-30';
const TEST_START = '2026-07-01';
const LOW_DATA_TEST_MIN = 300;

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m03 = requireManifest(ctx.args.dataDir, '03', '04');
  const inputs = {
    segment: m03.outputHash,
    people: hashFile(ctx.paths.people),
    rules: { TRAIN_END, TEST_START, LOW_DATA_TEST_MIN },
    code: codeHash(baseSources(__filename)),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * Split of a conversation (§0.2 C15).
 * @param {number} convId
 * @param {string} startDate Paris date of its first message
 * @returns {{ split: 'train'|'dev'|'test', holdout: boolean }}
 */
function convSplit(convId, startDate) {
  const holdout = holdoutHash(convId) % 10 === 0;
  if (startDate > TRAIN_END) return { split: 'test', holdout };
  return { split: splitHash(convId) % 20 === 0 ? 'dev' : 'train', holdout };
}

/**
 * @param {StepContext} ctx
 */
async function run(ctx) {
  const db = openCorpus(ctx.paths.corpus);
  try {
    const epoch = getMeta(db, 'epoch');
    if (getMeta(db, 'step03') !== epoch) throw new Error('l\'étape 03 n\'a pas tourné sur ce corpus : relancez-la');
    const people = readJsonIfExists(ctx.paths.people);
    /** @type {{ personId: string, personaId: string|null }[]} */
    const persons = people?.persons ?? [];

    const testEnd = String(db.get(`SELECT max(m.paris_date) AS d FROM messages m JOIN channels c ON c.id = m.channel_id
      WHERE c.mined = 1`)?.d ?? TEST_START);
    db.tx(() => {
      const up = db.prepare('UPDATE convs SET split = ?, holdout = ? WHERE id = ?');
      for (const r of db.all('SELECT id, start_date FROM convs')) {
        const s = convSplit(Number(r.id), String(r.start_date));
        up.run(s.split, s.holdout ? 1 : 0, r.id);
      }
    });

    const speech = `m.author_kind = 'human' AND m.is_command = 0 AND m.burst_id IS NOT NULL AND m.person_id IS NOT NULL AND c.mined = 1`;
    /** @type {Map<string, number>} */
    const testWindow = new Map(db.all(`SELECT m.person_id AS p, count(*) AS n FROM messages m
      JOIN channels c ON c.id = m.channel_id JOIN convs v ON v.id = m.conv_id
      WHERE ${speech} AND v.split = 'test' GROUP BY m.person_id`).map((r) => [String(r.p), Number(r.n)]));
    const lowData = persons.filter((p) => p.personaId && (testWindow.get(p.personId) ?? 0) < LOW_DATA_TEST_MIN).map((p) => p.personId).sort();

    db.tx(() => {
      db.exec(`CREATE TEMP TABLE low_data(person_id TEXT PRIMARY KEY)`);
      const ins = db.prepare('INSERT INTO temp.low_data(person_id) VALUES (?)');
      for (const p of lowData) ins.run(p);
      db.exec(`UPDATE messages SET split = CASE
          WHEN conv_id IS NULL THEN CASE WHEN paris_date > '${TRAIN_END}' THEN 'test' ELSE 'train' END
          ELSE (SELECT CASE WHEN v.holdout = 1 AND messages.person_id IN (SELECT person_id FROM temp.low_data)
                        THEN 'test' ELSE v.split END FROM convs v WHERE v.id = messages.conv_id) END`);
      db.exec(`UPDATE bursts SET split = (SELECT CASE WHEN v.holdout = 1
                        AND bursts.person_id IN (SELECT person_id FROM temp.low_data) THEN 'test' ELSE v.split END
                      FROM convs v WHERE v.id = bursts.conv_id)`);
      db.exec('DROP TABLE temp.low_data');
    });

    /** @type {Record<string, { train: number, dev: number, test: number }>} */
    const counts = {};
    for (const p of [...persons].sort((a, b) => (a.personId < b.personId ? -1 : 1))) counts[p.personId] = { train: 0, dev: 0, test: 0 };
    for (const r of db.all(`SELECT m.person_id AS p, m.split AS s, count(*) AS n FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE ${speech} GROUP BY m.person_id, m.split`)) {
      const k = /** @type {'train'|'dev'|'test'} */ (r.s);
      if (counts[r.p] && (k === 'train' || k === 'dev' || k === 'test')) counts[r.p][k] = Number(r.n);
    }
    const split = parseOrThrow(SplitSchema, {
      version: 1,
      trainEnd: TRAIN_END,
      testStart: TEST_START,
      testEnd,
      devRule: 'hash(convId)%20==0',
      lowDataPersons: lowData,
      lowDataRule: 'hash(convId)%10==0',
      counts,
    }, 'eval/split.json');
    const outputHash = writeJson(ctx.paths.split, split);
    db.tx(() => setMeta(db, 'step04', String(epoch)));
    const convCounts = Object.fromEntries(db.all('SELECT split, count(*) AS n FROM convs GROUP BY split').map((r) => [r.split, r.n]));
    return {
      outputs: { split: ctx.paths.split },
      outputHash: hashJson({ split: outputHash, epoch }),
      summary: { testEnd, convs: convCounts, lowDataPersons: lowData, counts },
    };
  } finally {
    db.close();
  }
}

/** @type {import('./lib/runner').Step} */
const step = { id: '04', title: 'split', fingerprint, run };
module.exports = { ...step, convSplit, TRAIN_END, TEST_START };

if (require.main === module) cli(step);
