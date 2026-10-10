'use strict';
/**
 * SYNTHETIC data dir for the WP11 tests (sim shadow/closed runs, eval/turns.js): a tiny corpus.sqlite with the
 * pipeline's schema, people.json, stats and _global.json. Fictional people Camille, Alex, Sam (personas "exemple",
 * "autre", "tiers") and Léa (no persona); fake ids 1000…/9000…; invented French lines. Written to a temp dir.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openCorpus, setMeta } = require('../../scripts/pipeline/lib/corpus');
const { parisDate, parisHow } = require('../../scripts/pipeline/lib/common');
const { makeGlobalStats } = require('../fixtures/synthetic');
const F = require('../../sim/fixtures');

/** Monday 14 September 2026, 20:00 in Paris. */
const DAY0 = Date.UTC(2026, 8, 14, 18, 0, 0);
const GUILD = '900000000000000001';
const CH = { gen: '900000000000000401', other: '900000000000000402' };
const S = 1000;
const MIN = 60_000;

/**
 * @typedef {object} Line
 * @property {string} by  camille | alex | sam | lea | extbot
 * @property {string} text
 * @property {number} at  ms after DAY0
 * @property {string} [ch]  channel id (default CH.gen)
 * @property {string} [id]
 * @property {string} [replyTo]  id of the replied message
 * @property {string[]} [mentions]  user keys
 * @property {number} [conv]  conversation id
 * @property {string} [split]
 */

/** One evening of synthetic chat: two conversations in #général, a few messages elsewhere. */
function defaultScript() {
  /** @type {Line[]} */
  const L = [];
  let id = 0;
  /** @param {string} by @param {string} text @param {number} at @param {Partial<Line>} [o] */
  const say = (by, text, at, o = {}) => {
    const line = { by, text, at, id: String(950000000000000000n + BigInt(++id)), conv: 1, split: 'dev', ...o };
    L.push(line);
    return line.id;
  };
  say('lea', 'salut tout le monde', 0);
  say('alex', 'yo', 20 * S);
  const q = say('lea', 'alex tu viens ce soir ?', 40 * S);
  say('alex', 'ouais je viens', 70 * S, { replyTo: q });
  say('sam', 'moi aussi', 90 * S);
  say('lea', 'camille qui vient pas mdr', 2 * MIN);
  say('camille', 'si je viens', 2 * MIN + 30 * S);
  say('camille', 'je finis un truc', 2 * MIN + 40 * S);
  const m = say('alex', '@Sam t’as le jeu ?', 4 * MIN, { mentions: ['sam'] });
  say('sam', 'ouais je l’ai', 4 * MIN + 50 * S, { replyTo: m });
  say('lea', 'et camille ?', 6 * MIN);
  say('camille', 'je suis là', 6 * MIN + 40 * S);
  say('alex', 'camille t’as fini ?', 8 * MIN);
  say('camille', 'presque', 8 * MIN + 25 * S);
  say('extbot', '!play musique', 9 * MIN);
  say('sam', 'on lance quand', 10 * MIN);
  say('lea', 'c’est qui le meilleur ?', 11 * MIN);
  say('alex', 'sam', 11 * MIN + 20 * S);
  say('sam', 'merci alex', 11 * MIN + 50 * S);
  // elsewhere (presence only)
  say('camille', 'je reviens', 3 * MIN, { ch: CH.other, conv: 3, split: 'train' });
  // a second conversation two hours later
  say('alex', 'quelqu’un pour une game ?', 2 * 60 * MIN, { conv: 2 });
  say('camille', 'moi', 2 * 60 * MIN + 30 * S, { conv: 2 });
  say('alex', 'camille, tu lances ?', 2 * 60 * MIN + 60 * S, { conv: 2 });
  say('camille', 'ok je lance', 2 * 60 * MIN + 90 * S, { conv: 2 });
  return L;
}

/**
 * Writes the synthetic data dir.
 * @param {{ script?: Line[], stats?: Record<string, unknown> }} [o]
 * @returns {string} the data dir
 */
function makeDataDir(o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-wp11-'));
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows: a handle still open keeps the file; the OS temp cleanup takes it
    }
  });
  const write = (/** @type {string} */ rel, /** @type {unknown} */ v) => {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`);
  };
  const people = F.makePeopleFile();
  people.thirdPartyBotIds = ['100000000000000201'];
  write('identity/people.json', people);
  for (const p of ['camille', 'alex', 'sam', 'lea']) write(`stats/${p}.json`, F.makeStats(p, o.stats ?? {}));
  write('stats/_global.json', makeGlobalStats());
  write('eval/split.json', {
    version: 1, trainEnd: '2026-06-30', testStart: '2026-07-01', testEnd: '2026-10-09', devRule: 'hash(convId)%20==0',
    lowDataPersons: [], lowDataRule: 'hash(convId)%10==0', counts: {},
  });

  const db = openCorpus(path.join(dir, 'corpus', 'corpus.sqlite'), { create: true });
  try {
    setMeta(db, 'guildId', GUILD);
    db.run(`INSERT INTO channels(id, name, status, is_thread, mined) VALUES (?, 'général', 'ok', 0, 1)`, CH.gen);
    db.run(`INSERT INTO channels(id, name, status, is_thread, mined) VALUES (?, 'autre-salon', 'ok', 0, 1)`, CH.other);
    db.run(`INSERT INTO author_names(author_id, field, value, n, first_ts, last_ts) VALUES (?, 'name', 'MusicBot', 1, 0, 0)`, '100000000000000201');
    const users = /** @type {Record<string, string>} */ ({ ...F.U, extbot: '100000000000000201' });
    const script = o.script ?? defaultScript();
    /** @type {Map<string, number>} */
    const seqs = new Map();
    /** @type {Map<number, { ch: string, first: string, start: number, end: number, n: number, split: string }>} */
    const convs = new Map();
    for (const l of [...script].sort((a, b) => a.at - b.at)) {
      const ch = l.ch ?? CH.gen;
      const seq = (seqs.get(ch) ?? 0) + 1;
      seqs.set(ch, seq);
      const ts = DAY0 + l.at;
      const author = users[l.by];
      const kind = l.by === 'extbot' ? 'extbot' : 'human';
      const replyAuthor = l.replyTo ? script.find((x) => x.id === l.replyTo)?.by : null;
      const mentionIds = (l.mentions ?? []).map((k) => users[k]);
      const text = l.text;
      db.run(`INSERT INTO messages(id, channel_id, seq, ts, paris_date, paris_how, author_id, author_kind, person_id, text_raw, text,
          is_command, reply_to, reply_to_author, mentions_json, media_json, reactions_json, conv_id, split)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?)`,
      l.id ?? `${ch}-${seq}`, ch, seq, ts, parisDate(ts), parisHow(ts), author, kind, kind === 'human' ? l.by : null,
      text, text, text.startsWith('!') ? 1 : 0, l.replyTo ?? null, replyAuthor ? users[replyAuthor] : null,
      JSON.stringify({ userIds: mentionIds, roleIds: [], everyone: false }), l.conv ?? null, l.split ?? 'dev');
      if (l.conv !== undefined) {
        const c = convs.get(l.conv);
        if (!c) convs.set(l.conv, { ch, first: l.id ?? '', start: ts, end: ts, n: 1, split: l.split ?? 'dev' });
        else {
          c.end = ts;
          c.n++;
        }
      }
    }
    for (const [id, c] of convs) {
      db.run(`INSERT INTO convs(id, channel_id, first_id, start_ts, end_ts, start_date, n_msgs, n_bursts, split) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        id, c.ch, c.first, c.start, c.end, parisDate(c.start), c.n, c.split);
    }
  } finally {
    db.close();
  }
  return dir;
}

module.exports = { makeDataDir, defaultScript, DAY0, GUILD, CH, S, MIN };
