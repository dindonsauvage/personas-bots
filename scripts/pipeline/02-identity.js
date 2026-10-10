'use strict';
/**
 * Step 02 (SPEC §21, §20; AMENDMENTS A3, A4, A4-bis): who wrote what.
 * - classifies every author id: confirmed person (identity/confirmed.json, H2), legacy persona bot, third-party bot
 *   (isBot), Discord's shared "Deleted User" placeholder, or unresolved human; writes `authors.kind/person_id/
 *   exclude_reason` and the per-message `author_kind/person_id/exclude_reason` of the corpus;
 * - applies the message-level overrides of identity/message_overrides.jsonl (`{id, personId, conf, rule}`, A4-bis):
 *   a Deleted User message without an override stays excluded (human without personId, never mined);
 * - mines vocative aliases: tokens that people put at a vocative position ("ax tu viens ?", "salut X") and whose
 *   addressee (reply target, single mention, or next speaker within 3 min) points to one person well above that
 *   person's base share (lib/identity.js decideAlias): a token cut from the person's own names (first name,
 *   usernames, nicknames, persona id) needs moderate evidence, any other token strict evidence;
 * - writes identity/people.draft.json (everything, for review), identity/report.md (French, counts and dates only)
 *   and identity/people.json (confirmed persons only, persona links, mined aliases; validated).
 * people.json is never silently overwritten after a human edit: the new version goes to people.proposed.json
 * unless --force.
 */
const fs = require('node:fs');
const path = require('node:path');
const { People } = require('../../src/core/people');
const { foldPair } = require('../../src/core/normalize');
const { analyzeTurn, compileLexicons } = require('../../src/core/scene');
const { namePosition } = require('../../src/core/addressing');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, readJsonl, readManifest, requireManifest, writeFileAtomic,
  writeJson, progress, round, sha1,
} = require('./lib/common');
const { openCorpus, getMeta, setMeta } = require('./lib/corpus');
const {
  parseConfirmed, buildPeopleFile, personaIdsFromDir, decideAlias, nameTokens, ALIAS_STOP, ALIAS_RULES, compareIds,
} = require('./lib/identity');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('./lib/identity').Confirmed} Confirmed */
/** @typedef {import('./lib/identity').AliasEvidence} AliasEvidence */
/** @typedef {import('./lib/identity').AliasDecision} AliasDecision */
/** @typedef {import('../../src/types').PersonAlias} PersonAlias */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/store/db').Db} Db */

/** Next speaker within this delay = addressee evidence of a vocative. */
const NEXT_SPEAKER_MS = 3 * 60_000;
const WORD_RE = /[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu;

/** @param {StepContext} ctx @returns {Confirmed} */
function loadConfirmed(ctx) {
  const raw = readJsonIfExists(ctx.paths.confirmed);
  return raw ? parseConfirmed(raw) : parseConfirmed({ version: 1, persons: [] });
}

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m01 = requireManifest(ctx.args.dataDir, '01', '02');
  const inputs = {
    corpus: m01.outputHash,
    confirmed: hashFile(ctx.paths.confirmed),
    overrides: hashFile(ctx.paths.overrides),
    personas: personaIdsFromDir(ctx.paths.personasDir),
    code: codeHash(baseSources(__filename)),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * @typedef {object} AuthorInfo
 * @property {string} id
 * @property {boolean} isBot
 * @property {number} messages
 * @property {number|null} first
 * @property {number|null} last
 * @property {'person'|'legacy-persona-bot'|'third-party-bot'|'deleted-user'|'unresolved-human'} kind
 * @property {string|null} personId
 * @property {string|null} exclude  why its messages are never mined (null for a person)
 * @property {{ field: string, value: string, n: number, first: number, last: number }[]} names
 */

/**
 * @param {Db} db
 * @param {Confirmed} c
 * @returns {AuthorInfo[]}
 */
function classifyAuthors(db, c) {
  const legacy = new Set(c.legacyPersonaBotIds);
  const deleted = new Set(c.deletedUserIds);
  const extraBots = new Set(c.thirdPartyBotIds);
  /** @type {Map<string, string>} */
  const personOf = new Map();
  for (const p of c.persons) for (const u of p.userIds) personOf.set(u, p.personId);
  const ranged = new Set(c.persons.flatMap((p) => (p.idRanges ?? []).map((r) => r.userId)));
  /** @type {Map<string, AuthorInfo['names']>} */
  const names = new Map();
  for (const r of db.all('SELECT author_id, field, value, n, first_ts, last_ts FROM author_names ORDER BY author_id, first_ts')) {
    const list = names.get(r.author_id) ?? [];
    list.push({ field: r.field, value: r.value, n: r.n, first: r.first_ts, last: r.last_ts });
    names.set(r.author_id, list);
  }
  return db.all('SELECT id, is_bot, messages, first_ts, last_ts FROM authors').map((a) => {
    /** @type {AuthorInfo['kind']} */
    let kind;
    let exclude = null;
    if (legacy.has(a.id)) [kind, exclude] = ['legacy-persona-bot', 'legacy-persona-bot'];
    else if (a.is_bot === 1 || extraBots.has(a.id)) [kind, exclude] = ['third-party-bot', 'third-party-bot'];
    else if (personOf.has(a.id)) kind = 'person';
    else if (deleted.has(a.id)) [kind, exclude] = ['deleted-user', 'deleted-user-unassigned'];
    else if (ranged.has(a.id)) [kind, exclude] = ['unresolved-human', 'outside-id-range'];
    else [kind, exclude] = ['unresolved-human', 'unresolved-human'];
    return {
      id: a.id, isBot: a.is_bot === 1, messages: a.messages, first: a.first_ts, last: a.last_ts, kind,
      personId: personOf.get(a.id) ?? null, exclude, names: names.get(a.id) ?? [],
    };
  }).sort((a, b) => b.messages - a.messages || compareIds(a.id, b.id));
}

/**
 * Writes the resolved author of every message (author kinds, persons, exclusion reasons), the date-ranged ids
 * (idRanges) message by message, then the message-level overrides (A4-bis).
 * @param {Db} db
 * @param {AuthorInfo[]} authors
 * @param {People} people
 * @param {Confirmed} c
 * @param {any[]} overrides
 */
function resolveMessages(db, authors, people, c, overrides) {
  const persons = new Set(c.persons.map((p) => p.personId));
  const ranged = new Set(c.persons.flatMap((p) => (p.idRanges ?? []).map((r) => r.userId)));
  const deleted = new Set(c.deletedUserIds);
  const stats = { overridesRead: overrides.length, overridesApplied: 0, overridesNull: 0, overridesUnknownPerson: 0, overridesNotDeletedUser: 0, rangedMessages: 0 };
  db.tx(() => {
    db.run('UPDATE authors SET kind = NULL, person_id = NULL, exclude_reason = NULL');
    const upA = db.prepare('UPDATE authors SET kind = ?, person_id = ?, exclude_reason = ? WHERE id = ?');
    const upM = db.prepare(`UPDATE messages SET author_kind = CASE WHEN author_kind = 'system' THEN 'system' ELSE ? END,
      person_id = ?, exclude_reason = ? WHERE author_id = ?`);
    for (const a of authors) {
      upA.run(a.kind, a.personId, a.exclude, a.id);
      const authorKind = a.kind === 'legacy-persona-bot' || a.kind === 'third-party-bot' ? 'extbot' : 'human';
      upM.run(authorKind, a.personId, a.exclude, a.id);
    }
    const upRanged = db.prepare('UPDATE messages SET person_id = ?, exclude_reason = NULL WHERE id = ?');
    for (const uid of ranged) {
      for (const r of db.all('SELECT id, ts FROM messages WHERE author_id = ?', uid)) {
        const cl = people.classify(uid, r.ts);
        if (cl.kind === 'human' && cl.personId) {
          upRanged.run(cl.personId, r.id);
          stats.rangedMessages++;
        }
      }
    }
    const upO = db.prepare("UPDATE messages SET person_id = ?, exclude_reason = NULL WHERE id = ? AND author_kind = 'human'");
    const authorOf = db.prepare('SELECT author_id FROM messages WHERE id = ?');
    for (const o of overrides) {
      if (!o || typeof o.id !== 'string') continue;
      if (o.personId === null || o.personId === undefined) {
        stats.overridesNull++;
        continue;
      }
      if (!persons.has(o.personId)) {
        stats.overridesUnknownPerson++;
        continue;
      }
      const row = /** @type {{ author_id?: string }|undefined} */ (authorOf.get(o.id));
      if (!row?.author_id || !deleted.has(row.author_id)) {
        stats.overridesNotDeletedUser++;
        continue;
      }
      if (Number(upO.run(o.personId, o.id).changes) > 0) stats.overridesApplied++;
    }
  });
  return stats;
}

// ───────────────────────────── alias mining ─────────────────────────────

/**
 * Tokens of a message at a vocative position (§7.1 rules of core/addressing.namePosition), checked only where a
 * vocative can be: the first and last words that are not interjections, and words followed by , ? ! :
 * @param {string} text normalized text
 * @param {import('../../src/types').TurnMedia[]} media
 * @param {ReturnType<typeof compileLexicons>} lex
 * @returns {{ vocatives: { token: string, upper: boolean }[], words: string[] }}
 */
function vocativeTokens(text, media, lex) {
  const info = analyzeTurn(/** @type {Turn} */ (/** @type {unknown} */ ({ text, media })), lex);
  const pair = foldPair(info.nameText);
  const F = pair.folded;
  const ws = [...F.matchAll(WORD_RE)].map((m) => ({ t: m[0], start: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  const words = ws.map((w) => w.t);
  if (ws.length === 0) return { vocatives: [], words };
  const skip = (/** @type {string} */ t) => lex.filler(t) || lex.laughToken(t);
  /** @type {Set<number>} */
  const at = new Set();
  const firstReal = ws.findIndex((w) => !skip(w.t));
  if (firstReal >= 0) at.add(firstReal);
  for (let i = ws.length - 1; i >= 0; i--) {
    if (!skip(ws[i].t)) {
      at.add(i);
      break;
    }
  }
  ws.forEach((w, i) => {
    if (/^\s*[,?!:]/u.test(F.slice(w.end))) at.add(i);
  });
  /** @type {{ token: string, upper: boolean }[]} */
  const vocatives = [];
  for (const i of [...at].sort((a, b) => a - b)) {
    const w = ws[i];
    if (w.t.length < 2 || w.t.length > 24 || /^\d+$/.test(w.t) || ALIAS_STOP.has(w.t)) continue;
    if (namePosition(F, w.start, w.end, info.secondPerson, lex) !== 'vocative') continue;
    const cased = pair.cased.slice(w.start, w.end);
    vocatives.push({ token: w.t, upper: /\p{Lu}/u.test(cased) && cased === cased.toUpperCase() });
  }
  return { vocatives, words };
}

/**
 * Scans every human message in channel order and gathers, for each vocative token, who it addressed.
 * @param {Db} db
 * @param {People} people
 * @param {import('../../src/types').Logger} log
 */
function mineAliasEvidence(db, people, log) {
  const lex = compileLexicons(null);
  /** @type {Map<string, AliasEvidence>} */
  const evidence = new Map();
  /** @type {Map<string, number>} */
  const totals = new Map();
  /** @type {Map<string, number>} */
  const base = new Map();
  let baseTotal = 0;
  const prog = progress(log, 'alias : messages analysés', 200_000);

  /**
   * @typedef {{ authorId: string, person: string|null, ts: number, tokens: { token: string, upper: boolean }[] }} Pending
   */
  /** @param {Pending} p @param {string|null} target */
  const finalize = (p, target) => {
    const t = target && target !== p.person ? target : null;
    if (t) {
      base.set(t, (base.get(t) ?? 0) + 1);
      baseTotal++;
    }
    for (const v of p.tokens) {
      let ev = evidence.get(v.token);
      if (!ev) {
        ev = { token: v.token, votes: new Map(), votesByAuthor: new Map(), vocative: 0, total: 0, upper: 0 };
        evidence.set(v.token, ev);
      }
      ev.vocative++;
      if (v.upper) ev.upper++;
      if (!t) continue;
      ev.votes.set(t, (ev.votes.get(t) ?? 0) + 1);
      const byA = ev.votesByAuthor.get(t) ?? new Map();
      byA.set(p.authorId, (byA.get(p.authorId) ?? 0) + 1);
      ev.votesByAuthor.set(t, byA);
    }
  };

  const channels = db.all("SELECT id FROM channels WHERE ingested > 0 ORDER BY id").map((r) => String(r.id));
  const stmt = db.prepare(`SELECT id, ts, author_id, author_kind, person_id, is_command, text, media_json, reply_to,
      reply_to_author, mentions_json FROM messages WHERE channel_id = ? ORDER BY seq`);
  for (const ch of channels) {
    /** @type {Map<string, string|null>} message id → person of its author (reply targets) */
    const personOfMsg = new Map();
    /** @type {Pending[]} */
    let pending = [];
    for (const r of /** @type {Iterable<Record<string, any>>} */ (stmt.iterate(ch))) {
      personOfMsg.set(r.id, r.person_id ?? null);
      if (r.author_kind !== 'human' || r.is_command === 1 || !r.text) continue;
      prog.tick();
      const ts = Number(r.ts);
      pending = pending.filter((p) => {
        if (ts - p.ts > NEXT_SPEAKER_MS) {
          finalize(p, null);
          return false;
        }
        if (p.authorId !== r.author_id) {
          finalize(p, r.person_id ?? null);
          return false;
        }
        return true;
      });
      const { vocatives, words } = vocativeTokens(r.text, r.media_json ? JSON.parse(r.media_json) : [], lex);
      for (const w of words) totals.set(w, (totals.get(w) ?? 0) + 1);
      /** @type {Pending} */
      const me = { authorId: r.author_id, person: r.person_id ?? null, ts, tokens: vocatives };
      /** @type {string|null|undefined} */
      let target;
      if (r.reply_to) {
        target = personOfMsg.has(r.reply_to) ? personOfMsg.get(r.reply_to) ?? null
          : r.reply_to_author ? people.classify(r.reply_to_author, ts).personId ?? null : null;
        if (target === me.person) target = undefined;
      }
      if (target === undefined && r.mentions_json) {
        const ids = /** @type {string[]} */ (JSON.parse(r.mentions_json).userIds ?? []);
        const ps = [...new Set(ids.map((u) => people.classify(u, ts).personId).filter((p) => p && p !== me.person))];
        if (ps.length === 1) target = ps[0];
      }
      if (target !== undefined) finalize(me, target);
      else pending.push(me);
    }
    for (const p of pending) finalize(p, null);
  }
  for (const [token, ev] of evidence) ev.total = totals.get(token) ?? ev.vocative;
  /** @type {Map<string, number>} */
  const baseShare = new Map([...base.entries()].map(([p, n]) => [p, n / Math.max(1, baseTotal)]));
  return { evidence, baseShare, baseTotal, scanned: prog.n };
}

/**
 * Alias candidates each person's own names give (first name, seeds, persona id, every username and nickname of its
 * accounts): token → persons.
 * @param {Db} db
 * @param {Confirmed} c
 * @returns {Map<string, string[]>}
 */
function ownNameTokens(db, c) {
  /** @type {Map<string, Set<string>>} */
  const owners = new Map();
  const names = db.prepare('SELECT value FROM author_names WHERE author_id = ?');
  for (const p of c.persons) {
    const sources = [p.firstName, p.personaId ?? '', ...p.aliases.map((a) => a.a)];
    for (const u of p.userIds) for (const r of names.all(u)) sources.push(String(r.value));
    for (const s of sources) {
      for (const t of nameTokens(s)) {
        const set = owners.get(t) ?? new Set();
        set.add(p.personId);
        owners.set(t, set);
      }
    }
  }
  return new Map([...owners.entries()].map(([t, s]) => [t, [...s].sort()]));
}

/**
 * @param {Map<string, AliasEvidence>} evidence
 * @param {Map<string, number>} baseShare
 * @param {Confirmed} c
 * @param {Map<string, string[]>} owners  ownNameTokens()
 */
function decideAliases(evidence, baseShare, c, owners) {
  /** @type {AliasDecision[]} */
  const decisions = [];
  for (const ev of evidence.values()) {
    const all = [...ev.votes.values()].reduce((s, v) => s + v, 0);
    const own = owners.get(ev.token) ?? [];
    if (all < 5 && own.length === 0) continue;
    decisions.push(decideAlias(ev, baseShare, own));
  }
  decisions.sort((a, b) => b.votes - a.votes || (a.token < b.token ? -1 : 1));
  const known = new Map(c.persons.flatMap((p) => [p.firstName, ...p.aliases.map((a) => a.a)].map((a) => [foldPair(a).folded, p.personId])));
  /** @type {Map<string, PersonAlias[]>} */
  const mined = new Map();
  for (const d of decisions) {
    if (!d.accepted || !d.personId || !d.alias) continue;
    if (known.get(d.token) === d.personId) continue;
    const list = mined.get(d.personId) ?? [];
    list.push(d.alias);
    mined.set(d.personId, list);
  }
  return { decisions, mined, known };
}

// ───────────────────────────── report ─────────────────────────────

/** @param {number|null} ts */
const day = (ts) => (ts === null ? '—' : new Date(ts).toISOString().slice(0, 10));

/**
 * @param {Db} db
 * @param {string} authorId
 * @param {Map<string, string>} channelName
 */
function authorDetails(db, authorId, channelName) {
  const top = db.all(`SELECT channel_id, count(*) AS n FROM messages WHERE author_id = ? GROUP BY channel_id
    ORDER BY n DESC, channel_id LIMIT 5`, authorId).map((r) => ({ channel: channelName.get(r.channel_id) ?? r.channel_id, n: r.n }));
  const monthly = Object.fromEntries(db.all(`SELECT substr(paris_date, 1, 7) AS ym, count(*) AS n FROM messages
    WHERE author_id = ? GROUP BY ym ORDER BY ym`, authorId).map((r) => [r.ym, r.n]));
  return { topChannels: top, monthly };
}

/** @param {Record<string, number>} monthly */
function byYear(monthly) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const [ym, n] of Object.entries(monthly)) out[ym.slice(0, 4)] = (out[ym.slice(0, 4)] ?? 0) + n;
  return out;
}

/** @param {Record<string, number>} monthly */
function monthlyLines(monthly) {
  /** @type {Map<string, string[]>} */
  const years = new Map();
  for (const [ym, n] of Object.entries(monthly)) {
    const list = years.get(ym.slice(0, 4)) ?? [];
    list.push(`${ym.slice(5)}:${n}`);
    years.set(ym.slice(0, 4), list);
  }
  return [...years.entries()].map(([y, ms]) => `  - ${y} — ${ms.join(' ')}`);
}

/**
 * @param {AuthorInfo} a
 * @param {{ topChannels: { channel: string, n: number }[], monthly: Record<string, number> }} d
 * @param {boolean} [yearly]
 */
function detailBlock(a, d, yearly = false) {
  const names = [...new Set(a.names.map((x) => `${x.field === 'nick' ? 'pseudo' : 'nom'} « ${x.value} »`))].slice(0, 8);
  const lines = [
    `- id \`${a.id}\` — ${a.messages} messages, du ${day(a.first)} au ${day(a.last)}`,
    `  - noms vus : ${names.join(', ') || '—'}`,
    `  - salons principaux : ${d.topChannels.map((t) => `#${t.channel} (${t.n})`).join(', ') || '—'}`,
  ];
  if (yearly) lines.push(`  - par année : ${Object.entries(byYear(d.monthly)).map(([y, n]) => `${y} : ${n}`).join(' · ')}`);
  lines.push('  - par mois :', ...monthlyLines(d.monthly).map((l) => `  ${l}`));
  return lines.join('\n');
}

/**
 * @param {object} o
 * @param {AuthorInfo[]} o.authors
 * @param {Db} o.db
 * @param {Confirmed} o.c
 * @param {import('../../src/types').PeopleFile} o.people
 * @param {AliasDecision[]} o.decisions
 * @param {Map<string, string>} o.known
 * @param {ReturnType<typeof resolveMessages>} o.overrideStats
 * @param {string[]} o.droppedPersonaLinks
 * @param {Map<string, string>} o.channelName
 * @param {string[]} o.personaIds
 * @param {Map<string, ReturnType<typeof authorDetails>>} o.details
 * @param {string} o.peopleTarget
 */
function renderReport(o) {
  const { authors, people, c } = o;
  const persons = authors.filter((a) => a.kind === 'person');
  const L = [];
  L.push('# Identités — rapport de l\'étape 02', '');
  L.push('Généré par `npm run pipeline` (étape 02). Chiffres et dates seulement, aucun texte de message.');
  L.push('Les identités confirmées viennent de `identity/confirmed.json` (H2) : pour corriger, éditez ce fichier puis relancez le pipeline.', '');
  L.push(`Fichier écrit : \`${o.peopleTarget}\`.`, '');
  L.push('## Personnes confirmées', '');
  L.push('| personId | prénom | pronom | persona | ids | messages | premier | dernier | alias |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const p of people.persons) {
    const own = authors.filter((a) => p.userIds.includes(a.id));
    const n = Number(o.db.get('SELECT count(*) AS n FROM messages WHERE person_id = ?', p.personId)?.n ?? 0);
    const first = Math.min(...own.map((a) => a.first ?? Infinity));
    const last = Math.max(...own.map((a) => a.last ?? -Infinity));
    L.push(`| ${p.personId} | ${p.firstName} | ${p.pronoun} | ${p.personaId ?? '—'} | ${p.userIds.length} | ${n} | ${Number.isFinite(first) ? day(first) : '—'} | ${Number.isFinite(last) ? day(last) : '—'} | ${p.aliases.map((a) => (a.m === 'word' ? a.a : `${a.a} (${a.m})`)).join(', ')} |`);
  }
  L.push('');
  const unlinked = o.personaIds.filter((id) => !people.persons.some((p) => p.personaId === id));
  L.push(`Personas (fichiers \`data/personas/*.json\`) : ${o.personaIds.join(', ') || '—'}.`);
  L.push(`Personas sans personne liée (restent désactivées) : ${unlinked.join(', ') || 'aucune'}.`);
  if (o.droppedPersonaLinks.length) L.push(`Liens persona ignorés (fichier de config absent) : ${o.droppedPersonaLinks.join(', ')}.`);
  L.push('');
  const missing = c.persons.filter((p) => !persons.some((a) => a.personId === p.personId));
  if (missing.length) L.push(`Personnes confirmées sans aucun message dans l'export : ${missing.map((p) => p.personId).join(', ')}.`, '');

  L.push('## Détail des personnes à faible volume ou à vérifier', '');
  for (const a of persons.filter((x) => x.messages < 10_000)) {
    L.push(`### ${a.personId}`, '', detailBlock(a, /** @type {any} */ (o.details.get(a.id))), '');
  }

  L.push('## Non résolus (personId null, jamais minés)', '');
  const del = authors.filter((a) => a.kind === 'deleted-user');
  for (const a of del) {
    L.push('### « Deleted User » (identifiant partagé de tous les comptes supprimés)', '');
    L.push('Plusieurs personnes derrière le même id (A4-bis) : attribution message par message via `identity/message_overrides.jsonl` seulement.');
    L.push(`Surcharges lues : ${o.overrideStats.overridesRead}, appliquées : ${o.overrideStats.overridesApplied}, sans personne : ${o.overrideStats.overridesNull}, personne inconnue : ${o.overrideStats.overridesUnknownPerson}, message hors Deleted User : ${o.overrideStats.overridesNotDeletedUser}.`, '');
    L.push(detailBlock(a, /** @type {any} */ (o.details.get(a.id)), true), '');
  }
  const unresolved = authors.filter((a) => a.kind === 'unresolved-human');
  L.push(`### Autres humains non résolus (${unresolved.length})`, '');
  for (const a of unresolved) L.push(detailBlock(a, /** @type {any} */ (o.details.get(a.id))), '');

  L.push('## Bots exclus', '');
  L.push('| id | type | noms | messages | premier | dernier |', '|---|---|---|---|---|---|');
  for (const a of authors.filter((x) => x.kind === 'legacy-persona-bot' || x.kind === 'third-party-bot')) {
    L.push(`| \`${a.id}\` | ${a.kind === 'legacy-persona-bot' ? 'ancien bot persona' : 'bot tiers'} | ${[...new Set(a.names.map((n) => n.value))].slice(0, 3).join(' / ')} | ${a.messages} | ${day(a.first)} | ${day(a.last)} |`);
  }
  const missingLegacy = c.legacyPersonaBotIds.filter((id) => !authors.some((a) => a.id === id));
  if (missingLegacy.length) L.push('', `Ids d'anciens bots personas absents de l'export : ${missingLegacy.length}.`);
  L.push('');

  const R = ALIAS_RULES;
  L.push('## Alias vocatifs minés', '');
  L.push('Indice = destinataire du message (cible de la réponse, mention unique, ou prochain locuteur sous 3 min) quand le mot est en position vocative. Lift = part des indices pour la personne ÷ sa part de base.');
  L.push(`- **nom propre** (mot tiré du prénom, des pseudos, des noms de compte ou de l'id de persona de la personne) : ≥ ${R.ownMinVotes} indices de ≥ ${R.ownMinAuthors} auteurs, part ≥ ${R.ownMinPrecision}, lift ≥ ${R.ownMinLift} ;`);
  L.push(`- **données seules** (tout autre mot) : ≥ ${R.dataMinVotes} indices de ≥ ${R.dataMinAuthors} auteurs, part ≥ ${R.dataMinPrecision}, lift ≥ ${R.dataMinLift}, usage vocatif entre ${R.dataVocativeShare[0]} et ${R.dataVocativeShare[1]} (les noms servent aussi à parler de quelqu'un).`);
  L.push('Pour refuser un alias : `rejectAliases` de la personne dans confirmed.json.', '');
  L.push('| mot | personne | voie | indices | part | lift | auteurs | usage vocatif | décision |', '|---|---|---|---|---|---|---|---|---|');
  const shown = o.decisions.filter((x) => x.accepted || (x.path === 'own' && x.votes >= 3) || x.votes >= 30).slice(0, 120);
  for (const d of shown) {
    const verdict = d.accepted ? (o.known.get(d.token) === d.personId ? 'déjà connu' : `ajouté (${d.alias?.m})`) : d.reason;
    L.push(`| ${d.token} | ${d.personId ?? '—'} | ${d.path === 'own' ? 'nom propre' : d.path === 'data' ? 'données' : '—'} | ${d.votes} | ${round(d.precision, 2)} | ${round(d.lift, 1)} | ${d.authors} | ${round(d.vocativeShare, 2)} | ${verdict} |`);
  }
  L.push('');
  return `${L.join('\n')}\n`;
}

// ───────────────────────────── run ─────────────────────────────

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} fp
 */
async function run(ctx, fp) {
  const { log } = ctx;
  const m01 = requireManifest(ctx.args.dataDir, '01', '02');
  const db = openCorpus(ctx.paths.corpus);
  try {
    if (getMeta(db, 'epoch') !== m01.inputHash) throw new Error('le corpus ne correspond pas au manifeste de l\'étape 01 : relancez l\'étape 01');
    if (!fs.existsSync(ctx.paths.confirmed)) log.warn('identity/confirmed.json absent : aucune personne confirmée (brouillon seulement)');
    const c = loadConfirmed(ctx);
    const personaIds = personaIdsFromDir(ctx.paths.personasDir);
    const authors = classifyAuthors(db, c);
    const botIds = authors.filter((a) => a.isBot).map((a) => a.id);
    const base = buildPeopleFile(c, { botIds, personaIds });
    const people0 = People.load(base.people, []);
    const overrides = readJsonl(ctx.paths.overrides);
    const overrideStats = resolveMessages(db, authors, people0, c, overrides);
    log.info('messages attribués', { overrides: overrideStats.overridesApplied, ranged: overrideStats.rangedMessages });

    const mining = mineAliasEvidence(db, people0, log);
    const { decisions, mined, known } = decideAliases(mining.evidence, mining.baseShare, c, ownNameTokens(db, c));
    const { people, droppedPersonaLinks } = buildPeopleFile(c, { botIds, personaIds, mined });
    for (const d of droppedPersonaLinks) log.warn('lien persona sans fichier de config, ignoré', { link: d });

    // people.json: never silently overwrite a human edit
    const text = `${JSON.stringify(people, null, 2)}\n`;
    const prev = readManifest(ctx.args.dataDir, '02');
    const existing = fs.existsSync(ctx.paths.people) ? sha1(fs.readFileSync(ctx.paths.people)) : null;
    const lastWritten = typeof prev?.summary?.peopleJsonHash === 'string' ? prev.summary.peopleJsonHash : null;
    const humanEdited = existing !== null && existing !== sha1(text) && existing !== lastWritten && !ctx.args.force;
    const proposed = path.join(ctx.paths.identityDir, 'people.proposed.json');
    const target = humanEdited ? proposed : ctx.paths.people;
    writeFileAtomic(target, text);
    if (humanEdited) log.warn('people.json modifié à la main : nouvelle version dans people.proposed.json (--force pour écraser)');
    else fs.rmSync(proposed, { force: true });

    const channelName = new Map(db.all('SELECT id, name FROM channels').map((r) => [String(r.id), String(r.name)]));
    /** @type {Map<string, ReturnType<typeof authorDetails>>} */
    const details = new Map();
    for (const a of authors) {
      if (a.kind === 'person' || a.kind === 'deleted-user' || a.kind === 'unresolved-human') details.set(a.id, authorDetails(db, a.id, channelName));
    }

    const draft = {
      version: 1,
      note: 'Brouillon de l\'étape 02 : tout ce qui a été vu, pour la confirmation humaine (H2). Seul people.json est lu par le moteur.',
      persons: people.persons.map((p) => ({
        ...p,
        authors: authors.filter((a) => p.userIds.includes(a.id)).map((a) => ({ id: a.id, messages: a.messages, first: day(a.first), last: day(a.last), names: a.names })),
        messages: Number(db.get('SELECT count(*) AS n FROM messages WHERE person_id = ?', p.personId)?.n ?? 0),
      })),
      unresolved: authors.filter((a) => a.kind === 'deleted-user' || a.kind === 'unresolved-human').map((a) => {
        const d = /** @type {ReturnType<typeof authorDetails>} */ (details.get(a.id));
        return {
          userId: a.id, kind: a.kind, personId: null, messages: a.messages, first: day(a.first), last: day(a.last),
          names: a.names, topChannels: d.topChannels, monthly: d.monthly, ...(a.kind === 'deleted-user' ? { byYear: byYear(d.monthly) } : {}),
        };
      }),
      legacyPersonaBots: authors.filter((a) => a.kind === 'legacy-persona-bot').map((a) => ({ userId: a.id, names: a.names.map((n) => n.value), messages: a.messages })),
      thirdPartyBots: authors.filter((a) => a.kind === 'third-party-bot').map((a) => ({ userId: a.id, names: a.names.map((n) => n.value), messages: a.messages })),
      overrides: overrideStats,
      aliases: {
        evidenceMessages: mining.baseTotal,
        base: Object.fromEntries([...mining.baseShare.entries()].sort().map(([k, v]) => [k, round(v)])),
        decisions: decisions.filter((d) => d.accepted || d.path === 'own' || d.votes >= 8).slice(0, 300).map((d) => ({
          token: d.token, personId: d.personId, accepted: d.accepted, path: d.path, alias: d.alias, reason: d.reason, votes: d.votes,
          vocativeShare: round(d.vocativeShare),
          precision: round(d.precision), lift: round(d.lift, 2), authors: d.authors,
        })),
      },
    };
    writeJson(ctx.paths.peopleDraft, draft);
    writeFileAtomic(ctx.paths.identityReport, renderReport({
      authors, db, c, people, decisions, known, overrideStats, droppedPersonaLinks, channelName, personaIds, details,
      peopleTarget: path.basename(target),
    }));
    db.tx(() => setMeta(db, 'step02', String(getMeta(db, 'epoch'))));

    const count = (/** @type {AuthorInfo['kind']} */ k) => authors.filter((a) => a.kind === k).length;
    const minedCount = [...mined.values()].reduce((s, l) => s + l.length, 0);
    const summary = {
      persons: people.persons.length,
      personaLinks: people.persons.filter((p) => p.personaId).length,
      authors: authors.length,
      legacyPersonaBots: count('legacy-persona-bot'),
      thirdPartyBots: count('third-party-bot'),
      deletedUserIds: count('deleted-user'),
      unresolvedHumans: count('unresolved-human'),
      personMessages: Number(db.get('SELECT count(*) AS n FROM messages WHERE person_id IS NOT NULL')?.n ?? 0),
      excludedMessages: Number(db.get('SELECT count(*) AS n FROM messages WHERE exclude_reason IS NOT NULL')?.n ?? 0),
      overridesApplied: overrideStats.overridesApplied,
      minedAliases: minedCount,
      humanEditedPeopleJson: humanEdited,
      peopleJsonHash: humanEdited ? lastWritten : sha1(text),
    };
    return {
      outputs: { people: humanEdited ? ctx.paths.people : target, peopleDraft: ctx.paths.peopleDraft, report: ctx.paths.identityReport },
      outputHash: hashJson({ input: fp.hash, people: hashFile(ctx.paths.people) }),
      summary,
    };
  } finally {
    db.close();
  }
}

/** @type {import('./lib/runner').Step} */
const step = { id: '02', title: 'identity', fingerprint, run };
module.exports = { ...step, vocativeTokens, classifyAuthors, mineAliasEvidence, decideAliases };

if (require.main === module) cli(step);
