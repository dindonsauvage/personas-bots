'use strict';
/**
 * Composer (SPEC §5 step 5, §13.2, §14): one claim → what the persona sends.
 *
 *   window (transcript) → memory → retrieval (1 embed, BM25 fallback) → prompt (§10) → persona call, n candidates
 *   → post pipeline (WP6: steps 1–8 per candidate, best-of-n, steps 9–13 on the winner) → one regeneration when no
 *   candidate survives (temperature + bump, cue suffix from the reject reasons) → speak | react | silence.
 *
 * Persona call (§13.2): route `replyAddressed` for an addressed claim (the reply route when it is null), else
 * `reply`; model = persona.llm.model ?? the route's; temperature persona ?? generation (then mode.generationParams);
 * n = persona.llm.n ?? generation.n when the provider supports `n`, else 1; penalties from `generation`;
 * max_tokens = clamp(ceil(1.3 × p99 tokens), min, max); stop ["\n\n", "\n—", "\n#"]; `seed` only when the caller
 * gives one (sim/eval); priority 0 for addressed replies, 1 other replies, 2 late answers and initiative.
 * A truncated choice (finish length/model_length) loses its last line in the pipeline.
 *
 * G7 repair 1: before the prompt, the plan's laugh / emoji draws are balanced over the persona's own earlier replies
 * (post/forms.js balancePlanForms: the person's share holds over a few replies, not only on average); `meta.forms`
 * gives the draws the pipeline enforced. G8 repair 2: the length bucket too (balanceLength, post/forms.js
 * balancedBucket: the persona's mean words per reply against the person's), first; and when the claim's last call
 * leaves no survivor, the first answer is judged again by the last call's rules (no further call, A8.4).
 *
 * Failure always means silence: an LLM error (budget, breaker, 429…), a moderation outage, an unexpected error.
 * Nothing here logs or returns text in `meta`: ids, reasons and numbers only.
 *
 * AMENDMENTS A8:
 * - A8.4: at most `deps.maxPersonaCalls` persona calls (default 2; the Director gives what is left of the claim's
 *   budget of 2): with only one left, no survivor means silence instead of a regeneration.
 * - A8.5: threshold_P is `stats.scoreThreshold` when the pipeline wrote it, else none (the best non-rejected candidate).
 * - A8.6: retrieval gets the live channel kind (`deps.channel.kind`, core/channelKinds.js).
 * - A8.9: an initiative claim asks memory for the channel's summary whatever the window (`includeSummary`).
 *
 * Initiative (§16, WP17): an opener's cue gets the Director's one-line hint (memory hook or seed, `deps.initiative.cue`),
 * and its mentions are restricted to the one ping the Director drew (a human active in the last 24 h, at the persona's
 * opener ping rate); without one, an opener pings nobody (names stay plain).
 */
const { LlmError } = require('../llm/errors');
const { isTruncated } = require('../llm/providers/common');
const { postProcess, regenKeepsPlan, regenCueFor } = require('../post/pipeline');
const { checkLocal, checkModeration } = require('../safety/safety');
const { LEXICONS } = require('../core/lexicons');
const { isRenderable } = require('../core/render');
const { isSpeech } = require('../core/scene');
const { changesSubject, anchorContext, namesOf, contentStems } = require('../core/topic');
const { nullLogger } = require('../obs/log');
const { buildMessages, peopleInWindow, windowFoldedOf, reasonText, gifFavourites } = require('./promptBuilder');
const { promisesGif } = require('./gifPromise');
const { keyText } = require('./retrieval');
const { formOfPlan, countWords } = require('../post/text');
const { lengthLimit, BUCKET_UPPER } = require('../post/shape');
const { emoteCapReached, formulasAtQuota, compileTic, ticHit, FORMULA_WINDOW, TIC_WINDOW } = require('../post/repetition');
const { balancePlanForms, formHistory, emoteHistory, sessionCasing, balancedBucket, replyWords, DEFAULT_BUCKET_WORDS } = require('../post/forms');
const { recordEcho } = require('../post/echo');
const { motifsAtQuota } = require('../post/motifs');
const { openersAtQuota, rareOpenersAtQuota, OPENER_HINT } = require('../post/tics');
const { drawShortForms, drawWiderShortForms, commitFree } = require('../post/fallback');
const { laughRe } = require('../post/idiolect');
const { drawEmoji } = require('../core/reactions');
const { replyFormRates, bucketProbs, shiftBuckets, drawIndex, BUCKETS } = require('./planner');

/** A plan with the planner's A11.1 `emoteOnly` draw (planner.js PlanA11). @typedef {import('../types').Plan & { emoteOnly?: boolean }} PlanForm */

/**
 * The plan asking for words: no GIF, and no emote alone when one was drawn.
 * @template {PlanForm} P @param {P} p @returns {P}
 */
const asText = (p) => ({ ...p, gifOk: false, ...(p.emoteOnly ? { emoteOnly: false } : {}) });

/** @typedef {import('../types').Claim} Claim */
/** @typedef {import('../types').ComposeResult} ComposeResult */
/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').Mode} Mode */
/** @typedef {import('../types').ModeContext} ModeContext */
/** @typedef {import('../types').MemoryBlock} MemoryBlock */
/** @typedef {import('../types').ReactClass} ReactClass */
/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../types').GlobalConfig} GlobalConfig */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../core/people').People} People */
/** @typedef {import('../llm/types').ChatOptions} ChatOptions */
/** @typedef {import('../llm/types').ChatResult} ChatResult */
/** @typedef {import('../llm/types').CallOptions} CallOptions */
/** @typedef {import('../llm/types').ChatMessage} ChatMessage */
/** @typedef {import('../post/pipeline').PostContext} PostContext */
/** @typedef {import('../post/pipeline').PostMeta} PostMeta */
/** @typedef {import('../post/pipeline').RawChoice} RawChoice */
/** @typedef {import('../post/emojis').GuildEmojis} GuildEmojis */
/** @typedef {import('./persona').PersonaRuntime} PersonaRuntime */
/** @typedef {import('./retrieval').RetrievedShot} RetrievedShot */
/** @typedef {import('./promptBuilder').PromptBudgets} PromptBudgets */
/** @typedef {import('./promptBuilder').BuildMeta} BuildMeta */

/** §13.2 stop sequences. */
const STOP = Object.freeze(['\n\n', '\n—', '\n#']);
/** A8.4: persona calls per claim (the Director passes what is left). */
const DEFAULT_MAX_CALLS = 2;
const PIN_ADDRESSING_MAX_AGE_MS = 2 * 3_600_000;
const PIN_ADDRESSING_MAX = 3;
/**
 * own: the persona's own outputs read from the store (else the transcript's own turns), oldest first: the whole known
 * history the G7 formula quota counts over (post/repetition.js FORMULA_WINDOW); every other rule slices its own window.
 */
const HISTORY = Object.freeze({ own: FORMULA_WINDOW, channel: 15, twin: 20, recentAuthors: 20 });
/**
 * G7: formulas at quota named in the per-call hint, at most (those whose use would cost a regeneration first). G7
 * review: 8 (was 4) — on the DEV replay (fx-dev-l3-n1 recomposed with the stub) the 4 first names covered 76 % of the
 * first-call `tic-quota` rejects, 8 with the pressure order 94 %; with a model that obeys the names, the silences fell
 * from 8.1 % to 5.7 % of the cases. Naming may also prime a formula: the eval triples keep the names (`scores.hinted`).
 */
const HINT_FORMULAS = 8;
/** G7 review: each recorded rejection first multiplies the persona's formula pressure by this (recent ones weigh most). */
const PRESSURE_DECAY = 0.9;
/**
 * G9: the pressure a formula needs for the first call's hint to name it (a single rejection decays below it after 13 more
 * recorded calls).
 */
const PRESSURE_MIN = 0.25;

/**
 * G8 repair 1: labels the regeneration's hint names at most, the opener formulas first (hintedFormulas `regen`). DEV
 * check n° 1 and the repair run: the 6 regenerations that went silent on a formula all wrote an opener formula, 4 of
 * them one the hint had not named (a short reaction opens on a discourse word; the lexicon order put those openers past
 * the 8th label).
 */
const REGEN_HINT_FORMULAS = 12;

/**
 * The at-quota formulas the hint names, in order (see formulaHint), at most HINT_FORMULAS distinct labels.
 * @param {readonly import('../types').LexiconTic[]} atQuota
 * @param {ReadonlyMap<string, number>|null} [pressure]
 * @param {ReadonlySet<string>|null} [exclude]
 * @param {{ regen?: boolean, written?: ReadonlySet<string>|null }} [o]  G8 repair 1: the regeneration's hint — the
 *   opener formulas first (after the pressure), at most REGEN_HINT_FORMULAS labels. G9: `written`, the formulas of
 *   the persona's recent outputs (recentlyWritten); the first call names only those and the pressured ones
 * @returns {import('../types').LexiconTic[]}
 */
function hintedFormulas(atQuota, pressure = null, exclude = null, o = {}) {
  const p = (/** @type {import('../types').LexiconTic} */ t) => pressure?.get(t.id) ?? 0;
  const opener = (/** @type {import('../types').LexiconTic} */ t) => (o.regen && t.kind === 'opener' ? 1 : 0);
  // G9 (G9 diag P1 §2, P2 §3, P3 §6: the first call's hint named 8 to 10 formulas at nearly every call — the
  // person's own common openers, « at quota » only because a short history allows none yet —, and the model moved to
  // openers the person never uses): the first call names a formula only under pressure — the model wrote it and it was
  // rejected or cut (`pressure`), or it is in the persona's recent outputs (`o.written`). The regeneration's hint is
  // unchanged (G8 repair 1: after a failure, the openers first).
  const pressured = (/** @type {import('../types').LexiconTic} */ t) => o.regen || p(t) >= PRESSURE_MIN || Boolean(o.written?.has(t.id));
  const ordered = atQuota.map((t, i) => ({ t, i }))
    .filter(({ t }) => Boolean(t.label) && !exclude?.has(t.id) && pressured(t))
    .sort((a, b) => p(b.t) - p(a.t) || opener(b.t) - opener(a.t) || Number(a.t.mode === 'remove') - Number(b.t.mode === 'remove') || a.i - b.i)
    .map(({ t }) => t);
  const max = o.regen ? REGEN_HINT_FORMULAS : HINT_FORMULAS;
  /** @type {Set<string>} */
  const labels = new Set();
  return ordered.filter((t) => {
    const label = /** @type {string} */ (t.label);
    if (labels.has(label)) return true;
    if (labels.size >= max) return false;
    labels.add(label);
    return true;
  });
}

/**
 * G7 prevention before rejection (a rejected candidate costs a regeneration, and the G6 run went silent 42 times):
 * the formulas one more use of which would break their quota, named by their data label — " Cette fois, évite :
 * « … », « … »." ('' when none has a label). Order (G7 review): the formulas this persona's candidates were recently
 * rejected for first (`pressure`, PersonaRuntime.formulaPressure: the model keeps writing them), then `reject` before
 * `remove` (a `remove` one is cut without a regeneration), then the lexicon order. `exclude`: ids the regeneration cue
 * names already.
 * @param {readonly import('../types').LexiconTic[]} atQuota  post/repetition.js formulasAtQuota
 * @param {ReadonlyMap<string, number>|null} [pressure]
 * @param {ReadonlySet<string>|null} [exclude]
 * @param {{ regen?: boolean, written?: ReadonlySet<string>|null, extra?: readonly string[] }} [o]  hintedFormulas'; G9
 *   `extra`: more labels named after the formulas' (the recurring motifs at quota, post/motifs.js motifsAtQuota)
 */
function formulaHint(atQuota, pressure = null, exclude = null, o = {}) {
  const labels = [...new Set([...hintedFormulas(atQuota, pressure, exclude, o).map((t) => /** @type {string} */ (t.label)), ...(o.extra ?? [])])];
  return labels.length ? ` Cette fois, évite : ${labels.join(', ')}.` : '';
}

/**
 * G7 review: the formulas a post result's candidates were rejected for (`tic:<id>` flags, data ids), counted into the
 * persona's pressure (decayed first). Returns those ids.
 * @param {Map<string, number>|null|undefined} pressure
 * @param {{ candidates: { flags: readonly string[] }[] }} postMeta
 * @returns {Set<string>}
 */
function recordFormulaPressure(pressure, postMeta) {
  const ids = new Set(postMeta.candidates.flatMap((c) => c.flags.filter((f) => f.startsWith('tic:')).map((f) => f.slice(4))));
  // G9: a formula cut from the reply (an opener over quota, its message dropped) was written too: it counts as pressure
  // (the first call's hint names only pressured formulas), but the regeneration's cue does not name it (not returned)
  const cut = new Set(postMeta.candidates.flatMap((c) => c.flags.filter((f) => f.startsWith('opener:') || f.startsWith('formula-line:'))
    .map((f) => f.slice(f.indexOf(':') + 1))));
  if (!pressure || (!ids.size && !cut.size)) return ids;
  for (const [k, v] of pressure) pressure.set(k, v * PRESSURE_DECAY);
  for (const id of new Set([...ids, ...cut])) pressure.set(id, (pressure.get(id) ?? 0) + 1);
  return ids;
}

/**
 * G9: the formulas (`mode` set) of the persona's last TIC_WINDOW outputs (data ids): the first call's hint may name them
 * (hintedFormulas `written`).
 * @param {readonly import('../types').LexiconTic[]} atQuota
 * @param {readonly string[]} ownOutputs  oldest first
 * @returns {Set<string>}
 */
function recentlyWritten(atQuota, ownOutputs) {
  const recent = ownOutputs.slice(-TIC_WINDOW);
  /** @type {Set<string>} */
  const out = new Set();
  for (const t of atQuota) {
    const re = compileTic(t.regex);
    if (re && recent.some((o) => ticHit(re, o))) out.add(t.id);
  }
  return out;
}

/**
 * The part of LlmClient (WP3) the composer uses.
 * @typedef {object} ComposeLlm
 * @property {(o: ChatOptions) => Promise<ChatResult>} chat
 * @property {(texts: readonly string[], o?: CallOptions) => Promise<Float32Array[]>} embed
 * @property {(texts: string[], o?: CallOptions) => Promise<Record<string, number>[]>} moderate
 * @property {(route?: string, model?: string|null) => { n: boolean }} [capabilities]
 */

/**
 * The part of ChannelTranscript (WP1) the composer reads.
 * @typedef {object} TranscriptView
 * @property {(o?: { maxTurns?: number, maxTokens?: number, pinIds?: Iterable<string> }) => Turn[]} window
 * @property {(id: string) => Turn|undefined} get
 * @property {() => Turn[]} turns  every turn in RAM, ascending
 * @property {(ts: number) => number} convIdAt
 */

/**
 * Memory (WP14, §4 Memory.forPrompt; persona/memory.js ForPromptOptions as the 5th argument).
 * @typedef {{ forPrompt: (personaId: string, channelId: string, peopleInWindow: PersonId[], windowFolded: string,
 *   o?: { windowStartSeq?: number, includeSummary?: boolean }) => MemoryBlock|null|Promise<MemoryBlock|null> }} MemoryPort
 */

/**
 * What compose needs. The Director's ComposeContext (src/core/director.js) is accepted as is: `cfg` for `config`,
 * a null channel name, and its per-claim `rng` (which also draws the anchors, A11.4).
 * @typedef {object} ComposeDeps
 * @property {PersonaRuntime} persona
 * @property {ComposeLlm} llm
 * @property {People} people
 * @property {GlobalConfig} [config]
 * @property {GlobalConfig} [cfg]  alias of config
 * @property {TranscriptView} transcript  the claim's channel
 * @property {{ id: string, name?: string|null, kind?: string|null }} channel  kind: live channel kind for retrieval
 *   (A8.6, core/channelKinds.js; the index's `channel_kind` vocabulary)
 * @property {Rng} rng  the claim's rng: candidate draws fork it by claim, and the anchors are drawn from it (AMENDMENTS
 *   A11.4: anchors vary from one call to the next instead of staying put during a conversation, §11.3)
 * @property {Rng} [rootRng]  the engine's root rng; unused since A11.4 (still accepted from the Director)
 * @property {number} [maxPersonaCalls]  persona calls this composition may make (A8.4; default 2, ≥ 1 to call at all)
 * @property {{ now: () => number }} clock
 * @property {Mode|null} [mode]  resolved by the director (§18)
 * @property {ModeContext} [modeCtx]
 * @property {MemoryPort|null} [memory]
 * @property {TwinState} [twinState]  presence.twinState at compose time (the twin line); default claim.plan.twin
 * @property {{ lastPostTs?: number|null }} [twin]  presence: the twin's last post anywhere (AWAY line)
 * @property {ReactClass} [reactClass]  scene.reactClass of the burst (fallback reaction)
 * @property {readonly string[]} [ownOutputs]  the persona's last outputs, oldest first; default: store, else transcript
 * @property {readonly number[]} [ownReplyParts]  G7: messages of each of the persona's earlier replies, oldest first
 *   (eval: its generated replies); default: the store's outputs grouped by claim, else the transcript's own turns
 * @property {{ outputs: { recent: (personaId: string, o?: { limit?: number }) => { id: string, channelId: string, ts: number,
 *   text: string, score?: any }[] } }|null} [store]
 * @property {GuildEmojis|null} [guildEmojis]
 * @property {number} [seed]  random_seed (sim/eval only)
 * @property {AbortSignal} [signal]  the claim was cancelled
 * @property {readonly (number|string)[]} [excludeConvIds]  eval: corpus conversation of the case (no leakage)
 * @property {Partial<PromptBudgets>} [budgets]
 * @property {Logger} [log]
 * @property {import('../core/initiative').InitiativeExtras|null} [initiative]  an initiative claim's hint cue and only
 *   allowed ping (§16; the Director's ComposeContext.initiative)
 * @property {boolean} [formBalance]  G7 repair 1: balance the plan's laugh / emoji draws over the persona's earlier
 *   replies (default true; eval `--oracle-plan` turns it off: the real reply's forms are the plan)
 */

/**
 * Trace material (ids, reasons, numbers; never text).
 * @typedef {object} ComposeMeta
 * @property {number} calls  persona calls made (0–2)
 * @property {boolean} regenerated
 * @property {string[]} promptHashes
 * @property {string|null} model
 * @property {boolean} fallback
 * @property {boolean} cacheHit
 * @property {number} usd
 * @property {number} ms
 * @property {BuildMeta|null} prompt
 * @property {PostMeta[]} post
 * @property {{ route: string, priority: number, n: number, maxTokens: number, temperature: number }|null} params
 * @property {string[][]} [hinted]  G7 review: the formula ids the "évite : …" hint named, per persona call (data ids)
 * @property {number} [motifHint]  G9: recurring motifs the first call's hint named (a count: the words are generated text)
 * @property {number} [openerHint]  G9 repair 1: over-used first words the first call's hint named (a count)
 * @property {boolean} [fallbackShort]  G9: the sent reply is one of the person's short replies (post/fallback.js): the last
 *   call left no survivor
 * @property {boolean} [fallbackWider]  G12 review: that short reply came from the second draw (post/fallback.js
 *   drawWiderShortForms; the persona knob widerShortForms), where the G11 last resort was silent
 * @property {boolean} [fallbackReaction]  G9: no survivor and no short reply passed: an addressed claim reacts instead
 * @property {boolean} [fallbackCut]  G10: a noCommit claim's last resort — an answer with its opener / formula over quota
 *   cut out (noCommitCut; its post meta is the last of `post`, `forcedCut: true`)
 * @property {boolean} [fallbackFirst]  G8 repair 2: the sent reply is the first answer, judged again by the last call's
 *   rules once the regeneration left no survivor (its post meta is the last of `post`, `fallback: true`)
 * @property {boolean} [gifPromise]  G14: the reply promised a GIF and one of the person's favourites was added after it
 *   (keepGifPromise; the Director allows that one extra message)
 * @property {{ session: number, lower: number, model: boolean }} [casing]  G8 B: the session casing's history (counts)
 * @property {{ laugh: boolean|null, emoji: boolean|null, emoteOnly?: boolean|null, question?: boolean|null, parts?: number, bucket?: import('../types').Bucket, balanced: string[] }} [forms]  G7 repair 1: the laugh / emoji
 *   draws the post pipeline enforced (after the balance) and which of them the balance changed
 */

/** @typedef {ComposeResult & { meta: ComposeMeta }} ComposeOutcome */

/**
 * @typedef {ComposeDeps & { config: GlobalConfig, channel: { id: string, name: string, kind: string|null } }} Deps
 */

/**
 * @param {ComposeDeps} deps
 * @returns {Deps}
 */
function normalizeDeps(deps) {
  const config = deps.config ?? deps.cfg;
  if (!config) throw new Error('compose : configuration absente');
  return {
    ...deps,
    config,
    channel: { id: deps.channel.id, name: deps.channel.name || 'salon', kind: deps.channel.kind ?? null },
  };
}

/**
 * A stored output (`outputs.text` is the content as sent: `<@id>`, `<:name:id>`) back in the §6.2 `Turn.text` form the
 * post pipeline compares against (`@Prénom`, `:name:`), like the persona's own turns in the transcript.
 * @param {string} text
 * @param {People} people
 */
function plainOutput(text, people) {
  return String(text ?? '')
    .replace(/<@!?(\d+)>/g, (_, id) => `@${people.label(id, null)}`)
    .replace(/<a?:(\w+):\d+>/g, ':$1:');
}

/** G7: two own messages this close (and nothing between them) belong to one reply. */
const REPLY_GAP_MS = 120_000;

/**
 * G7: messages per reply of the persona's stored outputs (oldest first). One output row per message; the messages of
 * one claim share its dry-run id prefix (`<claimId>.<k>`) or, sent, the claim's candidate score (`score.candidate`), in
 * the same channel within REPLY_GAP_MS of each other.
 * @param {readonly { id: string, channelId: string, ts: number, score?: any }[]} rows  oldest first
 * @returns {number[]}
 */
function replyPartsOfStored(rows) {
  /** @type {number[]} */
  const out = [];
  /** @type {{ claim: string|null, channelId: string, ts: number, key: unknown }|null} */
  let prev = null;
  for (const r of rows) {
    const claim = /^(.+)\.\d+$/.exec(String(r.id))?.[1] ?? null;
    const key = typeof r.score?.candidate === 'number' && Number.isFinite(r.score.candidate) ? r.score.candidate : null;
    const same = prev !== null && prev.channelId === r.channelId && Math.abs(r.ts - prev.ts) <= REPLY_GAP_MS
      && ((claim !== null && claim === prev.claim) || (claim === null && key !== null && key === prev.key));
    if (same) out[out.length - 1]++;
    else out.push(1);
    prev = { claim, channelId: r.channelId, ts: r.ts, key };
  }
  return out;
}

/**
 * G7: messages per reply of the persona's own turns in the transcript: consecutive own turns (no one else's between)
 * within REPLY_GAP_MS of each other are one reply.
 * @param {readonly Turn[]} visible  chronological
 * @param {(t: Turn) => boolean} isOwn
 * @returns {number[]}
 */
function replyPartsOfTurns(visible, isOwn) {
  /** @type {number[]} */
  const out = [];
  /** @type {Turn|null} */
  let prev = null;
  for (const t of visible) {
    if (isOwn(t)) {
      if (prev && isOwn(prev) && t.ts - prev.ts <= REPLY_GAP_MS) out[out.length - 1]++;
      else out.push(1);
    }
    prev = t;
  }
  return out;
}

/** ctxTypes whose §10.3 reason names the anchor author ({{X}}). */
const X_REASONS = new Set(['question_to_me', 'addressed', 'group_q', 'media', 'late']);

/**
 * The cue's reason, bound to the claim's CURRENT anchor: the Director may re-anchor a claim after planning (§9.3
 * S0/S1 rule 2) while `plan.reasonText` still names the first anchor's author. Same label as the planned one ("le
 * vrai X" for the twin, else the author as the persona sees it), so nothing changes without a re-anchor. Other
 * ctxTypes (and claims without an anchor) keep the planned text.
 * @param {Claim} claim
 * @param {Turn|null} anchor
 * @param {PersonaRuntime} persona
 * @param {People} people
 * @param {number} now
 * @param {readonly Turn[]} [windowTurns]  G15 review: the window (a bot whose human is there keeps « (bot) »)
 */
function liveReason(claim, anchor, persona, people, now, windowTurns = []) {
  const plan = claim.plan;
  if (!anchor || anchor.deleted || !X_REASONS.has(plan.ctxType)) return plan.reasonText;
  // G15 review: a persona bot whose human is in the window is « Prénom (bot) », as in the transcript
  const twinsHere = typeof people.twinsHereIn === 'function' ? people.twinsHereIn(windowTurns, persona.id) : null;
  return reasonText(plan.ctxType, {
    who: people.authorLabel(anchor.author, twinsHere?.size ? { personaId: persona.id, twinsHere } : persona.id),
    whoIsTwin: anchor.author.kind === 'human' && anchor.author.personId === persona.personId,
    firstName: persona.firstName,
    durationMs: Math.max(0, now - anchor.ts),
  });
}

/**
 * §13.2 max_tokens = clamp(ceil(1.3 × p99 turn tokens), min, max).
 * @param {PersonStats} stats
 * @param {{ maxTokensMin: number, maxTokensMax: number }} gen
 */
function maxTokensFor(stats, gen) {
  const raw = Math.ceil(1.3 * (stats.length?.p99Tokens ?? 0));
  return Math.min(gen.maxTokensMax, Math.max(gen.maxTokensMin, Number.isFinite(raw) ? raw : gen.maxTokensMin));
}

/**
 * G8 repair 1: the random_seed of the claim's k-th persona call (k = 0 the first): the caller's seed for the first, a
 * distinct one for the regeneration (k > 0), within the 31-bit range the eval draws from; none without a seed (live).
 * @param {number|undefined} seed
 * @param {number} k
 * @returns {number|undefined}
 */
function regenSeed(seed, k) {
  if (typeof seed !== 'number' || !Number.isFinite(seed)) return undefined;
  return k > 0 ? (Math.trunc(seed) + 7919 * k) % 2_147_483_647 : seed;
}

/**
 * G8 repair 1: output tokens per word a plan's max_tokens allows for (Large 3's answers on DEV: 1.53 on average, 2.0 at
 * the 90th percentile, 269 answers of ≥ 5 words).
 */
const TOKENS_PER_WORD = 2;

/**
 * G8 repair 1 (DEV check n° 1: the words of the replies fell short of the persons' for 9 personas): §13.2 max_tokens
 * comes from the person's p99 tokens per MESSAGE (40 to 150), which a plan of several messages and 21–45 words can
 * overrun; it is raised to what the plan's length limit needs (post/shape.js lengthLimit × TOKENS_PER_WORD; an open
 * bucket: maxTokensMax), never above maxTokensMax and never below the §13.2 value.
 * @param {number} base  callParams' maxTokens
 * @param {import('../types').Bucket} bucket  the plan's
 * @param {{ maxTokensMax: number }} gen
 */
function planMaxTokens(base, bucket, gen) {
  // G9: the room of the G8 length limit (the bucket's upper bound + max(2, 30 %)), kept when shape.js lowered its margin:
  // a reply cut by max_tokens loses its last line (a truncation is no length rule)
  const up = BUCKET_UPPER[bucket] ?? BUCKET_UPPER.S;
  const limit = Number.isFinite(up) ? up + Math.max(2, Math.ceil(0.3 * up)) : lengthLimit(bucket);
  const need = Number.isFinite(limit) ? Math.ceil(TOKENS_PER_WORD * limit) : gen.maxTokensMax;
  return Math.min(gen.maxTokensMax, Math.max(base, need));
}

/**
 * §13.2 parameters of the persona call (before the regeneration bump).
 * @param {Claim} claim
 * @param {PersonaRuntime} persona
 * @param {GlobalConfig} config
 * @param {ComposeLlm} llm
 * @param {Mode|null} mode
 */
function callParams(claim, persona, config, llm, mode) {
  const gen = config.generation;
  const addressed = claim.cond === 'addressed';
  const route = addressed ? 'replyAddressed' : 'reply';
  const priority = claim.kind === 'reply' ? (addressed ? 0 : 1) : 2;
  const purpose = claim.kind === 'reply' ? 'reply' : claim.kind === 'late' ? 'late' : 'initiative';
  let caps = { n: true };
  try {
    // G16: the model the call will use (the persona's own, else the route's) decides the candidates per call
    caps = llm.capabilities?.(route, persona.cfg.llm.model ?? null) ?? caps;
  } catch {
    // unknown route: the call itself will fail and fall silent
  }
  const n = caps.n ? persona.cfg.llm.n ?? gen.n : 1;
  let temperature = persona.cfg.llm.temperature ?? gen.temperature;
  let maxTokens = maxTokensFor(persona.stats, gen);
  if (mode?.generationParams) {
    const p = mode.generationParams({ temperature, maxTokens });
    if (Number.isFinite(p.temperature)) temperature = Math.min(2, Math.max(0, p.temperature));
    if (Number.isFinite(p.maxTokens)) maxTokens = Math.min(gen.maxTokensMax, Math.max(gen.maxTokensMin, Math.round(p.maxTokens)));
  }
  return {
    route,
    purpose,
    priority,
    model: persona.cfg.llm.model ?? null,
    n,
    temperature,
    topP: gen.topP,
    presencePenalty: gen.presencePenalty,
    frequencyPenalty: gen.frequencyPenalty,
    maxTokens,
  };
}

/**
 * What the live context gives the prompt and the post pipeline.
 * @param {Claim} claim
 * @param {Deps} deps
 * @param {number} now
 */
function gatherContext(claim, deps, now) {
  const { persona, people, transcript, config } = deps;
  const ring = transcript.turns();
  const botUserId = people.botUserIdOf(persona.id);
  const anchor = claim.anchorId ? transcript.get(claim.anchorId) ?? null : null;

  // pins: the anchor, and the latest turns that explicitly address the persona (§6.3)
  /** @type {string[]} */
  const pinIds = anchor ? [anchor.id] : [];
  // a mention of the bot, a reply to it, or one of its bot aliases ("bot camille", persona botAliases)
  const addressesBot = (/** @type {Turn} */ t) => (botUserId !== null && (t.mentions.userIds.includes(botUserId) || t.replyTo?.authorId === botUserId))
    || (t.author.kind !== 'persona' && people.matchBotAliases(t.text).some((m) => m.personaId === persona.id));
  const addressing = ring.filter((t) => !t.deleted && now - t.ts <= PIN_ADDRESSING_MAX_AGE_MS && addressesBot(t));
  for (const t of addressing.slice(-PIN_ADDRESSING_MAX)) if (!pinIds.includes(t.id)) pinIds.push(t.id);
  const opener = claim.kind === 'initiative';
  const windowOpts = { maxTurns: opener ? 10 : config.transcript.promptTurns, maxTokens: config.transcript.promptTokens };
  const windowTurns = transcript.window({ ...windowOpts, pinIds });
  // where the window really starts (memory, §12): the oldest turn of the newest contiguous block, a pinned turn
  // inside that block included (only the pins outside it, rendered "(plus haut)", are left out)
  const windowStartSeq = transcript.window({ ...windowOpts, pinIds: [] }).find((t) => t.seq > 0)?.seq ?? null;

  const visible = ring.filter(isRenderable);
  const isOwn = (/** @type {Turn} */ t) => t.author.kind === 'persona' && t.author.personaId === persona.id;
  const isTwin = (/** @type {Turn} */ t) => t.author.kind === 'human' && t.author.personId === persona.personId;
  const stored = !deps.ownOutputs && deps.store ? deps.store.outputs.recent(persona.id, { limit: HISTORY.own }).reverse() : null;
  const ownOutputs = deps.ownOutputs
    ? [...deps.ownOutputs]
    : stored
      ? stored.map((o) => plainOutput(o.text, people))
      : visible.filter(isOwn).slice(-HISTORY.own).map((t) => t.text);
  // G7: the same history as replies (messages per reply), for the multi-message quota
  const ownReplyParts = deps.ownReplyParts
    ? [...deps.ownReplyParts]
    : stored ? replyPartsOfStored(stored) : replyPartsOfTurns(visible, isOwn).slice(-HISTORY.own);
  const twinTurns = ring.filter((t) => !t.deleted && isTwin(t));
  // G15 review: a persona bot whose human is in the window keeps « Prénom (bot) » (People.twinsHereIn), as in the transcript
  const twinsHere = typeof people.twinsHereIn === 'function' ? people.twinsHereIn(windowTurns, persona.id) : null;
  /** @type {import('../core/people').Viewer} */
  const viewer = twinsHere?.size ? { personaId: persona.id, twinsHere } : persona.id;
  // G15: what the persona reads of a text: another persona bot by its plain first name (People.viewText)
  const view = (/** @type {string} */ text) => (typeof people.viewText === 'function' ? people.viewText(text, viewer) : text);

  /** @type {Set<string>} */
  const labels = new Set();
  for (const t of windowTurns) {
    labels.add(people.authorLabel(t.author, viewer));
    if (t.author.personId) labels.add(people.displayName(t.author.personId));
  }
  const addresseeId = anchor?.author.personId ?? null;
  const present = peopleInWindow(windowTurns, { addresseeId, selfPersonId: persona.personId });
  // the message the reply answers: the anchor, else the last turn of someone else; an opener answers nobody
  const focusTurn = claim.kind === 'initiative' ? null
    : anchor && !anchor.deleted ? anchor : visible.filter((t) => !isOwn(t)).at(-1) ?? null;
  // G15 (live test 2026-10-20): a human's question still waiting for an answer (plan.answerQ, the Director): quoted in the
  // cue when the message answered is not the question itself
  const asked = claim.plan.answerQ ? transcript.get(claim.plan.answerQ) ?? null : null;
  const own = ownThreadOf(visible, isOwn, focusTurn);
  // G8 B: the person answered by first name (a `{NAME}` tic, post/tics.js): a known person other than the persona's own
  const addresseePid = focusTurn?.author.personId ?? null;
  return {
    addressee: addresseePid && addresseePid !== persona.personId ? people.displayName(addresseePid) : null,
    // G8 B: the persona's own turns of the channel (live: what it sent; teacher-forced eval: the person's real turns of
    // the prefix), the session casing's history (post/forms.js sessionCasing)
    casingHistory: sessionCasing(visible.filter(isOwn).map((t) => ({ text: t.text, ts: t.ts })), now),
    anchor,
    pinIds,
    windowTurns,
    windowStartSeq,
    present,
    windowFolded: windowFoldedOf(windowTurns),
    ownOutputs,
    ownReplyParts,
    channelTexts: visible.filter((t) => !isOwn(t)).slice(-HISTORY.channel).map((t) => t.text),
    // every author, own turns included (REPORT2 §4b line-level anti-echo)
    recentTexts: visible.slice(-HISTORY.channel).map((t) => t.text),
    // the message the reply answers (the score's echo term)
    lastText: focusTurn?.text ?? null,
    // G7 (G6 REPORT P1 item 7): the same message, quoted in the cue with its author (who says what, last)
    focus: focusTurn ? { who: people.authorLabel(focusTurn.author, viewer), text: view(focusTurn.text) } : null,
    // G9 (G9 diag P2 §4, P3 §5): the persona's own message among the last turns before the one answered (its thread)
    ownThread: claim.kind === 'initiative' || !own ? null : { text: view(own.text) },
    // G15 (G14 REPORT §1): a human changed the subject since the persona's own last message of the window
    movedOn: claim.kind !== 'initiative' && movedOnSince(windowTurns, isOwn, focusTurn, people),
    // G15: the question waiting for an answer, when the message answered is not it
    answerQ: asked && !asked.deleted && asked.id !== focusTurn?.id ? { text: view(asked.text) } : null,
    // G15 (A16 character rule): the humans' last turns — whether they talk about bots (post/character.js callsBot)
    humanTexts: visible.filter((t) => t.author.kind === 'human' && now - t.ts <= HUMAN_TALK_MS).slice(-HUMAN_TALK_TURNS).map((t) => t.text),
    // G15: the authors of the last turns, most recent first (a plain « @Prénom » names the bot when it is the one there)
    recentByRecency: [...new Set(ring.filter((t) => !t.deleted).slice(-HISTORY.recentAuthors).reverse().map((t) => t.author.id))],
    twinTexts: twinTurns.slice(-HISTORY.twin).map((t) => t.text),
    twinLastTs: deps.twin?.lastPostTs ?? twinTurns.at(-1)?.ts ?? null,
    labels: [...labels],
    recentAuthorIds: [...new Set(ring.filter((t) => !t.deleted).slice(-HISTORY.recentAuthors).map((t) => t.author.id))],
    botUserId,
    addresseeId,
  };
}

/** G15: the humans' turns of the last HUMAN_TALK_MS, at most HUMAN_TALK_TURNS, tell whether they talk about bots. */
const HUMAN_TALK_MS = 30 * 60_000;
const HUMAN_TALK_TURNS = 5;

/**
 * G15 (G14 REPORT §1: after a topic change, 12 % of the replies still talked about the old topic): the message answered
 * — a human's — takes the conversation away from the persona's own last message of the window: it changes the subject of
 * that message and the turns before it (core/topic.js changesSubject; a reply to the persona's message goes on with it),
 * both saying something (MOVED_ON_MIN_WORDS content words each). Measured on the G11-G12 DEV cases: the looser reading
 * (any newer human message, any length) fired on 50 % of them — chat lines rarely share a word —, this one on 3.6 %.
 * False without an own message of the window before the message answered.
 * @param {readonly Turn[]} turns  the prompt window, chronological
 * @param {(t: Turn) => boolean} isOwn
 * @param {Turn|null} focus  the message answered
 * @param {People} people
 */
function movedOnSince(turns, isOwn, focus, people) {
  if (!focus || isOwn(focus) || focus.author.kind !== 'human' || !isSpeech(focus)) return false;
  const shown = turns.filter((t) => !t.deleted && isRenderable(t));
  const i = shown.findIndex((t) => t.id === focus.id);
  if (i < 0) return false;
  let k = i - 1;
  while (k >= 0 && !isOwn(shown[k])) k--;
  if (k < 0) return false;
  const mine = shown[k];
  const o = { names: namesOf(/** @type {any} */ (people)), thread: new Set([mine.id]), lookup: (/** @type {string} */ id) => shown.find((t) => t.id === id) };
  if (contentStems(mine, o).size < MOVED_ON_MIN_WORDS || contentStems(focus, o).size < MOVED_ON_MIN_WORDS) return false;
  return changesSubject(focus, anchorContext(mine, shown), o);
}

/** G15: content words (core/topic.js) the persona's message and the message answered both need for a change of subject. */
const MOVED_ON_MIN_WORDS = 3;

/**
 * G15 (G14 REPORT §2: 2 of 6 addressed answers fell back to an interjection, the last resort once every written answer was
 * rejected): the regeneration of a question asked to the persona — the call before that last resort — asks for an answer.
 */
const ANSWER_REGEN_CUE = ' Réponds vraiment à sa question.';

/**
 * @param {Claim} claim
 * @param {ComposeDeps} deps
 * @returns {Promise<ComposeOutcome>}
 */
async function compose(claim, deps) {
  const log = deps.log ?? nullLogger;
  const t0 = deps.clock.now();
  /** @type {ComposeMeta} */
  const meta = {
    calls: 0, regenerated: false, promptHashes: [], model: null, fallback: false, cacheHit: false, usd: 0, ms: 0,
    prompt: null, post: [], params: null,
  };
  /** @param {ComposeResult} r @returns {ComposeOutcome} */
  const done = (r) => {
    meta.ms = deps.clock.now() - t0;
    log.debug('composition', {
      persona: claim.personaId, claim: claim.id, result: r.kind, reason: r.kind === 'silence' ? r.reason : undefined,
      calls: meta.calls, regen: meta.regenerated, ms: meta.ms, usd: meta.usd, shots: meta.prompt?.shotIds.length,
    });
    return { ...r, meta };
  };
  try {
    const nd = normalizeDeps(deps);
    /** @type {{ post: PostContext|null }} */
    const hold = { post: null };
    const r = await composeInner(claim, nd, meta, hold);
    return done(r.kind === 'speak' && hold.post ? await keepGifPromise(claim, nd, r, hold.post, meta) : r);
  } catch (e) {
    if (e instanceof LlmError) return done({ kind: 'silence', reason: e.kind === 'aborted' ? 'aborted' : `llm:${e.kind}` });
    log.warn('composition en échec', { persona: claim.personaId, claim: claim.id, error: e instanceof Error ? e.name : 'erreur' });
    return done({ kind: 'silence', reason: 'error' });
  }
}

/**
 * G14 (live test 2026-10-18: asked for GIFs, a bot wrote that it had a great one and never sent it): a reply that
 * promises a GIF (persona/gifPromise.js; a claim answering a request for one, plan.ask 'gif', or a reply naming the GIF)
 * and holds none gets one of the person's favourite GIFs (promptBuilder.js gifFavourites, from a draw of the claim's
 * rng) as one more message after its own, run through the whole post pipeline like a GIF candidate (the floor, the
 * moderation, the GIF repeat rules: a refused favourite gives way to the next). Nothing found, or the moderation
 * unavailable: the reply goes as it is. No LLM call. `meta.gifPromise` tells the Director the extra message is allowed.
 * @param {Claim} claim
 * @param {Deps} deps
 * @param {Extract<ComposeResult, { kind: 'speak' }>} r
 * @param {PostContext} post  the claim's post context (composeInner)
 * @param {ComposeMeta} meta
 * @returns {Promise<ComposeResult>}
 */
async function keepGifPromise(claim, deps, r, post, meta) {
  try {
    const bank = deps.persona.gifs;
    const alive = (bank?.gifs ?? []).filter((g) => g.alive);
    if (!bank || !alive.length) return r;
    const urls = new Set(alive.map((g) => g.url));
    if (r.parts.some((p) => urls.has(p.text.trim()))) return r;
    if (!promisesGif(r.parts.map((p) => p.text).join('\n'), claim.plan.ask === 'gif')) return r;
    const favourites = gifFavourites(bank);
    if (!favourites.length) return r;
    const start = Math.floor(deps.rng.fork('gif-promise', claim.id).u() * favourites.length);
    /** @type {PlanForm} */
    const plan = { ...post.plan, gifOk: true, emoteOnly: false, bucket: 'XS', parts: 1, laugh: false, emoji: false };
    delete plan.question;
    for (let i = 0; i < favourites.length; i++) {
      const d = favourites[(start + i) % favourites.length];
      const g = await postProcess([`[gif: ${d}]`], { ...post, isRegen: true, plan, lengthBucket: 'XS' });
      if (g.kind === 'silence' && g.reason === 'moderation-unavailable') return r;
      if (g.kind !== 'speak' || !g.parts.length) continue;
      meta.gifPromise = true;
      return { ...r, parts: [...r.parts, ...g.parts] };
    }
    return r;
  } catch {
    return r;
  }
}

/**
 * @param {Claim} claim
 * @param {Deps} deps
 * @param {ComposeMeta} meta
 * @param {{ post: PostContext|null }} [hold]  G14: receives the claim's post context (keepGifPromise)
 * @returns {Promise<ComposeResult>}
 */
async function composeInner(claim, deps, meta, hold = { post: null }) {
  const { persona, people, config, llm, transcript } = deps;
  const mode = deps.mode ?? null;
  const modeCtx = deps.modeCtx ?? {};
  const now = deps.clock.now();
  const tz = config.timeZone;
  // A8.4: no persona call left in the claim's budget → nothing to do (not even the retrieval embedding)
  const maxCalls = Number.isFinite(deps.maxPersonaCalls) ? Math.floor(/** @type {number} */ (deps.maxPersonaCalls)) : DEFAULT_MAX_CALLS;
  if (maxCalls < 1) return { kind: 'silence', reason: 'appels-llm' };
  const ctx = gatherContext(claim, deps, now);
  const params = callParams(claim, persona, config, llm, mode);
  meta.params = { route: params.route, priority: params.priority, n: params.n, maxTokens: params.maxTokens, temperature: params.temperature };

  // memory (WP14); a failure only removes the section. The window starts at ctx.windowStartSeq (the pins outside it
  // left out); an opener always gets the channel's summary (A8.9: a quiet channel means the conversation is closed)
  /** @type {MemoryBlock|null} */
  let memory = null;
  if (deps.memory) {
    try {
      memory = (await deps.memory.forPrompt(persona.id, deps.channel.id, ctx.present, ctx.windowFolded, {
        ...(ctx.windowStartSeq !== null ? { windowStartSeq: ctx.windowStartSeq } : {}),
        ...(claim.kind === 'initiative' ? { includeSummary: true } : {}),
      })) ?? null;
    } catch {
      memory = null;
    }
  }

  // G7: the formulas at quota (the whole known history): named in the cue, kept out of the shots
  const atQuota = formulasAtQuota(ctx.ownOutputs, persona.quotaLexicon ?? persona.lexicon);
  const pressure = persona.formulaPressure ?? null;
  // G9: the first call names only the formulas under pressure or in the persona's recent outputs
  const written = recentlyWritten(atQuota, ctx.ownOutputs);
  // G9 (G8 REPORT §7 item 1, prevention first): the persona's recurring word pairs when its motif quota is used up
  const motifs = motifsAtQuota({
    // G9 review: the others' turns are the topic (post/pipeline.js motifCtx), never the persona's own
    ownOutputs: ctx.ownOutputs, ownReplyParts: ctx.ownReplyParts, rate: persona.realRates?.motif ?? null, context: ctx.channelTexts,
  }).map((p) => `« ${p} »`);
  meta.motifHint = motifs.length;
  // G9 repair 1 (G9 DEV check n° 1, one persona's top-3 first words at 0.545 for 0.265 real): prevention first — the
  // first words one more message opening on which would break the opener diversity or the first-word quota
  // (post/tics.js openersAtQuota), named in the same hint
  // G10: with the person's TRAIN opener table, the rare openers at quota the persona wrote recently first (tics.js
  // rareOpenersAtQuota), then the G9 ones (the table's first words as the shares)
  const openerTable = persona.realRates?.openers ?? null;
  const openers = [...new Set([
    ...rareOpenersAtQuota(ctx.ownOutputs, openerTable),
    ...openersAtQuota(ctx.ownOutputs, { top3: persona.realRates?.openerTop3 ?? null, shares: openerTable?.words ?? persona.realRates?.firstWords ?? null }),
  ])].slice(0, OPENER_HINT).map((w) => `« ${w} » en début de message`);
  meta.openerHint = openers.length;

  // retrieval (§11.3): one embed call, BM25 alone if it fails
  /** @type {RetrievedShot[]} */
  let shots = [];
  if (persona.retriever) {
    const opener = claim.kind === 'initiative';
    const labelOf = (/** @type {Turn} */ t) => people.authorLabel(t.author, null);
    const last = ctx.windowTurns.filter(isRenderable).at(-1) ?? null;
    // the dense key must read like the index's (step 07/08: keyText of the ≤ 3 turns before the unit, openers included);
    // the summary is only the fallback of an opener without any turn before it (WP8 review)
    const key = keyText(ctx.windowTurns, labelOf) || (opener && memory?.summary ? memory.summary : '');
    shots = await persona.retriever.search({
      kind: opener ? 'opener' : 'reply',
      keyText: key,
      ctxLast: (ctx.anchor ?? last)?.text ?? (opener ? memory?.summary ?? '' : ''),
      plan: claim.plan,
      anchorAuthor: ctx.anchor ? { personId: ctx.anchor.author.personId, userId: ctx.anchor.author.id } : null,
      channelKind: deps.channel.kind ?? null,
      now,
      excludeConvIds: deps.excludeConvIds,
      ownOutputs: ctx.ownOutputs,
      // A11.4: the anchors are drawn per call (the claim's rng), no longer once per conversation (root rng)
      rng: deps.rng,
      personaId: persona.id,
      channelId: deps.channel.id,
      liveConvId: transcript.convIdAt(now),
      boostTags: mode?.retrieval?.boostTags,
      filter: mode?.retrieval?.filter,
      // G7: few-shots must not teach a formula the persona already used up
      avoid: atQuota.map((t) => new RegExp(t.regex, 'i')),
    }, async (text) => {
      const [v] = await llm.embed([text], { purpose: 'embed', priority: params.priority, signal: deps.signal });
      return v ?? null;
    });
  }

  // G10: the persona's length knob (config personaScales.<id>.lengthShift): a plan of M / L / XL one bucket shorter, the
  // length balance aiming at the shifted distribution (lengthShifted, balanceLength)
  const shift = lengthShiftOf(persona);
  const drawnPlan = shift ? lengthShifted(claim.plan, persona.stats, deps.rng.fork('length-shift', claim.id).u()) : claim.plan;
  // G7 repair 1: the laugh / emoji draws balanced over the persona's earlier replies (post/forms.js balancePlanForms)
  const balanced = deps.formBalance === false
    ? { plan: drawnPlan, changed: drawnPlan !== claim.plan ? ['length-shift'] : [] }
    : balanceForms(drawnPlan, persona, ctx, deps.rng.fork('forms-balance', claim.id), { multi: claim.kind !== 'initiative', lengthShift: shift });
  if (drawnPlan !== claim.plan && deps.formBalance !== false) balanced.changed = ['length-shift', ...balanced.changed];
  // A11.1: a drawn emote alone the cap would reject (the persona's quota of emotes alone is used up) is asked as words
  // G9 review: in the persona's own thread the plan stays as drawn — the cue quotes its message (ownThread), the length is
  // the person's: on TRAIN their replies after one of their own messages (≥ 3 words, 4 turns before the one answered) are
  // XS as often as the others (11 persons: 0.20–0.46 against 0.22–0.39; FIX9A dropped XS there, ≈ 13 points of XS lost)
  const basePlan = /** @type {PlanForm} */ (balanced.plan).emoteOnly && emoteCapReached(ctx.ownOutputs, persona.realRates ?? null)
    ? asText(balanced.plan) : balanced.plan;
  // G8 B: the session casing the reply continues (numbers only: own messages of the session, lowercase among them)
  meta.casing = { session: ctx.casingHistory.length, lower: ctx.casingHistory.filter(Boolean).length, model: Boolean(persona.casingModel) };
  meta.forms = {
    laugh: typeof basePlan.laugh === 'boolean' ? basePlan.laugh : null,
    emoji: typeof basePlan.emoji === 'boolean' ? basePlan.emoji : null,
    // G11: the emote-alone draw after its balance and the A11.1 cap (absent without a draw: no measured rate)
    ...(typeof basePlan.emoteOnly === 'boolean' ? { emoteOnly: basePlan.emoteOnly } : {}),
    question: typeof basePlan.question === 'boolean' ? basePlan.question : null,
    // G8 B: the messages the plan asks for, after the multi-message balance
    parts: basePlan.parts,
    // G8 repair 2: the length bucket, after the length balance
    bucket: basePlan.bucket,
    balanced: [...balanced.changed],
  };
  // G9 repair 1: a question drawn — the person's question openers at quota (post/tics.js questionOpeners: « t'as … ? »
  // at 0.5–0.9 % of the messages, the model's way to ask) are named like the formulas it wrote
  const hintWritten = basePlan.question === true
    ? new Set([...written, ...(persona.realRates?.questionOpeners ?? [])]) : written;
  const quotaCue = formulaHint(atQuota, pressure, null, { written: hintWritten, extra: [...motifs, ...openers] });
  meta.hinted = [hintedFormulas(atQuota, pressure, null, { written: hintWritten }).map((t) => t.id)];
  const plan = { ...basePlan, reasonText: liveReason(claim, ctx.anchor, persona, people, now, ctx.windowTurns) };
  // G8 repair 1: room for the plan's length (a per-message p99 left 40 tokens to a plan of 2 messages and 21–45 words)
  params.maxTokens = planMaxTokens(params.maxTokens, basePlan.bucket, config.generation);
  if (meta.params) meta.params.maxTokens = params.maxTokens;
  // §16: the opener's hint (memory hook or seed) and its allowed ping come first, a regeneration cue after them
  const openerCue = claim.kind === 'initiative' ? deps.initiative?.cue ?? '' : '';
  /** @param {string} extraCue @param {typeof plan} [p] */
  const prompt = (extraCue, p = plan) => buildMessages({
    persona,
    plan: p,
    liveTurns: ctx.windowTurns,
    shots,
    memory,
    mode,
    modeCtx,
    channel: deps.channel,
    now,
    twinState: deps.twinState ?? claim.plan.twin,
    people,
    twinLastTs: ctx.twinLastTs,
    announceTwinHere: config.turnTaking.twin.announceHere,
    guildName: config.guildName,
    tz,
    kind: claim.kind,
    pinIds: ctx.pinIds,
    lookup: (id) => transcript.get(id),
    maxTurns: claim.kind === 'initiative' ? 10 : config.transcript.promptTurns,
    maxTokens: config.transcript.promptTokens,
    gapMarkerMin: config.transcript.gapMarkerMin,
    addresseeId: ctx.addresseeId,
    focus: ctx.focus,
    ownThread: ctx.ownThread,
    movedOn: ctx.movedOn,
    answerQ: ctx.answerQ,
    extraCue: openerCue + extraCue,
    budgets: deps.budgets,
  });

  /** @param {ChatMessage[]} messages @param {number} temperature @returns {Promise<RawChoice[]>} */
  const call = async (messages, temperature) => {
    meta.calls++;
    // G8 repair 1: each persona call of the claim samples with its own seed (sim/eval only: live sends none) — the
    // regeneration reused the first call's random_seed on a prompt that differs only by its cue, so its sampling was
    // tied to the first answer's, which unseeded live sampling never is (DEV runs of G8: the same failure at both calls
    // in 9 of the 26 silences — the same formula, echo, date)
    const seed = regenSeed(deps.seed, meta.calls - 1);
    const res = await llm.chat({
      purpose: params.purpose,
      route: params.route,
      model: params.model,
      priority: params.priority,
      signal: deps.signal,
      messages,
      temperature,
      topP: params.topP,
      n: params.n,
      presencePenalty: params.presencePenalty,
      frequencyPenalty: params.frequencyPenalty,
      maxTokens: params.maxTokens,
      stop: [...STOP],
      seed,
    });
    meta.promptHashes.push(res.promptHash);
    meta.model = res.model;
    meta.fallback ||= res.fallback;
    meta.cacheHit = (meta.calls === 1 || meta.cacheHit) && res.cacheHit;
    meta.usd += res.usd;
    return res.choices.map((text, i) => {
      const finish = res.finish[i] ?? 'stop';
      return { text, finish: isTruncated(finish) ? 'length' : finish };
    });
  };

  // G8 review: the messages the claim reserved (plan.parts + 1 of the claim's plan): a plan the multi-message balance
  // raised by one keeps within them (the Director drops what exceeds its reservation)
  const post = { ...postContext(claim, deps, ctx, shots), plan: basePlan, maxParts: Math.min(4, claim.plan.parts + 1) };
  hold.post = post;
  // G8 (item 2 of the G8 order, DEV A/B): the first call keeps the "évite : …" hint — without it, 17 first-call formula
  // rejects in 70 DEV cases against 8 with it on the same cases (and 12, 11 on two other seeds)
  const first = prompt(quotaCue);
  meta.prompt = first.meta;
  const firstRaws = await call(first.messages, params.temperature);
  let result = await postProcess(firstRaws, post);
  meta.post.push(result.meta);
  const failed = recordFormulaPressure(pressure, result.meta);
  /**
   * G8 repair 2 (DEV check n° 2: 10 silences in 108 cases, a regeneration lost 1 time in 3): when the claim's last call
   * leaves no survivor, the FIRST answer is judged again by the last call's rules — the claim's plan, the style draws
   * kept rather than costing a silence (a laugh, an opener, a length, an echo within the last call's slack, an interjection
   * at quota before one word: post/pipeline.js `isRegen`) — and sent if it passes them; no further persona call (A8.4).
   * Every floor, formula and copy rule holds as on any call.
   * @returns {Promise<import('../post/pipeline').PostResult|null>}
   */
  const firstAgain = async () => {
    const again = await postProcess(firstRaws, { ...post, isRegen: true, lengthBucket: post.plan.bucket });
    meta.post.push({ ...again.meta, fallback: true });
    if (again.kind !== 'speak') return null;
    meta.fallbackFirst = true;
    return again;
  };
  /** G10: the regeneration's answers and plan (the noCommit last resort reads them again). @type {{ raws: RawChoice[], plan: PlanForm }|null} */
  let regenAnswer = null;
  /**
   * G10 (G9 REPORT §3: verif-g9's 3 silences were noCommit claims — the short-reply last resort is barred there, A10.4 f —
   * whose first answer held an opener or a formula over its quota): the claim's answers, written under the noCommit cue,
   * judged again by the last call's rules with `forceCut` — the opener or formula over quota cut out of its line instead
   * of rejecting the answer (post/repetition.js forceCutFormulas, post/tics.js forceOpenerCut: never a negation, ≥ 2 words
   * left) — the first answer first (the claim's plan), then the regeneration's; every floor and moderation rule holds
   * (never after a reply the floor or the moderation refused: lastResort's guard). None passes: silence.
   * @returns {Promise<ComposeResult|null>}
   */
  const noCommitCut = async () => {
    const tries = /** @type {{ raws: RawChoice[], plan: PlanForm }[]} */ ([{ raws: firstRaws, plan: post.plan }, ...(regenAnswer ? [regenAnswer] : [])]);
    for (const t of tries) {
      const res = await postProcess(t.raws, { ...post, isRegen: true, forceCut: true, plan: t.plan, lengthBucket: post.plan.bucket });
      // every pass is traced (ids and reasons only): a floor refusal of the cut answer shows there
      meta.post.push({ ...res.meta, forcedCut: true });
      if (res.kind === 'silence' && res.reason === 'moderation-unavailable') return { kind: 'silence', reason: res.reason };
      if (res.kind !== 'speak') continue;
      meta.fallbackCut = true;
      const won = res.meta.candidates.find((c) => c.index === res.meta.winner);
      recordEcho(persona.echoLedger ?? null, won?.echo ?? null);
      return { kind: 'speak', parts: res.parts, candidateScore: res.candidateScore };
    }
    return null;
  };
  // A8.4: the claim's budget of persona calls may leave no room for this regeneration
  /**
   * G9 (live: 2 of 16 canary claims `silence:no-survivor`; G9 BASELINE: 8 of 255 DEV cases): when the claim's last call
   * (and the first answer judged again) leaves no survivor, one of the person's own short replies for this ctxType
   * (post/fallback.js, the index units), tried through the whole pipeline as the last call — the floor, the formula
   * quotas and the person's short-reply cap hold; never after a reply the floor or the moderation refused. None passes:
   * an addressed claim reacts with one of the person's reaction emojis for the message (Director: a reaction on the
   * anchor), any other is silent.
   * G11: the short form is the person's own habitual reaction — exempt from the opener rules and the tic / formula
   * quotas (a formula within the A12.2 gate's strict reading); under noCommit, after the forced cut (noCommitCut), only the
   * forms that commit nobody (post/fallback.js commitFree), and never a reaction.
   * G12: when every drawn form is refused and no reaction is sent, the person's other generic short reactions written at
   * least twice (post/fallback.js drawWiderShortForms) before a silence — G12 review: for a persona whose knob
   * personaScales.<id>.widerShortForms is on only (the others keep the G11 last resort they were verified with).
   * @returns {Promise<ComposeResult|null>}
   */
  const lastResort = async () => {
    const refused = meta.post.some((p) => p.candidates.some((c) => String(c.reject ?? '').startsWith('safety'))
      || p.blocked.some((b) => b.startsWith('moderation')));
    if (refused) return null;
    // G9 review: an opener (initiative) has nobody waiting: silence rather than a stray « mdr » out of nowhere
    if (claim.kind === 'initiative') return null;
    // G10 (G9 REPORT §3: the 3 silences of the TEST verification, noCommit claims whose answers held an opener or a
    // formula over its quota): the answers written under the noCommit cue, with that opener / formula cut (noCommitCut)
    const noCommit = Boolean(claim.plan.noCommit || plan.noCommit);
    if (noCommit) {
      const cut = await noCommitCut();
      if (cut) return cut;
    }
    const r = deps.rng.fork('short-fallback', claim.id);
    // G9 repair 1 (G9 DEV check n° 1: a persona's laughs at 3 in 24 replies for 1.9 due, one of them a short form « mdr »
    // under a plan that drew no laugh): the forms that agree with the plan's laugh draw first (the balanced one), the
    // others after them — a laugh still answers when nothing else passes
    // G11 (G10 REPORT §4: 15 of the TEST verification's 17 silences were noCommit claims, one persona 8 of its 10; the forced
    // cut sent nothing in 30 calls): the last resort is no LLM call, so nothing reads the noCommit cue — a habitual « ouais »
    // or a 👍 to « tu viens ce soir ? » would commit the real person (A10.4 f, G9 review): under noCommit only the person's
    // habitual reactions that commit nobody are drawn (post/fallback.js commitFree: a laugh, an interjection, « jsp »), and
    // no reaction follows
    const drawnForms = drawShortForms(persona.shortForms ?? null, plan.ctxType, () => r.u(), undefined, noCommit ? commitFree : null);
    const laughOk = (/** @type {string} */ t) => typeof plan.laugh !== 'boolean' || laughRe(true).test(t) === plan.laugh;
    /**
     * The short forms tried in turn through the whole pipeline, those that agree with the plan's laugh draw first.
     * @param {readonly string[]} forms
     * @param {boolean} [wider]  G12 review: the second draw's forms (meta.fallbackWider when one is sent)
     * @returns {Promise<ComposeResult|null>}
     */
    const tryForms = async (forms, wider = false) => {
      for (const text of [...forms.filter(laughOk), ...forms.filter((t) => !laughOk(t))]) {
        /** @type {PlanForm} */
        const fbPlan = {
          ...asText(post.plan), bucket: 'XS', parts: 1, laugh: laughRe(true).test(text), emoji: false,
          estChars: persona.stats.length?.medianCharsByBucket?.XS ?? post.plan.estChars,
        };
        delete fbPlan.question;
        // G11 (G10 REPORT §4: one persona's short last resort was itself rejected by the rare-opener rule): the person's own
        // habitual reaction is exempt from the opener rules and the tic / formula quotas (`realShort`: a formula within the
        // A12.2 gate's strict reading still), the floor, the moderation and the short-reply cap at the person's rate hold
        const res = await postProcess([text], { ...post, isRegen: true, plan: fbPlan, lengthBucket: 'XS', realShort: true });
        // G9 review (A7.7): the moderation unavailable is an immediate silence, never retried on the next short form
        if (res.kind === 'silence' && res.reason === 'moderation-unavailable') return { kind: 'silence', reason: res.reason };
        if (res.kind !== 'speak') continue;
        meta.post.push({ ...res.meta, shortFallback: true });
        meta.fallbackShort = true;
        if (wider) meta.fallbackWider = true;
        // the forms the pipeline enforced on the reply sent (the eval records them)
        if (meta.forms) meta.forms = { ...meta.forms, laugh: fbPlan.laugh, emoji: false, ...(meta.forms.emoteOnly === true ? { emoteOnly: false } : {}), parts: 1, bucket: 'XS', balanced: [...meta.forms.balanced, 'short-fallback'] };
        return { kind: 'speak', parts: res.parts, candidateScore: res.candidateScore };
      }
      return null;
    };
    const habitual = await tryForms(drawnForms);
    if (habitual) return habitual;
    // a reaction (a 👍) may commit as much as a « ouais »: never under noCommit (G9 review)
    if (claim.cond === 'addressed' && !noCommit) {
      const st = persona.stats.reactions;
      const cls = st?.byClass[deps.reactClass ?? 'other'] ?? st?.byClass.other;
      const emojis = (cls?.emojis ?? []).filter((e) => {
        const m = /^:([A-Za-z0-9_]{2,32}):$/.exec(e.key);
        return !m || Boolean(deps.guildEmojis && (deps.guildEmojis.has(m[1]) || deps.guildEmojis.has(e.key)));
      });
      const emoji = drawEmoji(emojis, r.u());
      if (emoji) {
        meta.fallbackReaction = true;
        return { kind: 'react', emoji };
      }
    }
    // G12 (G11 REPORT §5: one persona's last resort silent 4 times on TEST; on the G11 DEV tournament every one of its 4
    // habitual forms was refused by the A11.1 short-reply cap, which has no exemption): rather than a silence, the person's
    // other short forms written at least twice (post/fallback.js drawWiderShortForms; its own random stream, so that
    // every draw above is unchanged), through the same pipeline — the cap, the floor and the moderation hold per form.
    // G12 review: generic reactions only (commitFree, whatever the claim: a form written 2 to 4 times that is not one is
    // tied to its moment — a name, a mention, a link), and only for a persona whose knob widerShortForms is on (the
    // personas verified with the G11 code keep its last resort: a silence here)
    if (persona.scales?.widerShortForms !== true) return null;
    const rw = deps.rng.fork('short-fallback-wider', claim.id);
    return tryForms(drawWiderShortForms(persona.shortForms ?? null, plan.ctxType, () => rw.u(), new Set(drawnForms)), true);
  };
  if (result.kind === 'regenerate' && meta.calls >= maxCalls) {
    const again = await firstAgain();
    if (!again) return (await lastResort()) ?? { kind: 'silence', reason: 'no-survivor' };
    result = again;
  }
  if (result.kind === 'regenerate') {
    // §14 selection: no survivor → one regeneration, warmer, with the reject reasons as a cue; then silence. A drawn
    // GIF / emote alone that could not be sent (no GIF of the bank matches, an emote the person never uses, the cap)
    // is not asked again: the regeneration answers in words
    meta.regenerated = true;
    const formFailed = formOfPlan(basePlan) !== 'text';
    // G8 (G7 REPORT §6.5): a short reaction rather than a rewrite. G8 repair 1 (DEV check n° 1: a third of the cases
    // regenerated, all in one message of 3.5 words): the regeneration keeps the claim's plan — the length and messages
    // the planner drew from the person — when the rejections cannot recur on the last call (post/pipeline.js
    // regenKeepsPlan: a laugh, an opener, both kept there); otherwise the short reaction (the person's XS / S share of
    // this ctxType), whose messages follow the claim's at the short length's rate (shortReactionPlan). The length limit
    // stays the claim's plan
    const uShort = deps.rng.fork('short-reaction', claim.id).u();
    const uParts = deps.rng.fork('short-reaction-parts', claim.id).u();
    const keepPlan = regenKeepsPlan(result.meta.candidates, config.generation.regenPlan);
    /** @template {import('../types').Plan} P @param {P} p @returns {P} */
    const regenOf = (p) => {
      const t = formFailed ? asText(p) : p;
      return keepPlan ? t : shortReactionPlan(t, persona.stats, uShort, uParts);
    };
    const short = regenOf(plan);
    // G7 review: the hint is redrawn with the pressure the first call just added, without the formulas the cue suffix
    // already names (four other names instead of the same one twice)
    // G8 repair 1: the regeneration's hint names the opener formulas first, up to REGEN_HINT_FORMULAS labels
    // G9 repair 2: a short regeneration whose plan keeps several messages says them in its lead (post/pipeline.js
    // regenCueFor: « en quelques mots » alone made one message of 11 in 13 such regenerations)
    // (G9 repair 2 also tried naming the over-used first words and recurring pairs in the regeneration's hint: on 4
    // personas the regenerations that failed again rose from 8 of 77 to 9 of 35 — not kept, REPAIR-2 §3)
    // G15: a question asked to the persona (or one still waiting for an answer, whose cue asks it already): an answer
    const answer = plan.ctxType === 'question_to_me' && !plan.answerQ ? ANSWER_REGEN_CUE : '';
    const second = prompt(formulaHint(atQuota, pressure, failed, { regen: true }) + regenCueFor(result.cueSuffix, short.parts) + answer, short);
    meta.hinted?.push([...hintedFormulas(atQuota, pressure, failed, { regen: true }).map((t) => t.id), ...failed]);
    const temperature = Math.min(2, params.temperature + result.temperatureBump);
    const regenPlan = regenOf(post.plan);
    const regenRaws = await call(second.messages, temperature);
    regenAnswer = { raws: regenRaws, plan: regenPlan };
    result = await postProcess(regenRaws, {
      ...post, isRegen: true, plan: regenPlan, lengthBucket: post.plan.bucket,
    });
    meta.post.push(result.meta);
    recordFormulaPressure(pressure, result.meta);
    // G8 repair 2: no survivor at the regeneration → the first answer under the last call's rules (firstAgain)
    if ((result.kind === 'silence' && result.reason === 'no-survivor') || result.kind === 'regenerate') {
      const again = await firstAgain();
      if (again) result = again;
    }
    // G9: still no survivor: the person's short reply, else (addressed) a reaction (lastResort)
    if ((result.kind === 'silence' && result.reason === 'no-survivor') || result.kind === 'regenerate') {
      const fb = await lastResort();
      if (fb) return fb;
    }
    if (result.kind === 'regenerate') return { kind: 'silence', reason: 'no-survivor' };
  }
  if (result.kind === 'speak') {
    // G8: the sent reply's echo share goes into the persona's ledger (the echo budget of the next replies)
    const won = result.meta.candidates.find((c) => c.index === result.meta.winner);
    recordEcho(persona.echoLedger ?? null, won?.echo ?? null);
    return { kind: 'speak', parts: result.parts, candidateScore: result.candidateScore };
  }
  if (result.kind === 'react') return { kind: 'react', emoji: result.emoji };
  return { kind: 'silence', reason: result.kind === 'silence' ? result.reason : 'no-survivor' };
}

/** G9: own turns among this many turns before the message answered make the persona's own thread. */
const OWN_THREAD_TURNS = 4;

/**
 * G9 (G9 diag P2 §4: when the persona wrote in the last turns — 39 of 50 G8 cases for one persona —, it dropped its
 * own argument for a dry word or a joke, coherence −0.86; P3 §5): the persona's last own message among the
 * OWN_THREAD_TURNS turns before the message answered, when someone else wrote that message after it; null otherwise.
 * @param {readonly Turn[]} visible  chronological
 * @param {(t: Turn) => boolean} isOwn
 * @param {Turn|null} focus  the message answered
 * @returns {{ text: string }|null}
 */
function ownThreadOf(visible, isOwn, focus) {
  if (!focus || isOwn(focus)) return null;
  const i = visible.findIndex((t) => t.id === focus.id);
  const before = (i >= 0 ? visible.slice(0, i) : visible).slice(-OWN_THREAD_TURNS);
  const own = [...before].reverse().find((t) => isOwn(t));
  // a laugh, a word or an emote is no idea to go on with
  return own && countWords(own.text) >= OWN_THREAD_MIN_WORDS ? { text: own.text } : null;
}

/** G9: words the persona's own message needs to be a thread it continues. */
const OWN_THREAD_MIN_WORDS = 3;

/** G8: the buckets of a short reaction (the regeneration's length cue). */
const SHORT_BUCKETS = /** @type {const} */ (['XS', 'S']);

/**
 * G8 (G7 REPORT §6.5 / §6.1): the regeneration's plan (G8 repair 1: unless post/pipeline.js regenKeepsPlan) — a short
 * reaction: XS or S drawn at the person's own XS : S proportions in this ctxType (stats.length.byCtx, the plan's
 * distribution), never longer than the claim's bucket; the rest of the plan (laugh, emoji, form) as is.
 * G8 repair 1 (DEV check n° 1: every regeneration was one message, 17 of them under a plan of several): the messages
 * follow the claim's — a plan of ≥ 2 keeps 2 with the probability P(≥ 2 | short bucket) ÷ P(≥ 2 | the claim's bucket)
 * (stats.partsByBucket, at most 1: the claim's draw moved to the short length's rate, like coupledDraw), else 1; a plan
 * of one message stays one. Without `uParts` (or the rates): one message, as G8 had it.
 * @template {import('../types').Plan} P
 * @param {P} plan
 * @param {PersonStats|null|undefined} stats
 * @param {number} u  uniform in [0, 1)
 * @param {number} [uParts]  uniform in [0, 1): the messages' draw (default 1: one message)
 * @returns {P}
 */
function shortReactionPlan(plan, stats, u, uParts = 1) {
  const row = /** @type {Record<string, number[]|undefined>} */ (stats?.length?.byCtx ?? {})[plan.ctxType]
    ?? /** @type {Record<string, number[]|undefined>} */ (stats?.length?.byCtx ?? {}).statement;
  const xs = Math.max(0, row?.[0] ?? 0);
  const s = Math.max(0, row?.[1] ?? 0);
  /** @type {import('../types').Bucket} */
  const drawn = SHORT_BUCKETS[xs + s > 0 && u < xs / (xs + s) ? 0 : 1];
  const order = ['XS', 'S', 'M', 'L', 'XL'];
  const bucket = order.indexOf(plan.bucket) < order.indexOf(drawn) ? plan.bucket : drawn;
  const estChars = stats?.length?.medianCharsByBucket?.[bucket] ?? plan.estChars;
  /** P(≥ 2 messages | bucket), the person's (null when unknown). @param {string} b */
  const multiOf = (b) => {
    const r = /** @type {Record<string, number[]|undefined>} */ (stats?.partsByBucket ?? {})[b];
    if (!Array.isArray(r) || r.length < 2) return null;
    const pos = r.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
    const tot = pos.reduce((a, x) => a + x, 0);
    return tot > 0 ? pos.slice(1).reduce((a, x) => a + x, 0) / tot : null;
  };
  const from = multiOf(plan.bucket);
  const to = multiOf(bucket);
  const keep = plan.parts >= 2 && from !== null && to !== null && from > 0 && uParts < Math.min(1, to / from);
  return { ...plan, bucket, parts: keep ? 2 : 1, estChars };
}

/** G10: the bucket one shorter of the length knob (personaScales.<id>.lengthShift = -1): M → S, L → M, XL → L. */
const SHIFT_DOWN = Object.freeze(/** @type {Record<string, import('../types').Bucket>} */ ({ M: 'S', L: 'M', XL: 'L' }));

/**
 * G10: the persona's length knob (config personaScales.<id>.lengthShift, merged into its scales): -1 or 0.
 * @param {{ scales?: { lengthShift?: number } }} persona
 * @returns {0|-1}
 */
function lengthShiftOf(persona) {
  return persona.scales?.lengthShift === -1 ? -1 : 0;
}

/**
 * G10: P(XS..XL) with the M, L and XL mass moved one bucket down (the length knob's distribution).
 * @param {readonly number[]} probs
 * @returns {number[]}
 */
function shiftProbsDown(probs) {
  const p = BUCKETS.map((_, i) => (Number.isFinite(probs[i]) && probs[i] > 0 ? probs[i] : 0));
  return [p[0], p[1] + p[2], p[3], p[4], 0];
}

/**
 * G10 (G9 REPORT §2: the replies of ≥ 16 words fooled the judges at 0.009, 7 to 15 words at 0.09, ≤ 2 words at 0.33): the
 * length knob on a drawn plan — a text plan of M, L or XL asks one bucket shorter (SHIFT_DOWN), its messages drawn again
 * from the person's partsByBucket of the new bucket and its estChars taken from it (as balanceLength moves a bucket); an
 * emote alone, a GIF, an XS or S plan as drawn.
 * @template {PlanForm} P
 * @param {P} plan
 * @param {PersonStats} stats
 * @param {number} u  uniform in [0, 1): the messages' draw
 * @returns {P}
 */
function lengthShifted(plan, stats, u) {
  const to = SHIFT_DOWN[plan.bucket];
  if (!to || formOfPlan(plan) !== 'text') return plan;
  const row = /** @type {Record<string, number[]|undefined>} */ (stats.partsByBucket ?? {})[to];
  const parts = /** @type {1|2|3|4} */ ((((Array.isArray(row) ? drawIndex(row, u) : null) ?? Math.min(3, plan.parts - 1)) + 1));
  return { ...plan, bucket: to, parts, estChars: stats.length?.medianCharsByBucket?.[to] ?? plan.estChars };
}

/**
 * G7 repair 1: the claim's laugh / emoji draws balanced over the persona's own earlier replies (the outputs the
 * repetition rules read, grouped by reply): the ctxType's rate the planner drew at (planner.js replyFormRates) and
 * the person's overall share (`stats.replyForms`); nothing without measured shares (no index).
 * @template {import('../types').Plan} P
 * @param {P} plan
 * @param {PersonaRuntime} persona
 * @param {{ ownOutputs: readonly string[], ownReplyParts: readonly number[] }} ctx
 * @param {Rng} rng
 * @param {{ multi?: boolean, lengthShift?: 0|-1 }} [o]  G8 B: balance the multi-message draw too (default true; an opener
 *   keeps its plan). G10: `lengthShift`, the persona's length knob (the length balance aims at the shifted distribution)
 * @returns {{ plan: P, changed: string[] }}
 */
function balanceForms(plan, persona, ctx, rng, o = {}) {
  const overall = /** @type {{ replyForms?: { laugh?: number, emoji?: number } }} */ (persona.stats)?.replyForms;
  if (!overall) return { plan, changed: [] };
  // G8 repair 2: the length first (the multi-message draw depends on the bucket)
  const len = o.multi !== false ? balanceLength(plan, persona, ctx, rng, o.lengthShift ?? 0) : { plan, changed: false };
  const lengthChanged = len.changed;
  plan = len.plan;
  const cell = replyFormRates(persona.stats, plan.ctxType);
  /** @param {number|null} rate @param {unknown} target */
  const fr = (rate, target) => (rate === null || typeof target !== 'number' || !Number.isFinite(target) ? null : { rate, target });
  // G8 B: the multi-message draw balanced too — P(≥ 2 | the plan's bucket) and the person's share of such replies
  const row = /** @type {number[]|undefined} */ (/** @type {Record<string, number[]>} */ (persona.stats.partsByBucket ?? {})[plan.bucket]);
  const multiTarget = persona.realRates?.multi;
  const multi = o.multi !== false && Array.isArray(row) && row.length >= 2 && typeof multiTarget === 'number' && Number.isFinite(multiTarget)
    ? { rate: row.slice(1).reduce((s, x) => s + (x > 0 ? x : 0), 0) / Math.max(1e-9, row.reduce((s, x) => s + (x > 0 ? x : 0), 0)), target: multiTarget, partsRow: row }
    : null;
  // G11 (G10 REPORT §3: one persona's real replies are often an emote alone, the bot's never): the emote-alone draw balanced
  // too — the planner's P(emote alone | no GIF) for the ctxType, the person's overall share of such replies (TRAIN)
  const emoteTarget = /** @type {{ emoteOnly?: number }} */ (overall).emoteOnly;
  const emoteRate = cell.emoteOnly === null ? null : Math.min(1, cell.emoteOnly / Math.max(1e-9, 1 - Math.min(cell.gif ?? 0, 0.99)));
  const emoteOnly = o.multi !== false && emoteRate !== null && typeof emoteTarget === 'number' && Number.isFinite(emoteTarget)
    ? {
      rate: emoteRate, target: emoteTarget, history: emoteHistory(ctx.ownOutputs, ctx.ownReplyParts),
      xsChars: persona.stats.length?.medianCharsByBucket?.XS ?? null,
    }
    : null;
  const forms = balancePlanForms(plan, {
    laugh: fr(cell.laugh, overall.laugh),
    emoji: fr(cell.emoji, overall.emoji),
    // G9: the question draw, balanced like the laugh / emoji ones
    question: fr(cell.question, /** @type {{ question?: number }} */ (overall).question),
    multi,
    emoteOnly,
    replyParts: ctx.ownReplyParts,
    history: formHistory(ctx.ownOutputs, ctx.ownReplyParts),
    rng,
  });
  return lengthChanged ? { plan: forms.plan, changed: ['length', ...forms.changed] } : forms;
}

/**
 * G8 repair 2: the plan's length bucket balanced over the persona's earlier replies (post/forms.js balancedBucket): the
 * planner's bucket distribution of the ctxType (shifted by scales.length, as samplePlan) tilted by the persona's
 * shortfall against the person's mean words per reply (styleRates: wordsByBucket over bucketsAll); a moved bucket draws
 * its messages again from partsByBucket and takes its estChars. Not for an emote alone or a GIF (their own forms), nor
 * without the person's style rates.
 * G10: under the persona's length knob (`lengthShift` -1, lengthShifted already moved the drawn bucket) the planner's
 * distribution and the person's mean words both come from the shifted distribution (shiftProbsDown): the balance aims at
 * the knob's length instead of drawing the long buckets back.
 * @template {import('../types').Plan} P
 * @param {P} plan
 * @param {PersonaRuntime} persona
 * @param {{ ownOutputs: readonly string[], ownReplyParts: readonly number[] }} ctx
 * @param {Rng} rng
 * @param {0|-1} [lengthShift]
 * @returns {{ plan: P, changed: boolean }}
 */
function balanceLength(plan, persona, ctx, rng, lengthShift = 0) {
  const style = persona.styleRates;
  const words = style?.wordsByBucket;
  if (!style || !words || /** @type {PlanForm} */ (plan).emoteOnly === true || plan.gifOk === true) return { plan, changed: false };
  const W = BUCKETS.map((b) => words[b] ?? null);
  const all = lengthShift === -1 ? shiftProbsDown(style.bucketsAll) : style.bucketsAll;
  const target = all.reduce((s, p, i) => s + (p > 0 ? p : 0) * (W[i] ?? DEFAULT_BUCKET_WORDS[i]), 0);
  const drawn = BUCKETS.indexOf(plan.bucket);
  if (drawn < 0) return { plan, changed: false };
  const planned = shiftBuckets(bucketProbs(persona.stats, plan.ctxType), persona.scales?.length ?? 1);
  const probs = lengthShift === -1 ? shiftProbsDown(planned) : planned;
  const r = balancedBucket(probs, W, drawn, {
    target, history: replyWords(ctx.ownOutputs, ctx.ownReplyParts), u: rng.fork('length').u(), u2: rng.fork('length-excess').u(),
  });
  if (r.index === drawn) return { plan, changed: false };
  const bucket = BUCKETS[r.index];
  const row = /** @type {Record<string, number[]|undefined>} */ (persona.stats.partsByBucket ?? {})[bucket];
  const parts = /** @type {1|2|3|4} */ (((Array.isArray(row) ? drawIndex(row, rng.fork('length-parts').u()) : null) ?? 0) + 1);
  const estChars = persona.stats.length?.medianCharsByBucket?.[bucket] ?? plan.estChars;
  return { plan: { ...plan, bucket, parts, estChars }, changed: true };
}

/**
 * The WP6 PostContext of this claim.
 * @param {Claim} claim
 * @param {Deps} deps
 * @param {ReturnType<typeof gatherContext>} ctx
 * @param {RetrievedShot[]} shots
 * @returns {PostContext}
 */
function postContext(claim, deps, ctx, shots) {
  const { persona, people, config, llm } = deps;
  const twin = people.person(persona.personId);
  const anchorAuthor = ctx.anchor?.author ?? null;
  const moderation = { moderate: (/** @type {string[]} */ texts) => llm.moderate(texts, { signal: deps.signal }) };
  // §16: an opener may ping only the human the Director drew (at the persona's opener ping rate), nobody else
  const opener = claim.kind === 'initiative';
  const pingUserId = opener ? deps.initiative?.pingUserId ?? null : null;
  const mentionRate = opener
    ? (pingUserId ? (deps.initiative?.pingRate ?? 0) * persona.scales.mentions : 0)
    : persona.stats.mentionRate * persona.scales.mentions;
  return {
    stats: persona.stats,
    plan: claim.plan,
    rng: deps.rng.fork('compose', claim.id, claim.regen),
    firstName: persona.firstName,
    // A12 floor (a) also reads the channel's last turns: a reply can sexualize a minor by completing their joke
    checkLocal: (text) => checkLocal(text, { denylist: persona.denylist, personId: persona.personId, extraDeny: persona.extraDeny ?? persona.cfg.safety.extraDeny, context: ctx.recentTexts }),
    moderate: config.safety.moderation
      ? (text) => checkModeration(text, moderation, config.safety.thresholds, { namesPerson: people.matchNames(text).length > 0 || /@\p{L}/u.test(text) })
      : null,
    // the tic quota: the mined tics and the bible's formulas (REPORT2 P1 item 7)
    lexicon: persona.quotaLexicon ?? persona.lexicon,
    charLm: persona.charLm,
    serverLm: persona.serverLm,
    labels: ctx.labels,
    reactClass: deps.reactClass ?? 'other',
    ownOutputs: ctx.ownOutputs,
    ownReplyParts: ctx.ownReplyParts,
    channelTexts: ctx.channelTexts,
    recentTexts: ctx.recentTexts,
    twinTexts: ctx.twinTexts,
    // G15 (A16 character rule): the humans' last turns
    humanTexts: ctx.humanTexts,
    lastText: ctx.lastText,
    // G8: the persona's echo ledger (the echo budget, post/echo.js)
    echoLedger: persona.echoLedger ?? null,
    // G8 B: the session casing and the first name of the person answered (post/forms.js, post/tics.js)
    casing: persona.casingModel ? { model: persona.casingModel, history: ctx.casingHistory } : null,
    addressee: ctx.addressee,
    realRates: persona.realRates ?? null,
    // G9: the bible's words the person seldom writes (post/lore.js)
    bibleWords: persona.bibleWords ?? null,
    copyset: persona.retriever?.copyset ?? null,
    shots: shots.map((s) => ({ target: s.target })),
    assistantese: LEXICONS.assistantese.terms,
    // A11.5: the score weights chosen by the DEV ablation (config)
    scoreWeights: config.generation.scoreWeights,
    // A8.5: threshold_P lives in the stats (WP15); absent → the best non-rejected candidate
    threshold: typeof persona.stats.scoreThreshold === 'number' && Number.isFinite(persona.stats.scoreThreshold)
      ? persona.stats.scoreThreshold : undefined,
    isRegen: false,
    regenTempBump: config.generation.regenTempBump,
    // G8 repair 1: the regeneration's plan (post/pipeline.js regenKeepsPlan; the cue's lead follows it)
    regenPlan: config.generation.regenPlan,
    mode: deps.mode ?? null,
    modeCtx: deps.modeCtx ?? {},
    gifs: persona.gifs,
    guildEmojis: deps.guildEmojis ?? null,
    inlineEmojiMap: persona.globalStats?.inlineEmojiMap,
    mentions: {
      resolve: (name) => {
        // G15: a plain « @Prénom » names that person's bot when the bot, not the human, is the one in the conversation
        const prefer = [...(opener ? [pingUserId] : [anchorAuthor?.id ?? null]), ...(opener ? [] : ctx.recentByRecency)]
          .filter((x) => typeof x === 'string');
        const r = people.resolveOutputMention(name, { prefer });
        return r ? { userId: r.userId, kind: r.kind } : null;
      },
      mentionRate,
      anchorAuthorId: opener ? pingUserId : anchorAuthor?.id ?? null,
      recentAuthorIds: opener ? [] : ctx.recentAuthorIds,
      twinUserIds: twin?.userIds ?? [],
      twinAddressedBot: Boolean(anchorAuthor && anchorAuthor.kind === 'human' && anchorAuthor.personId === persona.personId && claim.cond === 'addressed'),
      selfUserIds: ctx.botUserId ? [ctx.botUserId] : [],
    },
    typosEnabled: config.typos.enabled,
  };
}

module.exports = {
  ownThreadOf, OWN_THREAD_TURNS, movedOnSince, ANSWER_REGEN_CUE, lengthShifted, lengthShiftOf, shiftProbsDown, SHIFT_DOWN,
  compose, callParams, maxTokensFor, planMaxTokens, regenSeed, gatherContext, plainOutput, liveReason, formulaHint, hintedFormulas, recentlyWritten,
  recordFormulaPressure, balanceForms, shortReactionPlan, STOP, HISTORY, HINT_FORMULAS, REGEN_HINT_FORMULAS, TOKENS_PER_WORD,
};
