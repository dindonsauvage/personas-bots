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
 * gives the draws the pipeline enforced.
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
const { postProcess } = require('../post/pipeline');
const { checkLocal, checkModeration } = require('../safety/safety');
const { LEXICONS } = require('../core/lexicons');
const { isRenderable } = require('../core/render');
const { nullLogger } = require('../obs/log');
const { buildMessages, peopleInWindow, windowFoldedOf, reasonText } = require('./promptBuilder');
const { keyText } = require('./retrieval');
const { formOfPlan } = require('../post/text');
const { emoteCapReached, formulasAtQuota, FORMULA_WINDOW } = require('../post/repetition');
const { balancePlanForms, formHistory } = require('../post/forms');
const { replyFormRates } = require('./planner');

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
 * The at-quota formulas the hint names, in order (see formulaHint), at most HINT_FORMULAS distinct labels.
 * @param {readonly import('../types').LexiconTic[]} atQuota
 * @param {ReadonlyMap<string, number>|null} [pressure]
 * @param {ReadonlySet<string>|null} [exclude]
 * @returns {import('../types').LexiconTic[]}
 */
function hintedFormulas(atQuota, pressure = null, exclude = null) {
  const p = (/** @type {import('../types').LexiconTic} */ t) => pressure?.get(t.id) ?? 0;
  const ordered = atQuota.map((t, i) => ({ t, i }))
    .filter(({ t }) => Boolean(t.label) && !exclude?.has(t.id))
    .sort((a, b) => p(b.t) - p(a.t) || Number(a.t.mode === 'remove') - Number(b.t.mode === 'remove') || a.i - b.i)
    .map(({ t }) => t);
  /** @type {Set<string>} */
  const labels = new Set();
  return ordered.filter((t) => {
    const label = /** @type {string} */ (t.label);
    if (labels.has(label)) return true;
    if (labels.size >= HINT_FORMULAS) return false;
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
 */
function formulaHint(atQuota, pressure = null, exclude = null) {
  const labels = [...new Set(hintedFormulas(atQuota, pressure, exclude).map((t) => /** @type {string} */ (t.label)))];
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
  if (!pressure || !ids.size) return ids;
  for (const [k, v] of pressure) pressure.set(k, v * PRESSURE_DECAY);
  for (const id of ids) pressure.set(id, (pressure.get(id) ?? 0) + 1);
  return ids;
}

/**
 * The part of LlmClient (WP3) the composer uses.
 * @typedef {object} ComposeLlm
 * @property {(o: ChatOptions) => Promise<ChatResult>} chat
 * @property {(texts: readonly string[], o?: CallOptions) => Promise<Float32Array[]>} embed
 * @property {(texts: string[], o?: CallOptions) => Promise<Record<string, number>[]>} moderate
 * @property {(route?: string) => { n: boolean }} [capabilities]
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
 * @property {{ laugh: boolean|null, emoji: boolean|null, balanced: string[] }} [forms]  G7 repair 1: the laugh / emoji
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
 */
function liveReason(claim, anchor, persona, people, now) {
  const plan = claim.plan;
  if (!anchor || anchor.deleted || !X_REASONS.has(plan.ctxType)) return plan.reasonText;
  return reasonText(plan.ctxType, {
    who: people.authorLabel(anchor.author, persona.id),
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
    caps = llm.capabilities?.(route) ?? caps;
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

  /** @type {Set<string>} */
  const labels = new Set();
  for (const t of windowTurns) {
    labels.add(people.authorLabel(t.author, persona.id));
    if (t.author.personId) labels.add(people.displayName(t.author.personId));
  }
  const addresseeId = anchor?.author.personId ?? null;
  const present = peopleInWindow(windowTurns, { addresseeId, selfPersonId: persona.personId });
  // the message the reply answers: the anchor, else the last turn of someone else; an opener answers nobody
  const focusTurn = claim.kind === 'initiative' ? null
    : anchor && !anchor.deleted ? anchor : visible.filter((t) => !isOwn(t)).at(-1) ?? null;
  return {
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
    focus: focusTurn ? { who: people.authorLabel(focusTurn.author, persona.id), text: focusTurn.text } : null,
    twinTexts: twinTurns.slice(-HISTORY.twin).map((t) => t.text),
    twinLastTs: deps.twin?.lastPostTs ?? twinTurns.at(-1)?.ts ?? null,
    labels: [...labels],
    recentAuthorIds: [...new Set(ring.filter((t) => !t.deleted).slice(-HISTORY.recentAuthors).map((t) => t.author.id))],
    botUserId,
    addresseeId,
  };
}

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
    return done(await composeInner(claim, normalizeDeps(deps), meta));
  } catch (e) {
    if (e instanceof LlmError) return done({ kind: 'silence', reason: e.kind === 'aborted' ? 'aborted' : `llm:${e.kind}` });
    log.warn('composition en échec', { persona: claim.personaId, claim: claim.id, error: e instanceof Error ? e.name : 'erreur' });
    return done({ kind: 'silence', reason: 'error' });
  }
}

/**
 * @param {Claim} claim
 * @param {Deps} deps
 * @param {ComposeMeta} meta
 * @returns {Promise<ComposeResult>}
 */
async function composeInner(claim, deps, meta) {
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
  const quotaCue = formulaHint(atQuota, pressure);
  meta.hinted = [hintedFormulas(atQuota, pressure).map((t) => t.id)];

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

  // G7 repair 1: the laugh / emoji draws balanced over the persona's earlier replies (post/forms.js balancePlanForms)
  const balanced = deps.formBalance === false
    ? { plan: claim.plan, changed: [] }
    : balanceForms(claim.plan, persona, ctx, deps.rng.fork('forms-balance', claim.id));
  // A11.1: a drawn emote alone the cap would reject (the persona's quota of emotes alone is used up) is asked as words
  const basePlan = /** @type {PlanForm} */ (balanced.plan).emoteOnly && emoteCapReached(ctx.ownOutputs, persona.realRates ?? null)
    ? asText(balanced.plan) : balanced.plan;
  meta.forms = {
    laugh: typeof basePlan.laugh === 'boolean' ? basePlan.laugh : null,
    emoji: typeof basePlan.emoji === 'boolean' ? basePlan.emoji : null,
    balanced: [...balanced.changed],
  };
  const plan = { ...basePlan, reasonText: liveReason(claim, ctx.anchor, persona, people, now) };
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
    extraCue: openerCue + extraCue,
    budgets: deps.budgets,
  });

  /** @param {ChatMessage[]} messages @param {number} temperature @returns {Promise<RawChoice[]>} */
  const call = async (messages, temperature) => {
    meta.calls++;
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
      seed: deps.seed,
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

  const post = { ...postContext(claim, deps, ctx, shots), plan: basePlan };
  const first = prompt(quotaCue);
  meta.prompt = first.meta;
  let result = await postProcess(await call(first.messages, params.temperature), post);
  meta.post.push(result.meta);
  const failed = recordFormulaPressure(pressure, result.meta);
  // A8.4: the claim's budget of persona calls may leave no room for this regeneration
  if (result.kind === 'regenerate' && meta.calls >= maxCalls) return { kind: 'silence', reason: 'no-survivor' };
  if (result.kind === 'regenerate') {
    // §14 selection: no survivor → one regeneration, warmer, with the reject reasons as a cue; then silence. A drawn
    // GIF / emote alone that could not be sent (no GIF of the bank matches, an emote the person never uses, the cap)
    // is not asked again: the regeneration answers in words
    meta.regenerated = true;
    const formFailed = formOfPlan(basePlan) !== 'text';
    // G7 review: the hint is redrawn with the pressure the first call just added, without the formulas the cue suffix
    // already names (four other names instead of the same one twice)
    const second = prompt(formulaHint(atQuota, pressure, failed) + result.cueSuffix, formFailed ? asText(plan) : plan);
    meta.hinted?.push([...hintedFormulas(atQuota, pressure, failed).map((t) => t.id), ...failed]);
    const temperature = Math.min(2, params.temperature + result.temperatureBump);
    result = await postProcess(await call(second.messages, temperature), {
      ...post, isRegen: true, ...(formFailed ? { plan: asText(post.plan) } : {}),
    });
    meta.post.push(result.meta);
    recordFormulaPressure(pressure, result.meta);
    if (result.kind === 'regenerate') return { kind: 'silence', reason: 'no-survivor' };
  }
  if (result.kind === 'speak') return { kind: 'speak', parts: result.parts, candidateScore: result.candidateScore };
  if (result.kind === 'react') return { kind: 'react', emoji: result.emoji };
  return { kind: 'silence', reason: result.kind === 'silence' ? result.reason : 'no-survivor' };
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
 * @returns {{ plan: P, changed: string[] }}
 */
function balanceForms(plan, persona, ctx, rng) {
  const overall = /** @type {{ replyForms?: { laugh?: number, emoji?: number } }} */ (persona.stats)?.replyForms;
  if (!overall) return { plan, changed: [] };
  const cell = replyFormRates(persona.stats, plan.ctxType);
  /** @param {number|null} rate @param {unknown} target */
  const fr = (rate, target) => (rate === null || typeof target !== 'number' || !Number.isFinite(target) ? null : { rate, target });
  return balancePlanForms(plan, {
    laugh: fr(cell.laugh, overall.laugh),
    emoji: fr(cell.emoji, overall.emoji),
    history: formHistory(ctx.ownOutputs, ctx.ownReplyParts),
    rng,
  });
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
    checkLocal: (text) => checkLocal(text, { denylist: persona.denylist, personId: persona.personId, extraDeny: persona.extraDeny ?? persona.cfg.safety.extraDeny }),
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
    lastText: ctx.lastText,
    realRates: persona.realRates ?? null,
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
    mode: deps.mode ?? null,
    modeCtx: deps.modeCtx ?? {},
    gifs: persona.gifs,
    guildEmojis: deps.guildEmojis ?? null,
    inlineEmojiMap: persona.globalStats?.inlineEmojiMap,
    mentions: {
      resolve: (name) => {
        const r = people.resolveOutputMention(name);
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
  compose, callParams, maxTokensFor, gatherContext, plainOutput, liveReason, formulaHint, hintedFormulas, recordFormulaPressure,
  balanceForms, STOP, HISTORY, HINT_FORMULAS,
};
