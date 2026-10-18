'use strict';
/**
 * G11 (G10 REPORT §3, one persona: a final period on 50 of 72 generated lines against 27 of 71 real, « ! » 2 against 25,
 * « … » 0 against 13 — the punctuation gap of the 11 at its widest): the final mark of each message drawn at the person's
 * TRAIN shares. Idiolect (step 4) only keeps or adds a period at P(period | a line ending on a word or a period), so a
 * person who ends with « ! » or « … » as often as with a period got periods on nearly every line, the model writing
 * neither. Pure functions, no I/O.
 *
 * Measure (PersonaRuntime, the person's real messages of the index units — the eval index holds the TRAIN split only):
 *   among the messages whose end a mark may follow (`markSlot`: words, not ending on a question mark, a laugh or a link),
 *   the shares of a final period, « ! » (any run), « … » (« … », « .. », « ... »), or none, and per mark its spellings as
 *   written with the space before it (« ! » or « ! », « ... » or « … »).
 * Apply (post pipeline, after every cut and split, before the session casing: `applyFinalMarks`): each such message gets
 *   its final mark drawn at those shares (one draw per message), the trailing emojis kept after it; a change the caller's
 *   `accept` refuses (step 5 again, untouched) is left out.
 */

const { isGifSlot, emojiTokenRe, drawWeighted } = require('./text');
const { LAUGH_SRC } = require('./idiolect');

/** G11: the messages the measure needs (fewer: no table, idiolect's rule alone). */
const FINAL_MARKS_MIN = 50;
/** G11: a spelling of a mark kept in the table from this share of the mark's uses… */
const MARK_FORM_MIN = 0.02;
/** …and this many uses (a spelling written once or twice is no habit: « !!!!!!!!!! »). */
const MARK_FORM_MIN_N = 3;

/** A trailing run of emojis (unicode, `:name:`, `<:name:id>`), with the spaces around it. */
const TRAIL_EMOJIS_RE = new RegExp(`(?:\\s*(?:${emojiTokenRe().source}))+\\s*$`, 'u');
/** The final mark of a message body and the spaces before it. */
const FINAL_MARK_RE = /(\s*)(…+|\.{2,}|!+|\.)$/u;
const LAUGH_WORD_RE = new RegExp(`^(?:${LAUGH_SRC})$`, 'iu');

/** @typedef {'period'|'excl'|'ellipsis'|'none'} MarkClass */

/**
 * @typedef {object} FinalMarks  G11: the person's final marks (realRates.finalMarks)
 * @property {number} n  messages measured
 * @property {Record<MarkClass, number>} shares
 * @property {Record<'period'|'excl'|'ellipsis', Record<string, number>>} forms  each mark's spellings (with the space
 *   before it) and their shares
 */

/**
 * G11: where a message's final mark sits — its `core` (the words, no final mark), the mark it ends on, and its trailing
 * emojis (`tail`, as written) — or null when no mark may end it: a GIF slot, a link, no word, a question (« ? »), a laugh or
 * a link as its last word, or another symbol last (« ) », « : », « , »…).
 * @param {string} line
 * @returns {{ core: string, mark: MarkClass, form: string, tail: string }|null}
 */
function markSlot(line) {
  const l = String(line ?? '');
  if (isGifSlot(l) || /^\s*(?:https?:\/\/|www\.)\S*\s*$/i.test(l)) return null;
  const tail = TRAIL_EMOJIS_RE.exec(l)?.[0] ?? '';
  const body = l.slice(0, l.length - tail.length).trimEnd();
  if (!/[\p{L}\p{N}]/u.test(body)) return null;
  if (/[?¿][!?.…]*$/u.test(body)) return null;
  const m = FINAL_MARK_RE.exec(body);
  const core = (m ? body.slice(0, m.index) : body).trimEnd();
  if (!/[\p{L}\p{N}]$/u.test(core)) return null;
  const last = core.split(/\s+/).pop() ?? '';
  if (LAUGH_WORD_RE.test(last) || /^(?:https?:\/\/|www\.)/i.test(last)) return null;
  if (!m) return { core, mark: 'none', form: '', tail };
  const mark = m[2].startsWith('!') ? 'excl' : m[2] === '.' ? 'period' : 'ellipsis';
  return { core, mark, form: `${m[1] ? ' ' : ''}${m[2]}`, tail };
}

/**
 * G11: the person's final marks over their real messages (see the header); null with fewer than FINAL_MARKS_MIN
 * messages a mark may end.
 * @param {readonly string[]} lines
 * @returns {FinalMarks|null}
 */
function finalMarkTable(lines) {
  /** @type {Record<MarkClass, number>} */
  const c = { period: 0, excl: 0, ellipsis: 0, none: 0 };
  /** @type {Record<'period'|'excl'|'ellipsis', Map<string, number>>} */
  const f = { period: new Map(), excl: new Map(), ellipsis: new Map() };
  let n = 0;
  for (const line of lines) {
    const s = markSlot(line);
    if (!s) continue;
    n++;
    c[s.mark]++;
    if (s.mark !== 'none') f[s.mark].set(s.form, (f[s.mark].get(s.form) ?? 0) + 1);
  }
  if (n < FINAL_MARKS_MIN) return null;
  const r4 = (/** @type {number} */ x) => Math.round(x * 10_000) / 10_000;
  /** @param {Map<string, number>} m */
  const formsOf = (m) => {
    const tot = [...m.values()].reduce((a, b) => a + b, 0);
    const kept = [...m].filter(([, k]) => tot > 0 && k >= MARK_FORM_MIN_N && k / tot >= MARK_FORM_MIN);
    const z = kept.reduce((a, [, k]) => a + k, 0);
    return Object.fromEntries(kept.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k, v]) => [k, r4(v / z)]));
  };
  return {
    n,
    shares: { period: r4(c.period / n), excl: r4(c.excl / n), ellipsis: r4(c.ellipsis / n), none: r4(c.none / n) },
    forms: { period: formsOf(f.period), excl: formsOf(f.excl), ellipsis: formsOf(f.ellipsis) },
  };
}

/** G11: the spelling of a mark when the person's table has none (they never wrote it): the plain one. */
const DEFAULT_FORM = Object.freeze({ period: '.', excl: '!', ellipsis: '...' });
/** @type {readonly MarkClass[]} */
const MARK_CLASSES = Object.freeze(['period', 'excl', 'ellipsis', 'none']);
/** G11: the persona's own last messages the draw is balanced over (markHistory). */
const MARK_WINDOW = 200;
/**
 * G11: the weight of the persona's own shortfall in the draw (the rest: the person's shares). G10 DEV replay, 26 lines of
 * the most punctuating persona drawn independently: « ! » 12 for 7.3 due — over a run, the counts of independent draws stray
 * by their binomial spread; with half the weight on the shortfall (as the laugh / emoji balances, post/forms.js), they stay
 * within about one of their due count.
 */
const MARK_BALANCE = 0.5;

/**
 * G11: the final marks of the persona's own last messages (markSlot classes over the last MARK_WINDOW messages a mark may
 * end), the balance of the next draws.
 * @param {readonly string[]|null|undefined} ownOutputs  oldest first
 * @returns {Record<MarkClass, number> & { n: number }}
 */
function markHistory(ownOutputs) {
  const h = { n: 0, period: 0, excl: 0, ellipsis: 0, none: 0 };
  /** @type {MarkClass[]} */
  const marks = [];
  for (const o of ownOutputs ?? []) {
    const s = markSlot(String(o ?? ''));
    if (s) marks.push(s.mark);
  }
  for (const m of marks.slice(-MARK_WINDOW)) {
    h.n++;
    h[m]++;
  }
  return h;
}

/**
 * G11: one final mark drawn at the person's shares, half of the weight moved to the classes the persona's history is short
 * of: the counts held near their due.
 * G11 review (Monte Carlo of 300 runs, a person at 0.1 % « ! » and 0.1 % periods: 0.27 « ! » per 40 lines for 0.04 due, 1.03
 * per 200 lines for 0.2 due — one sent run held a « ! » of a person who writes one in a thousand messages): the shortfall
 * counts in WHOLE marks only (floor(target × (n + 1) − count), as the laugh / emoji balances catch up « a whole one behind »);
 * a fractional shortfall pulled every rare mark to one use in any window, whatever its share.
 * @param {Record<MarkClass, number>} shares @param {Record<MarkClass, number> & { n: number }} hist @param {number} u
 * @returns {MarkClass|null}
 */
function drawMark(shares, hist, u) {
  /** @type {Record<string, number>} */
  const w = {};
  for (const c of MARK_CLASSES) {
    const t = Math.max(0, Number(shares[c]) || 0);
    w[c] = (1 - MARK_BALANCE) * t + MARK_BALANCE * Math.max(0, Math.floor(t * (hist.n + 1) - hist[c] + 1e-9));
  }
  return /** @type {MarkClass|null} */ (drawWeighted(w, u));
}

/**
 * G11: each message a mark may end (markSlot) gets its final mark drawn at the person's shares (`table`, balanced over the
 * persona's own last messages `ownOutputs`: drawMark), the trailing emojis after it; a change `accept` refuses (the lines as
 * they would be) is left out. Lines a mark may not end, and every line without a table, are left as they are.
 * @param {readonly string[]} lines
 * @param {FinalMarks|null|undefined} table
 * @param {import('../types').Rng} rng
 * @param {{ accept?: ((lines: string[]) => boolean)|null, ownOutputs?: readonly string[]|null }} [o]
 * @returns {{ lines: string[], changed: number }}
 */
function applyFinalMarks(lines, table, rng, o = {}) {
  let out = [...lines];
  if (!table || !(table.n > 0)) return { lines: out, changed: 0 };
  const hist = markHistory(o.ownOutputs ?? []);
  let changed = 0;
  out.forEach((line, i) => {
    const s = markSlot(line);
    if (!s) return;
    const mark = drawMark(table.shares, hist, rng.fork('mark', i).u());
    if (!mark) return;
    const form = mark === 'none' ? ''
      : drawWeighted(table.forms?.[mark] ?? {}, rng.fork('form', i).u()) ?? DEFAULT_FORM[mark];
    const next = `${s.core}${form}${s.tail}`;
    const cand = out.map((l, j) => (j === i ? next : l));
    if (next !== line && o.accept && !o.accept(cand)) {
      hist.n++;
      hist[s.mark]++;
      return;
    }
    hist.n++;
    hist[mark]++;
    if (next === line) return;
    out = cand;
    changed++;
  });
  return { lines: out, changed };
}

module.exports = {
  markSlot, finalMarkTable, applyFinalMarks, markHistory, drawMark, FINAL_MARKS_MIN, MARK_FORM_MIN, MARK_FORM_MIN_N, DEFAULT_FORM,
  MARK_WINDOW, MARK_BALANCE,
};
