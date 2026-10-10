'use strict';
/**
 * DiscordChatExporter JSON export: file listing, header (guild, channel, exportedAt) without parsing the
 * messages, the trailing messageCount, streaming of the `messages` array with stream-json (files of ~250 MB),
 * and the exporter's console log (per-channel progress and failures).
 */
const fs = require('node:fs');
const path = require('node:path');
const { chain } = require('stream-chain');
const { parser } = require('stream-json');
const { pick } = require('stream-json/filters/pick.js');
const { streamArray } = require('stream-json/streamers/stream-array.js');

/**
 * @typedef {object} ExportChannel
 * @property {string} id
 * @property {string} type  GuildTextChat, GuildVoiceChat, GuildPublicThread, …
 * @property {string|null} categoryId  for a thread: its parent channel
 * @property {string|null} category  for a thread: its parent channel's name
 * @property {string} name
 */

/**
 * @typedef {object} ExportHeader
 * @property {{ id: string, name?: string }} guild
 * @property {ExportChannel} channel
 * @property {string|null} exportedAt
 */

/** @param {string} dir @returns {string[]} absolute paths of the export's .json files, sorted by name */
function listExportFiles(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`dossier d'export introuvable : ${dir}`);
  return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort().map((f) => path.join(dir, f));
}

/**
 * @param {string} file
 * @param {number} start
 * @param {number} length
 */
function readBytes(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} s */
function stripBomText(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

const MESSAGES_KEY = /(?<!\\)"messages"\s*:\s*\[/;

/**
 * Everything before the `"messages"` key (guild, channel, dateRange, exportedAt), parsed as JSON.
 * @param {string} file
 * @returns {ExportHeader}
 */
function readHeader(file) {
  for (let size = 64 * 1024; size <= 16 * 1024 * 1024; size *= 4) {
    const bytes = readBytes(file, 0, size);
    const head = stripBomText(bytes.toString('utf8'));
    // the key itself, not the same word as a header value (a channel or category named "messages", a topic)
    const at = MESSAGES_KEY.exec(head)?.index ?? -1;
    if (at < 0) {
      if (bytes.length < size) break;
      continue;
    }
    const json = `${head.slice(0, at).replace(/[\s,]+$/, '')}}`;
    let obj;
    try {
      obj = JSON.parse(json);
    } catch {
      throw new Error(`${path.basename(file)} : en-tête d'export illisible`);
    }
    if (!obj?.channel?.id || !obj?.guild?.id) throw new Error(`${path.basename(file)} : en-tête sans channel.id / guild.id`);
    return {
      guild: { id: String(obj.guild.id), name: obj.guild.name },
      channel: {
        id: String(obj.channel.id),
        type: String(obj.channel.type ?? ''),
        categoryId: obj.channel.categoryId ?? null,
        category: obj.channel.category ?? null,
        name: String(obj.channel.name ?? ''),
      },
      exportedAt: obj.exportedAt ?? null,
    };
  }
  throw new Error(`${path.basename(file)} : clé "messages" introuvable`);
}

/** `messageCount` written after the messages array, or null. @param {string} file */
function readMessageCount(file) {
  const size = fs.statSync(file).size;
  const tail = readBytes(file, Math.max(0, size - 4096), Math.min(size, 4096)).toString('utf8');
  const m = /"messageCount"\s*:\s*(\d+)\s*\}?\s*$/.exec(tail);
  return m ? Number(m[1]) : null;
}

/** @param {ExportChannel} ch */
function isThread(ch) {
  return /thread/i.test(ch.type);
}

/**
 * Streams the `messages` array, calling `onMessage` for each element in file order.
 * @param {string} file
 * @param {(rec: any, index: number) => void} onMessage  synchronous
 * @returns {Promise<number>} number of messages
 */
function streamMessages(file, onMessage) {
  return new Promise((resolve, reject) => {
    let n = 0;
    let failed = false;
    const pipeline = chain([
      fs.createReadStream(file, { highWaterMark: 1 << 20 }),
      // packed values only (no per-character string tokens): several times faster on 250 MB files
      parser({ streamValues: false }),
      pick({ filter: 'messages' }),
      streamArray(),
    ]);
    pipeline.on('data', (/** @type {{ value: any }} */ item) => {
      if (failed) return;
      try {
        onMessage(item.value, n++);
      } catch (e) {
        failed = true;
        pipeline.destroy();
        reject(e);
      }
    });
    pipeline.on('error', (/** @type {Error} */ e) => {
      if (failed) return;
      failed = true;
      reject(new Error(`${path.basename(file)} : JSON invalide (${e.message.replace(/"[\s\S]*"/g, '…').slice(0, 80)})`));
    });
    pipeline.on('end', () => {
      if (!failed) resolve(n);
    });
  });
}

// ───────────────────────────── exporter log ─────────────────────────────

const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Comparison key of a channel name written by the exporter's console, whose accented letters come out in an
 * unknown code page: every non-ASCII character is dropped (not decomposed), so "général" and its mangled log form
 * both give "gnral". ASCII letters and digits only, lowercase.
 * @param {string} s
 */
function nameSkeleton(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * @typedef {object} ExportLog
 * @property {Map<string, number>} progress  name skeleton → highest % seen
 * @property {{ skeleton: string, channelId: string|null, reason: string }[]} failed
 * @property {number|null} succeeded  "Successfully exported N channel(s)"
 * @property {number|null} planned  "Exporting N channel(s)..."
 */

/**
 * Parses DiscordChatExporter's console output (export-json.log). Channel names are "Catégorie / salon" or
 * "Catégorie / salon / fil"; the failure lines carry the channel id in the request URL.
 * @param {Buffer|string} raw
 * @returns {ExportLog}
 */
function parseExportLog(raw) {
  // the console wraps long lines: "…/ un très long nom: ⏎100%" is one progress line
  const text = (typeof raw === 'string' ? raw : raw.toString('latin1')).replace(ANSI, '').replace(/:[ \t]*\r?\n(\d{1,3}%)/g, ': $1');
  /** @type {Map<string, number>} */
  const progress = new Map();
  /** @type {ExportLog['failed']} */
  const failed = [];
  let succeeded = null;
  let planned = null;
  let inFailures = false;
  for (const line of text.split(/\r?\n/)) {
    const ok = /Successfully exported (\d+) channel/.exec(line);
    if (ok) succeeded = Number(ok[1]);
    const pl = /Exporting (\d+) channel/.exec(line);
    if (pl) planned = Number(pl[1]);
    if (/Failed to export the following channel/.test(line)) {
      inFailures = true;
      continue;
    }
    if (inFailures) {
      const f = /^(.+?): (.*)$/.exec(line.trim());
      if (f) {
        const id = /channels\/(\d+)\//.exec(f[2])?.[1] ?? null;
        failed.push({ skeleton: nameSkeleton(f[1]), channelId: id, reason: /forbidden/i.test(f[2]) ? 'forbidden' : 'error' });
      }
      continue;
    }
    const p = /^(.*\S):\s+(\d{1,3})%\s*$/.exec(line);
    if (p) {
      const k = nameSkeleton(p[1]);
      progress.set(k, Math.max(progress.get(k) ?? 0, Number(p[2])));
    }
  }
  return { progress, failed, succeeded, planned };
}

/**
 * The name the exporter's console gives a channel: "Catégorie / salon", "salon" without category, and
 * "Catégorie / parent / fil" for a thread (the parent's category comes from the parent's header).
 * @param {ExportChannel} ch
 * @param {(id: string) => ExportChannel|undefined} byId
 */
function logName(ch, byId) {
  if (isThread(ch)) {
    const parent = ch.categoryId ? byId(ch.categoryId) : undefined;
    const parentName = parent?.name ?? ch.category ?? '';
    return [parent?.category, parentName, ch.name].filter(Boolean).join(' / ');
  }
  return [ch.category, ch.name].filter(Boolean).join(' / ');
}

module.exports = {
  listExportFiles,
  readHeader,
  readMessageCount,
  streamMessages,
  isThread,
  parseExportLog,
  nameSkeleton,
  logName,
};
