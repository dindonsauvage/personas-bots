'use strict';
/**
 * Step 1 (SPEC §14): the output grammar. One line = one Discord message, or exactly one of
 * `[rien]` · `[réaction :emoji:]` · `[gif: description courte]`.
 * - `[rien]` as the first line → a silence vote (anything after it is ignored);
 * - `[réaction X]` as the first line → react-only (accepted later by resolveReaction);
 * - `[gif: d]` anywhere → a GIF slot line, resolved on the winner (§11.4) or dropped.
 * Stray `[rien]` / `[réaction …]` tokens after real text are removed. When nothing but such a token and wrapping
 * (quotes, `**`, a label like `Camille :`) is left, the vote still counts: `strayRien` / `strayReaction` are set, and
 * the line is silence / react-only if clean() leaves no text either.
 */

/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').ReactClass} ReactClass */
/** @typedef {'speak'|'silence'|'react'|'empty'} GrammarKind */

const { gifSlot, emojiKey, emojiTokens } = require('./text');

const RIEN_RE = /^\[\s*rien\s*\.?\s*\]$/i;
const RIEN_TOKEN_RE = /\[\s*rien\s*\.?\s*\]/gi;
/** `[réaction X]`, `[réaction: X]`, `[réaction:😂]`, `[réaction😂]`; the separator never eats the colon of `:name:`. */
const REACT_RE = /^\[\s*r[ée]action(?:\s*:\s+|\s+|:?(?=[<\p{Extended_Pictographic}]))([^\]]+?)\s*\]$/iu;
const REACT_TOKEN_RE = /\[\s*r[ée]action\s*:?\s*[^\]]*\]/gi;
/** `[gif: d]` (output grammar) or `[gif : d]` (transcript placeholder the model may copy). */
const GIF_TOKEN_RE = /\[\s*gif\s*:\s*([^\]]+?)\s*\]/gi;

/**
 * @typedef {object} Grammar
 * @property {GrammarKind} kind
 * @property {string[]} lines  speak: text lines and canonical `[gif: d]` slot lines
 * @property {string} [reaction]  react: the requested emoji key (`:name:` or unicode)
 * @property {string[]} gifQueries
 * @property {boolean} [strayRien]  speak: a `[rien]` token was removed from the text
 * @property {string} [strayReaction]  speak: the key of the first `[réaction X]` token removed from the text
 */

/** @typedef {{ rien: boolean, reaction: string|null }} Stray */

/**
 * Normalizes what the model wrote inside `[réaction …]`: `:name:`, `<:name:id>`, a bare `name`, or unicode
 * (only the first emoji of `😂😂` / `😂 mdr`: a reaction is one emoji).
 * @param {string} s
 * @returns {string|null}
 */
function normalizeReactionKey(s) {
  const t = s.trim();
  if (!t) return null;
  if (/^<a?:[A-Za-z0-9_]{2,32}:\d+>$/.test(t)) return emojiKey(t);
  if (/^:[A-Za-z0-9_]{2,32}:$/.test(t)) return t;
  if (/^[A-Za-z0-9_]{2,32}$/.test(t)) return `:${t}:`;
  return emojiTokens(t)[0]?.key ?? emojiKey(t.split(/\s+/)[0]);
}

/**
 * @param {string} raw one LLM choice
 * @returns {Grammar}
 */
function parseGrammar(raw) {
  const rawLines = String(raw ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  /** @type {string[]} */
  const gifQueries = [];
  const first = rawLines[0];
  if (first === undefined) return { kind: 'empty', lines: [], gifQueries };
  if (RIEN_RE.test(first)) return { kind: 'silence', lines: [], gifQueries };
  const react = REACT_RE.exec(first);
  if (react) {
    const reaction = normalizeReactionKey(react[1]);
    return reaction ? { kind: 'react', lines: [], reaction, gifQueries } : { kind: 'empty', lines: [], gifQueries };
  }

  /** @type {string[]} */
  const lines = [];
  /** @type {Stray} */
  const stray = { rien: false, reaction: null };
  for (const line of rawLines) {
    // A GIF is its own message: text around an inline `[gif: d]` becomes separate lines.
    let last = 0;
    for (const m of line.matchAll(GIF_TOKEN_RE)) {
      pushText(lines, line.slice(last, m.index), stray);
      const q = m[1].replace(/\s+/g, ' ').trim();
      if (q) {
        gifQueries.push(q);
        lines.push(gifSlot(q));
      }
      last = (m.index ?? 0) + m[0].length;
    }
    pushText(lines, line.slice(last), stray);
  }
  if (lines.length) {
    return {
      kind: 'speak', lines, gifQueries,
      ...(stray.rien ? { strayRien: true } : {}),
      ...(stray.reaction ? { strayReaction: stray.reaction } : {}),
    };
  }
  // e.g. `"[rien]"`, `**[rien]**`: only wrapping was left around the token
  if (stray.rien) return { kind: 'silence', lines: [], gifQueries };
  if (stray.reaction) return { kind: 'react', lines: [], reaction: stray.reaction, gifQueries };
  return { kind: 'empty', lines: [], gifQueries };
}

/**
 * Removes the `[rien]` / `[réaction …]` tokens (noted in `stray`); a line left with punctuation only once a token
 * is gone (`""`, `****`, `()`) is dropped — but a plain `?` or `...` without a token is a real message.
 * @param {string[]} out
 * @param {string} text
 * @param {Stray} stray
 */
function pushText(out, text, stray) {
  let t = text.replace(RIEN_TOKEN_RE, () => {
    stray.rien = true;
    return ' ';
  });
  t = t.replace(REACT_TOKEN_RE, (tok) => {
    const m = REACT_RE.exec(tok);
    stray.reaction ??= m ? normalizeReactionKey(m[1]) : null;
    return ' ';
  });
  const removed = t !== text;
  t = t.replace(/[ \t]{2,}/g, ' ').trim();
  if (!t || (removed && !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(t))) return;
  out.push(t);
}

/**
 * Reaction acceptance (§14 step 1): X is kept if the persona uses it (message emoji repertoire or any reaction
 * class) with p > 0.02; otherwise the top emoji of the scene's reaction class; otherwise null (no reaction).
 * @param {string} key
 * @param {PersonStats} stats
 * @param {ReactClass} reactClass
 * @param {(key: string) => boolean} [available]  e.g. a custom emoji must exist in the guild
 * @returns {string|null}
 */
function resolveReaction(key, stats, reactClass, available = () => true) {
  const k = emojiKey(key);
  /** @type {Map<string, number>} */
  const p = new Map();
  const note = (/** @type {{key: string, p: number}[]} */ list) => {
    for (const e of list) p.set(emojiKey(e.key), Math.max(p.get(emojiKey(e.key)) ?? 0, e.p));
  };
  note(stats.emoji.repertoire);
  for (const cls of Object.values(stats.reactions.byClass)) note(cls.emojis);
  if ((p.get(k) ?? 0) > 0.02 && available(k)) return k;
  const top = [...(stats.reactions.byClass[reactClass]?.emojis ?? [])]
    .sort((a, b) => b.p - a.p)
    .map((e) => emojiKey(e.key))
    .find((e) => available(e));
  return top ?? null;
}

module.exports = { parseGrammar, resolveReaction, normalizeReactionKey };
