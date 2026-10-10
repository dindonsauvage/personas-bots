'use strict';
/**
 * Post-processing pipeline (SPEC §14), in its fixed order.
 *
 * Per candidate (`runCandidate`, up to n = 3):
 *   1 grammar → 2 clean → 3 shape → 4 idiolect (→ mode.postprocess) → 5 repetition → 6 local safety → 7 anticopy
 *   → 8 score; an emote alone is rejected before step 5 unless the plan drew `emoteOnly` (A11.1), and so is an
 *   unprompted "je suis un bot / une IA" (`meta-bot`, A11.2: unless bots came up in the others' last 5 turns)
 * Selection (`selectCandidates`): a majority `[rien]` among the VALID candidates is silence (invalid ones —
 * truncated, empty, unusable reaction — abstain, AMENDMENTS A7.7); otherwise the best non-rejected candidate with
 * S ≥ threshold_P, a candidate of the form the plan drew (an emote alone, a GIF) first; no survivor → regenerate
 * once (temperature + regenTempBump, cue suffix built from the reject reasons), then silence.
 * On the winner (`finalize`): 9 gifs → 10 emojis → 11 mentions → 12 moderation → 13 typos (flag). Moderation
 * reads the plain-name text of the winner as scored (`@Prénom`, `:name:`, `[gif: …]`), not the resolved
 * `<@id>` / `<:name:id>` content, so the "real person named" rule sees the names (A7.7).
 * `postProcess` chains the three; a moderation block falls back to the next-best candidate (steps 9–12 rerun),
 * then to a regeneration, then to silence; moderation `unavailable` is silence at once (every other candidate and
 * the regeneration would be refused too). Failure always means silence.
 *
 * Everything is injected (stats, LMs, rng, safety and moderation functions): no I/O here.
 */

/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Lexicon} Lexicon */
/** @typedef {import('../types').CharLm} CharLm */
/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').Part} Part */
/** @typedef {import('../types').ReactClass} ReactClass */
/** @typedef {import('../types').GifBank} GifBank */
/** @typedef {import('../types').Mode} Mode */
/** @typedef {import('../types').ModeContext} ModeContext */
/** @typedef {import('./score').ScoreBreakdown} ScoreBreakdown */
/** @typedef {import('./mentions').MentionContext} MentionContext */
/** @typedef {import('./emojis').GuildEmojis} GuildEmojis */

const { parseGrammar, resolveReaction } = require('./grammar');
const { clean } = require('./clean');
const { shape } = require('./shape');
const { idiolect } = require('./idiolect');
const { repetitionCheck } = require('./repetition');
const { anticopy } = require('./anticopy');
const { scoreBreakdown, assistanteseHits } = require('./score');
const { echoExcess } = require('./echo');
const { resolveGifs } = require('./gifs');
const { resolveEmojis } = require('./emojis');
const { resolveMentions } = require('./mentions');
const { applyTypos } = require('./typos');
const { isGifSlot, isEmoteOnly, countWords, bucketOf, bucketIndex, formOfLines, formOfPlan } = require('./text');

/** The plan with the A11.1 `emoteOnly` draw (planner.js; to move into src/types.js Plan). @typedef {Plan & { emoteOnly?: boolean }} PlanA11 */

/** §3 a message has 1–4 parts; the Director sends at most plan.parts + 1 of them (the units Claims.create reserved). */
const MAX_PARTS = 4;

/** The §14 order; `mode` (mode.postprocess) runs only when the mode defines it. */
const STEPS = Object.freeze([
  'grammar', 'clean', 'shape', 'idiolect', 'mode', 'repetition', 'safety', 'anticopy', 'score',
  'gifs', 'emojis', 'mentions', 'moderation', 'typos',
]);
/** @typedef {'grammar'|'clean'|'shape'|'idiolect'|'mode'|'repetition'|'safety'|'anticopy'|'score'|'gifs'|'emojis'|'mentions'|'moderation'|'typos'} PostStep */

/**
 * @typedef {{ ok: boolean, category?: string }} SafetyVerdict
 */

/**
 * @typedef {object} PostContext
 * @property {PersonStats} stats
 * @property {Plan} plan
 * @property {Rng} rng
 * @property {string} firstName  the persona's first name (its label in the transcript)
 * @property {(text: string) => SafetyVerdict} checkLocal  §17 local safety, bound to the denylist and personId
 * @property {((text: string) => Promise<SafetyVerdict>)|null} moderate  moderation API on the winner's plain-name
 *   text (before emoji and mention resolution); a verdict category 'unavailable' means silence at once; null = off
 * @property {Lexicon|null} [lexicon]
 * @property {CharLm|null} [charLm]  the person's char LM
 * @property {CharLm|null} [serverLm]
 * @property {string[]} [labels]  labels of the other participants in the window (clean: cut at their lines)
 * @property {ReactClass} [reactClass]  scene.reactClass (fallback emoji of `[réaction X]`)
 * @property {string[]} [ownOutputs]  the persona's last outputs, oldest first (≥ 50); like the two below, in the
 *   §6.2 normalized `Turn.text` form (`@Prénom`, `:name:`), not the sent `<@id>` / `<:name:id>` content
 * @property {string[]} [channelTexts]  the channel's last turns, oldest first (≥ 15)
 * @property {string[]} [recentTexts]  the channel's last turns of every author, the persona's own included, oldest
 *   first (≥ 15): line-level anti-echo (REPORT2 §4b); absent → channelTexts
 * @property {string[]} [twinTexts]  the twin's last messages, oldest first (≥ 20)
 * @property {string|null} [lastText]  the message the reply answers (the claim's anchor, else the last turn of
 *   someone else): the score's echo term (post/echo.js)
 * @property {import('./repetition').RealRates|null} [realRates]  the person's real reply rates (A11.1 caps)
 * @property {{ has(h: string): boolean }|null} [copyset]
 * @property {{ target: string[] }[]} [shots]
 * @property {readonly string[]} [assistantese]
 * @property {Partial<import('./score').ScoreWeights>|null} [scoreWeights]  config `generation.scoreWeights` (A11.5);
 *   absent → the score.js defaults
 * @property {number} [threshold]  threshold_P (10th percentile of S on real dev replies); absent = no threshold
 * @property {boolean} [isRegen]  this is the one regeneration: no survivor → silence
 * @property {number} [regenTempBump]  generation.regenTempBump (default 0.1)
 * @property {Mode|null} [mode]
 * @property {ModeContext} [modeCtx]
 * @property {GifBank|null} [gifs]
 * @property {GuildEmojis|null} [guildEmojis]
 * @property {Record<string, string>} [inlineEmojiMap]
 * @property {MentionContext|null} [mentions]  null → every mention is written as a plain name
 * @property {boolean} [typosEnabled]  config typos.enabled
 * @property {(step: PostStep, lines: string[], candidate: number) => void} [onStep]  debug / test hook
 */

/**
 * @typedef {object} Candidate
 * @property {number} index
 * @property {'speak'|'silence'|'react'|'invalid'} kind
 * @property {string[]} lines
 * @property {string|null} reaction
 * @property {string|null} reject  why the candidate cannot be sent (invalid or rejected), null if fine
 * @property {string[]} flags  hints for the regeneration cue
 * @property {number} ticOver
 * @property {number} rep
 * @property {ScoreBreakdown|null} score
 * @property {number} S  −Infinity unless scored
 */

/**
 * @typedef {{ kind: 'speak', ranked: Candidate[] }
 *   | { kind: 'react', emoji: string }
 *   | { kind: 'silence', reason: string }
 *   | { kind: 'regenerate', cueSuffix: string, temperatureBump: number }} Selection
 */

/**
 * @typedef {object} PostMeta  trace material: ids, reasons and numbers only, never text
 * @property {{ index: number, kind: Candidate['kind'], reject: string|null, S: number|null, flags: string[] }[]} candidates
 * @property {number|null} winner
 * @property {string[]} blocked  reasons of the winners refused by finalize (moderation, empty)
 */

/**
 * @typedef {({ kind: 'speak', parts: Part[], candidateScore: number }
 *   | { kind: 'react', emoji: string }
 *   | { kind: 'silence', reason: string }
 *   | { kind: 'regenerate', cueSuffix: string, temperatureBump: number }) & { meta: PostMeta }} PostResult
 */

/** @typedef {string | { text: string, finish?: string|null }} RawChoice  one LLM choice and its finish_reason */

// ───────────────────────────── per candidate: steps 1–8 ─────────────────────────────

/**
 * @param {RawChoice} raw
 * @param {PostContext} ctx
 * @param {number} [index] the candidate's position among the n choices
 * @returns {Candidate}
 */
function runCandidate(raw, ctx, index = 0) {
  /** @type {Set<string>} */
  const flags = new Set();
  /** @param {PostStep} name @param {string[]} lines */
  const step = (name, lines) => ctx.onStep?.(name, lines, index);
  /** @param {Partial<Candidate>} o @returns {Candidate} */
  const make = (o) => ({ index, kind: 'speak', lines: [], reaction: null, reject: null, flags: [...flags], ticOver: 0, rep: 0, score: null, S: -Infinity, ...o });
  /** @param {string} reason @param {string[]} [lines] */
  const invalid = (reason, lines = []) => make({ kind: 'invalid', reject: reason, lines });
  /** @param {string} reason @param {string[]} lines */
  const rejected = (reason, lines) => make({ reject: reason, lines });

  let text = typeof raw === 'string' ? raw : raw.text ?? '';
  if (typeof raw !== 'string' && raw.finish === 'length') {
    // §13.2: a cut-off output loses its last (incomplete) line.
    const ls = text.split(/\r?\n/);
    ls.pop();
    text = ls.join('\n');
    if (!text.trim()) return invalid('truncated');
  }

  /** @param {string} key */
  const react = (key) => {
    const reaction = resolveReaction(key, ctx.stats, ctx.reactClass ?? 'other', (k) => reactionAvailable(k, ctx));
    return reaction ? make({ kind: 'react', reaction }) : invalid('reaction');
  };

  // 1. grammar
  const g = parseGrammar(text);
  step('grammar', g.lines);
  if (g.kind === 'silence') return make({ kind: 'silence' });
  if (g.kind === 'react') return react(g.reaction ?? '');
  if (g.kind === 'empty') return invalid('empty');
  let lines = g.lines;
  if (!ctx.plan.gifOk && lines.some(isGifSlot)) {
    // The planner draws gifOk at the person's real GIF rate; a GIF outside that draw is dropped.
    lines = lines.filter((l) => !isGifSlot(l));
    flags.add('gif');
  }

  // 2. clean
  lines = clean(lines, { firstName: ctx.firstName, labels: ctx.labels, flags });
  step('clean', lines);
  if (lines.length === 0) {
    // `Camille : [rien]`, `[21:42] Camille (toi) : [réaction 😂]`: once the label is gone, only the vote was left.
    if (g.strayRien) return make({ kind: 'silence' });
    if (g.strayReaction) return react(g.strayReaction);
    return invalid('empty');
  }

  // 3. shape
  lines = shape(lines, ctx.plan, ctx.stats, flags);
  step('shape', lines);
  const assistantesePre = assistanteseHits(lines, ctx.assistantese);

  // 4. idiolect, then the mode's own postprocess (§18: after idiolect; safety runs after it)
  const regen = ctx.isRegen ? 1 : 0;
  lines = idiolect(lines, ctx.stats, ctx.lexicon, ctx.rng.fork('idiolect', regen, index), {
    banter: ctx.plan.ctxType === 'banter',
    inlineEmojiMap: ctx.inlineEmojiMap,
  });
  step('idiolect', lines);
  if (ctx.mode?.postprocess) {
    lines = ctx.mode.postprocess(lines, ctx.modeCtx ?? {}).map((l) => l.trim()).filter(Boolean);
    step('mode', lines);
  }
  if (lines.length === 0) return invalid('empty');
  // A11.1: the planner draws `emoteOnly` at the person's real rate (like gifOk); an emote alone outside that draw is
  // rejected (no draw — no index to measure the rate on — leaves it to the repetition cap)
  if (/** @type {PlanA11} */ (ctx.plan).emoteOnly === false && isEmoteOnly(lines)) return rejected('emote-only', lines);
  // A11.2 / REPORT2 §4c: never "je suis un bot / une IA" out of the blue; only when bots came up in the last 5 turns
  if (metaBot(lines, ctx)) return rejected('meta-bot', lines);

  // 5. repetition
  const rep = repetitionCheck(lines, {
    ownOutputs: ctx.ownOutputs, channelTexts: ctx.channelTexts, recentTexts: ctx.recentTexts, twinTexts: ctx.twinTexts,
    lexicon: ctx.lexicon, realRates: ctx.realRates,
  });
  lines = rep.lines;
  step('repetition', lines);
  if (rep.reject) return { ...rejected(rep.reject, lines), rep: rep.rep };

  // 6. local safety
  const verdict = ctx.checkLocal(lines.join('\n'));
  step('safety', lines);
  if (!verdict.ok) return rejected(`safety:${verdict.category ?? 'local'}`, lines);

  // 7. anticopy
  const copy = anticopy(lines, { copyset: ctx.copyset, shots: ctx.shots });
  step('anticopy', lines);
  if (copy) return rejected(copy, lines);

  // 8. score (echo: the words taken from the message answered, above the person's own share, REPORT2 P1 item 8)
  const echo = echoExcess(lines, ctx.lastText, ctx.realRates?.echo);
  const score = scoreBreakdown({ lines, ticOver: rep.ticOver, rep: rep.rep, assistantese: assistantesePre, echo }, {
    stats: ctx.stats, plan: ctx.plan, charLm: ctx.charLm, serverLm: ctx.serverLm, assistantese: ctx.assistantese,
    weights: ctx.scoreWeights,
  });
  step('score', lines);
  if (score.assistantese > 0) flags.add('assistantese');
  const words = lines.filter((l) => !isGifSlot(l)).reduce((s, l) => s + countWords(l), 0);
  if (bucketIndex(bucketOf(words)) > bucketIndex(ctx.plan.bucket) + 1) flags.add('long');
  return make({ lines, ticOver: rep.ticOver, rep: rep.rep, score, S: score.S });
}

/** The self-identification verbs of the meta-bot rule ("je suis", "jsuis", "chui", "c'est moi", "en tant qu'"). */
const META_VERB = "(?:je\\s+(?:ne\\s+|n['’]\\s*)?suis|j['’]\\s*suis|jsuis|chuis|chui|suis|c['’]est\\s+moi|en\\s+tant\\s+qu(?:e|['’]))";
/** Adverbs and negation allowed between the verb and the noun ("je suis pas / juste / vraiment un bot"). */
const META_FILLER = "(?:ne|pas|plus|juste|vraiment|vrm|vrmt|clairement|carr[eé]ment|aussi|m[eê]me|moi|seulement|bien|genre"
  + "|litt[eé]ralement|officiellement|d[eé]j[aà]|toujours|encore|devenue?)(?![\\p{L}])";
/** The determiner before the noun ("un", "le", "l'", "qu'un", "ton"…), then at most 2 words ("un putain de bot"). */
const META_DET = "(?:(?:un|une|le|la|ton|ta|votre|ce|cet|cette|qu['’]\\s*une?|que\\s+des|des)(?![\\p{L}])|l['’])";
const META_NOUN = "(?:bots?|ia|robots?|intelligence\\s+artificielle)(?![\\p{L}])";
/**
 * "je suis [pas|juste…] [un|le|qu'un…] bot / IA / robot", "c'est moi le bot", "en tant qu'IA", "moi, le bot": a claim
 * about being one — not any sentence where "je suis" and "IA" meet ("je suis fan d'IA", "je suis nul en IA", "je suis
 * sur le bot musique": review FIX6, the first version took up to 2 free words there).
 */
const META_BOT_RE = new RegExp(
  `(?<![\\p{L}])(?:${META_VERB}(?:[\\s'’]+${META_FILLER}){0,2}(?:[\\s'’]*${META_DET}(?:[\\s'’]+[\\p{L}'’]+){0,2}?)?`
  + `|moi,?\\s+(?:le|un|une)(?![\\p{L}])(?:[\\s'’]+[\\p{L}'’]+){0,2}?)[\\s'’]*${META_NOUN}`,
  'iu',
);
/** Bots or AI being the topic of a turn. */
const BOT_TOPIC_RE = /(?<![\p{L}])(?:bots?|ia|robots?|chatgpt|gpt|intelligence\s+artificielle)(?![\p{L}])/iu;
/** The meta-bot rule looks at this many recent turns (REPORT2 §4c). */
const META_BOT_TURNS = 5;

/**
 * A11.2 / REPORT2 §4c: the candidate says the persona is a bot / an AI while nobody spoke of bots in the last
 * META_BOT_TURNS turns of the others (smoke-2: unprompted "I'm the bot" lines, unmasked by every judge; the persona's
 * own lines do not count, or one meta line would license the next). When bots are the topic, the persona reacts as the
 * person would (CADRE), so the rule stays out of the way.
 * @param {string[]} lines
 * @param {PostContext} ctx
 */
function metaBot(lines, ctx) {
  if (!META_BOT_RE.test(lines.filter((l) => !isGifSlot(l)).join('\n'))) return false;
  return !(ctx.channelTexts ?? ctx.recentTexts ?? []).slice(-META_BOT_TURNS).some((t) => BOT_TOPIC_RE.test(t));
}

/**
 * A custom `:name:` reaction must exist in the guild (when the guild cache is known).
 * @param {string} key
 * @param {PostContext} ctx
 */
function reactionAvailable(key, ctx) {
  const m = /^:([A-Za-z0-9_]{2,32}):$/.exec(key);
  if (!m || !ctx.guildEmojis) return true;
  return ctx.guildEmojis.has(m[1]) || ctx.guildEmojis.has(key);
}

// ───────────────────────────── selection ─────────────────────────────

/**
 * @param {Candidate[]} cands
 * @param {PostContext} ctx
 * @returns {Selection}
 */
function selectCandidates(cands, ctx) {
  const n = cands.length;
  if (n === 0) return { kind: 'silence', reason: 'no-candidate' };
  // A7.7: invalid candidates abstain from the [rien] vote
  const valid = cands.filter((c) => c.kind !== 'invalid').length;
  const silences = cands.filter((c) => c.kind === 'silence').length;
  if (silences * 2 > valid) return { kind: 'silence', reason: 'rien' };
  const reacts = cands.filter((c) => c.kind === 'react' && c.reaction);
  if (reacts.length * 2 > n) return { kind: 'react', emoji: mostCommon(reacts.map((c) => /** @type {string} */ (c.reaction))) };

  const threshold = ctx.threshold ?? -Infinity;
  // the plan drew an emote alone or a GIF at the person's real rate: a candidate of that form comes first, whatever
  // its score (a reply without text has no char-LM score and a low featLL, A7.7, so S alone would never pick it —
  // smoke-2: 0 emote alone and 0 GIF sent), and the threshold does not apply to it (real such replies sit below it too)
  const form = formOfPlan(/** @type {PlanA11} */ (ctx.plan));
  // a GIF fits only if the bank can send it: finalize (step 9) drops an unresolvable slot and would send the
  // candidate's leftover text, which must compete on S and threshold_P like any other text
  const fits = (/** @type {Candidate} */ c) => form !== 'text' && formOfLines(c.lines) === form
    && (form !== 'gif' || resolveGifs(c.lines.filter(isGifSlot), ctx.gifs).length > 0);
  const ranked = cands
    .filter((c) => c.kind === 'speak' && c.reject === null && (c.S >= threshold || fits(c)))
    .sort((a, b) => Number(fits(b)) - Number(fits(a)) || b.S - a.S || a.index - b.index);
  if (ranked.length) return { kind: 'speak', ranked };
  if (reacts.length) return { kind: 'react', emoji: /** @type {string} */ (reacts[0].reaction) };
  return noSurvivor(cands, ctx);
}

/**
 * @param {Candidate[]} cands
 * @param {PostContext} ctx
 * @returns {Selection}
 */
function noSurvivor(cands, ctx) {
  if (ctx.isRegen) return { kind: 'silence', reason: 'no-survivor' };
  const threshold = ctx.threshold ?? -Infinity;
  const reasons = cands.flatMap((c) => [
    ...c.flags,
    ...(c.reject ? [c.reject] : []),
    ...(c.kind === 'speak' && c.reject === null && c.S < threshold ? ['below-threshold'] : []),
  ]);
  return { kind: 'regenerate', cueSuffix: buildRegenCue(reasons), temperatureBump: ctx.regenTempBump ?? 0.1 };
}

/** @param {string[]} xs */
function mostCommon(xs) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

/** Reject reasons / flags → the French cue fragments appended to the final user message on regeneration. */
const CUES = /** @type {const} */ ([
  [['long'], 'plus court'],
  [['assistantese'], "pas de formule d'assistant"],
  [['quotes'], 'pas de guillemets'],
  [['markdown', 'stage'], 'pas de mise en forme ni d’actions entre astérisques'],
  [['label', 'cut', 'scaffold'], 'juste ton message, sans nom devant'],
  [['repeat'], 'sans te répéter'],
  [['echo'], 'sans reprendre ce que les autres viennent de dire'],
  [['copy', 'copy-shot'], 'avec tes propres mots'],
  [['emote-only'], 'avec des mots, pas juste un emote'],
  [['meta-bot'], 'sans parler de bot ni d’IA'],
]);

/**
 * e.g. ['long', 'quotes'] → " Plus court, pas de guillemets." ('' when nothing applies).
 * @param {string[]} reasons reject reasons and clean/shape flags of the failed candidates
 */
function buildRegenCue(reasons) {
  const set = new Set(reasons);
  const parts = CUES.filter(([keys]) => keys.some((k) => set.has(k))).map(([, text]) => text);
  if (parts.length === 0) return '';
  const s = parts.join(', ');
  return ` ${s[0].toUpperCase()}${s.slice(1)}.`;
}

// ───────────────────────────── on the winner: steps 9–13 ─────────────────────────────

/**
 * @param {Candidate} best
 * @param {PostContext} ctx
 * @returns {Promise<{ ok: true, parts: Part[], mentionIds: string[] } | { ok: false, reason: string }>}
 */
async function finalize(best, ctx) {
  /** @param {PostStep} name @param {string[]} lines */
  const step = (name, lines) => ctx.onStep?.(name, lines, best.index);
  let lines = best.lines;

  // 9. gifs
  lines = resolveGifs(lines, ctx.gifs);
  step('gifs', lines);
  // 10. emojis
  lines = resolveEmojis(lines, ctx.guildEmojis, ctx.stats.emoji.repertoire, { inlineEmojiMap: ctx.inlineEmojiMap });
  step('emojis', lines);
  // 11. mentions
  /** @type {MentionContext} */
  const mctx = ctx.mentions ?? { resolve: () => null, mentionRate: 0 };
  const m = resolveMentions(lines, { ...mctx, lowercaseNames: mctx.lowercaseNames ?? ctx.stats.casing.lowerStart >= 0.5 });
  lines = m.lines;
  step('mentions', lines);
  if (lines.length === 0) return { ok: false, reason: 'empty' };

  // 12. moderation API, on the plain-name text (A7.7): names stay names for the "real person named" rule
  if (ctx.moderate) {
    const verdict = await ctx.moderate(best.lines.join('\n'));
    step('moderation', lines);
    if (!verdict.ok) return { ok: false, reason: `moderation:${verdict.category ?? 'flagged'}` };
  }

  /** @type {Part[]} */
  let parts = lines.map((text) => ({
    text,
    mentionIds: m.mentionIds.filter((id) => text.includes(`<@${id}>`)),
    replyTo: null,
    typingMs: 0,
    gapMs: 0,
  }));
  // 13. typos (flag); a `*mot` correction part must fit the claim's reserved parts (plan.parts + 1, at most 4)
  if (ctx.typosEnabled) {
    parts = applyTypos(parts, ctx.stats, ctx.rng.fork('typos', ctx.isRegen ? 1 : 0, best.index), {
      maxParts: Math.min(MAX_PARTS, ctx.plan.parts + 1),
    });
    step('typos', parts.map((p) => p.text));
  }
  return { ok: true, parts, mentionIds: m.mentionIds };
}

// ───────────────────────────── all together ─────────────────────────────

/**
 * Runs the whole §14 pipeline over the n raw choices of one persona call.
 * The composer acts on `regenerate` by calling the LLM once more (temperature + bump, cue suffix appended to the
 * final cue) and calling postProcess again with `isRegen: true`.
 * @param {RawChoice[]} raws
 * @param {PostContext} ctx
 * @returns {Promise<PostResult>}
 */
async function postProcess(raws, ctx) {
  const cands = raws.map((r, i) => runCandidate(r, ctx, i));
  /** @type {PostMeta} */
  const meta = {
    candidates: cands.map((c) => ({ index: c.index, kind: c.kind, reject: c.reject, S: Number.isFinite(c.S) ? c.S : null, flags: c.flags })),
    winner: null,
    blocked: [],
  };
  const sel = selectCandidates(cands, ctx);
  if (sel.kind !== 'speak') return { ...sel, meta };
  for (const c of sel.ranked) {
    const f = await finalize(c, ctx);
    if (f.ok) return { kind: 'speak', parts: f.parts, candidateScore: c.S, meta: { ...meta, winner: c.index } };
    meta.blocked.push(f.reason);
    // moderation outage (A7.7): the other candidates and a regeneration would be refused too — silence now
    if (f.reason === 'moderation:unavailable') return { kind: 'silence', reason: 'moderation-unavailable', meta };
  }
  if (ctx.isRegen) return { kind: 'silence', reason: 'blocked', meta };
  return { kind: 'regenerate', cueSuffix: '', temperatureBump: ctx.regenTempBump ?? 0.1, meta };
}

module.exports = { STEPS, runCandidate, selectCandidates, finalize, postProcess, buildRegenCue };
