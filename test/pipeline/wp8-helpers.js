'use strict';
/**
 * SYNTHETIC data for the WP8 pipeline tests (steps 06–11, data:pack): the WP7 synthetic export (test/pipeline/helpers.js,
 * fictional Camille, Alex, Sam, Léa) plus a few invented lines that the index steps must treat in a known way:
 * a long message (copyset), a conversation with a first-person self-harm phrase (session-level exclusion), a GIF
 * reply and a spam channel. Built once per test file in a temp folder; steps 00–07 run on it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { main, discoverSteps } = require('../../scripts/pipeline/run');
const { parseArgs, paths, stepLogger } = require('../../scripts/pipeline/lib/common');
const { writeExport, writeData, tempDir, msg, CH, U, DAY, MIN } = require('./helpers');

const START = Date.UTC(2025, 0, 6, 19, 0, 0);
/** Invented lines with a known fate. */
const LINES = Object.freeze({
  long: 'franchement je pense que ce film etait vraiment trop bien fait',
  sensitive: "j'ai envie de disparaître",
  sensitiveReply: 'ah bon pourquoi tu dis ça',
  gifUrl: 'https://tenor.com/view/chat-qui-danse-gif-555',
  gifUrl2: 'https://giphy.com/gifs/chien-content-abcDEF123',
});

/**
 * Appends the WP8 lines to the général file of a synthetic export (and keeps it sorted by time).
 * @param {string} jsonDir
 * @returns {{ sensitiveIds: string[], longId: string }}
 */
function augmentExport(jsonDir) {
  const file = fs.readdirSync(jsonDir).find((f) => f.includes(`[${CH.general}]`));
  if (!file) throw new Error('général introuvable');
  const full = path.join(jsonDir, file);
  const body = JSON.parse(fs.readFileSync(full, 'utf8'));
  // a quiet afternoon conversation with a first-person self-harm phrase: every unit of it is excluded
  const t1 = START + 2 * DAY + 14 * 3_600_000;
  const s1 = msg(U.alex, t1, 'Salut, ça va ?');
  const s2 = msg(U.camille, t1 + MIN, LINES.sensitive);
  const s3 = msg(U.alex, t1 + 2 * MIN, LINES.sensitiveReply);
  const s4 = msg(U.camille, t1 + 3 * MIN, 'laisse tomber');
  // 20 min later, same conversation: this exchange's context no longer shows the flagged line, only the
  // conversation-level propagation excludes it
  const s5 = msg(U.alex, t1 + 23 * MIN, 'bon on joue ce soir ?');
  const s6 = msg(U.camille, t1 + 24 * MIN, 'ouais pas de souci');
  // another afternoon: a long reply (copyset), then a GIF reply
  const t2 = START + 7 * DAY + 14 * 3_600_000;
  const l1 = msg(U.alex, t2, 'Tu as vu le film hier ?');
  const l2 = msg(U.camille, t2 + MIN, LINES.long);
  const g1 = msg(U.alex, t2 + 3 * MIN, 'montre ta tête');
  const g2 = msg(U.camille, t2 + 4 * MIN, LINES.gifUrl);
  const g3 = msg(U.camille, t2 + 30 * MIN, LINES.gifUrl2);
  const g4 = msg(U.camille, t2 + 32 * MIN, LINES.gifUrl);
  body.messages.push(s1, s2, s3, s4, s5, s6, l1, l2, g1, g2, g3, g4);
  body.messages.sort((/** @type {any} */ a, /** @type {any} */ b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  body.messageCount = body.messages.length;
  fs.writeFileSync(full, JSON.stringify(body, null, 2));
  return { sensitiveIds: [s1.id, s2.id, s3.id, s4.id, s5.id, s6.id], longId: l2.id };
}

/**
 * Appends messages to the général file of a synthetic export (kept sorted by time).
 * @param {string} jsonDir
 * @param {readonly any[]} messages built with helpers.msg
 */
function appendToGeneral(jsonDir, messages) {
  const file = fs.readdirSync(jsonDir).find((f) => f.includes(`[${CH.general}]`));
  if (!file) throw new Error('général introuvable');
  const full = path.join(jsonDir, file);
  const body = JSON.parse(fs.readFileSync(full, 'utf8'));
  body.messages.push(...messages);
  body.messages.sort((/** @type {any} */ a, /** @type {any} */ b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  body.messageCount = body.messages.length;
  fs.writeFileSync(full, JSON.stringify(body, null, 2));
}

/**
 * A data dir with steps 00–07 done on the augmented synthetic export.
 * @param {string} prefix
 * @param {{ upTo?: string, augment?: (jsonDir: string) => any, prepare?: (dataDir: string) => void }} [o]
 *   augment: more synthetic messages (appendToGeneral); prepare: files written in the data dir before step 00
 */
async function buildData(prefix, o = {}) {
  const root = tempDir(prefix);
  const exp = writeExport(path.join(root, 'export'));
  const extra = augmentExport(exp.jsonDir);
  const more = o.augment ? o.augment(exp.jsonDir) : null;
  const dataDir = path.join(root, 'data');
  writeData(dataDir, exp.ids);
  o.prepare?.(dataDir);
  /** @type {string[]} */
  const lines = [];
  const sink = (/** @type {string} */ line) => lines.push(line);
  const upTo = o.upTo ?? '07';
  const steps = discoverSteps().filter((s) => s.id <= upTo && s.id !== '09' && s.id !== '10');
  await main(['--export', exp.jsonDir, '--data', dataDir], { steps, sink });
  return { root, dataDir, exp, extra, more, lines, sink };
}

/**
 * The context a step's run receives (as lib/runner builds it).
 * @param {string} dataDir
 * @param {string} id
 * @param {(line: string, level: string) => void} [sink]
 */
function stepCtx(dataDir, id, sink) {
  const args = parseArgs(['--data', dataDir]);
  return { args, paths: paths(dataDir), log: stepLogger(id, { quiet: true, ...(sink ? { sink } : {}) }) };
}

module.exports = { START, LINES, augmentExport, appendToGeneral, buildData, stepCtx, CH, U };
