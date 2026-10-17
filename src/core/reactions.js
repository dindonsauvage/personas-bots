'use strict';
/**
 * Reactions (SPEC §15): emoji reactions from the persons' measured habits, no LLM.
 *
 * Evaluated on each settled human burst (on its anchor) and on bot messages (× 0.5), for each persona that is allowed
 * and not speaking this tick (G9: whatever its status — the `around` factor carries the presence):
 *   P = perSeen × byClass[cls].lift × (≥ 2 of an emoji of its repertoire already on the message ? pileOnLift : 1)
 *       × (twin HERE ? 0.3 : 1) × scales.reactions × mode factor × around (G9: 1 while engaged, else the twin's online
 *       probability at this hour — perSeen is measured on the messages the person saw while engaged); G9 review: a
 *       persona not engaged uses idleAround (the person's rate on the messages they did not see while engaged, per unit of
 *       online probability) in place of perSeen when the stats have it
 *   emoji: pile-on and u < pileSame → that emoji; else drawn from byClass[cls].emojis; skipped if the twin already
 *   put it on the message.
 * Limits: 1 per persona per message, ≤ maxBotPerMessage bot reactions per message, ≤ personaPerHour per persona,
 * never on a message older than maxAgeMin or on the persona's own message (distress is checked by the caller).
 * Pure: draws come from `rng.fork('react', messageId, personaId)`.
 * G10 (G9 review issue 12; G10 closed-run check, last TRAIN quarter: the bots reacted at 0.69 × the persons, the most
 * reactive one at 0.46 ×): the rates are per message seen, the decision is made once per burst (on its anchor) — a burst
 * of k messages gives the person k chances: P_burst = 1 − (1 − P)^k (`messages`, default 1).
 */
const timing = require('./timing');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').ReactClass} ReactClass */
/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').GlobalConfig} GlobalConfig */
/** @typedef {import('../types').EmojiP} EmojiP */

const MIN_MS = 60_000;
/** §15: bot messages are reacted to half as often. */
const BOT_MESSAGE_FACTOR = 0.5;
/** §15: the twin being HERE makes his bot shy. */
const TWIN_HERE_FACTOR = 0.3;
/** §15 "≥ 2 of an emoji" → pile-on. */
const PILE_MIN = 2;

/**
 * @typedef {object} ReactionCandidate
 * @property {PersonaId} id
 * @property {PersonStats|null} stats  the twin's stats
 * @property {number} scale  persona scales.reactions (the global `personaScales` entry included, A11.7)
 * @property {boolean} engaged
 * @property {TwinState} twin
 * @property {string[]} twinUserIds  the twin's Discord ids (his own reactions are never duplicated)
 * @property {string|null} botUserId  this persona's bot account (already reacted?)
 * @property {boolean} eligible  allowed in the channel, not muted, not speaking this tick (G9: no longer `online` or
 *   engaged — the presence is the `around` factor)
 * @property {number} [around]  G9: the probability the persona is around to see the message (presence.aroundProb: 1 while
 *   engaged, else the twin's online probability at this hour; default 1)
 * @property {number} usedLastHour  reactions this persona made in the last hour
 * @property {number} [modeFactor]
 */

/**
 * @typedef {object} ReactionDecision
 * @property {PersonaId} personaId
 * @property {string} messageId
 * @property {string} emoji  unicode or ":name:"
 * @property {number} delayMs
 */

/**
 * Draws a key from {key, p} entries (unnormalized).
 * @param {readonly EmojiP[]} entries @param {number} u
 * @returns {string|null}
 */
function drawEmoji(entries, u) {
  const valid = entries.filter((e) => e && typeof e.key === 'string' && e.key && Number.isFinite(e.p) && e.p > 0);
  const total = valid.reduce((s, e) => s + e.p, 0);
  if (!(total > 0)) return null;
  let acc = 0;
  for (const e of valid) {
    acc += e.p / total;
    if (u < acc) return e.key;
  }
  return valid[valid.length - 1].key;
}

/**
 * The persona's emoji repertoire: its general emoji use plus every reaction emoji it uses.
 * @param {PersonStats|null} stats
 * @returns {Set<string>}
 */
function repertoireOf(stats) {
  const keys = new Set((stats?.emoji?.repertoire ?? []).map((e) => e.key));
  for (const cls of Object.values(stats?.reactions?.byClass ?? {})) for (const e of cls?.emojis ?? []) keys.add(e.key);
  return keys;
}

/**
 * SPEC §4 decideReactions(...) → { personaId, messageId, emoji, delayMs }[], sorted by delay.
 * @param {object} o
 * @param {Turn} o.turn  the message reacted to
 * @param {ReactClass} o.reactClass  scene.reactClass of the burst
 * @param {boolean} o.botMessage  the message is a persona bot's
 * @param {readonly ReactionCandidate[]} o.personas
 * @param {Rng} o.rng
 * @param {GlobalConfig['reactions']} o.cfg
 * @param {number} o.now
 * @param {number} [o.botReactors]  persona bots that already reacted to this message
 * @param {number} [o.messages]  G10: the messages of the burst the decision stands for (the person's per-message rate
 *   over k messages: 1 − (1 − P)^k); default 1
 * @returns {ReactionDecision[]}
 */
function decideReactions({ turn, reactClass, botMessage, personas, rng, cfg, now, botReactors = 0, messages = 1 }) {
  if (!cfg.enabled || turn.deleted) return [];
  if (now - turn.ts > cfg.maxAgeMin * MIN_MS) return [];
  const room = cfg.maxBotPerMessage - botReactors;
  if (room <= 0) return [];
  /** @type {ReactionDecision[]} */
  const out = [];
  for (const c of [...personas].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!c.eligible || !c.stats?.reactions) continue;
    if (turn.author.kind === 'persona' && turn.author.personaId === c.id) continue;
    if (c.botUserId && turn.reactions.some((r) => r.userIds.includes(c.botUserId ?? ''))) continue;
    if (c.usedLastHour >= cfg.personaPerHour) continue;
    const st = c.stats.reactions;
    const cls = st.byClass[reactClass] ?? st.byClass.other;
    if (!cls) continue;
    const rep = repertoireOf(c.stats);
    const pile = turn.reactions.find((r) => r.count >= PILE_MIN && rep.has(r.key)) ?? null;
    // G9 review: a persona not engaged reacts at the person's rate on the messages they did not see while engaged, per
    // unit of their online probability (stats idleAround, step 05) — they react nearly as much while lurking (TRAIN, last
    // year: 0.8–0.9 × the engaged rate for the most active reactors), so perSeen × the posting probability ran ~4 × low.
    // Stats without it: perSeen (G9 A)
    const base = !c.engaged && typeof st.idleAround === 'number' ? st.idleAround : st.perSeen;
    const p = base * cls.lift * (pile ? st.pileOnLift : 1) * (c.twin === 'HERE' ? (cfg.twinHereFactor ?? TWIN_HERE_FACTOR) : 1)
      * c.scale * (c.modeFactor ?? 1) * (botMessage ? BOT_MESSAGE_FACTOR : 1)
      // G9: the person's rate is per message seen while engaged: × the chance the persona is around now
      * Math.min(1, Math.max(0, c.around ?? 1));
    const r = rng.fork('react', turn.id, c.id);
    // G10: the burst's k messages are k chances at the person's per-message rate
    const k = Number.isFinite(messages) ? Math.max(1, Math.floor(messages)) : 1;
    const pk = 1 - (1 - Math.min(1, Math.max(0, p))) ** k;
    if (!(r.u() < pk)) continue;
    const emoji = pile && r.u() < st.pileSame ? pile.key : drawEmoji(cls.emojis, r.u());
    if (!emoji) continue;
    const twinUsed = turn.reactions.some((x) => x.key === emoji && x.userIds.some((u) => c.twinUserIds.includes(u)));
    if (twinUsed) continue;
    out.push({ personaId: c.id, messageId: turn.id, emoji, delayMs: Math.round(timing.reactionLatency(r, c.engaged)) });
  }
  return out.sort((a, b) => a.delayMs - b.delayMs || (a.personaId < b.personaId ? -1 : 1)).slice(0, room);
}

module.exports = { decideReactions, drawEmoji, repertoireOf, BOT_MESSAGE_FACTOR, TWIN_HERE_FACTOR };
