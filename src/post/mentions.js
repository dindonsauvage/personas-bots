'use strict';
/**
 * Step 11 (SPEC §14, §17.6): mentions on the winner. Port of b4d1674 `BotRegistry.sanitizeMentions`
 * (longest name first, `(?<!<)`, unknown `@x` → `x`) with the double-space bug fixed (the old replacement was
 * `<@id> ` + the following space), plus the v2 rules. `@Name` becomes `<@id>` only if all hold:
 * - the person's mention rate (× scales.mentions) is > 1 %;
 * - the target is the anchor author or spoke in the last 20 turns;
 * - it is the first mention of the reply (≤ 1 ping; a later mention never pings, even when the first one could not);
 * - it is not the twin's human account (unless the twin addressed the bot) nor the persona itself.
 * Otherwise the plain name is written (lowercased when the person writes in lowercase). `@everyone`, `@here`, role
 * mentions and raw `<@id>` written by the model are stripped.
 */

/**
 * @typedef {object} MentionTarget
 * @property {string} userId
 * @property {'human'|'persona'} kind
 * @property {string} [name]  plain-text name (default: the written name without "(bot)")
 */

/**
 * @typedef {object} MentionContext
 * @property {(name: string) => MentionTarget|null} resolve  "X (bot)" names X's persona bot, "X" the human X
 *   (People.resolveOutputMention adapted by the composer)
 * @property {number} mentionRate  stats.mentionRate × scales.mentions
 * @property {string|null} [anchorAuthorId]
 * @property {readonly string[]} [recentAuthorIds]  authors of the last 20 turns
 * @property {readonly string[]} [twinUserIds]  the twin's human account(s)
 * @property {boolean} [twinAddressedBot]
 * @property {readonly string[]} [selfUserIds]  the persona's own bot account
 * @property {boolean} [lowercaseNames]
 */

const MIN_MENTION_RATE = 0.01;
/** Not after a word char (e-mails), `<` (raw tags) or `/` (`https://x.test/@user`). */
const AT_RE = /(?<![\p{L}\p{N}_.<\/])@/gu;
const WORD_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_'’.-]*/u;
const NEXT_WORD_RE = /^\s+[\p{L}\p{N}_][\p{L}\p{N}_'’-]*/u;
const BOT_SUFFIX_RE = /^\s*\(bot\)/iu;

/**
 * @param {string[]} lines
 * @param {MentionContext} ctx
 * @returns {{ lines: string[], mentionIds: string[] }}
 */
function resolveMentions(lines, ctx) {
  /** @type {string[]} */
  const mentionIds = [];
  const state = { seen: false };
  const out = lines.flatMap((line) => {
    if (/^https?:\/\/\S+$/.test(line)) return [line];
    const stripped = line
      .replace(/(?<![\p{L}\p{N}_])@(?:everyone|here)(?![\p{L}\p{N}_])/giu, '')
      .replace(/<@[!&]?\d+>/g, '');
    const l = replaceMentions(stripped, ctx, mentionIds, state).replace(/[ \t]{2,}/g, ' ').trim();
    return l ? [l] : [];
  });
  return { lines: out, mentionIds };
}

/**
 * @param {string} line
 * @param {MentionContext} ctx
 * @param {string[]} mentionIds  receives the (single) pinged id
 * @param {{ seen: boolean }} state  set once the reply's first mention (pinged or not) has been written
 */
function replaceMentions(line, ctx, mentionIds, state) {
  let out = '';
  let pos = 0;
  AT_RE.lastIndex = 0;
  for (let m = AT_RE.exec(line); m; m = AT_RE.exec(line)) {
    if (m.index < pos) continue;
    out += line.slice(pos, m.index);
    const rest = line.slice(m.index + 1);
    const hit = matchName(rest, ctx);
    if (!hit) {
      // Unknown @name: keep the text, drop the "@" (ported). A lone "@" stays.
      pos = m.index + (WORD_RE.test(rest) ? 1 : 0);
      if (pos === m.index) {
        out += '@';
        pos++;
      }
      continue;
    }
    out += !state.seen && pingAllowed(hit.target, ctx, mentionIds) ? ping(hit.target, mentionIds) : plainName(hit, ctx);
    state.seen = true;
    pos = m.index + 1 + hit.length;
    AT_RE.lastIndex = pos;
  }
  return out + line.slice(pos);
}

/**
 * Longest candidate first: "A B (bot)", "A B", "A (bot)", "A".
 * @param {string} rest the text after "@"
 * @param {MentionContext} ctx
 * @returns {{ target: MentionTarget, written: string, length: number }|null}
 */
function matchName(rest, ctx) {
  const w1 = WORD_RE.exec(rest)?.[0]?.replace(/[.'’-]+$/u, '');
  if (!w1) return null;
  const w2 = NEXT_WORD_RE.exec(rest.slice(w1.length))?.[0];
  /** @type {string[]} */
  const spans = [];
  for (const base of w2 ? [w1 + w2, w1] : [w1]) {
    const bot = BOT_SUFFIX_RE.exec(rest.slice(base.length))?.[0];
    if (bot) spans.push(base + bot);
    spans.push(base);
  }
  for (const span of spans) {
    const name = span.replace(/\s+/g, ' ').trim();
    const target = ctx.resolve(name);
    if (target) return { target, written: name.replace(/\s*\(bot\)$/i, ''), length: span.length };
  }
  return null;
}

/**
 * @param {MentionTarget} t
 * @param {MentionContext} ctx
 * @param {string[]} mentionIds
 */
function pingAllowed(t, ctx, mentionIds) {
  if (mentionIds.length > 0 || ctx.mentionRate <= MIN_MENTION_RATE) return false;
  if (ctx.selfUserIds?.includes(t.userId)) return false;
  if (ctx.twinUserIds?.includes(t.userId) && !ctx.twinAddressedBot) return false;
  return t.userId === ctx.anchorAuthorId || Boolean(ctx.recentAuthorIds?.includes(t.userId));
}

/**
 * @param {MentionTarget} t
 * @param {string[]} mentionIds
 */
function ping(t, mentionIds) {
  mentionIds.push(t.userId);
  return `<@${t.userId}>`;
}

/**
 * @param {{ target: MentionTarget, written: string }} hit
 * @param {MentionContext} ctx
 */
function plainName(hit, ctx) {
  const name = hit.target.name ?? hit.written;
  return ctx.lowercaseNames ? name.toLowerCase() : name;
}

module.exports = { resolveMentions };
