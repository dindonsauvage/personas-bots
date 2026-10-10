'use strict';
/**
 * The real corpus as the simulator replays it (data/corpus/corpus.sqlite, read-only, built by pipeline steps 01–04),
 * and the run setup shared by shadow and closed runs: people, persona configs, stats, global config, model.
 *
 * Teacher forcing (§22.1): every message of a persona's human P becomes a message of persona p with
 * `teacherForced: true` (self for engaged, selfLast and "(toi)", human for chain and caps). In the run, p's bot user
 * id IS P's own user id, so a mention of P or a reply to P addresses p, and P's settle statistics stay attached to his
 * messages; P himself never posts as a human, so his twin state is AWAY.
 */
const fs = require('node:fs');
const path = require('node:path');
const { openCorpus, getMeta, rowToTurn, TURN_COLUMNS } = require('../scripts/pipeline/lib/corpus');
const { parisMidnight } = require('../scripts/pipeline/lib/common');
const { readJson, resolvePersonaFiles, globalFromRaw } = require('../src/config/load');
const {
  GlobalConfigSchema, PersonaConfigSchema, PersonStatsSchema, LexiconSchema, GlobalStatsSchema, PeopleFileSchema, parseOrThrow,
  withPersonaScales,
} = require('../src/data/schemas');

/** @typedef {import('../src/types').Turn} Turn */
/** @typedef {import('../src/types').PeopleFile} PeopleFile */
/** @typedef {import('../src/types').PersonaConfig} PersonaConfig */
/** @typedef {import('../src/types').GlobalConfig} GlobalConfig */
/** @typedef {import('../src/types').PersonStats} PersonStats */
/** @typedef {import('../src/core/people').People} People */
/** @typedef {import('../src/store/db').Db} Db */

/**
 * @typedef {object} CorpusChannel
 * @property {string} id
 * @property {string} name
 * @property {string|null} parentId
 * @property {boolean} isThread
 * @property {boolean} mined
 */

/**
 * @param {string} dataDir
 */
function openSimCorpus(dataDir) {
  const db = openCorpus(path.join(dataDir, 'corpus', 'corpus.sqlite'), { readOnly: true });
  const guildId = String(getMeta(db, 'guildId') ?? '0');
  /** @type {Map<string, CorpusChannel>} */
  const channels = new Map();
  for (const r of db.all('SELECT id, name, parent_id, is_thread, mined FROM channels')) {
    channels.set(String(r.id), {
      id: String(r.id), name: String(r.name), parentId: r.parent_id ? String(r.parent_id) : null, isThread: Number(r.is_thread) === 1,
      mined: Number(r.mined) === 1,
    });
  }
  /** @param {Record<string, any>} r */
  const toTurn = (r) => rowToTurn(r, { guildId, parentId: channels.get(String(r.channel_id))?.parentId ?? null });
  return {
    db,
    guildId,
    channels,
    /**
     * Every message with fromTs ≤ ts < toTs, in time order (all channels, or only `channelIds`).
     * @param {number} fromTs @param {number} toTs @param {Set<string>|null} [channelIds]
     * @returns {Turn[]}
     */
    between(fromTs, toTs, channelIds = null) {
      const rows = /** @type {Record<string, any>[]} */ (db.all(`SELECT ${TURN_COLUMNS} FROM messages m WHERE m.ts >= ? AND m.ts < ?
        ORDER BY m.ts, length(m.id), m.id`, fromTs, toTs));
      return rows.filter((r) => !channelIds || channelIds.has(String(r.channel_id))).map(toTurn);
    },
    /**
     * The last `limit` messages of a channel before `ts` (≥ sinceTs), oldest first.
     * @param {string} channelId @param {number} ts @param {number} limit @param {number} [sinceTs]
     * @returns {Turn[]}
     */
    before(channelId, ts, limit, sinceTs = 0) {
      const rows = /** @type {Record<string, any>[]} */ (db.all(`SELECT ${TURN_COLUMNS} FROM messages m WHERE m.channel_id = ? AND m.ts < ? AND m.ts >= ?
        ORDER BY m.seq DESC LIMIT ?`, channelId, ts, sinceTs, limit));
      return rows.reverse().map(toTurn);
    },
    /**
     * Messages of a conversation (pipeline step 03), in order.
     * @param {number|string} convId
     * @returns {Turn[]}
     */
    conversation(convId) {
      const rows = /** @type {Record<string, any>[]} */ (db.all(`SELECT ${TURN_COLUMNS} FROM messages m WHERE m.conv_id = ? ORDER BY m.seq`, Number(convId)));
      return rows.map(toTurn);
    },
    /**
     * Conversations of a split with at least `minMsgs` messages, in mined channels.
     * @param {string} split @param {number} minMsgs
     * @returns {{ id: number, channelId: string, n: number }[]}
     */
    conversations(split, minMsgs) {
      return db.all(`SELECT v.id, v.channel_id, v.n_msgs FROM convs v JOIN channels c ON c.id = v.channel_id
        WHERE v.split = ? AND c.mined = 1 AND v.n_msgs >= ? ORDER BY v.id`, split, minMsgs)
        .map((r) => ({ id: Number(r.id), channelId: String(r.channel_id), n: Number(r.n_msgs) }));
    },
    /** Latest display name of every author (labels of mentions), as pipeline step 03 reads them. @param {People} people */
    rememberNames(people) {
      for (const r of db.all(`SELECT author_id, value FROM author_names WHERE (author_id, last_ts) IN
          (SELECT author_id, max(last_ts) FROM author_names GROUP BY author_id) ORDER BY author_id, field = 'nick'`)) {
        people.rememberName(String(r.author_id), String(r.value));
      }
    },
    close() {
      db.close();
    },
  };
}

/** @typedef {ReturnType<typeof openSimCorpus>} SimCorpus */

/**
 * The run's personas: every person of people.json linked to a persona, or the listed persona ids.
 * @param {PeopleFile} peopleFile @param {string} spec "all" or "a,b,c"
 * @returns {{ personaId: string, personId: string, userIds: string[] }[]}
 */
function selectPersonas(peopleFile, spec) {
  const all = peopleFile.persons.filter((p) => p.personaId).map((p) => ({ personaId: /** @type {string} */ (p.personaId), personId: p.personId, userIds: p.userIds }));
  if (spec === 'all') return all;
  const wanted = spec.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = wanted.filter((w) => !all.some((p) => p.personaId === w));
  if (unknown.length) throw new Error(`personas inconnues : ${unknown.join(', ')}`);
  return all.filter((p) => wanted.includes(p.personaId));
}

/**
 * Persona configs of a sim run (no persona file is read: tokens never come near the simulator). The bot user id of
 * persona p is its human's first user id (teacher forcing, see above). With the run's global config, its
 * `personaScales` entries are merged over the default scales (A11.7), as loadConfig does live.
 * @param {{ personaId: string, personId: string, userIds: string[] }[]} personas
 * @param {'prod'|'eval'} index
 * @param {GlobalConfig|null} [global]
 * @returns {PersonaConfig[]}
 */
function simPersonaConfigs(personas, index, global = null) {
  return personas.map((p) => {
    const cfg = PersonaConfigSchema.parse({
      version: 2, id: p.personaId, enabled: true, personId: p.personId, discord: { botUserId: p.userIds[0] ?? null },
    });
    const files = resolvePersonaFiles(cfg);
    if (index === 'eval') files.index = `index/eval/${p.personaId}.sqlite`;
    const out = { ...cfg, files };
    return global ? withPersonaScales(global, out) : out;
  });
}

/**
 * Relabels a corpus turn for the run (teacher forcing).
 * @param {{ personaId: string, personId: string, userIds: string[] }[]} personas
 */
function makeRelabel(personas) {
  /** @type {Map<string, { personaId: string, botId: string }>} */
  const byPerson = new Map();
  /** @type {Map<string, string>} */
  const userToBot = new Map();
  for (const p of personas) {
    const botId = p.userIds[0];
    if (!botId) continue;
    byPerson.set(p.personId, { personaId: p.personaId, botId });
    for (const u of p.userIds) userToBot.set(u, botId);
  }
  /** @param {Turn} t @returns {Turn} */
  return (t) => {
    const p = t.author.kind === 'human' && t.author.personId ? byPerson.get(t.author.personId) : undefined;
    /** @type {Turn} */
    const out = {
      ...t,
      author: p ? { id: p.botId, kind: 'persona', personId: t.author.personId, personaId: p.personaId } : t.author,
      mentions: { ...t.mentions, userIds: t.mentions.userIds.map((u) => userToBot.get(u) ?? u) },
      replyTo: t.replyTo ? { ...t.replyTo, authorId: t.replyTo.authorId ? userToBot.get(t.replyTo.authorId) ?? t.replyTo.authorId : null } : null,
    };
    if (p) out.teacherForced = true;
    return out;
  };
}

/**
 * Data files of a run (validated), read once.
 * @param {string} dataDir
 */
function loadRunData(dataDir) {
  /** @param {string} rel */
  const file = (rel) => path.join(dataDir, rel);
  /** @param {string} rel */
  const optional = (rel) => (fs.existsSync(file(rel)) ? readJson(file(rel), rel) : null);
  const peopleRaw = optional('identity/people.json');
  if (!peopleRaw) throw new Error('identity/people.json absent : lancez le pipeline (étape 02)');
  const peopleFile = /** @type {PeopleFile} */ (parseOrThrow(PeopleFileSchema, peopleRaw, 'identity/people.json'));
  const g = optional('stats/_global.json');
  return {
    peopleFile,
    globalStats: g ? parseOrThrow(GlobalStatsSchema, g, 'stats/_global.json') : null,
    /** @type {unknown} parsed models/turntaking.json, validated by the Director (null: its fallback prior) */
    model: optional('models/turntaking.json'),
    split: /** @type {{ testStart?: string, testEnd?: string }|null} */ (optional('eval/split.json')),
    /** @param {string} personId @returns {PersonStats|null} */
    stats: (personId) => {
      const s = optional(`stats/${personId}.json`);
      return s ? /** @type {PersonStats} */ (parseOrThrow(PersonStatsSchema, s, `stats/${personId}.json`)) : null;
    },
    /** @param {string} personId */
    lexicon: (personId) => {
      const l = optional(`stats/${personId}.lexicon.json`);
      return l ? parseOrThrow(LexiconSchema, l, `stats/${personId}.lexicon.json`) : null;
    },
  };
}

/**
 * The config file a run starts from: `--config <file>`, `--config -` for the defaults, else `<data>/config.json` when
 * it exists (the live settings: caps, personaScales…), else the defaults.
 * @param {{ config: string|null, data: string }} a
 * @returns {string|null}
 */
function simConfigFile(a) {
  if (a.config === '-') return null;
  if (a.config) return a.config;
  const live = path.join(a.data, 'config.json');
  return fs.existsSync(live) ? live : null;
}

/**
 * The run's global config: a config file (v2, or the live v1 file with its v2 sections: loadConfig's globalFromRaw)
 * or the defaults, then the simulator's settings: every channel allowed (the run picks its channels), no Discord
 * status, initiative only when asked (closed `--initiative`, WP17), `dryRun` when nothing must be sent.
 * @param {string|null} configFile
 * @param {{ dryRun: boolean, initiative?: boolean }} o
 * @returns {GlobalConfig}
 */
function simGlobalConfig(configFile, { dryRun, initiative = false }) {
  const base = configFile ? globalFromRaw(readJson(configFile, path.basename(configFile)), path.basename(configFile)).global
    : GlobalConfigSchema.parse({ version: 2 });
  return GlobalConfigSchema.parse({
    ...base, dryRun, ignoreChannels: [],
    presence: { ...base.presence, mirrorStatus: false },
    initiative: { ...base.initiative, enabled: initiative && base.initiative.enabled },
  });
}

/**
 * [from 00:00, to + 1 day 00:00) in Paris time.
 * @param {string} from @param {string} to
 */
function parisRange(from, to) {
  const next = new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return { fromTs: parisMidnight(from), toTs: parisMidnight(next) };
}

/**
 * Author key of a recorded turn: "tf:<persona>" teacher-forced human, "p:<persona>" bot, "h:<person>" known human,
 * "u" other human, "x" external bot, "s" system.
 * @param {Turn} t
 */
function authorKey(t) {
  const a = t.author;
  if (a.kind === 'persona') return `${t.teacherForced ? 'tf' : 'p'}:${a.personaId}`;
  if (a.kind === 'human') return a.personId ? `h:${a.personId}` : 'u';
  return a.kind === 'extbot' ? 'x' : 's';
}

module.exports = {
  openSimCorpus, selectPersonas, simPersonaConfigs, makeRelabel, loadRunData, simGlobalConfig, simConfigFile, parisRange, authorKey,
};
