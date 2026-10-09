'use strict';
/**
 * Step 2 (SPEC §14): clean what the model wrapped around the reply.
 * - strip a leading `[HH:MM]` and the persona's own label (`Camille :`, `Camille (toi) :`);
 * - strip wrapping quotes, markdown, stage directions (`*rit*`, `(rires)`), `(toi)` / `(le vrai)`;
 * - rewrite `X (bot)` → `X` unless written `@X (bot)` (the mention step resolves that one);
 * - cut at the first line written as another participant (their label, a transcript timestamp, the twin);
 * - drop echoes of the prompt scaffolding (gap markers, the cue, the header, the twin line), the transcript's media
 *   placeholders (`[image]`, `[lien youtube : « … »]`, `(réactions : …)`, ` (plus haut)`) and empty lines.
 * GIF slot lines pass through untouched.
 */

const { isGifSlot, escapeRe, fold, tidy } = require('./text');

/**
 * @typedef {object} CleanContext
 * @property {string} firstName  the persona's first name (its own label)
 * @property {string[]} [labels]  labels / first names of the other participants in the window
 * @property {Set<string>} [flags]  receives 'label', 'quotes', 'markdown', 'stage', 'scaffold', 'cut' (regeneration cues)
 */

const TIME_PREFIX = String.raw`\[\d{1,2}[:h]\d{2}\]\s*`;
const SUFFIX = String.raw`(?:\s*\((?:bot|toi|le vrai)\))?`;
const REPLY_ARROW = String.raw`(?:\s*↪[^:\n]*)?`;

/** Prompt scaffolding the model may echo. */
const SCAFFOLD_RES = [
  /^—/, // gap markers `— 25 min plus tard —` and the cue `— à toi (Camille). …`
  /^\[(?:maintenant|exemple r[ée]el)\b/i,
  // only the §10.3 twin lines: "le vrai Camille est un génie" is a real message
  /^le vrai .{1,40}? (?:est l[àa] et lit|est connect[ée] ailleurs|n['’]a rien [ée]crit depuis)\b/iu,
];
/** `Camille (toi)` → `Camille`: the persona's own labels are never "another participant". */
const LABEL_SUFFIX_RE = /\s*\((?:bot|toi|le vrai)\)\s*$/iu;
/** Transcript placeholders (§6.2, §6.3) the model may copy: they cannot be sent as text. */
const PLACEHOLDER_RE =
  /\[(?:image|vid[ée]o|vocal|fichier|sticker|sondage|tweet|lien)\b[^\]]*\]|\(r[ée]actions?\s*:[^)]*\)|\s\(plus haut\)/giu;
const STAGE_PAREN_RE =
  /\(\s*(?:rires?|soupirs?|soupire|sourires?|sourit|ironique|ironie|clin d['’][œo]e?il|hausse les [ée]paules|blague)\s*\)/giu;
const OPEN_QUOTES = '"“„«';
const CLOSE_QUOTES = '"”“»';

/**
 * @param {string[]} lines
 * @param {CleanContext} ctx
 * @returns {string[]}
 */
function clean(lines, ctx) {
  const flags = ctx.flags ?? new Set();
  const own = escapeRe(ctx.firstName);
  const ownPrefix = new RegExp(`^(?:${TIME_PREFIX})?${own}(?:\\s*\\((?:toi|bot)\\))?${REPLY_ARROW}\\s*:\\s*`, 'iu');
  const ownTwin = new RegExp(`^(?:${TIME_PREFIX})?${own}\\s*\\(le vrai\\)${REPLY_ARROW}\\s*:`, 'iu');
  const others = (ctx.labels ?? [])
    .filter((l) => l && fold(l.replace(LABEL_SUFFIX_RE, '')) !== fold(ctx.firstName))
    .map(escapeRe);
  const otherPrefix = others.length
    ? new RegExp(`^(?:${TIME_PREFIX})?(?:${others.join('|')})${SUFFIX}${REPLY_ARROW}\\s*:(?:\\s|$)`, 'iu')
    : null;
  const timestamped = new RegExp(`^${TIME_PREFIX}[^:\\n]{1,40}?:\\s`, 'u');
  const botLabelled = /^[\p{L}\p{N}_.'’ -]{1,30}\s\((?:bot|le vrai)\)\s*(?:↪[^:\n]*)?:\s/u;

  /** @type {string[]} */
  const out = [];
  for (const raw of lines) {
    let l = raw.trim();
    if (!l) continue;
    if (isGifSlot(l)) {
      out.push(l);
      continue;
    }
    if (SCAFFOLD_RES.some((re) => re.test(l))) {
      flags.add('scaffold');
      continue;
    }
    // Another participant's line: the model is writing the rest of the transcript → stop here.
    if (ownTwin.test(l) || otherPrefix?.test(l) || (!ownPrefix.test(l) && (timestamped.test(l) || botLabelled.test(l)))) {
      flags.add('cut');
      break;
    }
    const before = l;
    l = l.replace(ownPrefix, '').replace(new RegExp(`^${TIME_PREFIX}`), '');
    if (l !== before) flags.add('label');
    const unplaced = l.replace(PLACEHOLDER_RE, ' ');
    if (unplaced !== l) flags.add('scaffold');
    l = unplaced;

    l = stripMarkdown(l, flags);
    const staged = stripStageDirections(l);
    if (staged !== l) flags.add('stage');
    l = staged;
    const unquoted = unwrapQuotes(l);
    if (unquoted !== l) flags.add('quotes');
    l = unquoted
      .replace(/\s*\((?:toi|le vrai)\)/giu, '')
      .replace(/(?<![@\p{L}\p{N}_])([\p{L}\p{N}_][\p{L}\p{N}_'’.-]*)\s*\(bot\)/gu, '$1');
    l = tidy(l);
    if (l) out.push(l);
  }
  return unwrapAcross(out, flags);
}

/**
 * @param {string} l
 * @param {Set<string>} flags
 */
function stripMarkdown(l, flags) {
  const r = l
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s+/, '')
    .replace(/^(?:[-•*]|\d{1,2}[.)])\s+/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1');
  if (r !== l) flags.add('markdown');
  return r;
}

/**
 * `*rit*` alone, at the start or at the end is a stage direction (dropped); an inner `*mot*` is italics
 * (unwrapped); a lone `*mot` is a correction of a typo that does not exist (dropped).
 * @param {string} l
 */
function stripStageDirections(l) {
  if (/^\*[^*]+\*$/.test(l) || /^\*[^\s*]+$/.test(l)) return '';
  return l
    .replace(/^\*[^*]+\*\s*/, '')
    .replace(/\s*\*[^*]+\*$/, '')
    .replace(/\*([^*\s][^*]*?)\*/g, '$1')
    .replace(STAGE_PAREN_RE, ' ');
}

/** @param {string} l */
function unwrapQuotes(l) {
  if (l.length < 2 || !OPEN_QUOTES.includes(l[0]) || !CLOSE_QUOTES.includes(l[l.length - 1])) return l;
  const inner = l.slice(1, -1);
  if ([...inner].some((c) => OPEN_QUOTES.includes(c) || CLOSE_QUOTES.includes(c))) return l;
  return inner.trim();
}

/**
 * Quotes opened on the first line and closed on the last one.
 * @param {string[]} lines
 * @param {Set<string>} flags
 */
function unwrapAcross(lines, flags) {
  if (lines.length < 2) return lines;
  const first = lines[0];
  const last = lines[lines.length - 1];
  const hasQuote = (/** @type {string} */ s) => [...s].some((c) => OPEN_QUOTES.includes(c) || CLOSE_QUOTES.includes(c));
  if (!OPEN_QUOTES.includes(first[0]) || !CLOSE_QUOTES.includes(last[last.length - 1])) return lines;
  if (hasQuote(first.slice(1)) || hasQuote(last.slice(0, -1))) return lines;
  flags.add('quotes');
  const out = [first.slice(1).trim(), ...lines.slice(1, -1), last.slice(0, -1).trim()];
  return out.filter(Boolean);
}

module.exports = { clean };
