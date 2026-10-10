'use strict';
/**
 * PersonaRuntime (SPEC §4): everything one persona needs at generation time, loaded once at boot through the
 * injected data loader (AMENDMENTS A7.2: `{ readJson, readText, readGzipJson, openSqlite }`, paths relative to the
 * data dir; no `fs` here).
 *
 * Required: stats (§20, validated) and the bible (front matter must name this persona and person).
 * Optional, with a warning when absent: lexicon, char LMs (person, server), retrieval index, GIF bank, global stats
 * (inline emoji map), denylist. A missing piece degrades quality (no shots, no LM score…); without the denylist the
 * generic safety lexicons still apply, and the bible's own "À éviter" terms are always blocked for this persona
 * (`extraDeny`), but the OTHER persons' private terms (A7.6) are not: the denylist must ship with the data.
 * Files shared by every persona (server LM, global stats, denylist) are read once per loader.
 */
const { PersonStatsSchema, LexiconSchema, GifBankSchema, GlobalStatsSchema, DenylistSchema, parseOrThrow } = require('../data/schemas');
const { nullLogger } = require('../obs/log');
const { parseBible } = require('./bible');
const { renderStyleCard } = require('./styleCard');
const { Retriever } = require('./retrieval');
const { realRates } = require('../post/repetition');

/** @typedef {import('../post/repetition').RealRates} RealRates */

/** @typedef {import('../types').PersonaConfig} PersonaConfig */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Lexicon} Lexicon */
/** @typedef {import('../types').CharLm} CharLm */
/** @typedef {import('../types').GifBank} GifBank */
/** @typedef {import('../types').GlobalStats} GlobalStats */
/** @typedef {import('../types').Denylist} Denylist */
/** @typedef {import('../types').Bible} Bible */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../types').GlobalConfig['retrieval']} RetrievalCfg */
/** @typedef {import('../core/people').People} People */
/** @typedef {import('./retrieval').SqlDb} SqlDb */

/**
 * File access injected by src/main.js (createDataLoader). Each function throws when the file is missing
 * (fs errors keep their `code`, e.g. ENOENT).
 * @typedef {object} DataLoader
 * @property {(rel: string) => any} readJson
 * @property {(rel: string) => string} readText
 * @property {(rel: string) => any} readGzipJson
 * @property {(rel: string) => SqlDb} openSqlite  read-only
 */

/**
 * @typedef {object} LoadOptions
 * @property {Logger} [log]
 * @property {{ serverCharLm?: string, globalStats?: string, denylist?: string }} [paths]  relative to the data dir
 * @property {Partial<RetrievalCfg>} [retrieval]  config `retrieval`
 */

const DEFAULT_PATHS = Object.freeze({
  serverCharLm: 'stats/_server.charlm.json.gz',
  globalStats: 'stats/_global.json',
  denylist: 'safety/denylist.json',
});

/** Shared files, read once per loader. @type {WeakMap<DataLoader, Map<string, any>>} */
const SHARED = new WeakMap();

/** @param {string} msg */
function loadError(msg) {
  const err = new Error(msg);
  err.name = 'ConfigError';
  return err;
}

/** @param {unknown} e */
const isMissing = (e) => /** @type {NodeJS.ErrnoException} */ (e)?.code === 'ENOENT';

/**
 * Light shape check of a char LM (a full zod pass over 200k contexts would cost seconds at boot).
 * @param {any} lm
 * @param {string} rel
 * @returns {CharLm}
 */
function checkCharLm(lm, rel) {
  const ok = lm && lm.order === 4 && typeof lm.vocab === 'string' && lm.ctx && typeof lm.ctx === 'object'
    && lm.total && lm.wb && Number.isFinite(lm.mu) && lm.sd > 0;
  if (!ok) throw loadError(`${rel} : modèle de caractères invalide`);
  return lm;
}

class PersonaRuntime {
  /**
   * @param {object} o
   * @param {PersonaConfig} o.cfg
   * @param {PersonStats} o.stats
   * @param {Bible} o.bible
   * @param {string} o.firstName
   * @param {'il'|'elle'} o.pronoun
   * @param {Lexicon|null} [o.lexicon]
   * @param {CharLm|null} [o.charLm]
   * @param {CharLm|null} [o.serverLm]
   * @param {Retriever|null} [o.retriever]
   * @param {GifBank|null} [o.gifs]
   * @param {GlobalStats|null} [o.globalStats]
   * @param {Denylist|null} [o.denylist]
   */
  constructor(o) {
    this.cfg = o.cfg;
    this.id = o.cfg.id;
    this.personId = /** @type {string} */ (o.cfg.personId);
    this.firstName = o.firstName;
    this.pronoun = o.pronoun;
    const retriever = o.retriever ?? null;
    /**
     * A11.1: the person's real reply rates (an emote alone, each short reply), measured once on the index units (their
     * real replies; the eval index holds the train split only); null without an index. The emote-only rate also goes
     * into `stats.rates.emoteOnly`, where the planner (live: the Director's samplePlan) draws `plan.emoteOnly`.
     * @type {RealRates|null}
     */
    this.realRates = retriever ? realRates(retriever.units.map((u) => retriever.target(u))) : null;
    // (`rates.emoteOnly` is not in src/types.js PersonStats yet: requested diff)
    /** @type {PersonStats} */
    this.stats = this.realRates
      ? { ...o.stats, rates: /** @type {PersonStats['rates']} */ ({ ...o.stats.rates, emoteOnly: this.realRates.emoteOnly }) }
      : o.stats;
    this.bible = o.bible;
    this.lexicon = o.lexicon ?? null;
    this.charLm = o.charLm ?? null;
    this.serverLm = o.serverLm ?? null;
    this.retriever = o.retriever ?? null;
    this.gifs = o.gifs ?? null;
    this.globalStats = o.globalStats ?? null;
    this.denylist = o.denylist ?? null;
    this.scales = o.cfg.scales;
    /**
     * Local safety's per-persona list (§17.4): persona `safety.extraDeny` ∪ the bible's "À éviter" terms (§17.1: they
     * feed the denylist; kept here too so a missing or stale denylist never lets them through). One array, so the
     * safety module compiles it once.
     * @type {readonly string[]}
     */
    this.extraDeny = Object.freeze([...new Set([...(o.cfg.safety?.extraDeny ?? []), ...(o.bible.aEviter ?? [])])]);
    /** §10.2 style card, computed once */
    this.styleCard = renderStyleCard(this.stats, this.lexicon);
  }

  /** Index meta `threshold` (unused: threshold_P is stats.scoreThreshold, A8.5). */
  get threshold() {
    return this.retriever?.threshold ?? null;
  }

  /**
   * @param {PersonaConfig} cfg  (files already resolved by loadConfig)
   * @param {DataLoader} loader
   * @param {People} people
   * @param {LoadOptions} [o]
   * @returns {Promise<PersonaRuntime>}
   */
  static async load(cfg, loader, people, o = {}) {
    const log = (o.log ?? nullLogger).child({ persona: cfg.id });
    const paths = { ...DEFAULT_PATHS, ...o.paths };
    if (!cfg.personId) throw loadError(`persona ${cfg.id} : personId non confirmé`);
    const files = cfg.files;
    if (!files.stats) throw loadError(`persona ${cfg.id} : fichier de stats non défini`);

    /**
     * @template T
     * @param {string|null} rel
     * @param {string} what
     * @param {(rel: string) => T} read
     * @returns {T|null}
     */
    const optional = (rel, what, read) => {
      if (!rel) return null;
      try {
        return read(rel);
      } catch (e) {
        if (!isMissing(e)) throw e;
        log.warn(`${what} absent : persona chargée sans`, { file: rel });
        return null;
      }
    };
    /**
     * @template T
     * @param {string} rel
     * @param {string} what
     * @param {(rel: string) => T} read
     * @returns {T|null}
     */
    const shared = (rel, what, read) => {
      let cache = SHARED.get(loader);
      if (!cache) SHARED.set(loader, (cache = new Map()));
      if (!cache.has(rel)) cache.set(rel, optional(rel, what, read));
      return cache.get(rel);
    };

    const stats = parseOrThrow(PersonStatsSchema, loader.readJson(files.stats), files.stats);
    if (stats.personId !== cfg.personId) throw loadError(`${files.stats} : stats de ${stats.personId}, attendu ${cfg.personId}`);
    const bibleRel = files.bible ?? `bibles/${cfg.id}.md`;
    const bible = parseBible(loader.readText(bibleRel));
    if (bible.front.personaId !== cfg.id || bible.front.personId !== cfg.personId) {
      throw loadError(`${bibleRel} : la bible ne correspond pas à la persona ${cfg.id}`);
    }

    const lexicon = optional(files.lexicon, 'lexique', (rel) => parseOrThrow(LexiconSchema, loader.readJson(rel), rel));
    const charLm = optional(files.charlm, 'modèle de caractères', (rel) => checkCharLm(loader.readGzipJson(rel), rel));
    const gifs = optional(files.gifs, 'banque de GIF', (rel) => parseOrThrow(GifBankSchema, loader.readJson(rel), rel));
    const serverLm = shared(paths.serverCharLm, 'modèle de caractères du serveur', (rel) => checkCharLm(loader.readGzipJson(rel), rel));
    const globalStats = shared(paths.globalStats, 'stats globales', (rel) => parseOrThrow(GlobalStatsSchema, loader.readJson(rel), rel));
    const denylist = shared(paths.denylist, 'denylist', (rel) => parseOrThrow(DenylistSchema, loader.readJson(rel), rel));

    /** @type {Retriever|null} */
    let retriever = null;
    if (files.index) {
      /** @type {SqlDb|null} */
      let db = null;
      try {
        db = loader.openSqlite(files.index);
        retriever = Retriever.open(db, { cfg: o.retrieval });
      } catch (e) {
        // node:sqlite has no ENOENT: any open/read failure leaves the persona without shots. An opened file that
        // is not a valid index is closed (a leaked handle keeps the file locked on Windows).
        try {
          db?.close?.();
        } catch {
          // already unusable
        }
        log.warn('index de récupération illisible : persona sans exemples', { file: files.index, error: e instanceof Error ? e.name : 'erreur' });
      }
    }

    const person = people.person(cfg.personId);
    return new PersonaRuntime({
      cfg,
      stats,
      bible,
      firstName: person ? people.displayName(person.personId) : bible.front.firstName,
      pronoun: person?.pronoun ?? bible.front.pronoun,
      lexicon,
      charLm,
      serverLm,
      retriever,
      gifs,
      globalStats,
      denylist,
    });
  }

  /** Releases the index. */
  close() {
    this.retriever?.close();
  }
}

module.exports = { PersonaRuntime, DEFAULT_PATHS };
