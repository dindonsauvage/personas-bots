'use strict';
/**
 * G9 no-survivor fallback (live: 2 of 16 canary claims ended `silence:no-survivor`; G9 BASELINE: 8 silences in 255 DEV
 * cases, every one `no-survivor` — the last call's candidates all rejected for a formula, an echo, a repeat, a tic alone).
 * When the claim's last persona call leaves no survivor, the persona still says what the person says most often in a
 * short reply: one of the person's own short replies (≤ 2 words — « ah ouais », « jsp », « mdr »…, measured on their index
 * units, recency-weighted, by the ctxType they answered), tried in a weighted draw through the whole post pipeline as
 * the last call (the floor, the formula quotas and the A11.1 short-reply cap at the person's rate all hold: a form they
 * refuse is not sent). Pure functions, no I/O; the composer runs the pipeline.
 */

const { normalizeForCompare, countWords, isGifSlot, isEmoteOnly } = require('./text');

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
 * Up to `k` distinct short forms drawn without replacement at P(form | ctxType), each ctxType's shares shrunk toward
 * the overall ones (SHORT_CTX_PRIOR pseudo-replies).
 * @param {ShortForms|null|undefined} table
 * @param {string|null|undefined} ctxType
 * @param {() => number} u  uniforms in [0, 1)
 * @param {number} [k]
 * @returns {string[]}
 */
function drawShortForms(table, ctxType, u, k = SHORT_TRIES) {
  if (!table?.forms.length) return [];
  const n = ctxType ? table.byCtx[ctxType] ?? 0 : 0;
  // the person's habitual short replies (« ouais », « jsp », « mdr »): a form written a few times only is tied to its
  // moment (an invitation, a name), never a reaction to any message
  const habitual = table.forms.filter((f) => f.n >= SHORT_MIN_COUNT);
  const pool = (habitual.length ? habitual : table.forms).map((f) => ({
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

module.exports = { shortForms, drawShortForms, SHORT_TRIES, SHORT_CTX_PRIOR, SHORT_FORMS_MAX, SHORT_MIN_COUNT };
