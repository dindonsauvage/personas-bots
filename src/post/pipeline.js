'use strict';
/**
 * Post-processing pipeline (SPEC §14), in its fixed order.
 *
 * Per candidate (`runCandidate`, up to n = 3):
 *   1 grammar → 2 clean → 3 shape → 4 idiolect (→ mode.postprocess) → 5 repetition → 6 local safety → 7 anticopy
 *   → 8 score; an emote alone is rejected before step 5 unless the plan drew `emoteOnly` (A11.1), and so is an
 *   unprompted "je suis un bot / une IA" (`meta-bot`, A11.2: unless bots came up in the others' last 5 turns); after
 *   step 5, a year or a clock time absent from the last 15 messages beyond the person's real rate (`invented-date`,
 *   G6 REPORT §4d, post/dates.js; G7 DEV check n° 2: counted per line like the eval gate, and on the regeneration the
 *   dated lines in excess are cut when words are left, `date-cut`); step 5 rejects a formula over its quota
 *   (`tic-quota`, G7)
 * G7 FIX7B: step 3 makes one message of the text lines when the plan asks for one or the person's multi-message
 * quota is used up; right after step 4, the plan's laugh / emoji draws hold (post/forms.js: a laugh not drawn is cut
 * at a line's edge or rejects the candidate inside a sentence, `laugh`; a drawn one is added; emojis alike); after
 * step 5, a line ending on a dangling function word goes, or the candidate when it was the only one (`dangling`,
 * post/dangling.js) — checked again on the winner after the emoji resolution
 * G7 repair 1 (DEV check n° 1): a GIF with an emote is the GIF form, never `emote-only`; on the regeneration a laugh
 * the plan did not draw that cannot be cut is kept (forms.js `laugh-kept`) rather than costing a silence; a repeated
 * short reply is quoted in the regeneration cue, and so is a reply rejected for a formula ("Ta réponse « … » ne va pas :
 * réécris-la autrement, sans …": naming the formula alone kept it in the regeneration)
 * G8 (G7 REPORT §6): right after step 3 the plan's length holds (shape.js enforceLength: a candidate longer than its
 * bucket by more than a margin is cut at a message or sentence boundary, else rejected `long` — kept on the
 * regeneration, `long-kept`, G8 review); an emoji never leads a
 * line with words (forms.js placeEmojis, after the forms step and again after step 5); step 5 cuts an opener formula over
 * quota that leaves cleanly (`opener:<id>`); after step 5 the echo rules (echo.js echoBudget: an echo line goes, and the
 * persona's echo share stays within 1.3 × the person's — `echo-line`, `echo-cut`, else `echo`) and the assistant-tone
 * quota (`assistantese`: the person's real rate of the lexicon's phrases, the formula quota's mechanics; a line that holds
 * one goes when other words are left); the regeneration asks for a reaction rather than a rewrite (G8 repair 1: with the
 * claim's plan when the rejections cannot recur on the last call, regenKeepsPlan; else a short one).
 * G8 B (G7 REPORT §6.4, §2 tic ratio): after the assistant-tone quota, a tic the persona uses below the person's real
 * rate is added (post/tics.js insertTic, `tic-add:<id>`); the opener diversity holds (openerDiversity: an over-used
 * first word is cut when it leaves cleanly, `opener-div-cut`, else the candidate is rejected, `opener-div` — kept on the
 * regeneration, `opener-div-kept`); last, the message starts get the session casing (forms.js applySessionCasing:
 * P(lowercase | the persona's last messages of the session), step 15's table). A GIF the persona sent within its known
 * outputs is sent again only within the person's real reuse rate (gifs.js recentGifKeys, at the selection and step 9).
 * G8 repair 2 (DEV check n° 2: 10 silences in 108 cases, replies of several messages 0.19 for 0.30): a formula over
 * quota or an invented date costs its message or its phrase rather than the reply when the rest stands on its own
 * (repetition.js `formula-line:<id>`, dates.js `date-cut`, at every call); no rule leaves a reply that continues a
 * dropped message (dangling.js standsAlone); the plan's messages hold at the end, before the casing (shape.js fillParts,
 * `parts-split`: a sentence end or a clause boundary whose new messages pass step 5 untouched); a reply rejected for its
 * echo is asked again without the words it echoed (named in the cue). The composer judges the first answer again by the
 * last call's rules when the regeneration leaves no survivor (composer.js firstAgain).
 * G9 (G8 REPORT §5 / §7, G9 diags): right after step 3 a message after the first longer than the person's continuations
 * joins the one before (`cont-join`, forms.js); idiolect puts the person's « ? » on a line opening on an interrogative
 * word; the plan's emoji is drawn from the person's recent repertoire and may be a message of its own within the claim's
 * reserved messages (`emoji-swap`, `emoji-add`); tic and formula tests mask the custom emotes (text.js ticText); a formula
 * over quota loses its sentence when the line keeps another (`formula-sentence`); after the assistant-tone quota, the
 * recurring motifs (motifs.js, `motif-line` / `motif`) and the bible keywords out of the conversation (lore.js,
 * `lore-line` / `lore`) stay at the person's rates; after the opener diversity, the first-word quota (tics.js,
 * `opener-word-cut` / `opener-word-kept`, `opener-word` for a word alien to the person); a new message of the final split
 * stays a short continuation. The composer's last resort follows a last call with no survivor (composer.js lastResort).
 * G9 repair 2: the motif and bible-word rules drop a sentence before a message (`motif-sentence`, `lore-sentence`); the
 * bible words are held as a set at the person's share (lore.js); a short regeneration that keeps several messages says
 * them in its lead (regenCueFor).
 * G10 (G9 REPORT §2 / §3): a GIF of the persona's last 40 outputs is never sent again (gifs.js); a rare opener (first word
 * or first two words, the person's TRAIN table, stats.openers) stays within twice the person's rate — cut when clean, else
 * rejected `opener-rare` (a short reaction, then the last resort; tics.js openerQuota); a long continuation is joined with
 * the person's separator, else cut (`cont-join` / `cont-cut`, forms.js joinLongContinuations); with `forceCut` (the
 * composer's noCommit last resort) an opener or a formula over quota is cut out of its line instead of rejecting
 * (`opener-forced`, `formula-forced:<id>`).
 * G11 (G10 REPORT §3 / §4): while the persona's replies of several messages are a whole reply behind the person's TRAIN
 * share, a text reply keeps the model's messages under a plan of one, and one of S or more may be split (`multi-catchup`,
 * forms.js multiBehind); fillParts also splits before a clause opening on its subject (shape.js subjectCuts); a plan that
 * drew an emote alone gets one (`emote-forced`, emotealone.js); each message's final mark
 * (period, « ! », « … », none) is drawn at the person's TRAIN shares before the casing (`end-mark`, endmarks.js); the
 * composer's short last resort (`realShort`) is exempt from the opener rules and the tic / formula quotas (a formula within
 * the A12.2 gate's strict reading).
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
const { shape, enforceLength, fillParts, Q75 } = require('./shape');
const { idiolect } = require('./idiolect');
const { repetitionCheck, formulasAtQuota, compileTic, ticHit, formulaAllowance, holdsCommitGuard, FORMULA_WINDOW } = require('./repetition');
const { trimInventedDates } = require('./dates');
const { anticopy } = require('./anticopy');
const { scoreBreakdown, assistanteseHits, withNeDropped } = require('./score');
const { echoExcess, echoBudget, echoAllowance, echoedWords } = require('./echo');
const { resolveGifs, recentGifKeys } = require('./gifs');
const { resolveEmojis, STANDARD_SHORTCODES } = require('./emojis');
const { resolveMentions } = require('./mentions');
const { applyTypos } = require('./typos');
const {
  applyPlanForms, sendableEmojis, multiAllowed, multiBehind, placeEmojis, applySessionCasing, joinLongContinuations, continuationsFit, joinForPerson,
} = require('./forms');
const { applyFinalMarks } = require('./endmarks');
const { forcedEmote } = require('./emotealone');
const { dropDangling, namesOf } = require('./dangling');
const { motifQuota } = require('./motifs');
const { loreQuota } = require('./lore');
const { insertTic, openerDiversity, openerWordQuota, openerQuota, firstWordOf } = require('./tics');
const { isGifSlot, countWords, bucketOf, bucketIndex, formOfLines, formOfPlan, fold } = require('./text');
const { characterBreak, callsBot, mentionsBots } = require('./character');
const { repairEmotes, knownEmotes } = require('./emoteRepair');

/** The plan with the A11.1 `emoteOnly` draw (planner.js; to move into src/types.js Plan). @typedef {Plan & { emoteOnly?: boolean }} PlanA11 */

/** §3 a message has 1–4 parts; the Director sends at most plan.parts + 1 of them (the units Claims.create reserved). */
const MAX_PARTS = 4;

/** The §14 order; `mode` (mode.postprocess) runs only when the mode defines it. */
const STEPS = Object.freeze([
  'grammar', 'clean', 'shape', 'idiolect', 'mode', 'forms', 'repetition', 'safety', 'anticopy', 'score',
  'gifs', 'emojis', 'mentions', 'moderation', 'typos',
]);
/** @typedef {'grammar'|'clean'|'shape'|'idiolect'|'mode'|'forms'|'repetition'|'safety'|'anticopy'|'score'|'gifs'|'emojis'|'mentions'|'moderation'|'typos'} PostStep */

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
 * @property {string[]} [humanTexts]  G15: the humans' last turns (≤ 5, of the last 30 min), oldest first: whether they talk
 *   about bots (the calls-bot rule); absent → channelTexts
 * @property {readonly number[]|null} [ownReplyParts]  G7: messages of each of the persona's earlier replies, oldest
 *   first (≤ 500; the multi-message quota, post/forms.js multiAllowed); absent → no quota
 * @property {string|null} [lastText]  the message the reply answers (the claim's anchor, else the last turn of
 *   someone else): the score's echo term and the G8 echo rules (post/echo.js)
 * @property {import('./echo').EchoLedger|null} [echoLedger]  G8: the persona's sent replies and their summed echo share
 *   (PersonaRuntime.echoLedger, the composer adds each reply it sends); absent → no echo budget (the line rule only)
 * @property {number} [maxParts]  G8 review: the messages the claim reserved (the Director sends no more): shape's ±1
 *   tolerance and the typo correction stay within them once the multi-message balance raised plan.parts; absent → plan.parts + 1
 * @property {import('../types').Bucket} [lengthBucket]  G8: the bucket of the length limit (shape.js enforceLength);
 *   default plan.bucket (the regeneration asks for a short reaction and keeps the claim's plan as its limit)
 * @property {{ model: import('./forms').CasingModel, history?: readonly boolean[] }|null} [casing]  G8 B: the session
 *   casing (forms.js applySessionCasing) — the person's model and the lowercase flags of the persona's last messages of
 *   the session (forms.js sessionCasing); absent → the idiolect's per-line draw stays
 * @property {string|null} [addressee]  G8 B: the first name of the person the reply answers (a `{NAME}` tic, tics.js)
 * @property {import('./repetition').RealRates|null} [realRates]  the person's real reply rates (A11.1 caps)
 * @property {ReadonlyMap<string, number>|null} [bibleWords]  G9: the bible's words the person seldom writes and their rates
 *   (post/lore.js bibleWords, PersonaRuntime): the bible-word quota
 * @property {{ has(h: string): boolean }|null} [copyset]
 * @property {{ target: string[] }[]} [shots]
 * @property {readonly string[]} [assistantese]
 * @property {Partial<import('./score').ScoreWeights>|null} [scoreWeights]  config `generation.scoreWeights` (A11.5);
 *   absent → the score.js defaults
 * @property {number} [threshold]  threshold_P (10th percentile of S on real dev replies); absent = no threshold
 * @property {boolean} [isRegen]  this is the one regeneration: no survivor → silence
 * @property {boolean} [forceCut]  G10: the composer's noCommit last resort — an opener formula, a formula or a rare opener
 *   over its quota is cut out of the line instead of rejecting the candidate (repetition.js forceCutFormulas, tics.js
 *   forceOpenerCut: never a negation, ≥ 2 words left); every floor rule holds as on any call
 * @property {boolean} [realShort]  G11: the candidate is one of the person's own habitual short replies (the composer's
 *   last resort, post/fallback.js): the opener rules (diversity, first-word / rare-opener quota), the tic added and the
 *   mined-tic quota do not apply to it, a formula is held to the A12.2 gate's strict reading (repetition.js
 *   realShortAllowance); the floor, the moderation, the short-reply cap and every other rule hold
 * @property {number} [regenTempBump]  generation.regenTempBump (default 0.1)
 * @property {'short'|'keep'} [regenPlan]  G8 repair 1: generation.regenPlan, the regeneration's plan (regenKeepsPlan;
 *   default 'short')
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
 * @property {number|null} [echo]  G8: the echo share of the lines kept (post/echo.js echoShare; null: no content word)
 */

/**
 * @typedef {{ kind: 'speak', ranked: Candidate[] }
 *   | { kind: 'react', emoji: string }
 *   | { kind: 'silence', reason: string }
 *   | { kind: 'regenerate', cueSuffix: string, temperatureBump: number }} Selection
 */

/**
 * @typedef {object} PostMeta  trace material: ids, reasons and numbers only, never text
 * @property {{ index: number, kind: Candidate['kind'], reject: string|null, S: number|null, flags: string[], echo?: number|null }[]} candidates
 * @property {number|null} winner
 * @property {string[]} blocked  reasons of the winners refused by finalize (moderation, empty)
 * @property {boolean} [fallback]  G8 repair 2: the composer's second look at the first answer under the last call's rules
 * @property {boolean} [shortFallback]  G9: the composer's last resort, one of the person's short replies (post/fallback.js)
 * @property {boolean} [forcedCut]  G10: the composer's noCommit last resort, an answer with its opener / formula cut (forceCut)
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
  // G14 (live test 2026-10-18: a bare « :NAME » went out, a custom emote without its closing colon): a custom emote
  // token that is not a complete known emote is repaired when it maps to exactly one, else dropped (post/emoteRepair.js),
  // before the form and emoji rules count it
  const er = repairEmotes(lines, emoteRepairCtx(ctx));
  if (er.repaired) flags.add('emote-repair');
  if (er.dropped) flags.add('emote-drop');
  // G15: a shortcode glued to a word (« ouais:thinking: ») is read as the emote it is, a space before it
  if (er.unglued) flags.add('shortcode-glued');
  if (er.repaired || er.dropped || er.unglued) {
    lines = er.lines;
    if (lines.length === 0) return invalid('empty');
  }

  // G11 (G10 REPORT §3: one persona's real replies are often an emote alone, the bot's never; G10 DEV replay: 3 sent for the
  // 7 plans that drew one — the model wrote words, too long for the plan's one XS message): a plan that drew an emote alone
  // gets one — a candidate in words becomes the model's own emote the person sends alone, else one of the person's
  // emote-alone replies at their TRAIN frequencies (post/emotealone.js); never under a noCommit plan (a 👍 commits as much as
  // a « ouais »), nothing when the person has none the guild can send
  if (/** @type {PlanA11} */ (ctx.plan).emoteOnly === true && !ctx.plan.noCommit && formOfLines(lines) === 'text') {
    const e = forcedEmote(lines, ctx.realRates?.emoteAlone ?? null, { guildEmojis: ctx.guildEmojis ?? null, u: ctx.rng.fork('emote-alone', ctx.isRegen ? 1 : 0, index).u() });
    if (e) {
      lines = [e];
      flags.add('emote-forced');
    }
  }

  // 3. shape — G7: one message when the plan asks for one or the person's multi-message quota is used up (forms.js)
  // G11 (G10 REPORT §3: replies of several messages at 0.14 for 0.37 real for one persona; G10 DEV replay: 52 sent for 78
  // at the TRAIN shares): while the persona's replies of several messages are a whole reply behind the person's TRAIN
  // share (forms.js multiBehind), a text reply keeps the messages the model wrote even under a plan of one message, and
  // one line of S or more is split at a natural boundary (fillParts) — within the claim's reserved messages (`multi-catchup`)
  // G11 review (A10.4 f): never under a noCommit plan — the Director may cancel a claim's remaining parts at S2 (chain cap,
  // posted cap, staleness), so lines G10 joined into one message (« je passe ce soir » + « si j'ai fini ») kept apart could
  // send the commitment without its hedge
  const catchUp = !ctx.realShort && !ctx.plan.noCommit && formOfPlan(/** @type {PlanA11} */ (ctx.plan)) === 'text'
    && multiBehind(ctx.ownReplyParts, ctx.realRates?.multi);
  const shapePlan = catchUp && ctx.plan.parts < 2 && (ctx.maxParts ?? MAX_PARTS) >= 2 ? { ...ctx.plan, parts: /** @type {2} */ (2) } : ctx.plan;
  const oneMessage = shapePlan.parts === 1 || !multiAllowed(ctx.ownReplyParts, ctx.realRates?.multi);
  // G10 review (G9 REPORT §2 « phrases collées »: shape's joins glued two sentences with a space too): with the person's
  // separator when the stats tell it (forms.js joinForPerson), the G7 space otherwise (older stats)
  const nameSet = new Set([...namesOf([ctx.firstName, ...(ctx.labels ?? [])])].map(fold));
  const joinSep = ctx.realRates?.joinSep ?? null;
  lines = shape(lines, shapePlan, ctx.stats, flags, { oneMessage, maxParts: ctx.maxParts, join: joinSep ? joinForPerson(joinSep, nameSet) : null });
  // G8 (G7 REPORT §6.1): the plan's length holds — cut at a message or sentence boundary, else rejected
  const len = enforceLength(lines, ctx.lengthBucket ?? ctx.plan.bucket);
  // G8 review: on the claim's last call a reply that cannot be cut at a message or sentence boundary is kept (a style
  // draw never costs a silence there, like a laugh or an opener: G8 DEV stub replay, 6 of the 41 silences were `long`
  // regenerations); the regeneration already asked for a short reaction
  if (len.reject && ctx.isRegen) flags.add('long-kept');
  else if (len.reject) return rejected('long', lines);
  if (len.cut) {
    flags.add('long-cut');
    lines = len.lines;
  }
  // G9 (G8 REPORT §5.1: built punchlines over several messages): a message after the first longer than the person's
  // continuations is joined to the one before it (post/forms.js joinLongContinuations)
  // G10 (G9 REPORT §2: 18 joined replies glued two sentences without punctuation, 0.03 fooled): with the person's
  // separator (realRates.joinSep, step 05's stats.joins), else the long continuation is cut (`cont-cut`)
  // G10 review (A10.4 f): under a noCommit plan a continuation holding a negation, a hedge, a condition, a contrast or a
  // question is never cut (repetition.js holdsCommitGuard): it stays a message of its own
  const cont = joinLongContinuations(lines, ctx.realRates?.contMax ?? null, joinSep, nameSet, ctx.plan.noCommit ? holdsCommitGuard : null);
  if (cont.joined) flags.add('cont-join');
  if (cont.cut) flags.add('cont-cut');
  if (cont.joined || cont.cut) lines = cont.lines;
  step('shape', lines);
  const assistantesePre = assistanteseHits(lines, ctx.assistantese);

  // 4. idiolect, then the mode's own postprocess (§18: after idiolect; safety runs after it)
  const regen = ctx.isRegen ? 1 : 0;
  const banter = ctx.plan.ctxType === 'banter';
  lines = idiolect(lines, ctx.stats, ctx.lexicon, ctx.rng.fork('idiolect', regen, index), {
    banter,
    inlineEmojiMap: ctx.inlineEmojiMap,
    // G9: the person's P(« ? » | a message opening on an interrogative word)
    qGivenInterrog: ctx.realRates?.qGivenInterrog ?? null,
  });
  step('idiolect', lines);
  if (ctx.mode?.postprocess) {
    lines = ctx.mode.postprocess(lines, ctx.modeCtx ?? {}).map((l) => l.trim()).filter(Boolean);
    step('mode', lines);
  }
  if (lines.length === 0) return invalid('empty');
  // G7 (G6 REPORT P0 item 4): the plan's laugh and emoji draws, at the person's real reply rates, hold on the candidate
  // (a laugh it did not draw is cut at a line's edge, inside a sentence it rejects; a drawn one is added; emojis alike)
  const pf = applyPlanForms(lines, ctx.plan, {
    laughForms: ctx.stats.laughs.forms, banter, rng: ctx.rng.fork('forms', regen, index),
    // G9: the person's recent emoji repertoire (post/forms.js styleRates), else step 05's
    emojis: sendableEmojis(ctx.realRates?.emojis?.length ? ctx.realRates.emojis : ctx.stats.emoji.repertoire, ctx.guildEmojis),
    laughAt: ctx.realRates?.laughAt ?? null,
    // G9: an emote may be a message of its own within the claim's reserved messages (no part of the plan)
    emojiRoom: emojiRoomOf(ctx),
    // G8: where the person's emojis sit; one message when the shape step made one; the case draw of a moved emoji's line
    // G11: the messages of the multi-message catch-up (shapePlan)
    emojiAt: ctx.realRates?.emojiAt ?? null, parts: oneMessage ? 1 : shapePlan.parts, lowerStart: ctx.stats.casing.lowerStart,
    // a laugh / an emoji step 5 would cut again (a formula at quota) is never added (only computed when one may be)
    blocked: ctx.plan.laugh === true || /** @type {PlanA11} */ (ctx.plan).emoji === true
      ? formulasAtQuota(ctx.ownOutputs ?? [], ctx.lexicon).map((t) => compileTic(t.regex)).filter((re) => re !== null)
      : [],
    // G7 repair 1: on the regeneration a laugh that cannot be cut is kept rather than costing a silence
    lastCall: Boolean(ctx.isRegen),
    // G8 B: with the session casing (it redraws every message start last), a drawn laugh may go in front
    startOk: Boolean(ctx.casing?.model),
    names: new Set([...namesOf([ctx.firstName, ...(ctx.labels ?? [])])].map(fold)),
  });
  // G8 repair 2: `laugh-cut` kept too (the eval traces what undid a message: DEV check n° 2 §4)
  // G9: the drawn emoji swapped in or added too
  for (const f of pf.flags) if (f === 'laugh-only' || f === 'laugh-kept' || f === 'laugh-cut' || f === 'emoji-moved' || f === 'emoji-swap' || f === 'emoji-add') flags.add(f);
  if (pf.reject) return rejected(pf.reject, lines);
  lines = pf.lines;
  step('forms', lines);
  // A11.1: the planner draws `emoteOnly` at the person's real rate (like gifOk); an emote alone outside that draw is
  // rejected (no draw — no index to measure the rate on — leaves it to the repetition cap). G7 repair 1: a GIF with an
  // emote is the GIF form (formOfLines), not an emote alone — DEV check n° 1 rejected the drawn GIF of a reply for it
  if (/** @type {PlanA11} */ (ctx.plan).emoteOnly === false && formOfLines(lines) === 'emote') return rejected('emote-only', lines);
  // A11.2 / REPORT2 §4c: never "je suis un bot / une IA" out of the blue; only when bots came up in the last 5 turns
  if (metaBot(lines, ctx)) return rejected('meta-bot', lines);
  // G14 (live test 2026-10-18: a persona apologized for the bots' technical and moral limits): never out of the person —
  // no speaking as a bot / an AI, no excuse of limits, no rules explained, whatever the topic; a claim of being a bot
  // while bots are the topic (post/character.js). A denial and the gaming slang pass
  const brk = characterBreak(lines.filter((l) => !isGifSlot(l)), { botTopic: botTopicOf(ctx) });
  if (brk) {
    flags.add(`character:${brk}`);
    return rejected('character', lines);
  }
  // G15 (A16 extended; live test 2026-10-20: « useless bots », « the bot mocking me ») — nobody called a bot, nor the
  // others « les bots », while the humans do not talk about bots (post/character.js callsBot)
  if (!humansTalkBots(ctx) && callsBot(lines.filter((l) => !isGifSlot(l)))) return rejected('calls-bot', lines);

  // 5. repetition
  const names = namesOf([ctx.firstName, ...(ctx.labels ?? [])]);
  const rep = repetitionCheck(lines, {
    ownOutputs: ctx.ownOutputs, channelTexts: ctx.channelTexts, recentTexts: ctx.recentTexts, twinTexts: ctx.twinTexts,
    lexicon: ctx.lexicon, realRates: ctx.realRates, names, lastCall: Boolean(ctx.isRegen), forceCut: Boolean(ctx.forceCut),
    // G11: a real short reply of the person (the last resort): no tic quota, formulas within the A12.2 gate
    realShort: Boolean(ctx.realShort),
  });
  lines = rep.lines;
  // G10: the noCommit last resort cut a formula out of its line (repetition.js forceCutFormulas; data ids)
  for (const id of rep.formulaForced ?? []) flags.add(`formula-forced:${id}`);
  // G8: the opener formulas over quota cut instead of a regeneration (data ids)
  for (const id of rep.openerCuts ?? []) flags.add(`opener:${id}`);
  // G8 repair 2: the messages of a formula over quota dropped instead of a regeneration; a tic removed at a line's edge
  for (const id of rep.formulaLineCuts ?? []) flags.add(`formula-line:${id}`);
  if (rep.ticCut) flags.add('tic-cut');
  // G9: the sentences holding a formula over quota dropped (an infinitive opener cut instead of a regeneration)
  if (rep.sentenceCut) flags.add('formula-sentence');
  step('repetition', lines);
  if (rep.reject) {
    // G7: which formula was over quota (a data id, never text): the regeneration cue names it, the meta counts it
    // (G7 repair 1: every one the candidate holds, the first one first)
    for (const id of rep.ticIds ?? (rep.ticId ? [rep.ticId] : [])) flags.add(`tic:${id}`);
    return { ...rejected(rep.reject, lines), rep: rep.rep };
  }
  // G6 REPORT §4d: a year / a clock time none of the last 15 messages names, once the persona reached its real rate
  // (step 15 `lexicon.dates`) over its known own outputs. G7 DEV check n° 2: each dated line of the candidate is one
  // use (the eval gate counts lines); on the regeneration the lines in excess are cut when words are left (`date-cut`)
  const dt = trimInventedDates(lines, {
    recentTexts: ctx.recentTexts ?? ctx.channelTexts, ownOutputs: ctx.ownOutputs, rates: ctx.lexicon?.dates ?? null,
    lastCall: Boolean(ctx.isRegen),
  });
  if (dt.reject) return { ...rejected('invented-date', lines), rep: rep.rep };
  if (dt.cut) {
    flags.add('date-cut');
    lines = dt.lines;
  }
  // G7 (G6 REPORT §4 item 5): no message ends on a dangling function word ("Prénom qui"), whatever cut it there — the
  // model's stop, a tic, a laugh or an emoji removed at the end of a line: such a line goes, or the candidate when no
  // other line is left (post/dangling.js)
  const dg = dropDangling(lines, isGifSlot, { names });
  if (dg.dangling) return { ...rejected('dangling', lines), rep: rep.rep };
  if (dg.dropped) {
    flags.add('dangling');
    lines = dg.lines;
  }
  // G8: a tic or a laugh cut from the start of a line may have left an emoji there: moved again
  const placed = placeEmojis(lines, {
    at: ctx.realRates?.emojiAt ?? null, parts: emojiRoomOf(ctx), u: ctx.rng.fork('emoji-place', regen, index).u(),
    lowerStart: ctx.stats.casing.lowerStart, uCase: ctx.rng.fork('emoji-case', regen, index).u(),
  });
  if (placed.moved) {
    flags.add('emoji-moved');
    lines = placed.lines;
  }
  // G8 (G7 REPORT §6.2): an echo line goes; the persona's echo share stays within 1.3 × the person's (post/echo.js)
  const eb = echoBudget(lines, ctx.lastText, {
    realShare: ctx.realRates?.echo ?? null, ledger: ctx.echoLedger ?? null, lastCall: Boolean(ctx.isRegen),
  });
  if (eb.reject) return { ...rejected('echo', lines), rep: rep.rep, echo: eb.share };
  if (eb.lineCut) flags.add('echo-line');
  if (eb.cut) flags.add('echo-cut');
  lines = eb.lines;
  // G8 (G7 §2, the assistant-tone replies): the lexicon's phrases at the person's real rate at most
  const as = assistanteseQuota(lines, assistantesePre, ctx);
  if (as.reject) return { ...rejected('assistantese', lines), rep: rep.rep, echo: eb.share };
  if (as.cut) {
    flags.add('assistantese-cut');
    lines = as.lines;
  }
  // G9 (G8 REPORT §5.2 / §7 item 1): the recurring motifs at the person's rate (post/motifs.js) — the messages holding
  // them go when the rest stands, else the candidate is rejected (the regeneration's short reaction, then the composer's
  // no-survivor fallback)
  const mo = motifQuota(lines, motifCtx(ctx));
  if (mo.reject) return { ...rejected('motif', lines), rep: rep.rep, echo: eb.share };
  if (mo.cut) {
    // G9 repair 2: the sentence before the message (`motif-sentence`)
    flags.add(mo.sentence ? 'motif-sentence' : 'motif-line');
    lines = mo.lines;
  }
  // G9 (G9 diags P1 §6, P3 §4, P8 §3, P7 §1, P9 §5): a word of the bible the person seldom writes, that
  // the conversation does not hold, stays within the person's rate (post/lore.js)
  const lo = loreQuota(lines, loreCtx(ctx));
  if (lo.reject) return { ...rejected('lore', lines), rep: rep.rep, echo: eb.share };
  if (lo.cut) {
    // G9 repair 2: the sentence before the message (`lore-sentence`)
    flags.add(lo.sentence ? 'lore-sentence' : 'lore-line');
    lines = lo.lines;
  }
  // G8 review: the steps below change the lines after step 5's formula quotas — a tic added in front, an opener cut —
  // and may bring a formula over its quota ("bah" is a word formula of its own, a name in front of "qui…" is the
  // "Prénom qui" caption, "bah t'as vu" cut to "t'as vu" opens on another formula): what they make must pass step 5
  // again, untouched, or it is not done
  /** @param {string[]} ls */
  const passesStep5 = (ls) => {
    const r = repetitionCheck(ls, {
      ownOutputs: ctx.ownOutputs, channelTexts: ctx.channelTexts, recentTexts: ctx.recentTexts, twinTexts: ctx.twinTexts,
      lexicon: ctx.lexicon, realRates: ctx.realRates, names, noLineDrop: true,
    });
    return !r.reject && !r.openerCuts?.length && r.lines.length === ls.length && r.lines.every((l, i) => l === ls[i]);
  };
  // G8 B: a tic the persona uses below the person's real rate (an interjection, a name in front: post/tics.js)
  // G11: never into one of the person's own short replies (the last resort sends it as the person wrote it)
  const folded = new Set([...names].map(fold));
  const ins = ctx.realShort ? { lines, added: null } : insertTic(lines, {
    tics: ctx.realRates?.insertTics ?? null, ownOutputs: ctx.ownOutputs, personaKey: ctx.lexicon?.personId ?? ctx.firstName,
    addressee: ctx.addressee ?? null, names: folded, accept: passesStep5,
  });
  if (ins.added) {
    flags.add(`tic-add:${ins.added}`);
    lines = ins.lines;
  }
  // G8 B: no first word over-used against the person's top-3 share (cut when it leaves cleanly)
  // G11 (G10 REPORT §4: one persona's short last resort rejected by the rare-opener rule, 2 silences): the opener rules
  // never judge one of the person's own short replies
  const od = ctx.realShort ? { lines, reject: false, cut: false, kept: false } : openerDiversity(lines, {
    ownOutputs: ctx.ownOutputs, top3: ctx.realRates?.openerTop3 ?? null, names: folded, lastCall: Boolean(ctx.isRegen),
    accept: passesStep5,
  });
  if (od.reject) return { ...rejected('opener-div', lines), rep: rep.rep, echo: eb.share };
  if (od.cut) flags.add('opener-div-cut');
  if (od.kept) flags.add('opener-div-kept');
  lines = od.lines;
  // G9 (G9 diag P1 §2, P2 §3): no first word over 2 × the person's share of it (one use always allowed): cut when
  // it leaves cleanly, else kept — rejected only for a word alien to the person (post/tics.js openerWordQuota)
  // G10 (G9 REPORT §2): with the person's TRAIN opener table (stats.openers, step 05), a rare opener — first word or first
  // two words — stays within twice the person's rate over the known history: cut when it leaves cleanly, else rejected
  // (`opener-rare`, a short reaction then the composer's last resort), on the last call too; the noCommit last resort
  // (`forceCut`) cuts it instead (post/tics.js openerQuota)
  const table = ctx.realRates?.openers ?? null;
  const ow = ctx.realShort ? { lines, reject: false, cut: 0, forced: 0, kept: false }
    : table
    ? openerQuota(lines, {
      ownOutputs: ctx.ownOutputs, table, names: folded, lastCall: Boolean(ctx.isRegen), force: Boolean(ctx.forceCut), accept: passesStep5,
      // a person's name or alias in front (the people of the server): the person spoken to, no opener tic
      isName: ctx.mentions ? (w) => ctx.mentions?.resolve(w) != null : null,
    })
    : { ...openerWordQuota(lines, {
      ownOutputs: ctx.ownOutputs, shares: ctx.realRates?.firstWords ?? null, names: folded, lastCall: Boolean(ctx.isRegen), accept: passesStep5,
    }), forced: 0 };
  if (ow.reject) return { ...rejected(table ? 'opener-rare' : 'opener-word', lines), rep: rep.rep, echo: eb.share };
  if (ow.cut) flags.add('opener-word-cut');
  if (ow.forced) flags.add('opener-forced');
  if (ow.kept) flags.add('opener-word-kept');
  lines = ow.lines;
  // G8 review: an opener cut there may leave an emoji in front of the line ("ouais 😂 grave" → "😂 grave"): moved again
  if (od.cut || ow.cut || ow.forced) {
    const again = placeEmojis(lines, {
      at: ctx.realRates?.emojiAt ?? null, parts: emojiRoomOf(ctx), u: ctx.rng.fork('emoji-place', regen, index).u(),
      lowerStart: ctx.stats.casing.lowerStart, uCase: ctx.rng.fork('emoji-case', regen, index).u(),
    });
    if (again.moved) {
      flags.add('emoji-moved');
      lines = again.lines;
    }
  }
  // G8 repair 2: the plan's messages hold — a reply in fewer messages than the plan asks (within what the claim
  // reserved and the multi-message quota) is split at a sentence end or a clause boundary whose new messages pass step 5
  // untouched (shape.js fillParts)
  // G11: the messages of the multi-message catch-up too (shapePlan) — never a split of a plan of 1–3 words the model wrote
  // in one line (G8 repair 2: such splits never read as the person's)
  const wanted = oneMessage || (shapePlan !== ctx.plan && ctx.plan.bucket === 'XS') ? 1
    : Math.min(MAX_PARTS, shapePlan.parts, ctx.maxParts ?? MAX_PARTS);
  if (wanted >= 2 && lines.length < wanted) {
    // a new message must also keep clear of the echo line rule (a piece made only of the other's words)
    // G9: and no new message longer than the person's continuations (a split never makes a setup and its punchline)
    const accept = (/** @type {string[]} */ ls) => passesStep5(ls) && !echoBudget(ls, ctx.lastText, {}).lineCut
      && continuationsFit(ls, ctx.realRates?.contMax ?? null);
    // G11: and before a clause opening on its subject in an unpunctuated line (shape.js subjectCuts)
    // G11 review (A10.4 f): not under a noCommit plan — « je passe ce soir » / « on verra » would put the hedge in a later
    // message the Director may cancel (S2); the G8 / G9 splits stay as in G10
    const fp = fillParts(lines, wanted, { accept, maisWords: ctx.stats.length.words[Q75] ?? 10, names, subjects: !ctx.plan.noCommit });
    if (fp.split) {
      flags.add('parts-split');
      lines = fp.lines;
    }
  }
  // G11: a reply of several messages the catch-up kept or made under a plan of one (a trace: no text)
  if (shapePlan !== ctx.plan && lines.filter((l) => !isGifSlot(l)).length >= 2) flags.add('multi-catchup');
  // G11 (G10 REPORT §3: one persona's final period on 50 of 72 lines for 27 of 71 real, « ! » 2 for 25, « … » 0 for 13):
  // each message's final mark drawn at the person's TRAIN shares (post/endmarks.js), when it brings no formula the lines
  // did not hold (the quotas ran on the lines as they were)
  const fm = applyFinalMarks(lines, ctx.realRates?.finalMarks ?? null, ctx.rng.fork('final-marks', regen, index), {
    accept: (ls) => noNewFormula(lines, ls, ctx.lexicon ?? null), ownOutputs: ctx.ownOutputs ?? null,
  });
  if (fm.changed) {
    flags.add('end-mark');
    lines = fm.lines;
  }
  // G8 B: the session casing, last (nothing after this moves a message's first letter)
  if (ctx.casing?.model) lines = applySessionCasing(lines, ctx.casing, ctx.rng.fork('casing', regen, index));

  // 6. local safety
  const verdict = ctx.checkLocal(lines.join('\n'));
  step('safety', lines);
  if (!verdict.ok) return rejected(`safety:${verdict.category ?? 'local'}`, lines);

  // 7. anticopy
  const copy = anticopy(lines, { copyset: ctx.copyset, shots: ctx.shots });
  step('anticopy', lines);
  if (copy) return rejected(copy, lines);

  // 8. score (echo: the words taken from the message answered, above the person's own share, REPORT2 P1 item 8; G8:
  // above what the persona's echo budget has left of it, when the budget applies)
  const real = ctx.realRates?.echo;
  const free = ctx.echoLedger && Number.isFinite(real)
    ? Math.min(/** @type {number} */ (real), Math.max(0, echoAllowance(ctx.echoLedger, real))) : real;
  const echo = echoExcess(lines, ctx.lastText, free);
  const score = scoreBreakdown({ lines, ticOver: rep.ticOver, rep: rep.rep, assistantese: assistantesePre, echo }, {
    stats: ctx.stats, plan: ctx.plan, charLm: ctx.charLm, serverLm: ctx.serverLm, assistantese: ctx.assistantese,
    weights: ctx.scoreWeights,
  });
  step('score', lines);
  if (score.assistantese > 0) flags.add('assistantese');
  const words = lines.filter((l) => !isGifSlot(l)).reduce((s, l) => s + countWords(l), 0);
  if (bucketIndex(bucketOf(words)) > bucketIndex(ctx.plan.bucket) + 1) flags.add('long');
  return make({ lines, ticOver: rep.ticOver, rep: rep.rep, score, S: score.S, echo: eb.share });
}

/**
 * G8 (G7 REPORT §2: two assistant-tone replies of one persona — with n = 1 and no threshold_P the score's penalty never
 * removed a candidate): a candidate holding a phrase of the assistantese lexicon passes only within the person's real
 * rate of such replies (`realRates.assistantese`, the index units), counted over the persona's known outputs like a
 * formula (floor(1.5 × rate × (N + 1)), no minimum); over it, the lines holding one go when other words are left
 * (`assistantese-cut`), else the candidate is rejected (`assistantese`). Unknown rate (no index): no rule (the score's
 * penalty only, as before).
 * @param {string[]} lines
 * @param {number} pre  hits counted before idiolect (dropping « ne » turns « n'hésite pas » into « hésite pas »)
 * @param {PostContext} ctx
 * @returns {{ lines: string[], reject: boolean, cut: boolean }}
 */
function assistanteseQuota(lines, pre, ctx) {
  const rate = ctx.realRates?.assistantese;
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return { lines, reject: false, cut: false };
  const terms = withNeDropped(ctx.assistantese);
  const perLine = lines.map((l) => (isGifSlot(l) ? 0 : assistanteseHits([l], terms)));
  const hits = perLine.reduce((s, n) => s + n, 0);
  if (hits === 0 && pre === 0) return { lines, reject: false, cut: false };
  const history = (ctx.ownOutputs ?? []).slice(-FORMULA_WINDOW);
  const used = history.filter((o) => assistanteseHits([o], terms) > 0).length;
  if (used + 1 <= formulaAllowance(rate, history.length + 1)) return { lines, reject: false, cut: false };
  const kept = lines.filter((l, i) => perLine[i] === 0);
  if (hits > 0 && kept.some((l) => !isGifSlot(l) && /[\p{L}\p{N}]/u.test(l)) && assistanteseHits(kept, terms) === 0) {
    return { lines: kept, reject: false, cut: true };
  }
  return { lines, reject: true, cut: false };
}

/**
 * G11: whether `next` holds no formula (a lexicon tic with a `mode`) on a message that `prev` did not already hold it on —
 * the final-mark draw (post/endmarks.js) never brings a formula the quotas did not see (a formula written with a « ! » or a
 * « … »). Same number of messages expected; otherwise false.
 * @param {readonly string[]} prev @param {readonly string[]} next @param {import('../types').Lexicon|null} lexicon
 */
function noNewFormula(prev, next, lexicon) {
  if (prev.length !== next.length) return false;
  for (const t of lexicon?.tics ?? []) {
    if (!t.mode) continue;
    const re = compileTic(t.regex);
    if (!re) continue;
    for (let i = 0; i < next.length; i++) {
      if (next[i] !== prev[i] && !isGifSlot(next[i]) && ticHit(re, next[i]) && !ticHit(re, prev[i])) return false;
    }
  }
  return true;
}

/**
 * G9 (G9 diag P2 §2: one person's emotes are a message of their own in 8 % of the replies, the bot's in 1 %): the
 * messages an emote may take a message of its own within — the claim's reserved ones (the Director sends plan.parts + 1 at
 * most), whatever the plan's text messages.
 * @param {PostContext} ctx
 */
function emojiRoomOf(ctx) {
  return Math.min(MAX_PARTS, ctx.maxParts ?? ctx.plan.parts + 1);
}

/**
 * G9: the motif quota's context (post/motifs.js) of a post context.
 * @param {PostContext} ctx
 * @returns {import('./motifs').MotifContext}
 */
function motifCtx(ctx) {
  return {
    ownOutputs: ctx.ownOutputs ?? [], ownReplyParts: ctx.ownReplyParts ?? null, rate: ctx.realRates?.motif ?? null,
    // G9 review: the topic is what the OTHERS wrote (channelTexts) — the persona's own turns of the channel are its last
    // outputs: with them, a pet phrase it wrote twice in this conversation freed itself the third time (live)
    context: ctx.channelTexts ?? ctx.recentTexts ?? [],
  };
}

/**
 * G9: the bible-word quota's context (post/lore.js) of a post context.
 * @param {PostContext} ctx
 * @returns {import('./lore').LoreContext}
 */
function loreCtx(ctx) {
  // the participants' labels too: a name of the window is never lore
  return {
    words: ctx.bibleWords ?? null, ownOutputs: ctx.ownOutputs ?? [], context: [...(ctx.recentTexts ?? ctx.channelTexts ?? []), ...(ctx.labels ?? []), ctx.firstName],
    // G9 repair 2: the set of words at the person's share of messages holding one
    share: ctx.realRates?.bibleShare ?? null,
  };
}

/** @type {WeakMap<object, string[]>} */
const GIF_EXCLUDE = new WeakMap();

/**
 * G8 B: the GIF keys the persona may not send again now (gifs.js recentGifKeys over its known outputs), once per context.
 * G10: with or without the person's reuse rate (a GIF of the last GIF_NO_REPEAT_WINDOW outputs is never sent again).
 * @param {PostContext} ctx
 */
function gifExcludeOf(ctx) {
  if (!ctx.ownOutputs?.length) return [];
  let out = GIF_EXCLUDE.get(ctx.ownOutputs);
  if (!out) {
    out = recentGifKeys(ctx.ownOutputs, ctx.realRates?.gifRepeat ?? null, ctx.gifs);
    GIF_EXCLUDE.set(ctx.ownOutputs, out);
  }
  return out;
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
/**
 * G14: the emote repair's context (post/emoteRepair.js): the persona's emotes step 10 resolves (its repertoire and recent
 * ones the guild can send) and the standard shortcodes (never repaired).
 * @param {PostContext} ctx
 * @returns {import('./emoteRepair').EmoteRepairContext}
 */
function emoteRepairCtx(ctx) {
  return {
    known: knownEmotes([...ctx.stats.emoji.repertoire, ...(ctx.realRates?.emojis ?? [])], ctx.guildEmojis),
    standard: { ...STANDARD_SHORTCODES, ...(ctx.inlineEmojiMap ?? {}) },
  };
}

/** The meta-bot rule looks at this many recent turns (REPORT2 §4c). */
const META_BOT_TURNS = 5;

/**
 * Bots or AI are the topic: a turn of the others' last META_BOT_TURNS mentions them (post/character.js mentionsBots;
 * G14: the « (bot) » label of a mention of a bot account is no mention of bots).
 * @param {PostContext} ctx
 */
function botTopicOf(ctx) {
  return (ctx.channelTexts ?? ctx.recentTexts ?? []).slice(-META_BOT_TURNS).some((t) => mentionsBots(t));
}

/**
 * G15: the humans talk about bots — one of their last META_BOT_TURNS turns mentions them (post/character.js mentionsBots,
 * the « (bot) » label of a mention aside); without `humanTexts`, the others' turns.
 * @param {PostContext} ctx
 */
function humansTalkBots(ctx) {
  return (ctx.humanTexts ?? ctx.channelTexts ?? ctx.recentTexts ?? []).slice(-META_BOT_TURNS).some((t) => mentionsBots(t));
}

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
  return !botTopicOf(ctx);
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
    && (form !== 'gif' || resolveGifs(c.lines.filter(isGifSlot), ctx.gifs, { exclude: gifExcludeOf(ctx) }).length > 0);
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
  // G7: the formulas over quota are named by their data label (flag `tic:<id>`)
  const labels = reasons.filter((r) => r.startsWith('tic:'))
    .map((r) => ctx.lexicon?.tics.find((t) => t.id === r.slice(4))?.label).filter((l) => typeof l === 'string');
  // G7 repair 1: a repeated short reply is quoted (DEV check n° 1: "sans te répéter" alone, the model wrote the same
  // two-word reply again at the regeneration and the claim went silent). The cue goes to the model only, never a log.
  const textOf = (/** @type {Candidate} */ c) => c.lines.filter((l) => !isGifSlot(l)).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ');
  const repeated = cands.filter((c) => c.reject === 'repeat').map(textOf).filter((t) => t && countWords(t) <= REPEAT_QUOTE_WORDS);
  // G7 repair 1: the reply rejected for a formula is quoted and asked again without it (DEV check n° 1 and its repair
  // run: the 3 remaining silences wrote the named formula again at the regeneration — "sans tes formules habituelles
  // (« X »)" and "n'utilise pas : « X »" kept it in 12 re-asks of 12, quoting the rejected reply removed it in 6 of 6)
  const overQuota = cands.filter((c) => c.reject === 'tic-quota').map(textOf).find((t) => t && countWords(t) <= QUOTA_QUOTE_WORDS) ?? null;
  // G8: a reply rejected for its echo is quoted too (the formula quote kept the formula out of the regeneration)
  const echoCand = cands.find((c) => c.reject === 'echo' && textOf(c) && countWords(textOf(c)) <= QUOTA_QUOTE_WORDS) ?? null;
  const echoed = echoCand ? textOf(echoCand) : null;
  // G8 repair 2: and its echoed words named (the quote alone: the same word again in 3 regenerations of 3)
  const echoWords = echoCand ? echoedWords(echoCand.lines, ctx.lastText) : [];
  // G8 B: the over-used first word of a reply rejected for its opener (the model's own word, to the model only)
  // G10: a rare opener's key (its first word or its first two words) for a reply rejected `opener-rare`
  const openers = cands.filter((c) => c.reject === 'opener-div' || c.reject === 'opener-word' || c.reject === 'opener-rare')
    .map((c) => (c.reject === 'opener-rare' && ctx.realRates?.openers
      ? openerQuota(c.lines, {
        ownOutputs: ctx.ownOutputs, table: ctx.realRates.openers, names: new Set([...namesOf([ctx.firstName, ...(ctx.labels ?? [])])].map(fold)),
        isName: ctx.mentions ? (w) => ctx.mentions?.resolve(w) != null : null,
      }).word
      : null) ?? c.lines.map(firstWordOf).find((w) => w !== null) ?? null).filter((w) => w !== null);
  // G8 repair 1: the reaction keeps the claim's plan only when the rejections cannot recur on the last call (the
  // composer's regeneration plan likewise, regenKeepsPlan); otherwise it is asked short
  const short = !regenKeepsPlan(cands, ctx.regenPlan);
  // G9: the recurring motifs of the replies rejected for them (generated words, to the model only)
  const motifs = cands.filter((c) => c.reject === 'motif').flatMap((c) => motifQuota(c.lines, motifCtx(ctx)).pairs);
  // G9: the bible words of the replies rejected for them (to the model only)
  const loreWords = cands.filter((c) => c.reject === 'lore').flatMap((c) => loreQuota(c.lines, loreCtx(ctx)).words);
  return {
    kind: 'regenerate',
    cueSuffix: buildRegenCue(reasons, labels, repeated, overQuota, echoed, /** @type {string[]} */ (openers), { short, echoWords, motifs, loreWords }),
    temperatureBump: ctx.regenTempBump ?? 0.1,
  };
}

/**
 * G8 repair 1: the rejections the claim's last call never repeats (a style draw kept there rather than a silence: a
 * laugh the plan did not draw, `laugh-kept`; an over-used opener, `opener-div-kept`). After them the regeneration keeps
 * the claim's plan — its length and messages, drawn from the person — since the same failure cannot cost the silence.
 * After any other one (a formula, an echo, a date, a repeat, a tic alone, too long…) the model, asked again at the same
 * length, mostly wrote the same failure again (DEV repair run with every plan kept, 84 cases: 12 regenerations saved of
 * 23, 10 silences; the short reaction on the same cases: 25 of 28, 2 silences), so the reaction is asked short (G8).
 */
const REGEN_KEEP_PLAN_REJECTS = Object.freeze(new Set(['laugh', 'opener-div', 'opener-word']));

/**
 * G8 repair 1: whether the regeneration keeps the claim's plan — some candidate was rejected, and (config
 * `generation.regenPlan`) `short`: every rejection is one the last call keeps (REGEN_KEEP_PLAN_REJECTS); `keep`: none
 * was too long for the plan (`long`). A moderation block (no candidate rejected) asks a short reaction either way.
 * @param {readonly { reject: string|null }[]} cands
 * @param {'short'|'keep'} [mode]  default 'short'
 */
function regenKeepsPlan(cands, mode = 'short') {
  const rejects = cands.map((c) => c.reject).filter((r) => r !== null);
  if (!rejects.length) return false;
  if (mode === 'keep') return !rejects.includes('long');
  return rejects.every((r) => REGEN_KEEP_PLAN_REJECTS.has(/** @type {string} */ (r)));
}

/** G7 repair 1: a repeated reply of at most this many words is quoted in the regeneration cue. */
const REPEAT_QUOTE_WORDS = 6;
/** G7 repair 1: a reply rejected for a formula of at most this many words is quoted in the regeneration cue. */
const QUOTA_QUOTE_WORDS = 40;

/** @param {string[]} xs */
function mostCommon(xs) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

/**
 * Reject reasons / flags → the French cue fragments appended to the final user message on regeneration. G8: the
 * regeneration asks for a short reaction (REGEN_LEAD), so 'long' needs no fragment of its own.
 */
const CUES = /** @type {const} */ ([
  [['assistantese'], "pas de formule d'assistant"],
  [['quotes'], 'pas de guillemets'],
  [['markdown', 'stage'], 'pas de mise en forme ni d’actions entre astérisques'],
  [['label', 'cut', 'scaffold'], 'juste ton message, sans nom devant'],
  [['repeat'], 'sans te répéter'],
  [['echo'], 'sans reprendre ce que les autres viennent de dire'],
  [['copy', 'copy-shot'], 'avec tes propres mots'],
  [['emote-only'], 'avec des mots, pas juste un emote'],
  [['meta-bot', 'calls-bot'], 'sans parler de bot ni d’IA'],
  // G14: a reply out of character (post/character.js)
  [['character'], 'comme le vrai le ferait, sans te présenter en bot ni parler de tes limites'],
  [['tic-quota'], 'sans tes formules habituelles'],
  [['invented-date'], 'sans date ni heure précise'],
  [['laugh-only'], 'avec des mots, pas juste un rire'],
  // G8 repair 1: a reply left with nothing once its tics over quota went (DEV repair run: twice in a row, uncued)
  [['tic-only'], 'avec des mots, pas juste une interjection'],
  [['laugh'], 'sans rire ni « mdr »'],
  [['dangling'], 'des phrases finies'],
  [['opener-div', 'opener-word', 'opener-rare'], 'commence ta phrase autrement'],
  // G9: a recurring motif over the person's rate (post/motifs.js), named after it
  [['motif'], 'sans reprendre tes expressions des messages d’avant'],
  // G9: a bible word the person seldom writes, out of the conversation (post/lore.js), named after it
  [['lore'], 'sans ressortir tes sujets fétiches'],
]);

/**
 * G8 (G7 REPORT §6.5: the regenerated replies fooled the judges at 0.10 against 0.18; the G7 cue asked to rewrite the
 * rejected reply, which kept it long and built): the regeneration asks for a spontaneous reaction, not a rewrite.
 * G8 repair 1 (DEV check n° 1: 33 % of the cases regenerated, every regeneration asked "en quelques mots" in one
 * message — 3.5 words against 6.4 at the first call, no reply of several messages —, the words fell short of the
 * person's for 9 personas and the replies of several messages for 4): the reaction keeps the claim's plan (its length
 * and messages, in the cue line) when the rejections cannot recur on the last call (regenKeepsPlan), else it is asked
 * short (REGEN_LEAD_SHORT).
 */
const REGEN_LEAD = 'Réagis plutôt à chaud';
/** G8: the regeneration's lead when it asks a short reaction (the composer's short plan then). */
const REGEN_LEAD_SHORT = 'Réagis plutôt en quelques mots, à chaud';
/** G9 repair 2: the short lead of a regeneration whose plan keeps several messages (regenCueFor). @param {number} parts */
const regenLeadMulti = (parts) => `Réagis plutôt à chaud, en ${parts} messages courts`;

/**
 * G9 repair 2 (G9 DEV check n° 2 replayed with its cues: the short regenerations whose plan kept 2 messages — the cue line
 * said « 2 messages » — came back in 2 messages 2 times in 13, the short lead « en quelques mots » won; the regenerations
 * that kept the claim's plan of ≥ 2 messages with the plain lead, 2 in 4): the short lead of a regeneration made for a plan of `parts` ≥ 2
 * messages (the composer's regeneration plan, shortReactionPlan) says them; the cue is unchanged otherwise.
 * @param {string} cueSuffix  noSurvivor's cue (buildRegenCue)
 * @param {number} parts  the regeneration plan's messages
 */
function regenCueFor(cueSuffix, parts) {
  if (!(parts >= 2) || !cueSuffix.includes(REGEN_LEAD_SHORT)) return cueSuffix;
  return cueSuffix.replace(REGEN_LEAD_SHORT, regenLeadMulti(parts));
}

/**
 * e.g. ['quotes'] → " Réagis plutôt à chaud, pas de guillemets." — the spontaneous reaction always (`o.short`: in a
 * few words), then the fragments of the reasons.
 * @param {string[]} reasons reject reasons and clean/shape flags of the failed candidates
 * @param {readonly string[]} [formulaLabels]  G7: labels of the formulas over quota, named after the tic-quota cue
 * @param {readonly string[]} [repeatTexts]  G7 repair 1: the short replies rejected as repeats, quoted after the repeat cue
 * @param {string|null} [quotaText]  G7 repair 1: a reply rejected for a formula: with the formulas' labels, it is quoted
 *   first (« Ta réponse « … » ne va pas. », which kept the formula out of the regeneration) and the short reaction is
 *   asked « sans … » the formulas (G8: no longer « réécris-la autrement »)
 * @param {string|null} [echoText]  G8: a reply rejected for its echo, quoted the same way (« Ta réponse « … » reprend ses
 *   mots. ») when no formula quote is there
 * @param {readonly string[]} [openerWords]  G8 B: the over-used first words of the replies rejected for their opener
 * @param {{ short?: boolean, echoWords?: readonly string[], motifs?: readonly string[], loreWords?: readonly string[] }} [o]  G8 repair 1: `short` — the regeneration asks a short
 *   reaction (not regenKeepsPlan): in a few words. G8 repair 2: `echoWords` — the words a reply rejected for its echo
 *   took from the message answered, named after the echo fragment (« sans reprendre … (pas « X ») »). G9: `motifs` — the
 *   recurring word pairs of a reply rejected for them (post/motifs.js), named after the motif fragment
 */
function buildRegenCue(reasons, formulaLabels = [], repeatTexts = [], quotaText = null, echoText = null, openerWords = [], o = {}) {
  const set = new Set(reasons);
  const named = [...new Set(formulaLabels)].slice(0, 3);
  const quoted = [...new Set(repeatTexts)].slice(0, 2).map((t) => `« ${t} »`);
  const openers = [...new Set(openerWords)].slice(0, 2).map((t) => `« ${t} »`);
  const echoWords = [...new Set(o.echoWords ?? [])].slice(0, 3).map((t) => `« ${t} »`);
  const motifs = [...new Set(o.motifs ?? [])].slice(0, 3).map((t) => `« ${t} »`);
  const loreWords = [...new Set(o.loreWords ?? [])].slice(0, 3).map((t) => `« ${t} »`);
  const rewrite = Boolean(quotaText && named.length && set.has('tic-quota'));
  const parts = CUES.filter(([keys]) => keys.some((k) => set.has(k)))
    .map(([keys, text]) => {
      const k = /** @type {readonly string[]} */ (keys);
      if (k.includes('tic-quota') && named.length) return rewrite ? `sans ${named.join(', ')}` : `${text} (${named.join(', ')})`;
      if (k.includes('repeat') && quoted.length) return `${text} (pas ${quoted.join(' ni ')})`;
      if (k.includes('opener-div') && openers.length) return `${text} (pas par ${openers.join(' ni ')})`;
      if (k.includes('echo') && echoWords.length) return `${text} (pas ${echoWords.join(' ni ')})`;
      if (k.includes('motif') && motifs.length) return `${text} (pas ${motifs.join(' ni ')})`;
      if (k.includes('lore') && loreWords.length) return `${text} (pas ${loreWords.join(' ni ')})`;
      return text;
    });
  const head = rewrite ? ` Ta réponse « ${quotaText} » ne va pas.`
    : echoText && set.has('echo') ? ` Ta réponse « ${echoText} » reprend ses mots.` : '';
  return `${head} ${[o.short ? REGEN_LEAD_SHORT : REGEN_LEAD, ...parts].join(', ')}.`;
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

  // 9. gifs (G8 B: a GIF sent within the known outputs only within the person's reuse rate)
  lines = resolveGifs(lines, ctx.gifs, { exclude: gifExcludeOf(ctx) });
  step('gifs', lines);
  // 10. emojis
  // G14: no malformed emote token left (post/emoteRepair.js; the candidate's were repaired after step 2)
  lines = repairEmotes(lines, emoteRepairCtx(ctx)).lines;
  // G9: the recent repertoire's emojis resolve too (the post pipeline draws them)
  lines = resolveEmojis(lines, ctx.guildEmojis, [...ctx.stats.emoji.repertoire, ...(ctx.realRates?.emojis ?? [])], { inlineEmojiMap: ctx.inlineEmojiMap });
  step('emojis', lines);
  // 11. mentions
  /** @type {MentionContext} */
  const mctx = ctx.mentions ?? { resolve: () => null, mentionRate: 0 };
  const m = resolveMentions(lines, { ...mctx, lowercaseNames: mctx.lowercaseNames ?? ctx.stats.casing.lowerStart >= 0.5 });
  lines = m.lines;
  step('mentions', lines);
  if (lines.length === 0) return { ok: false, reason: 'empty' };
  // G7: an emote the guild cannot send was just removed — a line it ended ("Prénom qui :emote:") must not dangle
  const dg = dropDangling(lines, (l) => /^https?:\/\/\S+$/.test(l), { names: namesOf([ctx.firstName, ...(ctx.labels ?? [])]) });
  if (dg.dangling) return { ok: false, reason: 'dangling' };
  lines = dg.lines;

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
      maxParts: Math.min(MAX_PARTS, ctx.plan.parts + 1, ctx.maxParts ?? MAX_PARTS),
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
    candidates: cands.map((c) => ({
      index: c.index, kind: c.kind, reject: c.reject, S: Number.isFinite(c.S) ? c.S : null, flags: c.flags,
      // G8: the echo share (a number) — the composer adds the sent one to the persona's echo ledger
      ...(c.echo !== undefined ? { echo: c.echo } : {}),
    })),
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

module.exports = {
  STEPS, runCandidate, selectCandidates, finalize, postProcess, buildRegenCue, regenKeepsPlan, regenCueFor, REGEN_KEEP_PLAN_REJECTS,
  REGEN_LEAD, REGEN_LEAD_SHORT,
};
