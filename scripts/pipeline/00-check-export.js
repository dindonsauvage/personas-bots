'use strict';
/**
 * Step 00 (SPEC §21): checks a DiscordChatExporter JSON export before anything is mined.
 * - every file parses and its `messageCount` equals the number of messages parsed;
 * - the exporter's log (export-json.log next to the export folder, or --log) shows each channel at 100 % or in a
 *   successful run; a channel the bots could not read ("forbidden") with an empty file is "unavailable", not
 *   "empty" (AMENDMENTS A3); a failed channel whose file has messages was re-exported with another account;
 * - lists channels and threads (a thread's parent is its `channel.categoryId`);
 * - collects what step 01 needs before ingesting: bot author ids, role and channel names.
 * `--strict` refuses an incomplete export. Output: data/corpus/export-check.json.
 */
const fs = require('node:fs');
const path = require('node:path');
const { baseSources, codeHash, fileFingerprint, hashJson, writeJson } = require('./lib/common');
const { listExportFiles, readHeader, readMessageCount, streamMessages, isThread, parseExportLog, nameSkeleton, logName } = require('./lib/export');
const { cli } = require('./lib/runner');
const { parseExportTs } = require('../../src/core/normalize');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/export').ExportChannel} ExportChannel */

/**
 * @typedef {'ok'|'empty'|'unavailable'|'reexported'|'incomplete'|'invalid'|'mismatch'|'unknown'} FileStatus
 *   ok: complete; empty: complete with no message; unavailable: the bots cannot read it (not "empty");
 *   reexported: failed in the main run but the file has messages; incomplete: the log never reached 100 %;
 *   invalid: JSON or fields broken; mismatch: messageCount ≠ parsed; unknown: no log line for it
 */

/**
 * @typedef {object} FileCheck
 * @property {string} file  base name
 * @property {string} channelId
 * @property {string} name
 * @property {string} type
 * @property {boolean} isThread
 * @property {string|null} parentId
 * @property {string|null} category
 * @property {string|null} exportedAt
 * @property {number|null} messageCount
 * @property {number} parsed
 * @property {number} badRecords  messages without id / author.id / valid timestamp
 * @property {number|null} logPct
 * @property {FileStatus} status
 */

/** Statuses that let the pipeline go on (unavailable channels are reported, not blocking). */
const USABLE = new Set(['ok', 'empty', 'unavailable', 'reexported', 'unknown']);

/** @param {StepContext} ctx */
function exportDirOf(ctx) {
  if (!ctx.args.exportDir) throw new Error('--export "<dossier json>" est obligatoire pour l\'étape 00');
  return ctx.args.exportDir;
}

/** @param {StepContext} ctx */
function logFileOf(ctx) {
  const guess = ctx.args.log ?? path.join(path.dirname(exportDirOf(ctx)), 'export-json.log');
  return fs.existsSync(guess) ? guess : null;
}

/** @param {StepContext} ctx */
function fingerprint(ctx) {
  const dir = exportDirOf(ctx);
  const files = listExportFiles(dir).map((f) => [path.basename(f), fileFingerprint(f)]);
  const logFile = logFileOf(ctx);
  const inputs = {
    exportDir: dir,
    files: files.length,
    filesHash: hashJson(files),
    log: logFile ? fileFingerprint(logFile) : null,
    strict: ctx.args.strict,
    code: codeHash(baseSources(__filename)),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * Status of one file from its parse result and the exporter's log.
 * @param {{ parsed: number, messageCount: number|null, badRecords: number, parseError: boolean }} f
 * @param {{ failed: boolean, pct: number|null, logPresent: boolean, runSucceeded: boolean }} l
 * @returns {FileStatus}
 */
function fileStatus(f, l) {
  if (f.parseError || f.badRecords > 0) return 'invalid';
  if (f.messageCount !== null && f.messageCount !== f.parsed) return 'mismatch';
  if (l.failed) return f.parsed > 0 ? 'reexported' : 'unavailable';
  if (l.logPresent) {
    if (l.pct === null) return 'unknown';
    if (l.pct < 100 && !l.runSucceeded) return 'incomplete';
  }
  return f.parsed === 0 ? 'empty' : 'ok';
}

/**
 * @param {StepContext} ctx
 */
async function run(ctx) {
  const dir = exportDirOf(ctx);
  const { log } = ctx;
  const files = listExportFiles(dir);
  if (files.length === 0) throw new Error('aucun fichier .json dans le dossier d\'export');
  const logFile = logFileOf(ctx);
  const exportLog = logFile ? parseExportLog(fs.readFileSync(logFile)) : null;
  if (!logFile) log.warn('journal de l\'exporteur introuvable : complétude non vérifiée par le log');

  const headers = files.map((f) => ({ file: f, h: readHeader(f) }));
  /** @type {Map<string, ExportChannel>} */
  const byId = new Map(headers.map(({ h }) => [h.channel.id, h.channel]));
  const guildIds = new Set(headers.map(({ h }) => h.guild.id));
  if (guildIds.size !== 1) throw new Error(`l'export mélange ${guildIds.size} serveurs`);

  /** @type {Set<string>} */
  const botAuthorIds = new Set();
  /** @type {Map<string, string>} */
  const roleNames = new Map();
  /** @type {FileCheck[]} */
  const checks = [];
  let total = 0;
  for (const { file, h } of headers) {
    let parsed = 0;
    let badRecords = 0;
    let parseError = false;
    try {
      parsed = await streamMessages(file, (rec) => {
        const okTs = typeof rec?.timestamp === 'string' && (() => {
          try {
            parseExportTs(rec.timestamp);
            return true;
          } catch {
            return false;
          }
        })();
        if (!rec?.id || !rec?.author?.id || !okTs) {
          badRecords++;
          return;
        }
        if (rec.author.isBot) botAuthorIds.add(String(rec.author.id));
        for (const r of rec.author.roles ?? []) if (r?.id && r?.name) roleNames.set(String(r.id), String(r.name));
      });
    } catch (e) {
      parseError = true;
      log.error('fichier illisible', { file: path.basename(file), err: /** @type {Error} */ (e).message });
    }
    total += parsed;
    const messageCount = readMessageCount(file);
    const failed = exportLog?.failed.find((x) => x.channelId === h.channel.id || (!x.channelId && x.skeleton === nameSkeleton(logName(h.channel, (id) => byId.get(id)))));
    const pct = exportLog?.progress.get(nameSkeleton(logName(h.channel, (id) => byId.get(id)))) ?? null;
    const status = fileStatus(
      { parsed, messageCount, badRecords, parseError },
      { failed: Boolean(failed), pct, logPresent: Boolean(exportLog), runSucceeded: exportLog?.succeeded != null },
    );
    const thread = isThread(h.channel);
    checks.push({
      file: path.basename(file),
      channelId: h.channel.id,
      name: h.channel.name,
      type: h.channel.type,
      isThread: thread,
      parentId: thread ? h.channel.categoryId : null,
      category: h.channel.category,
      exportedAt: h.exportedAt,
      messageCount,
      parsed,
      badRecords,
      logPct: pct,
      status,
    });
    log.info('fichier vérifié', { channel: h.channel.id, parsed, status });
  }

  const problems = checks.filter((c) => !USABLE.has(c.status)).map((c) => `${c.channelId} ${c.status}`);
  const unknownThreadParents = checks.filter((c) => c.isThread && c.parentId && !byId.has(c.parentId)).map((c) => c.channelId);
  const complete = problems.length === 0;
  const out = {
    version: 1,
    exportDir: dir,
    guildId: [...guildIds][0],
    complete,
    problems,
    totals: {
      files: checks.length,
      messages: total,
      channels: checks.filter((c) => !c.isThread).length,
      threads: checks.filter((c) => c.isThread).length,
      byStatus: Object.fromEntries([...new Set(checks.map((c) => c.status))].sort().map((s) => [s, checks.filter((c) => c.status === s).length])),
    },
    log: exportLog ? { file: path.basename(/** @type {string} */ (logFile)), planned: exportLog.planned, succeeded: exportLog.succeeded, failed: exportLog.failed.length } : null,
    unknownThreadParents,
    files: checks,
    botAuthorIds: [...botAuthorIds].sort((a, b) => a.length - b.length || (a < b ? -1 : 1)),
    roleNames: Object.fromEntries([...roleNames.entries()].sort()),
    channelNames: Object.fromEntries(checks.map((c) => [c.channelId, c.name]).sort()),
  };
  const outputHash = writeJson(ctx.paths.exportCheck, out);
  for (const c of checks.filter((x) => x.status === 'unavailable')) log.warn('salon illisible (unavailable, pas vide)', { channel: c.channelId });
  if (!complete) {
    log.warn('export incomplet', { problems: problems.length });
    if (ctx.args.strict) throw new Error(`export incomplet (--strict) : ${problems.join(', ')}`);
  }
  return {
    outputs: { exportCheck: ctx.paths.exportCheck },
    outputHash,
    summary: { complete, ...out.totals, unavailable: checks.filter((c) => c.status === 'unavailable').map((c) => c.channelId) },
  };
}

/** @type {import('./lib/runner').Step} */
const step = { id: '00', title: 'check-export', fingerprint, run };
module.exports = { ...step, fileStatus };

if (require.main === module) cli(step);
