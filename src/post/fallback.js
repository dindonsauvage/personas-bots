'use strict';
/**
 * G9 no-survivor fallback (live: 2 of 16 canary claims ended `silence:no-survivor`; G9 BASELINE: 8 silences in 255 DEV
 * cases, every one `no-survivor` — the last call's candidates all rejected for a formula, an echo, a repeat, a tic alone).
 * When the claim's last persona call leaves no survivor, the persona still says what the person says most often in a
 * short reply: one of the person's own short replies (≤ 2 words — « ah ouais », « jsp », « mdr »…, measured on their index
 * units, recency-weighted, by the ctxType they answered), tried in a weighted draw through the whole post pipeline as
 * the last call (the floor, the formula quotas and the A11.1 short-reply cap at the person's rate all hold: a form they
 * refuse is not sent). Pure functions, no I/O; the composer runs the pipeline.
 * G11 (G10 REPORT §4: 15 of the 17 silences of the TEST verification were noCommit claims — one persona 8 of its 10 —, and
 * the forced cut of the G10 noCommit last resort sent nothing in 30 calls): under a noCommit plan the last resort draws
 * only the person's habitual short reactions that commit nobody (`commitFree`: a laugh, an interjection, « jsp », « on
 * verra »… — never a yes, a no, an agreement, an availability), so that a real-life plan still gets the person's own
 * habitual reaction rather than a silence, and never a commitment (A10.4 f).
 * G12: when every drawn habitual form is refused (the A11.1 cap holds each at the person's rate), a second draw among the
 * person's other generic reactions written at least twice (`drawWiderShortForms`: commit-free forms only) rather than a
 * silence — for a persona whose knob `personaScales.<id>.widerShortForms` is on (G12 review).
 */

const { normalizeForCompare, countWords, isGifSlot, isEmoteOnly, emojiTokenRe, fold } = require('./text');
const { laughRe } = require('./idiolect');

/** Recency half-life of the short forms' weights (step 05's, as post/repetition.js realRates). */
const SHORT_HALF_LIFE_MS = 540 * 86_400_000;
/** Distinct short forms kept (the most used). */
const SHORT_FORMS_MAX = 150;
/** Pseudo-replies at the overall shares added to a ctxType's (shrinkage). */
const SHORT_CTX_PRIOR = 30;
/** A short form must have been written this many times to be a fallback (a habitual reaction). */
const SHORT_MIN_COUNT = 5;
/** Forms the fallback tries at most. */
const SHORT_TRIES = 6;
/** G11: under a filter (noCommit), a thin person's pool reaches down to the forms written this many times. */
const SHORT_FILTER_MIN_COUNT = 2;

/**
 * @typedef {object} ShortForms  the person's short replies
 * @property {number} total  their summed weight
 * @property {Record<string, number>} byCtx  summed weight per ctxType
 * @property {{ key: string, text: string, w: number, n: number, ctx: Record<string, number> }[]} forms  the most used first;
 *   `text` is the form's most frequent spelling, `n` its count
 */

/**
 * @param {Iterable<{ lines: readonly string[], ctxType?: string|null, ts?: number|null }>} replies  the person's replies
 * @returns {ShortForms|null}  null without any short reply
 */
function shortForms(replies) {
  const items = [...replies];
  const newest = items.reduce((m, r) => (Number.isFinite(r.ts) && /** @type {number} */ (r.ts) > m ? /** @type {number} */ (r.ts) : m), -Infinity);
  /** @type {Map<string, { w: number, n: number, ctx: Record<string, number>, spell: Map<string, number> }>} */
  const acc = new Map();
  /** @type {Record<string, number>} */
  const byCtx = {};
  let total = 0;
  for (const r of items) {
    const lines = (r.lines ?? []).map((l) => String(l ?? '').trim()).filter(Boolean);
    if (!lines.length || lines.some(isGifSlot) || isEmoteOnly(lines)) continue;
    const text = lines.join(' ');
    if (countWords(text) > 2 || lines.length > 1) continue;
    const key = normalizeForCompare(text);
    if (!key) continue;
    const w = Number.isFinite(r.ts) && Number.isFinite(newest) ? 0.5 ** (Math.max(0, newest - /** @type {number} */ (r.ts)) / SHORT_HALF_LIFE_MS) : 1;
    const a = acc.get(key) ?? { w: 0, n: 0, ctx: /** @type {Record<string, number>} */ ({}), spell: /** @type {Map<string, number>} */ (new Map()) };
    a.w += w;
    a.n++;
    if (r.ctxType) {
      a.ctx[r.ctxType] = (a.ctx[r.ctxType] ?? 0) + w;
      byCtx[r.ctxType] = (byCtx[r.ctxType] ?? 0) + w;
    }
    a.spell.set(text, (a.spell.get(text) ?? 0) + w);
    acc.set(key, a);
    total += w;
  }
  if (!(total > 0)) return null;
  const forms = [...acc].sort((x, y) => y[1].w - x[1].w || (x[0] < y[0] ? -1 : 1)).slice(0, SHORT_FORMS_MAX)
    .map(([key, a]) => ({ key, text: [...a.spell].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0][0], w: a.w, n: a.n, ctx: a.ctx }));
  return { total, byCtx, forms };
}

/**
 * G11: the words a short reaction may be made of and commit nobody to a real-life plan (folded, letters repeated three
 * times or more written once: « ahhh » → « ah », « ptnnn » → « ptn »): interjections, swearing, surprise, a vocative of
 * the band, a question word, « jsp ». Never a yes (« ouais », « ok », « grave », « vas-y », « chaud »…), a no (« nan »,
 * « jpeux pas »), an availability (« j'arrive », « dispo ») nor « tkt » (« t'inquiète », I'll be there): such a form is no
 * commit-free form. Laughs are matched apart (idiolect.js laughRe).
 */
const COMMIT_FREE_WORDS = new Set([
  'ah', 'oh', 'eh', 'euh', 'heu', 'hein', 'bah', 'ben', 'beh', 'bon', 'wesh', 'wsh', 'ptn', 'putain', 'puree', 'merde', 'bordel',
  'oula', 'oulala', 'olala', 'ouh', 'ouf', 'aie', 'hm', 'mh', 'pf', 'tiens', 'quoi', 'genre', 'serieux', 'srx', 'srs', 'wtf',
  'omg', 'jsp', 'jpp', 'oskour', 'frr', 'frero', 'frerot', 'frere', 'gros', 'mec', 'bro', 'pourquoi', 'pk', 'pq', 'comment', 'ca',
  'hmm', 'mmh', 'pff', 'pfff', 'roh', 'rho', 'ohlala', 'ohla', 'dingue', 'chelou', 'bizarre', 'nul', 'ouch', 'zut', 'mince',
]);
/**
 * G11: whole short reactions that commit nobody although a word of theirs alone would not pass (a « pas » that is no
 * refusal: « je sais pas » is the very answer that commits nobody), folded, punctuation and emojis out.
 */
const COMMIT_FREE_PHRASES = new Set([
  'je sais pas', 'jsais pas', 'chais pas', 'chai pas', 'sais pas', 'jsais', 'chais', 'chepa', 'on verra', 'a voir', 'ca depend',
  'ah bon', 'de quoi', 'comment ca', 'c est qui', 'c est quoi', 'c quoi', 'ah bah', 'ah ben',
]);

/** @param {string} w  a folded word @returns {string} its letters repeated three times or more written once */
const squeeze = (w) => w.replace(/(\p{L})\1{2,}/gu, '$1');

/**
 * G11 (A10.4 f): whether a short reaction commits nobody to a real-life plan — every word a laugh or one of
 * COMMIT_FREE_WORDS, or the whole of it one of COMMIT_FREE_PHRASES; emojis and punctuation are no words. A form with no
 * word at all (an emote alone, a 👍) is not commit-free: it is never a short form anyway (shortForms).
 * @param {string} text
 * @returns {boolean}
 */
function commitFree(text) {
  const plain = String(text ?? '').replace(emojiTokenRe(), ' ');
  const phrase = fold(plain).replace(/['’]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (!phrase) return false;
  if (COMMIT_FREE_PHRASES.has(phrase)) return true;
  const laugh = new RegExp(`^(?:${laughRe(false).source})$`, 'iu');
  return phrase.split(' ').every((w) => laugh.test(w) || COMMIT_FREE_WORDS.has(w) || COMMIT_FREE_WORDS.has(squeeze(w)));
}

/**
 * Up to `k` distinct short forms drawn without replacement at P(form | ctxType), each ctxType's shares shrunk toward
 * the overall ones (SHORT_CTX_PRIOR pseudo-replies).
 * G11: `filter` — only the forms it accepts are drawn (the noCommit last resort: commitFree); none left → [].
 * @param {ShortForms|null|undefined} table
 * @param {string|null|undefined} ctxType
 * @param {() => number} u  uniforms in [0, 1)
 * @param {number} [k]
 * @param {((text: string) => boolean)|null} [filter]
 * @returns {string[]}
 */
function drawShortForms(table, ctxType, u, k = SHORT_TRIES, filter = null) {
  if (!table?.forms.length) return [];
  // the person's habitual short replies (« ouais », « jsp », « mdr »): a form written a few times only is tied to its
  // moment (an invitation, a name), never a reaction to any message
  const forms = filter ? table.forms.filter((f) => filter(f.text)) : table.forms;
  const habitual = forms.filter((f) => f.n >= SHORT_MIN_COUNT);
  // G11: under a filter, the habitual forms; fewer than `k` of them (a person of thin data: G10 DEV replay with every claim
  // noCommit, 2 personas silent 5 and 6 times in 30 with 1 and 2 such forms) — the forms written at least
  // SHORT_FILTER_MIN_COUNT times (a form written once is tied to its moment)
  return drawFrom(table, ctxType, filter
    ? (habitual.length >= k ? habitual : forms.filter((f) => f.n >= SHORT_FILTER_MIN_COUNT))
    : habitual.length ? habitual : forms, u, k);
}

/**
 * G12 (G11 REPORT §5: one persona silent 4 times on the TEST verification after its last resort; on the 3 such silences of
 * the G11 DEV tournament, replayed, every one of its 4 habitual short forms was refused by the A11.1 short-reply cap — each
 * already sent within its last 40 outputs at the person's rate; the cap has no exemption, A11.1, and the opener rules no
 * longer judge these forms since G11): the composer's second draw, once every form of drawShortForms was refused (and,
 * for an addressed claim, no reaction could be sent) — up to `k` distinct forms the person wrote at least
 * SHORT_FILTER_MIN_COUNT times (never a form written once: tied to its moment), none of those already tried (`tried`),
 * drawn at P(form | ctxType) as drawShortForms; each still goes through the whole pipeline (the A11.1 cap holds per form).
 * G12 review (DEV replay: one of the 3 new replies was a vocative to a friend absent from the conversation; the pools of
 * forms written 2 to 4 times hold mentions of people, names, a server address, « j'arrive »): only the GENERIC reactions
 * (commitFree: a laugh, an interjection, surprise, a question word, « jsp »), whatever the claim — a form written a few
 * times that is not one is tied to its moment, the very reason drawShortForms keeps the habitual ones. Under noCommit it
 * is the same filter as drawShortForms'.
 * The composer draws it only for a persona whose knob `personaScales.<id>.widerShortForms` is on.
 * @param {ShortForms|null|undefined} table
 * @param {string|null|undefined} ctxType
 * @param {() => number} u  uniforms in [0, 1)
 * @param {ReadonlySet<string>} tried  the texts drawShortForms gave (tried already)
 * @param {number} [k]
 * @returns {string[]}
 */
function drawWiderShortForms(table, ctxType, u, tried, k = SHORT_TRIES) {
  if (!table?.forms.length) return [];
  const forms = table.forms.filter((f) => f.n >= SHORT_FILTER_MIN_COUNT && !tried.has(f.text) && commitFree(f.text));
  return drawFrom(table, ctxType, forms, u, k);
}

/**
 * Up to `k` distinct texts of `forms` drawn without replacement at P(form | ctxType), each ctxType's shares shrunk toward the
 * overall ones (SHORT_CTX_PRIOR pseudo-replies).
 * @param {ShortForms} table
 * @param {string|null|undefined} ctxType
 * @param {ShortForms['forms']} forms
 * @param {() => number} u
 * @param {number} k
 * @returns {string[]}
 */
function drawFrom(table, ctxType, forms, u, k) {
  const n = ctxType ? table.byCtx[ctxType] ?? 0 : 0;
  const pool = forms.map((f) => ({
    text: f.text,
    p: ((ctxType ? f.ctx[ctxType] ?? 0 : 0) + SHORT_CTX_PRIOR * (f.w / table.total)) / (n + SHORT_CTX_PRIOR),
  }));
  /** @type {string[]} */
  const out = [];
  while (out.length < k && pool.length) {
    const tot = pool.reduce((s, x) => s + x.p, 0);
    if (!(tot > 0)) break;
    let r = u() * tot;
    let i = 0;
    for (; i < pool.length - 1; i++) {
      r -= pool[i].p;
      if (r < 0) break;
    }
    out.push(pool[i].text);
    pool.splice(i, 1);
  }
  return out;
}

module.exports = {
  shortForms, drawShortForms, drawWiderShortForms, commitFree, SHORT_TRIES, SHORT_CTX_PRIOR, SHORT_FORMS_MAX, SHORT_MIN_COUNT, SHORT_FILTER_MIN_COUNT,
  COMMIT_FREE_WORDS, COMMIT_FREE_PHRASES,
};
