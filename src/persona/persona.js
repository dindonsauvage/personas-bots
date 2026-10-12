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
const { realEchoShare } = require('../post/echo');
const { styleRates, planStats } = require('../post/forms');
const { gifRepeatRate } = require('../post/gifs');
const { openerTop3, firstWordOf, insertableTics } = require('../post/tics');
const { assistanteseHits, withNeDropped } = require('../post/score');
const { LEXICONS } = require('../core/lexicons');
const { fold, escapeRe } = require('../post/text');

/** @typedef {import('../post/repetition').RealRates} RealRates */
/** @typedef {import('../post/forms').StyleRates} StyleRates */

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

/** Word characters of a tic boundary: the mined lexicon's (non-unicode regex, compiled with flags "gi"). */
const TIC_WORD = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** Folded letter → the class of its accented spellings. @type {Readonly<Record<string, string>>} */
const ACCENTED = Object.freeze({ a: 'aàâä', e: 'eéèêë', i: 'iîï', o: 'oôö', u: 'uùûü', c: 'cç' });

/**
 * The tic regex of a bible formula's spellings, in the mined lexicon's format: word-bounded, accents optional, an
 * apostrophe optional (or a space), spaces flexible.
 * @param {readonly string[]} forms
 */
function bibleTicRegex(forms) {
  const alt = forms.map((f) => [...fold(f).trim()].map((ch) => {
    if (ACCENTED[ch]) return `[${ACCENTED[ch]}]`;
    if (ch === "'" || ch === '’') return "['\\u2019 ]?";
    if (/\s/.test(ch)) return '\\s+';
    return escapeRe(ch);
  }).join(''));
  return `(?<![${TIC_WORD}])(?:${alt.join('|')})(?![${TIC_WORD}])`;
}

/** Recency half-life of a bible formula's rate: step 05's (the person's stats), so "now" weighs most. */
const TIC_HALF_LIFE_MS = 540 * 86_400_000;

/**
 * The tics the post pipeline's quota applies (post/repetition.js): the mined lexicon's, plus the bible's formulas
 * (front matter `tics`, REPORT2 P1 item 7), each at its real rate per message measured on the person's index units
 * (each target line is a message; recency-weighted, half-life 540 days before the newest unit, as the stats); 0
 * without an index (then one per 40 outputs). A bible formula replaces a mined tic of the same id. The mined lexicon
 * as is when the bible has none.
 * @param {Lexicon|null} lexicon
 * @param {readonly import('./bible').BibleTic[]} tics
 * @param {Pick<Retriever, 'units'|'target'>|null} retriever
 * @param {string} personId
 * @returns {Lexicon|null}
 */
function quotaLexiconOf(lexicon, tics, retriever, personId) {
  if (!tics.length) return lexicon;
  const units = retriever?.units ?? [];
  const newest = units.reduce((m, u) => Math.max(m, Number(u.ts) || 0), 0);
  const weighted = units.map((u) => ({
    w: newest && u.ts ? 0.5 ** (Math.max(0, newest - u.ts) / TIC_HALF_LIFE_MS) : 1,
    lines: /** @type {Retriever} */ (retriever).target(u).filter((l) => l.trim()),
  }));
  const total = weighted.reduce((s, u) => s + u.w * u.lines.length, 0);
  // G7 review: a formula of step 15 (`mode` set: the strict quota of the whole history) is never replaced by a bible
  // formula of the same id (the 40-output rule, one always allowed): the bible one is left out instead
  const formulaIds = new Set((lexicon?.tics ?? []).filter((t) => t.mode).map((t) => fold(t.id)));
  const extra = tics.filter((t) => !formulaIds.has(fold(t.id))).map((t) => {
    const regex = bibleTicRegex(t.forms);
    const re = new RegExp(regex, 'i');
    const hits = weighted.reduce((s, u) => s + u.w * u.lines.filter((l) => re.test(l)).length, 0);
    return { id: t.id, regex, ratePerMsg: total > 0 ? hits / total : 0 };
  });
  const ids = new Set(extra.map((t) => fold(t.id)));
  return {
    // the rest of the lexicon as is (G7: the step-15 `dates` rates of the invented-date cap)
    ...(lexicon ?? {}),
    personId: lexicon?.personId ?? personId,
    terms: lexicon?.terms ?? [],
    tics: [...(lexicon?.tics ?? []).filter((t) => t.mode || !ids.has(fold(t.id))), ...extra],
  };
}

/**
 * The person's real rates on the index units: reply forms and short replies (A11.1), the echo share (REPORT2 P1 item
 * 8: content words taken from the turn answered, reply units only), and since G7 the recent reply style (post/forms.js
 * styleRates: laughs, emojis, several messages, words, casing), whose multi-message share and laugh positions also go
 * into the rates the post pipeline reads.
 * G8 B: also the GIF reuse rate and the openers' top-3 share, and the person's real messages (`lines`, the last 20,000
 * units in time order: where the tics the pipeline may add sit).
 * @param {Retriever} retriever
 * @returns {{ rates: RealRates, style: StyleRates|null, lines: string[] }}
 */
function measureRealRates(retriever) {
  const replies = retriever.units.map((u) => ({ lines: retriever.target(u), ctxType: u.ctxType, ts: u.ts || null, kind: u.kind, id: u.id }));
  const rates = realRates(replies);
  const lasts = retriever.lastTexts();
  const echo = realEchoShare(replies.filter((u) => u.kind === 'reply').map((u) => ({ lines: u.lines, last: lasts.get(u.id) })));
  const style = styleRates(replies);
  // G8: the share of the person's replies holding a phrase of the assistantese lexicon (the pipeline's quota); G8
  // review: with the « ne »-dropped forms the quota counts too (« hésite pas »: the person's own casual ones are part of
  // the real rate, else the quota held the persona below the person)
  const terms = withNeDropped(LEXICONS.assistantese.terms);
  const withLines = replies.filter((u) => u.lines.some((l) => l.trim()));
  const assistantese = withLines.length ? withLines.filter((u) => assistanteseHits([...u.lines], terms) > 0).length / withLines.length : null;
  // G8 B: in time order, the GIF reuse rate and the openers' top-3 share (post/gifs.js, post/tics.js)
  const ordered = [...replies].filter((u) => u.ts).sort((a, b) => /** @type {number} */ (a.ts) - /** @type {number} */ (b.ts));
  const gifRepeat = gifRepeatRate(ordered.map((u) => u.lines));
  const top3 = openerTop3(/** @type {string[]} */ (ordered.flatMap((u) => u.lines.map(firstWordOf)).filter((w) => w !== null)));
  /** @type {RealRates} */
  const out = {
    ...rates,
    ...(echo.n ? { echo: echo.share } : {}),
    ...(assistantese !== null ? { assistantese } : {}),
    ...(style ? { multi: style.multi, laughAt: style.laughAt, emojiAt: style.emojiAt } : {}),
    gifRepeat,
    openerTop3: top3,
  };
  return { rates: out, style, lines: ordered.slice(-20_000).flatMap((u) => u.lines) };
}

/**
 * `stats.replyForms`: the A11.1 forms (an emote alone, a GIF) and, with the style rates, the G7 laugh / emoji shares of
 * text replies, overall and per ctxType.
 * @param {RealRates} rates
 * @param {StyleRates|null} style
 */
function replyFormsOf(rates, style) {
  /** @type {Record<string, { n?: number, emoteOnly?: number, gif?: number, laugh?: number, emoji?: number }>} */
  const byCtx = {};
  for (const [k, c] of Object.entries(rates.byCtx)) byCtx[k] = { ...c };
  for (const [k, c] of Object.entries(style?.byCtx ?? {})) byCtx[k] = { ...(byCtx[k] ?? {}), laugh: c.laugh, emoji: c.emoji };
  return {
    emoteOnly: rates.emoteOnly,
    gif: rates.gif,
    ...(style ? { laugh: style.laugh, emoji: style.emoji } : {}),
    byCtx,
  };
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
    const measured = retriever ? measureRealRates(retriever) : null;
    /**
     * A11.1: the person's real reply rates (an emote alone, a GIF, each short reply), measured once on the index units
     * (their real replies; the eval index holds the train split only); null without an index. The emote-only and GIF
     * rates (overall and per ctxType) also go into `stats.replyForms` (and `stats.rates.emoteOnly`), where the planner
     * (live: the Director's samplePlan) draws `plan.emoteOnly` and `plan.gifOk`.
     * @type {RealRates|null}
     */
    this.realRates = measured?.rates ?? null;
    /**
     * G7: the person's recent reply style (post/forms.js styleRates, index units, half-life 90 days); null without an
     * index. It moves the plan's distributions (length.byCtx, partsByBucket) and the casing to the person as they write
     * now (planStats), and gives the planner its laugh / emoji draws (`replyForms`).
     * @type {StyleRates|null}
     */
    this.styleRates = measured?.style ?? null;
    // (`rates.emoteOnly` and `replyForms` are not in src/types.js PersonStats yet: requested diff). `replyForms`: the
    // emote-alone and GIF reply rates (A11.1) and the laugh / emoji shares of text replies (G7) overall and per
    // ctxType, where the planner draws `plan.emoteOnly`, `plan.gifOk`, `plan.laugh` and `plan.emoji`
    /** @type {PersonStats} */
    this.stats = this.realRates
      ? /** @type {PersonStats} */ ({
        ...planStats(o.stats, this.styleRates),
        rates: /** @type {PersonStats['rates']} */ ({ ...o.stats.rates, emoteOnly: this.realRates.emoteOnly }),
        replyForms: replyFormsOf(this.realRates, this.styleRates),
      })
      : o.stats;
    this.bible = o.bible;
    this.lexicon = o.lexicon ?? null;
    /**
     * The tic quota's lexicon (post pipeline): the mined tics plus the bible's formulas at their real rate (REPORT2 P1
     * item 7). The style card keeps `lexicon`: the bible's formulas are quota only, never advertised in the prompt.
     * @type {Lexicon|null}
     */
    this.quotaLexicon = quotaLexiconOf(this.lexicon, /** @type {import('./bible').BibleWithTics} */ (o.bible).tics ?? [], retriever, this.personId);
    // G8 B: the tics the post pipeline may add when the persona uses them below the person's rate (post/tics.js), and
    // where the person puts them (the index units); none without an index
    if (this.realRates && measured) this.realRates = { ...this.realRates, insertTics: insertableTics(this.quotaLexicon, measured.lines) };
    /**
     * G8 B: the session casing (post/forms.js applySessionCasing): step 15's P(lowercase | the session's last messages),
     * a session's first message at the plan's lowercase-start rate; null without step 15's table.
     * @type {import('../post/forms').CasingModel|null}
     */
    this.casingModel = this.lexicon?.casing?.seq
      ? { start: this.stats.casing.lowerStart, seq: this.lexicon.casing.seq }
      : null;
    this.charLm = o.charLm ?? null;
    this.serverLm = o.serverLm ?? null;
    this.retriever = o.retriever ?? null;
    this.gifs = o.gifs ?? null;
    this.globalStats = o.globalStats ?? null;
    this.denylist = o.denylist ?? null;
    this.scales = o.cfg.scales;
    /**
     * The persona config's own `safety.extraDeny` (§17.4). Under A10 the denylist only reports (never blocks) and the
     * bible's "À éviter" notes are no longer fed to it. One array, so the safety module compiles it once.
     * @type {readonly string[]}
     */
    this.extraDeny = Object.freeze([...new Set(o.cfg.safety?.extraDeny ?? [])]);
    /** §10.2 style card, computed once */
    this.styleCard = renderStyleCard(this.stats, this.lexicon);
    /**
     * G7 review: formula id → recent `tic-quota` rejections of this persona's candidates (decayed; in memory, per
     * process). The composer names the formulas the model keeps writing first in its "évite : …" hint (composer.js
     * formulaHint): the static lexicon order left 1 in 4 first-call formula rejects of the DEV replay unnamed.
     * @type {Map<string, number>}
     */
    this.formulaPressure = new Map();
    /**
     * G8: the persona's sent replies with content words and their summed echo share (post/echo.js EchoLedger; in
     * memory, per process — a restart starts the budget again, as strict as at the first deployment). The echo budget
     * keeps the persona's mean share within 1.3 × the person's (`realRates.echo`).
     * @type {import('../post/echo').EchoLedger}
     */
    this.echoLedger = { n: 0, sum: 0 };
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

module.exports = { PersonaRuntime, DEFAULT_PATHS, bibleTicRegex, quotaLexiconOf };
