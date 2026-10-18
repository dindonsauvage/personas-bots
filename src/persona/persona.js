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
const { styleRates, replyMultiTarget, planStats, continuationLimit, joinSepOf } = require('../post/forms');
const { gifRepeatRate } = require('../post/gifs');
const { motifRate } = require('../post/motifs');
const { bibleWords, bibleWordShare } = require('../post/lore');
const { shortForms } = require('../post/fallback');
const { finalMarkTable } = require('../post/endmarks');
const { emoteAloneForms } = require('../post/emotealone');
const { questionRates, measureVariants } = require('../post/idiolect');
const { openerTop3, firstWordOf, insertableTics, firstWordShares, questionOpeners } = require('../post/tics');
const { assistanteseHits, withNeDropped } = require('../post/score');
const { LEXICONS } = require('../core/lexicons');
const { fold, escapeRe, ticText, ticTargetsEmote, maskEmotes, emojiTokenRe } = require('../post/text');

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
 * G9 (G9 diag P2 §2: a mined tic « aaah » took 75 % of its TRAIN hits from the person's emote `:OUAAAAH:`, so its rate
 * ran ×4 its spoken use, and the pipeline cut the emote as the tic): until step 06 mines the lexicon again (its rate now
 * masks the emotes, persona/lexicon.js ticRate), each mined tic (no `mode`) not written for an emote has its rate
 * scaled by its masked / raw hits on the person's index units (a tic no emote holds is left as is). No index: as is.
 * @param {Lexicon|null} lexicon
 * @param {Pick<Retriever, 'units'|'target'>|null} retriever
 * @returns {Lexicon|null}
 */
function emoteFreeTicRates(lexicon, retriever) {
  const units = retriever?.units ?? [];
  if (!lexicon?.tics?.length || !units.length) return lexicon;
  const lines = units.slice(-20_000).flatMap((u) => /** @type {Retriever} */ (retriever).target(u)).filter((l) => /:/.test(l));
  if (!lines.length) return lexicon;
  let changed = false;
  const tics = lexicon.tics.map((t) => {
    if (t.mode || ticTargetsEmote(t.regex)) return t;
    let re;
    try {
      re = new RegExp(t.regex, 'i');
    } catch {
      return t;
    }
    const raw = lines.filter((l) => re.test(l)).length;
    if (!raw) return t;
    const masked = lines.filter((l) => re.test(maskEmotes(l))).length;
    if (masked >= raw) return t;
    // the lines without a ":" hold no emote: their hits are the same raw and masked
    const plain = units.slice(-20_000).flatMap((u) => /** @type {Retriever} */ (retriever).target(u)).filter((l) => !/:/.test(l) && re.test(l)).length;
    const scale = (plain + masked) / (plain + raw);
    changed = true;
    return { ...t, ratePerMsg: Math.round(t.ratePerMsg * scale * 1e6) / 1e6 };
  });
  return changed ? { ...lexicon, tics } : lexicon;
}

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
  lexicon = emoteFreeTicRates(lexicon, retriever);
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
    // G9: custom emotes masked, as the post pipeline tests the tic (text.js ticText)
    const hits = weighted.reduce((s, u) => s + u.w * u.lines.filter((l) => re.test(ticText(regex, l))).length, 0);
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
 * G9 B: also `recentLines`, the messages of the last VARIANT_RECENT_DAYS days of units (ownVariants).
 * G12: `o.multiFromReplies` (the persona's knob, config personaScales.<id>.multiFromReplies) — the style's multi-message
 * share and P(messages | bucket) come from the REPLY units only (replyMultiStyle), at the persona's length (`o.lengthShift`).
 * @param {{ multiFromReplies?: boolean, lengthShift?: 0|-1 }} [o]
 * @returns {{ rates: RealRates, style: StyleRates|null, lines: string[], recentLines: string[], short: import('../post/fallback').ShortForms|null }}
 */
function measureRealRates(retriever, o = {}) {
  const replies = retriever.units.map((u) => ({ lines: retriever.target(u), ctxType: u.ctxType, ts: u.ts || null, kind: u.kind, id: u.id }));
  const rates = realRates(replies);
  const lasts = retriever.lastTexts();
  const echo = realEchoShare(replies.filter((u) => u.kind === 'reply').map((u) => ({ lines: u.lines, last: lasts.get(u.id) })));
  const allStyle = styleRates(replies);
  const style = o.multiFromReplies && allStyle
    ? replyMultiStyle(allStyle, styleRates(replies.filter((u) => u.kind === 'reply')), o.lengthShift ?? 0)
    : allStyle;
  // G8: the share of the person's replies holding a phrase of the assistantese lexicon (the pipeline's quota); G8
  // review: with the « ne »-dropped forms the quota counts too (« hésite pas »: the person's own casual ones are part of
  // the real rate, else the quota held the persona below the person)
  const terms = withNeDropped(LEXICONS.assistantese.terms);
  const withLines = replies.filter((u) => u.lines.some((l) => l.trim()));
  const assistantese = withLines.length ? withLines.filter((u) => assistanteseHits([...u.lines], terms) > 0).length / withLines.length : null;
  // G8 B: in time order, the GIF reuse rate and the openers' top-3 share (post/gifs.js, post/tics.js)
  const ordered = [...replies].filter((u) => u.ts).sort((a, b) => /** @type {number} */ (a.ts) - /** @type {number} */ (b.ts));
  const gifRepeat = gifRepeatRate(ordered.map((u) => u.lines));
  const lastLines = ordered.slice(-20_000).flatMap((u) => u.lines);
  const top3 = openerTop3(/** @type {string[]} */ (ordered.flatMap((u) => u.lines.map(firstWordOf)).filter((w) => w !== null)));
  /** @type {RealRates} */
  const out = {
    ...rates,
    ...(echo.n ? { echo: echo.share } : {}),
    ...(assistantese !== null ? { assistantese } : {}),
    // G9: the recent emoji repertoire (post/forms.js styleRates), where the post pipeline draws a reply's emoji
    ...(style ? { multi: style.multi, laughAt: style.laughAt, emojiAt: style.emojiAt, emojis: style.emojis ?? [] } : {}),
    gifRepeat,
    openerTop3: top3,
    // G9: the person's share of motif replies (post/motifs.js), the motif quota's rate
    motif: motifRate(ordered.map((u) => u.lines)),
    // G9: the person's first-word shares (post/tics.js openerWordQuota)
    firstWords: firstWordShares(lastLines),
    // G9: the words a continuation message of the person may have (post/forms.js continuationLimit)
    contMax: continuationLimit(replies),
    // G9: P(« ? » | a message opening on an interrogative word) (post/idiolect.js questionRates) and the share of messages
    // with a comma (the style card)
    qGivenInterrog: questionRates(lastLines),
    comma: commaRate(lastLines),
    // G9 B: how the person's messages end (the style card's end-of-message line for a person who punctuates)
    endMarks: endMarkShares(lastLines),
    // G11: the final mark of a message (period, « ! », « … », none) at the person's shares (post/endmarks.js)
    finalMarks: finalMarkTable(lastLines),
    // G11: the person's emote-alone replies, the emote a reply in words becomes under an emote-alone plan (post/emotealone.js)
    emoteAlone: emoteAloneForms(ordered),
  };
  // G9 B: the messages of the person's last VARIANT_RECENT_DAYS days of units (ownVariants: the variants as written now)
  const newest = ordered.length ? /** @type {number} */ (ordered[ordered.length - 1].ts) : 0;
  const recentLines = ordered.filter((u) => /** @type {number} */ (u.ts) >= newest - VARIANT_RECENT_DAYS * 86_400_000).flatMap((u) => u.lines);
  return { rates: out, style, lines: lastLines, recentLines, short: shortForms(replies) };
}

/**
 * G12 (the persona's knob `multiFromReplies`, G11 REPORT §4): the style rates with the multi-message share and P(messages |
 * bucket) of the person's REPLY units (the eval's reply slots: openers left out), the share taken at the persona's plan
 * length (post/forms.js replyMultiTarget: the replies' buckets, shifted down under the length knob). Everything else
 * (laughs, emojis, words, casing…) stays the measure over every unit. No reply unit: the rates as they are.
 * @param {StyleRates} all  styleRates over every unit
 * @param {StyleRates|null} rep  styleRates over the reply units
 * @param {0|-1} lengthShift
 * @returns {StyleRates}
 */
function replyMultiStyle(all, rep, lengthShift) {
  if (!rep || !(rep.w > 0)) return all;
  return { ...all, multi: replyMultiTarget(rep, lengthShift), partsByBucket: rep.partsByBucket };
}

/** G9 B: a family the person wrote at least this many times (step 06's raw counts) loses the forms they never wrote. */
const VARIANT_OWN_MIN = 5;
/** G9 B: the window (days before the newest unit) of the variants as the person writes them now… */
const VARIANT_RECENT_DAYS = 365;
/** …the uses of a family it needs… */
const VARIANT_RECENT_MIN = 20;
/** …and the total variation from the step-05 distribution above which the recent one is taken. */
const VARIANT_DRIFT = 0.15;
/** G9 B: uses a family needs on the index lines to be measured there (a family step 05 lacks, a form added since). */
const VARIANT_MEASURE_MIN = 10;
/** G9 B: a form added to core/lexicons/variants.json since the data was built takes the measured family from this share. */
const VARIANT_NEW_FORM_MIN = 0.05;

/** @param {string} f a variant spelling, compared lowercase with plain apostrophes */
const variantKey = (f) => String(f).toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ').trim();

/**
 * Total variation between two distributions over spellings.
 * @param {Record<string, number>} a @param {Record<string, number>} b
 */
function totalVariation(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let s = 0;
  for (const k of keys) s += Math.abs((a[k] ?? 0) - (b[k] ?? 0));
  return s / 2;
}

/**
 * G9 B (G9 diags P4 §6, P5 §5, P6 §5, P7 §3): the variant families as the person writes them. Step 05
 * shrinks each family toward the server with 50 pseudo-uses, so a person who uses an expression a handful of times gets
 * the server's spellings (one persona: « svp » 0.89 for 0 of 6 real uses, « y'avait » 0.68 for 0 of 8), and a 540-day
 * half-life keeps old habits (another: apostrophes dropped at 0.30, at 0.01 to 0.07 in the last train year). In order:
 * 1. a family the person wrote ≥ VARIANT_OWN_MIN times (step 06's raw shares, `lexicon.variants` / `variantN`) loses the
 *    spellings they never wrote (renormalized);
 * 2. a family step 05 lacks (added to core/lexicons/variants.json since), or holding a spelling added since that the
 *    person uses (≥ VARIANT_NEW_FORM_MIN), is measured on the index lines (≥ VARIANT_MEASURE_MIN uses);
 * 3. a family the person wrote ≥ VARIANT_RECENT_MIN times in the last VARIANT_RECENT_DAYS days of units, whose recent
 *    distribution is ≥ VARIANT_DRIFT away (total variation), takes the recent one.
 * The families measured at load (2, 3) are returned in `measured` (the style card trusts them as the person's own).
 * @param {Record<string, Record<string, number>>|undefined} stats  step 05's variants
 * @param {{ variants?: Record<string, Record<string, number>>, variantN?: Record<string, number> }|null} raw  step 06's
 * @param {readonly string[]} lines  the person's real messages (index units, the last 20,000)
 * @param {readonly string[]} recentLines  those of the last VARIANT_RECENT_DAYS days
 * @returns {{ variants: Record<string, Record<string, number>>, measured: Set<string> }}
 */
function ownVariants(stats, raw, lines, recentLines) {
  /** @type {Record<string, Record<string, number>>} */
  const out = { ...(stats ?? {}) };
  /** @type {Set<string>} */
  const measured = new Set();
  const families = LEXICONS.variants.variants;
  const round4 = (/** @type {number} */ x) => Math.round(x * 10_000) / 10_000;
  // 1. spellings the person never wrote
  for (const [canon, dist] of Object.entries(out)) {
    const r = raw?.variants?.[canon];
    if (!r || (raw?.variantN?.[canon] ?? 0) < VARIANT_OWN_MIN) continue;
    const written = new Set(Object.entries(r).filter(([, p]) => p > 0).map(([f]) => variantKey(f)));
    const kept = Object.entries(dist).filter(([f]) => written.has(variantKey(f)));
    const z = kept.reduce((s, [, p]) => s + p, 0);
    if (!kept.length || kept.length === Object.keys(dist).length || !(z > 0)) continue;
    out[canon] = Object.fromEntries(kept.map(([f, p]) => [f, round4(p / z)]));
  }
  // 2. families and spellings added since the data was built
  const all = lines.length ? measureVariants(lines, families, { minN: VARIANT_MEASURE_MIN }) : {};
  for (const [canon, dist] of Object.entries(all)) {
    const known = new Set([...Object.keys(stats?.[canon] ?? {}), ...Object.keys(raw?.variants?.[canon] ?? {})].map(variantKey));
    const fresh = !(canon in out) || Object.entries(dist).some(([f, p]) => p >= VARIANT_NEW_FORM_MIN && !known.has(variantKey(f)));
    if (!fresh) continue;
    out[canon] = dist;
    measured.add(canon);
  }
  // 3. the variants as the person writes them now
  const recent = recentLines.length ? measureVariants(recentLines, families, { minN: VARIANT_RECENT_MIN }) : {};
  for (const [canon, dist] of Object.entries(recent)) {
    if (out[canon] && totalVariation(out[canon], dist) < VARIANT_DRIFT) continue;
    out[canon] = dist;
    measured.add(canon);
  }
  return { variants: out, measured };
}

/**
 * G9 B (G9 diag P4 §1: one person ends 25 % of their messages with « ! » and 14 % hold « … », the bot none — the
 * style card said « Point final : presque toujours »): the shares of the person's messages (with words) ending with « . »,
 * « ! », « ? », « … » (or "..."), or nothing, trailing emojis left out; null with fewer than 50 messages.
 * @param {readonly string[]} lines
 * @returns {{ period: number, excl: number, question: number, ellipsis: number, none: number }|null}
 */
function endMarkShares(lines) {
  const texts = lines.map((l) => String(l ?? '').replace(emojiTokenRe(), ' ').trim()).filter((l) => /[\p{L}\p{N}]/u.test(l));
  if (texts.length < 50) return null;
  const c = { period: 0, excl: 0, question: 0, ellipsis: 0, none: 0 };
  for (const t of texts) {
    if (/!\s*$/.test(t)) c.excl++;
    else if (/\?\s*$/.test(t)) c.question++;
    else if (/(?:…|\.\.)\s*$/.test(t)) c.ellipsis++;
    else if (/\.\s*$/.test(t)) c.period++;
    else c.none++;
  }
  const r = (/** @type {number} */ k) => Math.round((k / texts.length) * 10_000) / 10_000;
  return { period: r(c.period), excl: r(c.excl), question: r(c.question), ellipsis: r(c.ellipsis), none: r(c.none) };
}

/**
 * G9: the share of the person's messages (with words) that hold a comma before a space.
 * @param {readonly string[]} lines
 * @returns {number|null}  null with fewer than 50 messages
 */
function commaRate(lines) {
  const texts = lines.filter((l) => /[\p{L}\p{N}]/u.test(String(l ?? '')));
  if (texts.length < 50) return null;
  return Math.round((texts.filter((l) => /,\s/.test(l)).length / texts.length) * 10_000) / 10_000;
}

/**
 * `stats.replyForms`: the A11.1 forms (an emote alone, a GIF) and, with the style rates, the G7 laugh / emoji shares of
 * text replies, overall and per ctxType.
 * @param {RealRates} rates
 * @param {StyleRates|null} style
 */
function replyFormsOf(rates, style) {
  /** @type {Record<string, { n?: number, emoteOnly?: number, gif?: number, laugh?: number, emoji?: number, question?: number }>} */
  const byCtx = {};
  for (const [k, c] of Object.entries(rates.byCtx)) byCtx[k] = { ...c };
  for (const [k, c] of Object.entries(style?.byCtx ?? {})) {
    byCtx[k] = { ...(byCtx[k] ?? {}), laugh: c.laugh, emoji: c.emoji, ...(typeof c.question === 'number' ? { question: c.question } : {}) };
  }
  return {
    emoteOnly: rates.emoteOnly,
    gif: rates.gif,
    ...(style ? { laugh: style.laugh, emoji: style.emoji, ...(typeof style.question === 'number' ? { question: style.question } : {}) } : {}),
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
   * @param {((word: string) => boolean)|null} [o.isName]  G9: a word that is a person's name (People.matchNames), left out
   *   of the bible keywords (post/lore.js)
   */
  constructor(o) {
    this.cfg = o.cfg;
    this.id = o.cfg.id;
    this.personId = /** @type {string} */ (o.cfg.personId);
    this.firstName = o.firstName;
    this.pronoun = o.pronoun;
    const retriever = o.retriever ?? null;
    // G12: the persona's knob personaScales.<id>.multiFromReplies (measureRealRates), at its length knob
    const scales = /** @type {{ multiFromReplies?: boolean, lengthShift?: number }} */ (o.cfg.scales ?? {});
    const measured = retriever
      ? measureRealRates(retriever, scales.multiFromReplies === true ? { multiFromReplies: true, lengthShift: scales.lengthShift === -1 ? -1 : 0 } : {})
      : null;
    // G9 B: the variant families as the person writes them (ownVariants)
    const owned = measured ? ownVariants(o.stats.variants, o.lexicon ?? null, measured.lines, measured.recentLines) : null;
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
        // G9 (G9 diag P1 §7: « faut » opened 5.1 % of one bot's replies, 0.01 % of its person's — who keeps the « il »
        // 92 % of the time): the variant families of core/lexicons/variants.json that step 05's stats do not have yet
        // (added after the stats ran), measured on the person's index units. G9 B: and step 05's families as the person
        // writes them (ownVariants: no spelling they never wrote, the spellings added since, the recent ones)
        variants: owned?.variants ?? o.stats.variants,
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
    // G9 repair 1: the opener formulas the person mostly opens a question with (post/tics.js questionOpeners): the first
    // call's hint names those at quota when the plan draws a question
    if (this.realRates && measured) this.realRates = { ...this.realRates, questionOpeners: questionOpeners(this.quotaLexicon, measured.lines) };
    // G10: the person's TRAIN openers (step 05 stats.openers: post/tics.js openerQuota) and how they join two sentences in
    // one message (stats.joins: post/forms.js joinLongContinuations); absent from older stats → the G9 rules
    if (this.realRates) {
      this.realRates = {
        ...this.realRates,
        openers: o.stats.openers ?? null,
        joinSep: joinSepOf(o.stats.joins ?? null),
      };
    }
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
    /**
     * G9: the words of the bible the person seldom writes, with their rate on the index units (post/lore.js bibleWords):
     * the post pipeline's bible-word quota; null without an index.
     * @type {Map<string, number>|null}
     */
    this.bibleWords = measured ? bibleWords(o.bible, measured.lines, { isName: o.isName ?? undefined }) : null;
    // G9 repair 2: the person's share of messages holding any of those words (post/lore.js loreQuota: the set at that share)
    if (this.realRates && measured && this.bibleWords) this.realRates = { ...this.realRates, bibleShare: bibleWordShare(this.bibleWords, measured.lines) };
    /**
     * G9: the person's short replies by ctxType (post/fallback.js), the composer's last resort when no candidate survives;
     * null without an index.
     * @type {import('../post/fallback').ShortForms|null}
     */
    this.shortForms = measured?.short ?? null;
    /** §10.2 style card, computed once */
    // G9 B: the end-of-message marks of a person who punctuates, and the person's own uses of each variant family (step
    // 06's counts; a family measured at load counts as theirs): the card names no variant the server's prior made up
    const variantN = this.lexicon?.variantN
      ? { ...this.lexicon.variantN, ...Object.fromEntries([...(owned?.measured ?? [])].map((c) => [c, Number.MAX_SAFE_INTEGER])) }
      : null;
    this.styleCard = renderStyleCard(this.stats, this.lexicon, { comma: this.realRates?.comma ?? null, endMarks: this.realRates?.endMarks ?? null, variantN });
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
      isName: (w) => people.matchNames(w).length > 0,
    });
  }

  /** Releases the index. */
  close() {
    this.retriever?.close();
  }
}

module.exports = { PersonaRuntime, DEFAULT_PATHS, bibleTicRegex, quotaLexiconOf, emoteFreeTicRates, ownVariants, endMarkShares, replyMultiStyle };
