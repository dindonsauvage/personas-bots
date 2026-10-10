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
const { emoteCapReached } = require('../post/repetition');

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
const HISTORY = Object.freeze({ own: 50, channel: 15, twin: 20, recentAuthors: 20 });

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
 * @property {{ outputs: { recent: (personaId: string, o?: { limit?: number }) => { text: string }[] } }|null} [store]
 * @property {GuildEmojis|null} [guildEmojis]
 * @property {number} [seed]  random_seed (sim/eval only)
 * @property {AbortSignal} [signal]  the claim was cancelled
 * @property {readonly (number|string)[]} [excludeConvIds]  eval: corpus conversation of the case (no leakage)
 * @property {Partial<PromptBudgets>} [budgets]
 * @property {Logger} [log]
 * @property {import('../core/initiative').InitiativeExtras|null} [initiative]  an initiative claim's hint cue and only
 *   allowed ping (§16; the Director's ComposeContext.initiative)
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
  const ownOutputs = deps.ownOutputs
    ? [...deps.ownOutputs]
    : deps.store
      ? deps.store.outputs.recent(persona.id, { limit: HISTORY.own }).map((o) => plainOutput(o.text, people)).reverse()
      : visible.filter(isOwn).slice(-HISTORY.own).map((t) => t.text);
  const twinTurns = ring.filter((t) => !t.deleted && isTwin(t));

  /** @type {Set<string>} */
  const labels = new Set();
  for (const t of windowTurns) {
    labels.add(people.authorLabel(t.author, persona.id));
    if (t.author.personId) labels.add(people.displayName(t.author.personId));
  }
  const addresseeId = anchor?.author.personId ?? null;
  const present = peopleInWindow(windowTurns, { addresseeId, selfPersonId: persona.personId });
  return {
    anchor,
    pinIds,
    windowTurns,
    windowStartSeq,
    present,
    windowFolded: windowFoldedOf(windowTurns),
    ownOutputs,
    channelTexts: visible.filter((t) => !isOwn(t)).slice(-HISTORY.channel).map((t) => t.text),
    // every author, own turns included (REPORT2 §4b line-level anti-echo)
    recentTexts: visible.slice(-HISTORY.channel).map((t) => t.text),
    // the message the reply answers (the score's echo term): the anchor, else the last turn of someone else; an
    // opener answers nobody
    lastText: claim.kind === 'initiative' ? null
      : anchor && !anchor.deleted ? anchor.text : visible.filter((t) => !isOwn(t)).at(-1)?.text ?? null,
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
    }, async (text) => {
      const [v] = await llm.embed([text], { purpose: 'embed', priority: params.priority, signal: deps.signal });
      return v ?? null;
    });
  }

  // A11.1: a drawn emote alone the cap would reject (the persona's quota of emotes alone is used up) is asked as words
  const basePlan = /** @type {PlanForm} */ (claim.plan).emoteOnly && emoteCapReached(ctx.ownOutputs, persona.realRates ?? null)
    ? asText(claim.plan) : claim.plan;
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
  const first = prompt('');
  meta.prompt = first.meta;
  let result = await postProcess(await call(first.messages, params.temperature), post);
  meta.post.push(result.meta);
  // A8.4: the claim's budget of persona calls may leave no room for this regeneration
  if (result.kind === 'regenerate' && meta.calls >= maxCalls) return { kind: 'silence', reason: 'no-survivor' };
  if (result.kind === 'regenerate') {
    // §14 selection: no survivor → one regeneration, warmer, with the reject reasons as a cue; then silence. A drawn
    // GIF / emote alone that could not be sent (no GIF of the bank matches, an emote the person never uses, the cap)
    // is not asked again: the regeneration answers in words
    meta.regenerated = true;
    const formFailed = formOfPlan(basePlan) !== 'text';
    const second = prompt(result.cueSuffix, formFailed ? asText(plan) : plan);
    const temperature = Math.min(2, params.temperature + result.temperatureBump);
    result = await postProcess(await call(second.messages, temperature), {
      ...post, isRegen: true, ...(formFailed ? { plan: asText(post.plan) } : {}),
    });
    meta.post.push(result.meta);
    if (result.kind === 'regenerate') return { kind: 'silence', reason: 'no-survivor' };
  }
  if (result.kind === 'speak') return { kind: 'speak', parts: result.parts, candidateScore: result.candidateScore };
  if (result.kind === 'react') return { kind: 'react', emoji: result.emoji };
  return { kind: 'silence', reason: result.kind === 'silence' ? result.reason : 'no-survivor' };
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

module.exports = { compose, callParams, maxTokensFor, gatherContext, plainOutput, liveReason, STOP };
