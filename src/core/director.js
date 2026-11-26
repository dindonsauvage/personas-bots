'use strict';
/**
 * Director (SPEC §4, §5, §8, §9): the single place where the engine reacts to Discord events and decides.
 *
 * - Events (§5.3): every message goes into the shared transcript; human messages reset the bot chain, update presence,
 *   run the eager staleness checks (twin answered), the kill phrase, and (re)arm the per-channel settle timer (§8.2);
 *   our persona's messages are attached to their claim and arm a tick 1.5 s after the claim's last part. Edits and
 *   deletes run the anchor rules (§9.3 rule 1); deleting a bot message or a twin's 🛑/❌ mutes that persona in the
 *   channel for 60 min; a delete also purges the stored text, the facts derived from it and marks summaries stale
 *   (through the transcript's store port).
 * - Tick (§5.4): burst = the undecided turns → incoming moderation (distress gate, §17.2) → turnTaking.decide → trace
 *   → claims (caps reserved) → late answers (§8.5, in memory) → reactions (§15).
 * - Claim pipeline (§5.5, §9): wait for genStartAt → one claim composing per channel (except a crossed message) → S0 →
 *   compose (late binding, at most one regeneration) → S1 → typing loop → S2 before each part → send with
 *   nonce `<claimId>.<partIdx>`. Failure always means silence: nothing is ever sent as a fallback. A claim makes at
 *   most MAX_PERSONA_CALLS persona LLM calls in total (A8.4): the composer's own regeneration and an S1 regeneration
 *   share that budget (compose gets what is left; S1 regenerates only while something is left).
 * - Modes (A8.1): a `pb mode` override > `modes.byChannel` > the persona's `mode` > `modes.default` (modes/index.js
 *   resolveMode).
 * - C6 hard cap at the send (A9.1, §9.3 rule 0b): S0, S1 and S2 cancel (the remaining parts of) a claim once the
 *   channel has maxBotMsgsWithoutHuman bot messages since the last human turn, whatever planned it.
 * - §8.6 caps hold on POSTED replies too (rule 0d at S2): the units are reserved at planning time, so a reply is
 *   dropped before its first part when the rolling hour of posted replies (store outputs, `score.part` 0) of its
 *   persona, channel or server is already full (G14: the caps count replies, not their messages).
 * - Activity scales (A10.5, A11.7): the global `personaScales` entry of each persona is merged over its scales
 *   (withPersonaScales; speak → turnTaking.decide, initiative → initiativeTick, reactions → decideReactions).
 * - Retrieval gets the kind of the claim's channel (A8.6, core/channelKinds.js, config `channelKinds`).
 * - Boot (C16): every claim that was not sent is cancelled (store.cancelUnsentClaims) and its unused caps released.
 * - Activity in channels the engine does not process (`onActivity`, ids and time only): presence, nothing else
 *   (the twin's ELSEWHERE and "a human posted on the server" are guild-wide).
 * - Initiative (§16, core/initiative.js): the 60 s loop asks initiativeTick which persona opens a conversation where,
 *   and plans each opener through submit (the tick's gates and caps hold). The opener's hint (memory hook or seed) and
 *   its only allowed ping go to the composer with the claim (`ComposeContext.initiative`); a sent opener counts in the
 *   rolling 24 h store counters (persona, server, channel cooldown). A channel the engine has not watched since its
 *   start (no history merged, no live message) is never older-quiet than the start itself.
 *
 * - G14 (live test of 2026-10-18: replies sent minutes after the humans had changed the subject, bots answering each
 *   other about a game the humans had left, a pinged bot moved onto another bot's message, the user's own bot answering
 *   in 3 h, the hourly caps full after 13 min): staleness rule 3b (movedOn: a reply whose conversation moved on is
 *   dropped before composing — its persona draws again on the newer turns — or composed again once on the latest human
 *   message, never sent stale); rule 2 never moves a claim that answers a human onto a bot's message; a bot burst that
 *   answered something older than the latest human message gets no bot reply (ChannelState.staleBotBurst); the channel
 *   is `hot` (latencies of the bots in the conversation capped at 45 s, turnTaking.HOT_MAX_LATENCY_MS) and `active`
 *   (an explicitly addressed bot that is around — its twin HERE included — gets the answer floor, and no late answer);
 *   a request for a GIF / an emote meant for a bot draws that form in its plan (Scene.ask → askFor → planner `ask`);
 *   config turnTaking.twin.cancelOnTwinAnswer (rule 3, default true); the §8.6 hourly caps count replies (claims.js).
 *   G14 review: near its caps a bot paces itself (capPace, config turnTaking.caps.paceFrom, default 1 = off) instead of
 *   burning the hour's replies in minutes and falling silent; a promised GIF is never cut at the reply's part bound.
 *
 * Everything time-related goes through the injected clock, every draw through `rng.fork(...)`; the composer, the
 * transport, the LLM gateway and the store are injected, so the simulator and the CI scenarios run this same code on a
 * VirtualClock. Logs carry ids, labels, numbers and reasons only, never message text.
 */
const { TranscriptStore } = require('./transcript');
const { Presence } = require('./presence');
const { Claims } = require('./claims');
const { decide, loadModel, fallbackPlan, isBotBurst, lastSpeechTurn, hotCapped, ADDRESSED_W, EXPLICIT_BOT_W } = require('./turnTaking');
const timing = require('./timing');
const { decideReactions } = require('./reactions');
const { buildScene, ctxTypeOf, isSpeech, isTrivialTurn } = require('./scene');
const { analyze, explicitOtherTargetFor } = require('./addressing');
const { changesSubject, anchorContext, namesOf, contentStems } = require('./topic');
const { createChannelPolicy } = require('./channelPolicy');
const { foldText } = require('./normalize');
const { frDuration } = require('./render');
const { resolveMode, assertModeConfig, DEFAULT_REGISTRY, timingMult } = require('../modes');
const { channelKindOf, compileChannelKinds, DEFAULT_CHANNEL_KINDS } = require('./channelKinds');
const { createTracer } = require('../obs/trace');
const { nullLogger } = require('../obs/log');
const { isDistress, confirmDistress, factAllowed } = require('../safety/safety');
const { muteScope } = require('../store/repos');
const { PersonaConfigSchema, withPersonaScales } = require('../data/schemas');
const initiative = require('./initiative');
const questions = require('./questions');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').TurnAuthor} TurnAuthor */
/** @typedef {import('../types').Burst} Burst */
/** @typedef {import('../types').Claim} Claim */
/** @typedef {import('../types').ClaimState} ClaimState */
/** @typedef {import('../types').ComposeResult} ComposeResult */
/** @typedef {import('../types').CoreEvent} CoreEvent */
/** @typedef {import('../types').Part} Part */
/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').Mode} Mode */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').GlobalStats} GlobalStats */
/** @typedef {import('../types').Lexicon} Lexicon */
/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').PresenceStatus} PresenceStatus */
/** @typedef {import('../types').Transport} Transport */
/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').TimerHandle} TimerHandle */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../types').GlobalConfig} GlobalConfig */
/** @typedef {import('../types').PersonaConfig} PersonaConfig */
/** @typedef {import('../types').DecisionTrace} DecisionTrace */
/** @typedef {import('../types').Addressing} Addressing */
/** @typedef {import('../store/repos').Store} Store */
/** @typedef {import('./people').People} People */
/** @typedef {import('./transcript').ChannelTranscript} ChannelTranscript */
/** @typedef {import('./turnTaking').ClaimDraft} ClaimDraft */
/** @typedef {import('./turnTaking').LateDraft} LateDraft */
/** @typedef {import('./turnTaking').Decision} Decision */
/** @typedef {import('./turnTaking').ChannelState} ChannelState */
/** @typedef {import('./turnTaking').CandidatePersona} CandidatePersona */
/** @typedef {import('./turnTaking').PlanRequest} PlanRequest */
/** @typedef {import('./claims').ClaimInput} ClaimInput */
/** @typedef {import('./channelPolicy').ChannelInfo} ChannelInfo */
/** @typedef {import('./initiative').InitiativeExtras} InitiativeExtras */
/** @typedef {import('./initiative').InitiativeFire} InitiativeFire */
/** @typedef {import('./initiative').InitiativeChannel} InitiativeChannel */
/** @typedef {import('../modes').ModeOverride} ModeOverride */
/** @typedef {import('../modes').ModeRegistry} ModeRegistry */

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
/** §8.2 "while any human typingStart in channel within last 9 s". */
const TYPING_RECENT_MS = 9000;
/** §8.2 fast lane: authors who rarely send multi-message bursts. */
const FAST_LANE_PBURST2 = 0.3;
/** §6.1 a bootstrapped ping younger than this, unanswered, still gets a tick. */
const BOOTSTRAP_PING_MS = 5 * MIN_MS;
/** §9.3 rule 1: an anchor edit is significant below this char-3 Jaccard. */
const ANCHOR_EDIT_JACCARD = 0.6;
/** §9.3 rule 4: cancel probability when someone else answered the anchor first. */
const ANSWERED_CANCEL_P = 0.7;
/** §9.3 rule 4: the next turn "addresses the anchor author" from this weight (continuity included). */
const ANSWER_ADDRESS_W = 0.6;
/** §9.3 S2: wait for a human who started typing ≤ 3 s ago, at most 4 s. */
const S2_TYPING_RECENT_MS = 3000;
const S2_TYPING_WAIT_MS = 4000;
/** §8.5: a late answer is dropped when more than this many turns passed. */
const LATE_MAX_TURNS = 40;
/** §8.4 initiativeActive window. */
const INITIATIVE_ACTIVE_MS = 30 * MIN_MS;
/** A claim waiting for its channel (another claim composing/typing) gives up after this. */
const CHANNEL_WAIT_MAX_MS = 2 * MIN_MS;
const CHANNEL_WAIT_STEP_MS = 1000;
/** §17.7 twin stop reactions. */
const STOP_EMOJIS = new Set(['🛑', '❌']);
/** Background loop period (§5.6). */
const LOOP_MS = 60_000;
/** Bounded maps of our own message ids / nonces. */
const MAX_OWN_IDS = 2000;
/** A8.4: persona LLM calls per claim, all compositions and regenerations included. */
const MAX_PERSONA_CALLS = 2;
/**
 * G14 hot channel (turnTaking ChannelState.hot): at least HOT_MIN_TURNS speech turns, one of them human, within
 * HOT_WINDOW_MS ("several messages a minute").
 */
const HOT_WINDOW_MS = 120_000;
const HOT_MIN_TURNS = 4;
/**
 * G14 active channel (ChannelState.active): at least ACTIVE_MIN_TURNS speech turns, one of them human, within
 * ACTIVE_WINDOW_MS — a conversation, not a lone ping in a quiet channel.
 */
const ACTIVE_WINDOW_MS = 5 * MIN_MS;
const ACTIVE_MIN_TURNS = 3;
/** G14 staleness rule 3b: this many newer human messages (not trivial) mean the conversation moved on. */
const MOVED_ON_HUMANS = 2;
/**
 * G16 (live test 2026-11-10: « send your best GIF, all of you » — ten of eleven bots were busy with a reply when it was
 * asked, so nobody sent one; « send it », « show » to the bot that had answered « I have one » asked for nothing, the
 * word GIF being in neither): a request for a GIF / an emote stays open this long — for the bots that were busy when it
 * was asked (a fresh tick on it once they are free, onAskDue), and for a reply planned on it (staleness rule 3c).
 */
const ASK_OPEN_MS = 3 * MIN_MS;
/** G16: how often a busy bot's deferred request is looked at again. */
const ASK_RETRY_MS = 10_000;
/** G16: a request goes on over its author's consecutive messages at most this far apart (« send your GIFs » / « funny ones »). */
const ASK_RUN_GAP_MS = 60_000;
const ASK_RUN_TURNS = 6;
/** G16: a follow-up that asks to send or show something (folded text). */
const SEND_VERB_RE = /(?<![\p{L}\p{N}'-])(?:envoie|envoies|envoye|envoyez|montre|montres|montrez|balance|balances|balancez|poste|postes|postez|fais voir|faites voir|fait voir|degaine)(?![\p{L}\p{N}-])/u;
/** G16: … or only urges (« go », « vas-y », « allez »): a request when one is open in the channel, nothing otherwise. */
const GO_ON_RE = /(?<![\p{L}\p{N}'-])(?:go|vas-?y|vasy|allez)(?![\p{L}\p{N}-])/u;
/** G16: a bot's line saying it has one to show (« j'en ai un de … ») or naming a GIF / a meme (folded text). */
const HAS_ONE_RE = /(?<![\p{L}\p{N}])(?:j'?en ai (?:un|une|des|plein|trop|un paquet)|gifs?|memes?)(?![\p{L}\p{N}])/u;
/** G14: the most messages a reply posts (§3 Part count) — the hourly caps count replies, not their messages. */
const MAX_PARTS = 4;
/** The neutral scene of an opener's plan (§16: no burst to read; nothing real-world, so no noCommit). */
const OPENER_SCENE = /** @type {import('../types').Scene} */ (Object.freeze({
  question: false, group: false, laughOnly: false, mediaOnly: false, linkOnly: false, realWorld: false, distressCue: false,
  reactClass: 'other', ctxTypeFor: () => 'opener', words: 0,
}));

/**
 * What the Director reads from a PersonaRuntime (persona/persona.js, WP12). The whole object is handed to compose.
 * @typedef {object} PersonaRuntimeLike
 * @property {PersonaId} id
 * @property {PersonId|null} personId
 * @property {PersonStats|null} stats
 * @property {Lexicon|null} [lexicon]
 * @property {PersonaConfig} [cfg]  defaults to the entry of config.personas with the same id
 */

/**
 * The part of the LLM gateway the Director uses (src/llm/client.js LlmClient).
 * @typedef {Pick<import('../llm/client').LlmClient, 'breakerOpen'|'budget'|'moderate'>} LlmLike
 */

/**
 * What the Director passes to compose(claim, ctx) (persona/composer.js, WP12, maps it onto its own deps).
 * @typedef {object} ComposeContext
 * @property {PersonaRuntimeLike} persona
 * @property {PersonaConfig} personaCfg
 * @property {ChannelTranscript} transcript
 * @property {{ id: string, name: string|null, parentName: string|null, isThread: boolean,
 *   kind: import('./channelKinds').ChannelKind }} channel  kind: retrieval's live channel kind (A8.6)
 * @property {People} people
 * @property {Mode} mode
 * @property {TwinState} twinState
 * @property {{ lastPostTs: number|null }} twin  the twin's last post anywhere (the prompt's AWAY line)
 * @property {import('../types').ReactClass|undefined} reactClass  scene.reactClass of the burst (fallback reaction)
 * @property {Record<string, any>} modeCtx
 * @property {number} now
 * @property {Rng} rng  rng.fork('compose', claim.id, claim.regen)
 * @property {Rng} rootRng  the Director's root rng (draws that must stay stable within a conversation, §11.3 anchors)
 * @property {number} maxPersonaCalls  persona LLM calls this composition may still make (A8.4: 2 per claim in total)
 * @property {any} memory  persona/memory.js Memory (WP14) when injected, else null
 * @property {AbortSignal} signal  aborted when the claim is cancelled
 * @property {GlobalConfig} cfg
 * @property {Clock} clock
 * @property {Store} store
 * @property {LlmLike|null} llm
 * @property {Map<string, { id: string, animated: boolean }>} guildEmojis
 * @property {Logger} log
 * @property {InitiativeExtras|null} initiative  an initiative claim's hint cue and only allowed ping (§16), else null
 */

/** @typedef {(claim: Claim, ctx: ComposeContext) => Promise<ComposeResult>} ComposeFn */
/** @typedef {(stats: PersonStats|null, ctx: Record<string, any>, rng: Rng) => Plan} SamplePlanFn */

/**
 * @typedef {object} DirectorDeps
 * @property {{ global: GlobalConfig, personas: readonly PersonaConfig[] }} config
 * @property {Clock} clock
 * @property {Rng} rng
 * @property {Logger} [log]
 * @property {Store} store
 * @property {People} people
 * @property {LlmLike|null} [llm]
 * @property {readonly PersonaRuntimeLike[]} personas  the enabled personas
 * @property {Transport} transport
 * @property {ComposeFn|null} [compose]  persona/composer.js compose (absent: every claim fails, silence)
 * @property {SamplePlanFn|null} [samplePlan]  persona/planner.js samplePlan (absent: turnTaking.fallbackPlan)
 * @property {unknown} [model]  parsed data/models/turntaking.json, null while it does not exist (fallback prior)
 * @property {GlobalStats|null} [globalStats]  data/stats/_global.json (settle per author, conversation gaps)
 * @property {(channelId: string) => ChannelInfo|null} [channelInfo]  channel names (gateway); else registerChannel/store
 * @property {ModeRegistry} [modes]
 * @property {() => readonly ModeOverride[]} [modeOverrides]  live `pb mode` overrides (admin)
 * @property {any} [memory]  persona/memory.js Memory (WP14), handed to compose
 */

/**
 * @typedef {object} PersonaInfo
 * @property {PersonaId} id
 * @property {PersonId|null} personId
 * @property {PersonStats|null} stats
 * @property {Lexicon|null} lexicon
 * @property {PersonaConfig} cfg
 * @property {PersonaRuntimeLike} runtime
 */

/**
 * @typedef {object} ChannelRuntime
 * @property {string} id
 * @property {number} k  consecutive bot bursts since the last human turn
 * @property {number} botMsgs  bot messages since the last human turn
 * @property {TimerHandle|null} timer  settle / after-bot tick timer
 * @property {number|null} deadline
 * @property {Promise<void>} tickChain  ticks of a channel run one at a time
 * @property {number|null} lastInitiativeTs
 * @property {import('./questions').OpenQuestion[]} [questions]  G15: the humans' questions waiting for an answer (newest
 *   last, core/questions.js)
 * @property {{ kind: 'gif'|'emote', ts: number, served: Set<PersonaId> }|null} [lastAsk]  G16: the humans' latest request
 *   for a GIF / an emote, and the bots that already have a reply planned on it
 */

/**
 * @typedef {object} ClaimRuntime
 * @property {Claim} claim
 * @property {boolean} ended
 * @property {(() => void)|null} wake  interrupts the current wait
 * @property {AbortController} abort
 * @property {string} anchorText  the anchor's text when planned (rule 1); RAM only
 * @property {number} addrW  bot address weight at decision time
 * @property {number} anchorW  G14 review: the address weight of the CURRENT anchor (at decision time for the first one, at
 *   re-anchoring for the next ones): rule 3b exempts an addressed bot answering THAT message, not a claim that was
 *   addressed once and then moved onto a message that does not address it (addrW keeps the highest weight, rules 2–4)
 * @property {boolean} crossed  a crossed message (does not wait for its channel)
 * @property {number} candidateScore
 * @property {import('../types').ReactClass|undefined} reactClass  of the burst that planned it
 * @property {string|null} stopReason  a stop requested while a part was being posted: applied once the send returns
 * @property {number} llmCalls  persona LLM calls made so far by its compositions (A8.4)
 * @property {InitiativeExtras|null} initiative  an initiative claim's opener material (§16)
 */

/**
 * @typedef {object} StaleVerdict
 * @property {'proceed'|'send'|'cancel'|'reanchor'|'regen'|'tick'} action
 * @property {string} [reason]
 * @property {Turn} [turn]
 * @property {Turn[]} [turns]
 * @property {boolean} [forceReply]
 */

/** @param {Turn} t */
const humanLike = (t) => t.author.kind === 'human' || t.teacherForced === true;

/** @param {Turn} t */
const isOwnBotTurn = (t) => t.author.kind === 'persona' && t.teacherForced !== true;

/**
 * G16: where pending turns that mix humans and bots are cut — the index of the last human speech turn when a persona's
 * speech follows it, else -1 (no human speech, or it ends the turns: one burst as before).
 * @param {readonly Turn[]} turns  oldest first
 */
function humanCut(turns) {
  let last = -1;
  let botAfter = false;
  for (let i = 0; i < turns.length; i++) {
    if (!isSpeech(turns[i])) continue;
    if (humanLike(turns[i])) {
      last = i;
      botAfter = false;
    } else if (isOwnBotTurn(turns[i])) botAfter = true;
  }
  return last >= 0 && botAfter ? last : -1;
}

/** @param {string} channelId */
const distressScope = (channelId) => `distress|channel:${channelId}`;

/**
 * G9: the reject reasons of a composition's persona calls (its meta.post), one string per call ("echo+tic-quota",
 * "ok" for a candidate that passed): reasons only, never text.
 * @param {ComposeResult} result
 * @returns {string[]}
 */
function rejectsOf(result) {
  const post = /** @type {{ meta?: { post?: { candidates?: { reject?: string|null }[], fallback?: boolean }[] } }} */ (result).meta?.post;
  if (!Array.isArray(post)) return [];
  return post.map((p) => `${p.fallback ? 'first-again:' : ''}${(p.candidates ?? []).map((c) => c.reject ?? 'ok').join('+')}`);
}

/**
 * Character 3-gram Jaccard similarity of two texts (folded); 1 when both are empty.
 * @param {string} a @param {string} b
 */
function jaccard3(a, b) {
  /** @param {string} s */
  const grams = (s) => {
    const f = ` ${foldText(s).replace(/\s+/gu, ' ').trim()} `;
    const out = new Set();
    for (let i = 0; i + 3 <= f.length; i++) out.add(f.slice(i, i + 3));
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * @template K, V
 * @param {Map<K, V>} map @param {K} key @param {V} value @param {number} max
 */
function boundedSet(map, key, value, max) {
  map.set(key, value);
  if (map.size > max) map.delete(/** @type {K} */ (map.keys().next().value));
}

class Director {
  /** @param {DirectorDeps} deps */
  constructor(deps) {
    const { config, clock, rng, store, people, transport } = deps;
    this.cfg = config.global;
    this.clock = clock;
    this.rng = rng;
    this.store = store;
    this.people = people;
    this.transport = transport;
    this.log = deps.log ?? nullLogger;
    this.llm = deps.llm ?? null;
    this.composeFn = deps.compose ?? null;
    this.samplePlan = deps.samplePlan ?? null;
    this.globalStats = deps.globalStats ?? null;
    this.channelInfoFn = deps.channelInfo ?? null;
    this.modeRegistry = deps.modes ?? DEFAULT_REGISTRY;
    this.modeOverrides = deps.modeOverrides ?? (() => []);
    this.memory = deps.memory ?? null;
    this.dryRun = this.cfg.dryRun === true;
    /** A8.6: config `channelKinds`, compiled once */
    this.channelKinds = compileChannelKinds(this.cfg.channelKinds ?? DEFAULT_CHANNEL_KINDS);
    /** @type {Promise<void>|null} the memory summary pass of the 60 s loop in flight (one at a time) */
    this.summarizing = null;

    /** @type {Map<PersonaId, PersonaInfo>} */
    this.personas = new Map();
    for (const rt of deps.personas) {
      const base = rt.cfg ?? config.personas.find((p) => p.id === rt.id) ?? PersonaConfigSchema.parse({ version: 2, id: rt.id });
      // A11.7: the global personaScales entry over the persona's scales (loadConfig merged it already: idempotent)
      const cfg = withPersonaScales(this.cfg, base);
      this.personas.set(rt.id, { id: rt.id, personId: rt.personId ?? cfg.personId, stats: rt.stats ?? null, lexicon: rt.lexicon ?? null, cfg, runtime: rt });
    }
    const personaCfgs = [...this.personas.values()].map((p) => p.cfg);
    this.modeCfg = { modes: this.cfg.modes, personas: personaCfgs };
    assertModeConfig(this.modeCfg, this.modeRegistry);
    this.model = loadModel(deps.model ?? null, { log: this.log });
    this.policy = createChannelPolicy({ global: this.cfg, personas: personaCfgs });
    this.transcripts = new TranscriptStore({
      store,
      cfg: this.cfg.transcript,
      now: () => clock.now(),
      convGapMin: (ch) => this.globalStats?.convGapMinByChannel?.[ch],
      log: this.log,
    });
    const tt = this.cfg.turnTaking;
    this.presence = new Presence({
      personas: [...this.personas.values()].map((p) => ({ id: p.id, personId: p.personId, stats: p.stats })),
      cfg: { engagedMin: tt.engagedMin, hereMin: tt.twin.hereMin, elsewhereMin: tt.twin.elsewhereMin, timeZone: this.cfg.timeZone },
      isHumanUser: (userId) => {
        const c = people.classify(userId);
        return c.kind === 'human' ? c.personId : null;
      },
    });
    let claimSeq = 0;
    this.claims = new Claims({
      store,
      caps: tt.caps,
      log: this.log,
      newId: () => `c${clock.now().toString(36)}${(claimSeq++ % 1296).toString(36).padStart(2, '0')}`,
    });
    this.tracer = createTracer({
      clock,
      store,
      log: this.log,
      timeZone: this.cfg.timeZone,
      channelName: (id) => this.channelInfo(id)?.name ?? null,
      label: (a) => this.traceLabel(a),
    });
    this.genLead = new timing.GenLead({ initMs: this.cfg.timing.genLeadInitMs });

    /** @type {Map<string, ChannelRuntime>} */
    this.channels = new Map();
    /** @type {Map<string, ChannelInfo>} */
    this.channelInfos = new Map();
    /** @type {Map<string, ClaimRuntime>} */
    this.runtimes = new Map();
    /**
     * nonce → claim part; anchorSeq: the seq of the message the claim answered when the part was sent (G14: a bot burst
     * that answered something older than the humans' latest message is not answered by another bot)
     * @type {Map<string, { claimId: string, part: number, anchorSeq: number|null, anchorId?: string|null }>}
     */
    this.nonces = new Map();
    /** @type {Map<string, { claimId: string, part: number, anchorSeq: number|null, anchorId?: string|null }>} sent message id → claim part (G15: and its anchor) */
    this.sentBy = new Map();
    /** @type {Map<string, { handle: TimerHandle, channelId: string, messageId: string, personaId: PersonaId, emoji: string }>} */
    this.reactionTimers = new Map();
    /** @type {Map<string, { handle: TimerHandle, draft: LateDraft, createdAt: number }>} */
    this.lateTimers = new Map();
    /** @type {Map<string, TimerHandle>} G15: `<channelId>|<question id>` → the check of its last ask's window */
    this.questionTimers = new Map();
    /** @type {Map<string, string>} G15: question id → the ask its press was given on (one press per ask) */
    this.pressedAsks = new Map();
    /** @type {Map<string, TimerHandle>} G16: `<channelId>|<personaId>` → the GIF / emote request a busy bot will draw on */
    this.askTimers = new Map();
    /** @type {WeakMap<Turn, { text: string, A: Addressing }>} */
    this.addrCache = new WeakMap();
    /** @type {Map<PersonaId, PresenceStatus>} */
    this.lastStatus = new Map();
    /** @type {TimerHandle|null} */
    this.interval = null;
    this.started = false;
    this.stopped = false;
    /** @type {number|null} when start() ran (initiative: a channel not watched since is not older-quiet than this) */
    this.startedAt = null;
    /** @type {Set<string>} channels whose history was merged or that got a live message since the start */
    this.watched = new Set();
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  /** Boot (C16): cancels unsent claims (caps released), rebuilds presence from the stored turns, starts the loop. */
  async start() {
    if (this.started) return;
    this.started = true;
    this.startedAt = this.clock.now();
    try {
      const dropped = this.store.cancelUnsentClaims('restart');
      if (dropped.length) this.log.info('claims non envoyées abandonnées au démarrage', { n: dropped.length });
    } catch (e) {
      this.log.warn('annulation des claims au démarrage échouée', { error: e instanceof Error ? e.name : 'erreur' });
    }
    for (const chId of this.store.turns.channelIds()) {
      for (const t of this.transcripts.get(chId).turns()) this.presence.onTurn(t);
    }
    this.safely('loop', () => this.loop());
    this.interval = this.clock.setInterval(() => this.safely('loop', () => this.loop()), LOOP_MS);
    this.log.info('directeur démarré', { personas: this.personas.size, dryRun: this.dryRun, model: this.model.fallback ? 'a-priori' : 'ajusté' });
  }

  /**
   * Runs a timer callback. An error is logged (name and a short message, no text) and swallowed: in a RealClock timer
   * it would otherwise be an uncaught exception or an unhandled rejection, which ends the Node process (main.js has
   * no global handler). Failure means silence, never a crash.
   * @param {string} what @param {() => unknown} fn
   */
  safely(what, fn) {
    /** @param {unknown} e */
    const fail = (e) => this.log.error('minuterie en échec', {
      what, error: e instanceof Error ? e.name : 'erreur', msg: e instanceof Error ? e.message.slice(0, 120) : '',
    });
    try {
      const r = /** @type {any} */ (fn());
      if (r && typeof r.then === 'function') r.then(undefined, fail);
    } catch (e) {
      fail(e);
    }
  }

  /** Stops timers and abandons live claims (they are cancelled, caps released). */
  async stop() {
    this.stopped = true;
    this.clock.clearInterval(this.interval);
    this.interval = null;
    for (const ch of this.channels.values()) {
      this.clock.clearTimeout(ch.timer);
      ch.timer = null;
      ch.deadline = null;
    }
    for (const rt of [...this.runtimes.values()]) this.stopClaim(rt, 'shutdown');
    for (const r of this.reactionTimers.values()) this.clock.clearTimeout(r.handle);
    this.reactionTimers.clear();
    for (const l of this.lateTimers.values()) this.clock.clearTimeout(l.handle);
    this.lateTimers.clear();
    for (const h of this.questionTimers.values()) this.clock.clearTimeout(h);
    this.questionTimers.clear();
    for (const h of this.askTimers.values()) this.clock.clearTimeout(h);
    this.askTimers.clear();
    this.transcripts.flush();
  }

  /**
   * §5.6 background loop: the memory summary pass and the initiative tick (both also in dryRun), then Discord status
   * mirroring.
   */
  loop() {
    if (this.stopped) return;
    this.summarizeChannels();
    try {
      this.initiativeLoop();
    } catch (e) {
      this.log.error('initiative en échec', { error: e instanceof Error ? e.name : 'erreur', msg: e instanceof Error ? e.message.slice(0, 120) : '' });
    }
    if (this.dryRun || !this.cfg.presence.mirrorStatus) return;
    const now = this.clock.now();
    for (const p of this.personas.keys()) {
      const s = this.presence.status(p, now);
      if (this.lastStatus.get(p) === s) continue;
      this.lastStatus.set(p, s);
      Promise.resolve()
        .then(() => this.transport.setStatus(p, s))
        .catch((e) => this.log.debug('statut non mis à jour', { persona: p, error: e instanceof Error ? e.name : 'erreur' }));
    }
  }

  /**
   * A8.9 memory queue: `memory.summarizeDue(every known channel)` (persona/memory.js decides what is due: a window
   * overflow, a conversation that closed, a summary gone stale after a delete; a quiet channel matters too, since
   * "closed" means no new turn). One pass at a time; it never throws. A memory with only `maybeSummarize` gets the
   * channels one by one. The channels are handed over lazily: once the Director is stopped, the pass in flight takes
   * no further channel (no summary call, no write to a store being closed).
   */
  summarizeChannels() {
    const m = this.memory;
    if (!m || this.summarizing || this.stopped) return;
    const ids = this.transcripts.channelIds();
    if (!ids.length) return;
    /** @param {unknown} e */
    const fail = (e) => this.log.warn('résumés non faits', { channels: ids.length, error: e instanceof Error ? e.name : 'erreur' });
    const self = this;
    /** @returns {Generator<string>} */
    function* untilStopped() {
      for (const ch of ids) {
        if (self.stopped) return;
        yield ch;
      }
    }
    /** @type {() => Promise<unknown>} */
    let run;
    if (typeof m.summarizeDue === 'function') run = () => m.summarizeDue(untilStopped());
    else if (typeof m.maybeSummarize === 'function') run = async () => { for (const ch of untilStopped()) await m.maybeSummarize(ch); };
    else return;
    this.summarizing = Promise.resolve()
      .then(run)
      .then(() => undefined, fail)
      .finally(() => {
        this.summarizing = null;
      });
  }

  // ───────────────────────────── channels ─────────────────────────────

  /**
   * Channel names, for the channel policy, the modes and the trace line (the gateway registers every channel it sees).
   * @param {{ id: string, name: string|null, parentId?: string|null, parentName?: string|null, isThread?: boolean }} c
   */
  registerChannel(c) {
    const info = { name: c.name, parentName: c.parentName ?? null, isThread: c.isThread ?? Boolean(c.parentId) };
    this.channelInfos.set(c.id, info);
    try {
      this.store.channels.upsert({ id: c.id, name: c.name, parentId: c.parentId ?? null });
    } catch (e) {
      this.log.warn('salon non enregistré', { channel: c.id, error: e instanceof Error ? e.name : 'erreur' });
    }
  }

  /** @param {string} id @returns {ChannelInfo|null} */
  channelInfo(id) {
    const known = this.channelInfos.get(id) ?? this.channelInfoFn?.(id) ?? null;
    if (known) return known;
    const row = this.store.channels.get(id);
    if (!row?.name) return null;
    const info = { name: row.name, parentName: row.parentId ? this.store.channels.get(row.parentId)?.name ?? null : null, isThread: row.parentId !== null };
    this.channelInfos.set(id, info);
    return info;
  }

  /** @param {string} id @returns {ChannelRuntime} */
  ch(id) {
    let c = this.channels.get(id);
    if (!c) {
      c = { id, k: 0, botMsgs: 0, timer: null, deadline: null, tickChain: Promise.resolve(), lastInitiativeTs: null, questions: [], lastAsk: null };
      this.channels.set(id, c);
    }
    return c;
  }

  // ───────────────────────────── events (§5.3) ─────────────────────────────

  /** @param {CoreEvent} ev */
  async onEvent(ev) {
    if (this.stopped) return;
    try {
      if (ev.type === 'message') this.onMessage(ev.turn, ev.bootstrap === true);
      else if (ev.type === 'edit') this.onEdit(ev.turn);
      else if (ev.type === 'delete') this.onDelete(ev.channelId, ev.id);
      else if (ev.type === 'reaction') this.onReaction(ev);
      else if (ev.type === 'typing') this.onTyping(ev);
      else if (ev.type === 'ready') this.onReady(ev.botUserIds);
    } catch (e) {
      this.log.error('événement non traité', { type: ev.type, error: e instanceof Error ? e.name : 'erreur', msg: e instanceof Error ? e.message.slice(0, 120) : '' });
    }
  }

  /** @param {Record<PersonaId, string>} botUserIds */
  onReady(botUserIds) {
    for (const [p, uid] of Object.entries(botUserIds)) this.people.registerBotUser(p, uid);
  }

  /**
   * @param {Turn} turn @param {boolean} bootstrap
   */
  onMessage(turn, bootstrap) {
    const tr = this.transcripts.get(turn.channelId);
    const { turn: t, change } = tr.upsert(turn);
    if (change !== 'new') return;
    this.presence.onTurn(t);
    this.watched.add(t.channelId);
    const ch = this.ch(t.channelId);
    const now = this.clock.now();
    // G15: the humans' questions waiting for an answer (answered, asked again, new)
    if (!bootstrap) this.trackQuestions(ch, t);
    if (bootstrap) {
      this.onBootstrapTurn(tr, t, now);
    } else if (humanLike(t)) {
      ch.k = 0;
      ch.botMsgs = 0;
      if (!isSpeech(t)) return;
      if (t.author.kind === 'human' && this.isKillPhrase(t.text)) this.kill(t.channelId, now);
      this.onTwinPosted(t);
      this.armSettle(ch, tr, t, now);
    } else if (t.author.kind === 'persona') {
      ch.botMsgs += 1;
      const mine = (t.nonce ? this.nonces.get(t.nonce) : undefined) ?? this.sentBy.get(t.id);
      const rt = mine ? this.runtimes.get(mine.claimId) : undefined;
      // more parts of the same claim are coming: the tick waits for the last one (§8.2 persona bursts)
      if (mine && rt && !rt.ended && mine.part < rt.claim.parts.length - 1) return;
      this.armAt(ch, now + this.cfg.turnTaking.settle.afterBotMs);
    }
    // external bots and system messages are stored only
  }

  /** @param {Turn} turn */
  onEdit(turn) {
    const tr = this.transcripts.get(turn.channelId);
    const { turn: t, change } = tr.upsert(turn, { update: true });
    if (change === 'embedOnly') {
      // §5.2: an embed resolved later is not an edit; §9.3 rule 1 must compare against the refreshed text
      for (const rt of this.runtimes.values()) if (rt.claim.anchorId === t.id) rt.anchorText = t.text;
      return;
    }
    if (change !== 'edit') return;
    for (const rt of [...this.runtimes.values()]) {
      if (rt.claim.anchorId === t.id && rt.anchorText && jaccard3(rt.anchorText, t.text) < ANCHOR_EDIT_JACCARD) this.stopClaim(rt, 'anchor-edited');
    }
    // G15: a question its human rewrote is no longer waiting for an answer
    const ch = this.ch(t.channelId);
    const q = this.questionOf(t);
    if (q) {
      ch.questions = (ch.questions ?? []).filter((x) => x !== q);
      this.dropQuestion(t.channelId, q.id);
    }
  }

  /** @param {string} channelId @param {string} id */
  onDelete(channelId, id) {
    const tr = this.transcripts.get(channelId);
    const before = tr.get(id);
    const botAuthor = before && isOwnBotTurn(before) ? before.author.personaId : null;
    tr.markDeleted(id);
    for (const rt of [...this.runtimes.values()]) if (rt.claim.anchorId === id) this.stopClaim(rt, 'anchor-deleted');
    // G15: a deleted ask takes its open question along (nothing of its words is kept)
    const ch = this.ch(channelId);
    const gone = (ch.questions ?? []).filter((q) => q.askIds.includes(id));
    if (gone.length) {
      ch.questions = (ch.questions ?? []).filter((q) => !gone.includes(q));
      for (const q of gone) this.dropQuestion(channelId, q.id);
    }
    for (const [key, r] of [...this.reactionTimers]) {
      if (r.messageId === id) {
        this.clock.clearTimeout(r.handle);
        this.reactionTimers.delete(key);
      }
    }
    // the facts derived through the summaries that may quote it go too, now (A7.9), not at the channel's next summary;
    // markDeleted already ran Store.purgeMessage (the TranscriptStore is given the whole store): not twice
    if (this.memory && typeof this.memory.onDelete === 'function') {
      try {
        this.memory.onDelete(id, channelId, { purged: typeof this.store.purgeMessage === 'function' });
      } catch (e) {
        this.log.warn('purge mémoire après suppression échouée', { channel: channelId, error: e instanceof Error ? e.name : 'erreur' });
      }
    }
    // bots never delete messages: a deleted bot message was deleted by a human (§17.7)
    if (botAuthor) this.mutePersona(botAuthor, channelId, this.clock.now(), 'message-supprime');
  }

  /**
   * A message in a channel the engine does not process (the gateway forwards only allowed channels): presence only,
   * ids and time, no text, no transcript, no tick. The twin's ELSEWHERE state is "posted in the guild ≤ 15 min ago"
   * (§8.7) and initiative needs "a human posted on the server" (§16): both are guild-wide.
   * @param {{ channelId: string, userId: string, ts: number, bot?: boolean }} ev
   */
  onActivity(ev) {
    if (this.stopped) return;
    const c = this.people.classify(ev.userId, ev.ts);
    if (c.kind === 'extbot' || (c.kind === 'unknown' && ev.bot === true)) return;
    const kind = c.kind === 'persona' ? 'persona' : 'human';
    this.presence.onPost({ id: ev.userId, kind, personId: c.personId, personaId: c.personaId }, ev.channelId, ev.ts);
  }

  /** @param {{ channelId: string, messageId: string, key: string, userId: string, add: boolean }} ev */
  onReaction(ev) {
    const tr = this.transcripts.get(ev.channelId);
    tr.applyReaction(ev.messageId, ev.key, ev.userId, ev.add);
    if (!ev.add || !STOP_EMOJIS.has(ev.key)) return;
    const msg = tr.get(ev.messageId);
    if (!msg || !isOwnBotTurn(msg) || !msg.author.personaId) return;
    const p = msg.author.personaId;
    const twin = this.personas.get(p)?.personId ?? this.people.twinOf(p)?.personId ?? null;
    const who = this.people.classify(ev.userId);
    if (twin && who.kind === 'human' && who.personId === twin) this.mutePersona(p, ev.channelId, this.clock.now(), 'stop-du-jumeau');
  }

  /** @param {{ channelId: string, userId: string, ts: number }} ev */
  onTyping(ev) {
    this.presence.onTyping(ev);
    const ch = this.channels.get(ev.channelId);
    if (!ch || ch.deadline === null || this.people.classify(ev.userId).kind !== 'human') return;
    const s = this.cfg.turnTaking.settle;
    const first = this.transcripts.get(ev.channelId).undecided()[0]?.ts ?? ev.ts;
    const ext = Math.min(Math.max(ch.deadline, ev.ts + s.typingExtendMs), first + s.hardCapMs);
    if (ext > ch.deadline) this.setDeadline(ch, ext);
  }

  /**
   * Merges the history fetched at `ready` (§6.1, TranscriptStore.bootstrap). Bootstrapped turns never tick, except the
   * newest explicit ping of a persona younger than 5 min that nobody answered.
   * @param {string} channelId @param {readonly Turn[]} turns
   */
  async bootstrap(channelId, turns) {
    const res = await this.transcripts.bootstrap(channelId, turns);
    this.watched.add(channelId);
    for (const t of res.added) this.presence.onTurn(t);
    const now = this.clock.now();
    const ping = res.added.filter((t) => humanLike(t) && isSpeech(t) && now - t.ts < BOOTSTRAP_PING_MS && this.explicitTargets(t).length).at(-1);
    if (ping && !this.pingAnswered(ping)) void this.tick(channelId, 'bootstrap-ping', [ping]);
    return res;
  }

  /**
   * A single message event flagged `bootstrap`: decided at once (unless live turns are waiting), with the same ping
   * exception as bootstrap().
   * @param {ChannelTranscript} tr @param {Turn} t @param {number} now
   */
  onBootstrapTurn(tr, t, now) {
    const pending = tr.undecided();
    if (pending.length === 1 && pending[0].id === t.id) tr.markDecided(t.seq);
    if (humanLike(t) && isSpeech(t) && now - t.ts < BOOTSTRAP_PING_MS && this.explicitTargets(t).length && !this.pingAnswered(t)) {
      void this.tick(t.channelId, 'bootstrap-ping', [t]);
    }
  }

  /** Personas explicitly addressed (w ≥ 0.9) by a turn. @param {Turn} t @returns {PersonaId[]} */
  explicitTargets(t) {
    const A = this.addressingOf(t);
    return Object.entries(A.bots).filter(([p, e]) => e.w >= EXPLICIT_BOT_W && this.personas.has(p)).map(([p]) => p);
  }

  /** Someone the ping was for (the bot or its twin) spoke after it. @param {Turn} ping */
  pingAnswered(ping) {
    const targets = this.explicitTargets(ping);
    const twins = targets.map((p) => this.personas.get(p)?.personId).filter((x) => x);
    return this.transcripts.get(ping.channelId).since(ping.seq).some((t) => (t.author.kind === 'persona' && targets.includes(t.author.personaId ?? ''))
      || (t.author.kind === 'human' && twins.includes(t.author.personId)));
  }

  // ───────────────────────────── open questions (G15) ─────────────────────────────

  /**
   * G15 (live test 2026-10-20, core/questions.js): a new speech turn answers the open questions it is an answer to
   * (they go), asks one of them again (it becomes pressing: its tick raises the answer hazard), or opens a new one; each
   * ask gets a check at the end of its window (OPEN_MS).
   * @param {ChannelRuntime} ch @param {Turn} t
   */
  trackQuestions(ch, t) {
    if (!isSpeech(t)) return;
    const names = namesOf(this.people);
    const twinOf = (/** @type {PersonaId} */ p) => this.personas.get(p)?.personId ?? null;
    // a bot's message: the message its reply was planned on
    const info = t.author.kind === 'persona' ? (t.nonce ? this.nonces.get(t.nonce) : undefined) ?? this.sentBy.get(t.id) : undefined;
    const anchorId = info?.anchorId ?? null;
    const anchor = anchorId ? this.transcripts.get(t.channelId).get(anchorId) ?? null : null;
    const open = (ch.questions ?? []).filter((q) => {
      const keep = t.ts - q.lastAskTs <= questions.REPEAT_MS && !questions.answers(t, q, { names, twinOf, anchor });
      if (!keep) this.dropQuestion(ch.id, q.id);
      return keep;
    });
    ch.questions = open;
    if (t.author.kind !== 'human') return;
    // read now without filling the addressing cache (the staleness rules read a turn's addressing when they run: the
    // twin's presence may have changed since it arrived)
    const tr = this.transcripts.get(t.channelId);
    const now = this.clock.now();
    const scene = buildScene({ channelId: t.channelId, authorId: t.author.id, turns: [t], startTs: t.ts, endTs: t.ts }, tr);
    const addressing = analyze({ channelId: t.channelId, authorId: t.author.id, turns: [t], startTs: t.ts, endTs: t.ts }, tr, this.people,
      (p) => this.presence.twinState(p, t.channelId, now), null, { personaIds: [...this.personas.keys()] });
    const again = [...open].reverse().find((q) => questions.repeats(t, q, names, scene.question,
      explicitOtherTargetFor(addressing, { personaId: q.target, personId: q.target ? this.personas.get(q.target)?.personId ?? null : null })));
    if (again) {
      questions.addAsk(again, t);
      this.armQuestion(ch.id, again);
      return;
    }
    const target = Object.entries(addressing.bots).filter(([p, e]) => e.w >= ADDRESSED_W && this.personas.has(p))
      .sort((a, b) => b[1].w - a[1].w || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null;
    const q = questions.openQuestion(t, {
      question: scene.question, group: scene.group, target, toOther: explicitOtherTargetFor(addressing, { personaId: null, personId: null }), names,
    });
    if (!q) return;
    ch.questions = [...open, q].slice(-questions.MAX_OPEN);
    for (const old of open) if (!ch.questions.includes(old)) this.dropQuestion(ch.id, old.id);
    this.armQuestion(ch.id, q);
  }

  /** @param {string} channelId @param {string} qid */
  dropQuestion(channelId, qid) {
    const key = `${channelId}|${qid}`;
    const h = this.questionTimers.get(key);
    if (h !== undefined) this.clock.clearTimeout(h);
    this.questionTimers.delete(key);
    this.pressedAsks.delete(qid);
  }

  /**
   * The check of a question's last ask at the end of its window (one timer per question).
   * @param {string} channelId @param {import('./questions').OpenQuestion} q
   */
  armQuestion(channelId, q) {
    const key = `${channelId}|${q.id}`;
    const old = this.questionTimers.get(key);
    if (old !== undefined) this.clock.clearTimeout(old);
    const ask = q.lastAskId;
    const delay = Math.max(0, q.lastAskTs + questions.OPEN_MS - this.clock.now());
    this.questionTimers.set(key, this.clock.setTimeout(() => this.safely('question', () => this.onQuestionDue(channelId, q.id, ask)), delay));
  }

  /**
   * G15: a question to the group still unanswered at the end of its last ask's window, with no live claim on it and no
   * press yet on that ask, becomes pressing: a fresh tick on its last ask (reason `question`, pressOf).
   * @param {string} channelId @param {string} qid @param {string} askId
   */
  onQuestionDue(channelId, qid, askId) {
    this.questionTimers.delete(`${channelId}|${qid}`);
    if (this.stopped) return;
    const q = (this.ch(channelId).questions ?? []).find((x) => x.id === qid);
    // a question to a bot is pressed when asked again only (the "answer when pinged" floor answers its first ask)
    if (!q || q.target || q.settled || q.lastAskId !== askId || this.pressedAsks.get(qid) === askId) return;
    if ([...this.runtimes.values()].some((rt) => !rt.ended && rt.claim.channelId === channelId && rt.claim.anchorId && q.askIds.includes(rt.claim.anchorId))) return;
    const tr = this.transcripts.get(channelId);
    const turn = tr.get(askId);
    if (!turn || turn.deleted) return;
    // G15 review: another human spoke since the last ask — he may have answered it in words the topic test does not see
    // (« kfc » to « on mange où ? »), or taken the conversation elsewhere (G14: no reply on an old message); the press
    // waits for the asker to ask again (a repeat is pressed on its own tick)
    if (tr.since(turn.seq).some((t) => t.seq > turn.seq && !t.deleted && !t.isCommand && humanLike(t) && isSpeech(t) && t.author.id !== q.authorId)) return;
    q.pressing = true;
    void this.tick(channelId, 'question', [turn]);
  }

  /**
   * G15: the pressing question this burst carries — one asked again in it, or one past its window (onQuestionDue) —
   * once per ask; null otherwise. turnTaking.decide raises the answer hazard of the personas present with it.
   * @param {ChannelRuntime} ch @param {Burst} burst
   * @returns {{ questionId: string, anchorId: string, target: PersonaId|null }|null}
   */
  pressOf(ch, burst) {
    const ids = new Set(burst.turns.map((t) => t.id));
    const q = [...(ch.questions ?? [])].reverse().find((x) => x.pressing && ids.has(x.lastAskId) && this.pressedAsks.get(x.id) !== x.lastAskId);
    if (!q) return null;
    this.pressedAsks.set(q.id, q.lastAskId);
    return { questionId: q.id, anchorId: q.lastAskId, target: q.target };
  }

  /**
   * G15: a claim planned on an ask of an open question ended without a message — the persona chose silence or a
   * reaction, or its answer was blocked: that question is not pressed at the end of its window (asked again, it is).
   * @param {Claim} c @param {ClaimState} state @param {string|null} reason
   */
  questionClaimEnded(c, state, reason) {
    if (!c.anchorId || c.sentIds.length > 0) return;
    if (!(state === 'failed' || reason === 'reaction' || String(reason ?? '').startsWith('silence'))) return;
    for (const q of this.ch(c.channelId).questions ?? []) if (q.askIds.includes(c.anchorId)) q.settled = true;
  }

  /**
   * G15: the open question a turn is an ask of (its first ask or a repeat), or null.
   * @param {Turn} t
   * @returns {import('./questions').OpenQuestion|null}
   */
  questionOf(t) {
    return (this.ch(t.channelId).questions ?? []).find((q) => q.askIds.includes(t.id)) ?? null;
  }

  // ───────────────────────────── settle (§8.2) ─────────────────────────────

  /**
   * @param {ChannelRuntime} ch @param {ChannelTranscript} tr @param {Turn} t @param {number} now
   */
  armSettle(ch, tr, t, now) {
    const s = this.cfg.turnTaking.settle;
    const entry = this.globalStats?.settleByUserId?.[t.author.id] ?? null;
    let deadline = now + timing.settleMs(entry, s);
    const pending = tr.undecided().filter(isSpeech);
    if (pending.length === 1 && (entry?.pBurst2 ?? 1) < FAST_LANE_PBURST2 && this.explicitTargets(t).length) deadline = now + s.fastLaneMs;
    const typed = this.presence.lastHumanTypingTs(ch.id);
    if (typed !== null && now - typed < TYPING_RECENT_MS) deadline = Math.max(deadline, typed + s.typingExtendMs);
    const first = pending[0]?.ts ?? t.ts;
    this.setDeadline(ch, Math.max(now, Math.min(deadline, first + s.hardCapMs)));
  }

  /** Persona bursts: tick at the later of the pending deadline and `at`. @param {ChannelRuntime} ch @param {number} at */
  armAt(ch, at) {
    this.setDeadline(ch, Math.max(ch.deadline ?? -Infinity, at));
  }

  /** @param {ChannelRuntime} ch @param {number} deadline */
  setDeadline(ch, deadline) {
    this.clock.clearTimeout(ch.timer);
    ch.deadline = deadline;
    ch.timer = this.clock.setTimeout(() => this.safely('settle', () => this.onSettle(ch.id)), Math.max(0, deadline - this.clock.now()));
  }

  /** @param {string} channelId */
  onSettle(channelId) {
    const ch = this.ch(channelId);
    ch.timer = null;
    if (this.stopped) return;
    const now = this.clock.now();
    const typed = this.presence.lastHumanTypingTs(channelId);
    if (typed !== null && now - typed < TYPING_RECENT_MS) {
      const s = this.cfg.turnTaking.settle;
      const first = this.transcripts.get(channelId).undecided()[0]?.ts ?? now;
      const ext = Math.min(typed + s.typingExtendMs, first + s.hardCapMs);
      if (ext > now) {
        this.setDeadline(ch, ext);
        return;
      }
    }
    ch.deadline = null;
    void this.tick(channelId, 'settle');
  }

  // ───────────────────────────── tick (§5.4) ─────────────────────────────

  /**
   * SPEC §4 tick(channelId, reason). Ticks of one channel run one after the other.
   * @param {string} channelId
   * @param {string} [reason]
   * @param {Turn[]|null} [explicit]  the burst to decide on (fresh tick, bootstrap ping) instead of the undecided turns
   * @param {PersonaId|null} [only]  fresh tick of a dropped claim (§9.3 rule 2): when its turns were already decided,
   *   only this persona draws again (the others had their chance at the turns' own tick)
   * @returns {Promise<{ trace: DecisionTrace, claims: Claim[] }|null>}
   */
  tick(channelId, reason = 'manual', explicit = null, only = null) {
    const ch = this.ch(channelId);
    const run = ch.tickChain.then(() => this.runTick(channelId, reason, explicit, only));
    ch.tickChain = run.then(() => undefined, (e) => {
      this.log.error('tick en échec', { channel: channelId, error: e instanceof Error ? e.name : 'erreur', msg: e instanceof Error ? e.message.slice(0, 120) : '' });
    });
    return run.catch(() => null);
  }

  /**
   * @param {string} channelId @param {string} reason @param {Turn[]|null} explicit @param {PersonaId|null} [only]
   * @returns {Promise<{ trace: DecisionTrace, claims: Claim[] }|null>}
   */
  async runTick(channelId, reason, explicit, only = null) {
    if (this.stopped) return null;
    const tr = this.transcripts.get(channelId);
    const ch = this.ch(channelId);
    const pending = tr.undecided();
    const pendingIds = new Set(pending.map((t) => t.id));
    // the transcript's current version of each turn (a caller may hold an older copy)
    const live = (explicit ?? []).map((t) => tr.get(t.id) ?? t).filter((t) => !t.deleted);
    const undecided = live.filter((t) => pendingIds.has(t.id)).length;
    // a fresh tick on turns that still wait for their settle takes the whole pending burst (nothing is skipped)
    const fromPending = !explicit || (live.length > 0 && undecided === live.length);
    // G16 (live test 2026-11-10: a bot's message landed while a human was still writing — the nine pending messages
    // made one burst read from its last message, the bot's: the tick was logged under the bot's name, the replies were
    // planned on its message and the human's requests went unanswered): the pending turns stop at the humans' last
    // message; the bots' messages after it stay undecided and get their own tick right after this one
    const cut = fromPending ? humanCut(pending) : -1;
    const turns = cut >= 0 ? pending.slice(0, cut + 1) : fromPending ? pending
      : [...live.filter((t) => !pendingIds.has(t.id)), ...(undecided > 0 ? pending : [])].sort((a, b) => a.seq - b.seq);
    if (!turns.length) return null;
    if (cut >= 0) void this.tick(channelId, 'split');
    // turns that were all decided once (fresh tick of a dropped claim): no second draw for the others, no second count
    // in the chain, no second moderation call
    const redecide = only !== null && explicit !== null && undecided === 0;
    // G15 review: the end-of-window tick of a question (onQuestionDue) on a message already decided — only the personas
    // its press floors draw again; no second distress check nor reaction round on that message
    const pressTick = reason === 'question' && explicit !== null && undecided === 0;
    tr.markDecided(Math.max(...turns.map((t) => t.seq)));
    const speech = turns.filter(isSpeech);
    if (!speech.length) return null;
    const last = speech[speech.length - 1];
    /** @type {Burst} */
    const burst = { channelId, authorId: last.author.id, turns, startTs: turns[0].ts, endTs: turns[turns.length - 1].ts };
    const botBurst = isBotBurst(burst);
    /** @type {{ questionId: string, anchorId: string, target: PersonaId|null, only?: boolean }|null} */
    let press = null;
    if (pressTick) {
      press = this.pressOf(ch, burst);
      if (!press) return null;
      press = { ...press, only: true };
    } else if (botBurst) {
      if (!redecide) ch.k += 1;
    } else if (!redecide) {
      await this.checkDistress(channelId, burst);
    }

    const now = this.clock.now();
    const decision = decide({
      now,
      burst,
      transcript: tr,
      people: this.people,
      personas: [...this.personas.values()].map((p) => this.candidateOf(p)),
      model: this.model,
      rng: this.rng.fork('tick', channelId, last.id, reason),
      cfg: this.cfg.turnTaking,
      timing: this.cfg.timing,
      // G15: a human's question waiting for an answer, asked again in this burst or past its window (reason 'question')
      channel: { ...this.channelState(channelId, now, burst), press: pressTick ? press : redecide ? null : this.pressOf(ch, burst) },
      gate: (p) => (redecide && p !== only ? 'decided' : this.gateFor(p, channelId, now)),
      budgetLevel: this.budgetLevel(),
      breakerOpen: this.breakerOpen(),
      presence: this.presenceView(channelId, now),
      activity: this.presence.activityView(),
      mode: (p) => this.modeFor(p, channelId, now),
      plan: (req) => this.planFor(req.persona.id, {
        ctxType: req.ctxType, scene: req.scene, twin: req.twin, mode: req.mode, anchor: req.anchorId ? tr.get(req.anchorId) ?? null : null,
        ask: this.askFor(req.scene, req.addressing, req.persona, burst.turns),
      }, req.rng),
      pace: (p) => this.capPace(p, channelId, now),
    });
    const traceId = this.tracer.newId('t');
    /** @type {DecisionTrace} */
    const trace = { traceId, ...decision.trace };
    /** @type {Claim[]} */
    const created = [];
    for (const d of decision.claims) {
      const c = this.createClaim(d, traceId, now, { crossed: d.forceReply, addrW: d.addrW, reactClass: decision.scene?.reactClass });
      const ct = trace.cands?.[d.personaId];
      if (c) {
        created.push(c);
        trace.claims.push(c.id);
        if (ct) ct.claim = c.id;
      } else if (ct) ct.claim = null;
    }
    if (decision.claims.length && !created.length) trace.reason = 'caps';
    this.tracer.record(trace, 'tick');
    for (const l of decision.lateAnswers) this.scheduleLate(l, now);
    if (!redecide && !pressTick && !botBurst && decision.scene?.ask && decision.addressing) this.noteAsk(channelId, burst, decision.scene, decision.addressing, trace, created, now);
    if (!redecide && !pressTick && decision.scene && decision.addressing) this.planReactions(channelId, burst, decision, created, now);
    return { trace, claims: created };
  }

  /**
   * §17.2 distress gate on a human burst: moderation (selfharm ≥ 0.5, or the lexicon confirmed ≥ 0.3); without
   * moderation (disabled or unavailable) the lexicon alone decides: silence is the safe side.
   * @param {string} channelId @param {Burst} burst
   */
  async checkDistress(channelId, burst) {
    const text = burst.turns.filter((t) => humanLike(t) && isSpeech(t)).map((t) => t.text).join('\n').trim();
    if (!text) return false;
    const s = this.cfg.safety;
    let distress = false;
    if (s.moderateIncoming && this.llm) {
      try {
        const [scores] = await this.llm.moderate([text], { purpose: 'moderation' });
        // no usable score (a changed response shape) is "unavailable", not "all clear": the lexicon decides
        distress = scores && Object.keys(scores).length
          ? confirmDistress(text, scores, { selfharm: s.thresholds.selfharm })
          : isDistress(text);
      } catch (e) {
        distress = isDistress(text);
        this.log.warn('modération entrante indisponible, lexique seul', { channel: channelId, error: e instanceof Error ? e.name : 'erreur' });
      }
    } else {
      distress = isDistress(text);
    }
    if (!distress) return false;
    const now = this.clock.now();
    this.store.mutes.set(distressScope(channelId), now + s.distressSilenceMin * MIN_MS);
    this.silenceChannel(channelId, 'distress');
    this.log.warn('détresse détectée : silence dans le salon', { channel: channelId, min: s.distressSilenceMin });
    return true;
  }

  /** @param {PersonaInfo} p @returns {CandidatePersona} */
  candidateOf(p) {
    return { id: p.id, personId: p.personId, stats: p.stats, lexicon: p.lexicon, scales: p.cfg.scales, affinityOverrides: p.cfg.affinityOverrides };
  }

  /** @param {string} channelId @param {number} now */
  presenceView(channelId, now) {
    return {
      twinState: (/** @type {PersonaId} */ p) => this.presence.twinState(p, channelId, now),
      engaged: (/** @type {PersonaId} */ p) => this.presence.engaged(p, now),
      status: (/** @type {PersonaId} */ p) => this.presence.status(p, now),
      spokeInOtherChannelWithin: (/** @type {PersonaId} */ p, /** @type {number} */ ms) => this.presence.spokeInOtherChannelWithin(p, channelId, ms, now),
    };
  }

  /** @returns {number} */
  budgetLevel() {
    try {
      return this.llm ? this.llm.budget().level : 0;
    } catch {
      return 0;
    }
  }

  breakerOpen() {
    try {
      return this.llm ? this.llm.breakerOpen('reply') : false;
    } catch {
      return false;
    }
  }

  /**
   * External gates of §8.4 (the others are computed by decide).
   * @param {PersonaId} p @param {string} channelId @param {number} now
   * @returns {string|null}
   */
  gateFor(p, channelId, now) {
    const info = this.personas.get(p);
    if (!info || !info.cfg.enabled) return 'disabled';
    const chInfo = this.channelInfo(channelId);
    if (!chInfo || !this.policy.isAllowed(p, chInfo)) return 'not-allowed';
    if (this.store.mutes.isMuted({ personaId: p, channelId }, now)) return 'muted';
    if (this.claims.activeFor(p)) return 'busy';
    if (this.claims.capsBlocked(p, channelId, now)) return 'caps';
    return null;
  }

  /**
   * @param {string} channelId @param {number} now
   * @param {Burst|null} [burst]  the burst being decided (G14 staleBotBurst)
   * @returns {ChannelState}
   */
  channelState(channelId, now, burst = null) {
    const tr = this.transcripts.get(channelId);
    const ch = this.ch(channelId);
    const tt = this.cfg.turnTaking;
    const windowMs = tt.botShare.windowMin * MIN_MS;
    const speech = tr.turns().filter(isSpeech);
    let bots = 0;
    let total = 0;
    let humans = false;
    // G14: hot (several messages a minute) and active (a conversation going on), each with a human among the turns
    const recent = { hot: 0, hotHuman: false, active: 0, activeHuman: false };
    for (const t of speech) {
      if (t.ts > now) continue;
      if (now - t.ts <= HOT_WINDOW_MS) {
        recent.hot++;
        recent.hotHuman ||= humanLike(t);
      }
      if (now - t.ts <= ACTIVE_WINDOW_MS) {
        recent.active++;
        recent.activeHuman ||= humanLike(t);
      }
      if (t.ts < now - windowMs) continue;
      total++;
      if (isOwnBotTurn(t)) bots++;
      else if (humanLike(t)) humans = true;
    }
    /** @type {{ key: string, bot: boolean }[]} */
    const runs = [];
    for (const t of speech.slice(-8)) {
      const key = t.author.id;
      if (runs.at(-1)?.key !== key) runs.push({ key, bot: isOwnBotTurn(t) });
    }
    const r3 = runs.slice(-3);
    return {
      muted: this.store.mutes.isMuted({ channelId }, now) !== null,
      distressUntil: this.store.mutes.until(distressScope(channelId), now),
      k: ch.k,
      botMsgsSinceHuman: ch.botMsgs,
      lastHumanTs: tr.lastHumanTs,
      initiativeActive: ch.lastInitiativeTs !== null && now - ch.lastInitiativeTs <= INITIATIVE_ACTIVE_MS,
      botShare: total ? bots / total : 0,
      humansPresent: humans,
      pingPong: r3.length === 3 && r3.every((r) => r.bot) && r3[0].key === r3[2].key,
      hot: recent.hot >= HOT_MIN_TURNS && recent.hotHuman,
      active: recent.active >= ACTIVE_MIN_TURNS && recent.activeHuman,
      staleBotBurst: burst !== null && isBotBurst(burst) && this.botBurstStale(tr, burst),
    };
  }

  /**
   * G14: a bot burst one of whose messages answered a message older than the channel's latest human message (not
   * trivial) written before the burst — the bot replied to what the humans had already left. Messages whose claim is
   * unknown (another process, a restart) or had no anchor (an opener) are not stale.
   * @param {ChannelTranscript} tr @param {Burst} burst
   */
  botBurstStale(tr, burst) {
    const speech = burst.turns.filter(isSpeech);
    if (!speech.length) return false;
    const first = Math.min(...speech.map((t) => t.seq));
    /** @type {Turn|null} */
    let human = null;
    const turns = tr.turns();
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      if (t.seq < first && isSpeech(t) && humanLike(t) && !isTrivialTurn(t)) {
        human = t;
        break;
      }
    }
    if (!human) return false;
    const humanSeq = human.seq;
    return speech.some((t) => {
      const info = (t.nonce ? this.nonces.get(t.nonce) : undefined) ?? this.sentBy.get(t.id);
      return info?.anchorSeq !== null && info?.anchorSeq !== undefined && info.anchorSeq < humanSeq;
    });
  }

  /** @param {PersonaId} p @param {string} channelId @param {number} now @returns {Mode} */
  modeFor(p, channelId, now) {
    return resolveMode(this.channelInfo(channelId)?.name ?? null, p, this.modeCfg, this.modeOverrides(), {
      now, channelId, registry: this.modeRegistry, log: this.log,
    });
  }

  /**
   * The plan of a claim: persona/planner.js samplePlan when injected, else turnTaking.fallbackPlan.
   * @param {PersonaId} personaId
   * @param {{ ctxType: import('../types').CtxType, scene: import('../types').Scene, twin: TwinState, mode: Mode, anchor: Turn|null,
   *   lateMs?: number, quietMs?: number, ask?: 'gif'|'emote'|null }} o  quietMs: an opener's quiet time of the channel
   *   ({durée} of its reason); ask (G14): the burst asks this bot for a GIF / an emote (askFor) — the planner draws that
   *   form (a GIF only when the persona's bank can send one) and the plan keeps `ask`
   * @param {Rng} rng
   * @returns {Plan}
   */
  planFor(personaId, o, rng) {
    const info = /** @type {PersonaInfo} */ (this.personas.get(personaId));
    const anchorLabel = o.anchor ? this.reasonLabel(o.anchor.author, personaId) : undefined;
    const durationText = o.lateMs !== undefined ? frDuration(o.lateMs)
      : o.quietMs !== undefined && Number.isFinite(o.quietMs) && o.quietMs > 0 ? frDuration(o.quietMs) : undefined;
    const whoIsTwin = Boolean(o.anchor && o.anchor.author.kind === 'human' && info.personId && o.anchor.author.personId === info.personId);
    // a runtime without a `gifs` field (a test double) is not known to lack GIFs; a PersonaRuntime's null bank is
    const bank = /** @type {{ gifs?: { gifs?: { alive: boolean }[] }|null }} */ (info.runtime).gifs;
    const canGif = bank === undefined || Boolean(bank?.gifs?.some((g) => g.alive));
    const input = {
      ctxType: o.ctxType, scene: o.scene, twin: o.twin, mode: o.mode, scales: info.cfg.scales, anchorLabel, durationText, whoIsTwin,
      firstName: info.personId ? this.people.displayName(info.personId) : undefined,
      modeCtx: { personaId, twin: o.twin, ctxType: o.ctxType, scene: o.scene },
      ...(o.lateMs !== undefined ? { lateMs: o.lateMs } : {}),
      ...(o.ask ? { ask: o.ask, canGif } : {}),
    };
    const plan = this.samplePlan ? this.samplePlan(info.stats, { ...input, personaId }, rng) : fallbackPlan(info.stats, input, rng);
    return { ...plan, twin: o.twin };
  }

  /**
   * G14: the GIF / emote request of a burst (Scene.ask) when it is meant for this persona: it addresses the bot
   * (w ≥ 0.7), or the group, or nobody else explicitly ("envoyez vos meilleurs gifs"). Null otherwise.
   * @param {import('../types').Scene} scene @param {Addressing} A @param {{ id: PersonaId, personId: PersonId|null }} p
   * @param {readonly Turn[]|null} [turns]  the burst's turns: each human message that asks is judged on its own addressing
   * @returns {'gif'|'emote'|null}
   */
  askFor(scene, A, p, turns = null) {
    const ask = scene.ask ?? null;
    if (!ask) return this.followUpAsk(A, p, turns);
    /** @param {import('../types').Scene} s @param {Addressing} a */
    const meant = (s, a) => (a.bots[p.id]?.w ?? 0) >= ADDRESSED_W || s.group || !explicitOtherTargetFor(a, { personaId: p.id, personId: p.personId });
    // G14 review (replay of the live test: « anyone got a GIF » landed in one burst with a bot's ping to another bot, and
    // that ping made the request "someone else's"): the message that asks decides whom it is meant for
    const asking = (turns ?? []).filter((t) => isSpeech(t) && humanLike(t)).map((t) => this.sceneOfTurn(t)).filter((x) => x.scene.ask);
    if (asking.length) return asking.some((x) => meant(x.scene, x.addressing)) ? ask : null;
    return meant(scene, A) ? ask : null;
  }

  /**
   * G16: a follow-up written to this bot (core/addressing.js followUp) that is a request without its word — « send it »,
   * « show », « go on » while a request for a GIF / an emote is still open in the channel (ASK_OPEN_MS), or « send it »,
   * « show » right after the bot said it had one (« j'en ai un de … », or it named a GIF / a meme).
   * @param {Addressing} A @param {{ id: PersonaId, personId: PersonId|null }} p @param {readonly Turn[]|null} turns
   * @returns {'gif'|'emote'|null}
   */
  followUpAsk(A, p, turns) {
    if (A.bots[p.id]?.why !== 'followUp' || !turns?.length) return null;
    const said = turns.filter((t) => isSpeech(t) && humanLike(t)).map((t) => ({ t, f: foldText(t.text ?? '') }));
    const send = said.find((x) => SEND_VERB_RE.test(x.f))?.t ?? null;
    const urge = send ?? said.find((x) => GO_ON_RE.test(x.f))?.t ?? null;
    if (!urge) return null;
    const open = this.ch(urge.channelId).lastAsk ?? null;
    if (open && urge.ts - open.ts <= ASK_OPEN_MS) return open.kind;
    if (!send) return null;
    const tr = this.transcripts.get(send.channelId);
    const own = tr.turns().filter((t) => t.seq < send.seq && isSpeech(t) && isOwnBotTurn(t) && t.author.personaId === p.id).at(-1);
    return own && send.ts - own.ts <= ASK_OPEN_MS && HAS_ONE_RE.test(foldText(own.text ?? '')) ? 'gif' : null;
  }

  /**
   * G16: the GIF / emote request a turn carries for this persona — its own, or the one its author made in the messages
   * just before it (his consecutive messages, ASK_RUN_GAP_MS apart at most: the request, then « funny ones if you can »).
   * @param {Turn} turn @param {PersonaId} personaId
   * @returns {'gif'|'emote'|null}
   */
  askAround(turn, personaId) {
    const tr = this.transcripts.get(turn.channelId);
    const before = tr.turns().filter((t) => t.seq < turn.seq && isSpeech(t));
    /** @type {Turn[]} */
    const run = [turn];
    for (let i = before.length - 1; i >= 0 && run.length < ASK_RUN_TURNS; i--) {
      if (before[i].author.id !== turn.author.id || run[0].ts - before[i].ts > ASK_RUN_GAP_MS) break;
      run.unshift(before[i]);
    }
    const scene = buildScene({ channelId: turn.channelId, authorId: turn.author.id, turns: run, startTs: run[0].ts, endTs: turn.ts }, tr);
    return this.askFor(scene, this.addressingOf(turn), { id: personaId, personId: this.personas.get(personaId)?.personId ?? null }, run);
  }

  /**
   * G16: a human burst asked for a GIF / an emote. The channel remembers it (followUpAsk), and each bot it was meant for
   * that was busy with another reply draws on it once free, while it is open (onAskDue).
   * @param {string} channelId @param {Burst} burst @param {import('../types').Scene} scene @param {Addressing} A
   * @param {DecisionTrace} trace @param {readonly Claim[]} created @param {number} now
   */
  noteAsk(channelId, burst, scene, A, trace, created, now) {
    if (!scene.ask) return;
    this.ch(channelId).lastAsk = { kind: scene.ask, ts: now, served: new Set(created.filter((c) => c.plan.ask).map((c) => c.personaId)) };
    const turn = burst.turns.filter((t) => isSpeech(t) && humanLike(t) && this.sceneOfTurn(t).scene.ask).at(-1);
    if (!turn) return;
    for (const [p, cand] of Object.entries(trace.cands ?? {})) {
      const info = this.personas.get(p);
      if (cand.gate !== 'busy' || !info) continue;
      if (!this.askFor(scene, A, { id: p, personId: info.personId }, burst.turns)) continue;
      this.armAsk(channelId, p, turn.id, turn.ts + ASK_OPEN_MS);
    }
  }

  /** @param {string} channelId @param {PersonaId} p @param {string} turnId @param {number} deadline */
  armAsk(channelId, p, turnId, deadline) {
    const key = `${channelId}|${p}`;
    const old = this.askTimers.get(key);
    if (old !== undefined) this.clock.clearTimeout(old);
    this.askTimers.set(key, this.clock.setTimeout(() => this.safely('ask', () => this.onAskDue(channelId, p, turnId, deadline)), ASK_RETRY_MS));
  }

  /**
   * G16: a bot that was busy when a GIF / an emote was asked draws on the request once it is free (a fresh tick on the
   * request for it alone, §9.3 rule 2's path), unless the request is closed (ASK_OPEN_MS, deleted) or it sent one since.
   * @param {string} channelId @param {PersonaId} p @param {string} turnId @param {number} deadline
   */
  onAskDue(channelId, p, turnId, deadline) {
    this.askTimers.delete(`${channelId}|${p}`);
    const now = this.clock.now();
    if (this.stopped || now > deadline || this.channelSilenced(channelId, now)) return;
    const tr = this.transcripts.get(channelId);
    const turn = tr.get(turnId);
    if (!turn || turn.deleted) return;
    const gate = this.gateFor(p, channelId, now);
    if (gate === 'busy') {
      this.armAsk(channelId, p, turnId, deadline);
      return;
    }
    if (gate || this.ch(channelId).lastAsk?.served.has(p)) return;
    const sentOne = tr.since(turn.seq).some((t) => t.seq > turn.seq && isOwnBotTurn(t) && t.author.personaId === p
      && (t.media ?? []).some((m) => m.kind === 'gif' || m.kind === 'sticker'));
    if (!sentOne) void this.tick(channelId, 'ask', [turn], p);
  }

  /**
   * {X} of the reason text (§10.3): "le vrai Camille" for the twin, else the author's label as the persona sees it.
   * @param {TurnAuthor} author @param {PersonaId} viewer
   */
  reasonLabel(author, viewer) {
    const twin = this.personas.get(viewer)?.personId;
    if (author.kind === 'human' && author.personId && author.personId === twin) return `le vrai ${this.people.displayName(author.personId)}`;
    return this.people.authorLabel(author, viewer);
  }

  /** @param {string} a personaId, personId or user id @returns {string} */
  traceLabel(a) {
    if (this.personas.has(a)) return a;
    return this.people.person(a) ? this.people.displayName(a) : a;
  }

  // ───────────────────────────── claims (§9) ─────────────────────────────

  /**
   * Creates a claim (caps reserved, saved) and starts its pipeline.
   * @param {ClaimInput} d
   * @param {string} traceId
   * @param {number} now
   * @param {{ crossed: boolean, addrW: number, reactClass?: import('../types').ReactClass, initiative?: InitiativeExtras|null }} meta
   * @returns {Claim|null}
   */
  createClaim(d, traceId, now, meta) {
    const info = this.personas.get(d.personaId);
    if (!info) return null;
    const typing = timing.typingMs(info.stats, d.plan.estChars, null, { timing: this.cfg.timing });
    const genStartAt = Math.round(timing.genStartAt({ now, sendAt: d.sendAt, typingMs: typing, genLeadMs: this.genLead.value() }));
    const claim = this.claims.create(d, { now, traceId, genStartAt });
    if (!claim) return null;
    // G16: this bot has its reply to the channel's open GIF / emote request (onAskDue asks it no second one)
    if (claim.plan.ask) this.ch(claim.channelId).lastAsk?.served.add(claim.personaId);
    const anchor = claim.anchorId ? this.transcripts.get(claim.channelId).get(claim.anchorId) : undefined;
    /** @type {ClaimRuntime} */
    const rt = {
      claim, ended: false, wake: null, abort: new AbortController(), anchorText: anchor?.text ?? '', addrW: meta.addrW,
      anchorW: meta.addrW, crossed: meta.crossed, candidateScore: 0, reactClass: meta.reactClass, stopReason: null, llmCalls: 0,
      initiative: meta.initiative ?? null,
    };
    this.runtimes.set(claim.id, rt);
    this.runClaim(rt).catch((e) => {
      this.log.error('claim en échec', { claim: claim.id, error: e instanceof Error ? e.name : 'erreur', msg: e instanceof Error ? e.message.slice(0, 120) : '' });
      this.endClaim(rt, 'failed', 'error');
    });
    return claim;
  }

  /**
   * Plans a claim decided elsewhere (initiative §16, late answers §8.5): same caps, pipeline and trace.
   * @param {ClaimInput} draft
   * @param {{ addrW?: number, reason?: string, initiative?: InitiativeExtras|null,
   *   cand?: import('../types').CandTrace }} [o]  initiative: the opener material handed to compose; cand: the trace's
   *   numbers for this persona (initiative: the per-minute probability and its draw)
   * @returns {Claim|null}
   */
  submit(draft, o = {}) {
    const now = this.clock.now();
    const traceId = this.tracer.newId('t');
    // the persona gates of a tick also hold here (§17.2: no initiative in a distressed channel; mutes; busy; caps)
    const gate = this.channelSilenced(draft.channelId, now) ? 'silenced' : this.gateFor(draft.personaId, draft.channelId, now);
    const claim = gate ? null : this.createClaim(draft, traceId, now, { crossed: false, addrW: o.addrW ?? 0, initiative: o.initiative ?? null });
    this.tracer.record({
      traceId, ts: now, ch: draft.channelId, burst: draft.anchorId ? [draft.anchorId] : [], author: draft.personaId,
      ...(o.cand ? { cands: { [draft.personaId]: { ...o.cand, claim: claim ? claim.id : null } } } : {}),
      claims: claim ? [claim.id] : [], reason: claim ? o.reason ?? `${draft.kind} ${draft.personaId}` : gate ?? 'caps',
    }, draft.kind);
    return claim;
  }

  /** @param {ClaimRuntime} rt */
  async runClaim(rt) {
    const c = rt.claim;
    if (!(await this.waitUntil(rt, c.genStartAt))) return;
    if (!rt.crossed && !(await this.waitChannelFree(rt))) return;

    const s0 = this.staleness(rt, 'S0');
    if (s0.action === 'cancel') {
      this.endClaim(rt, 'cancelled', s0.reason ?? 'stale');
      return;
    }
    if (s0.action === 'tick') {
      // an opener overtaken by a turn that addressed p (rule 0c): dropped, p draws again on that turn
      this.endClaim(rt, 'cancelled', s0.reason ?? 'stale');
      void this.tick(c.channelId, 'fresh', s0.turns ?? null, c.personaId);
      return;
    }
    // rule 2 (a turn addressing p) resamples an `addressed` latency; rule 3b (the conversation moved on) keeps the claim's
    if (s0.action === 'reanchor' && s0.turn) this.reanchor(rt, s0.turn, s0.reason === 'readdressed');
    if (s0.forceReply) c.forceReply = true;

    const result = await this.composeWithChecks(rt);
    if (!result) return;
    if (result.kind === 'silence') {
      const chosen = /^(?:\[?rien\]?)(?:\b|$)/.test(result.reason);
      // G9 (live: 2 of 16 canary claims `silence:no-survivor`, and neither the claims nor the traces held why): the reject
      // reasons of each persona call go with the claim and into the log (reasons only, never text)
      const rejects = rejectsOf(result);
      if (rejects.length) {
        c.rejects = rejects;
        this.log.info('composition sans réponse', { claim: c.id, persona: c.personaId, reason: result.reason, rejects: rejects.join(' | ') });
      }
      this.endClaim(rt, chosen ? 'cancelled' : 'failed', `silence:${result.reason}`);
    } else if (result.kind === 'react') {
      this.endClaim(rt, 'cancelled', 'reaction');
      if (c.anchorId) this.queueReaction(c.personaId, c.channelId, c.anchorId, result.emoji, Math.max(0, c.sendAt - this.clock.now()));
    } else {
      await this.deliver(rt, result);
    }
  }

  /**
   * Compose (late binding) then S1, with at most one regeneration (§9.3) and at most MAX_PERSONA_CALLS persona LLM
   * calls in total (A8.4). Null when the claim ended meanwhile.
   * @param {ClaimRuntime} rt
   * @returns {Promise<ComposeResult|null>}
   */
  async composeWithChecks(rt) {
    const c = rt.claim;
    for (;;) {
      if (this.breakerOpen() || this.budgetLevel() >= 3) {
        this.endClaim(rt, 'failed', 'llm');
        return null;
      }
      if (rt.llmCalls >= MAX_PERSONA_CALLS) {
        this.endClaim(rt, 'cancelled', 'appels-llm');
        return null;
      }
      this.claims.transition(c.id, 'composing');
      c.composeSeq = this.transcripts.get(c.channelId).version;
      const t0 = this.clock.now();
      /** @type {ComposeResult} */
      let result;
      try {
        result = await this.composeClaim(rt);
      } catch (e) {
        rt.llmCalls += 1;
        this.endClaim(rt, 'failed', e instanceof Error && e.name === 'LlmError' ? 'llm' : 'compose');
        return null;
      }
      // the composer reports its persona calls (meta.calls, 0–2); a composer without meta counts as one
      const calls = Number(/** @type {{ meta?: { calls?: unknown } }} */ (result).meta?.calls);
      rt.llmCalls += Number.isFinite(calls) && calls >= 0 ? calls : 1;
      this.genLead.record(this.clock.now() - t0);
      if (rt.ended) return null;
      if (result.kind !== 'speak') return result;
      const s1 = this.staleness(rt, 'S1');
      if (s1.action === 'cancel') {
        this.endClaim(rt, 'cancelled', s1.reason ?? 'stale');
        return null;
      }
      if (s1.action === 'tick') {
        this.endClaim(rt, 'cancelled', s1.reason ?? 'stale');
        void this.tick(c.channelId, 'fresh', s1.turns ?? null, c.personaId);
        return null;
      }
      if (s1.action !== 'regen') {
        if (s1.forceReply) c.forceReply = true;
        return result;
      }
      c.regen = 1;
      if (s1.turn) this.reanchor(rt, s1.turn, false);
      this.log.debug('claim régénérée', { claim: c.id, reason: s1.reason });
    }
  }

  /**
   * @param {ClaimRuntime} rt
   * @returns {Promise<ComposeResult>}
   */
  async composeClaim(rt) {
    const c = rt.claim;
    if (!this.composeFn) throw new Error('aucun composeur injecté');
    const info = /** @type {PersonaInfo} */ (this.personas.get(c.personaId));
    const now = this.clock.now();
    const chInfo = this.channelInfo(c.channelId);
    const twinState = this.presence.twinState(c.personaId, c.channelId, now);
    /** @type {ComposeContext} */
    const ctx = {
      persona: info.runtime,
      personaCfg: info.cfg,
      transcript: this.transcripts.get(c.channelId),
      channel: {
        id: c.channelId, name: chInfo?.name ?? null, parentName: chInfo?.parentName ?? null, isThread: chInfo?.isThread ?? false,
        kind: channelKindOf(chInfo, this.channelKinds),
      },
      people: this.people,
      mode: this.modeFor(c.personaId, c.channelId, now),
      twinState,
      twin: { lastPostTs: info.personId ? this.presence.lastAnywhere(`h:${info.personId}`) : null },
      reactClass: rt.reactClass,
      modeCtx: { channelId: c.channelId, now, twin: twinState, kind: c.kind, cond: c.cond },
      now,
      rng: this.rng.fork('compose', c.id, c.regen),
      rootRng: this.rng,
      maxPersonaCalls: Math.max(0, MAX_PERSONA_CALLS - rt.llmCalls),
      memory: this.memory,
      signal: rt.abort.signal,
      cfg: this.cfg,
      clock: this.clock,
      store: this.store,
      llm: this.llm,
      guildEmojis: this.guildEmojis(),
      log: this.log,
      initiative: rt.initiative ?? null,
    };
    const r = await this.composeFn(c, ctx);
    if (!r || (r.kind !== 'speak' && r.kind !== 'react' && r.kind !== 'silence')) throw new Error('résultat de composition invalide');
    return r;
  }

  /** @returns {Map<string, { id: string, animated: boolean }>} */
  guildEmojis() {
    try {
      return this.transport.guildEmojis();
    } catch {
      return new Map();
    }
  }

  /**
   * Typing loop and sending of the composed parts (§9.1, §9.4), S2 before each part.
   * @param {ClaimRuntime} rt
   * @param {Extract<ComposeResult, { kind: 'speak' }>} result
   */
  async deliver(rt, result) {
    const c = rt.claim;
    const info = /** @type {PersonaInfo} */ (this.personas.get(c.personaId));
    const t = this.cfg.timing;
    // G14: the hourly caps count replies (one unit per claim, §8.6): the messages of a reply are bounded by its plan —
    // plan.parts + 1 (§14 shape's tolerance), one more for the GIF a reply promised (persona/composer.js), at most 4
    const promised = /** @type {{ meta?: { gifPromise?: boolean } }} */ (result).meta?.gifPromise === true;
    const bound = Math.min(MAX_PARTS, c.plan.parts + 1 + (promised ? 1 : 0));
    const texts = (result.parts ?? []).filter((p) => p && typeof p.text === 'string' && p.text.trim());
    // G14 review: the promised GIF is the reply's last message — a reply already at its bound keeps the GIF and drops
    // its last words instead (cut at the bound, the promise would be broken again)
    const kept = promised && texts.length > bound ? [...texts.slice(0, bound - 1), texts[texts.length - 1]] : texts.slice(0, bound);
    /** @type {Part[]} */
    const parts = kept
      .map((p) => ({ text: p.text, mentionIds: [...(p.mentionIds ?? [])], replyTo: p.replyTo ?? null, typingMs: 0, gapMs: 0 }));
    if (!parts.length) {
      this.endClaim(rt, 'failed', 'vide');
      return;
    }
    const r = this.rng.fork('parts', c.id, c.regen);
    parts.forEach((p, k) => {
      p.typingMs = Math.round(timing.typingMs(info.stats, p.text, r.fork('typing', k), { timing: t }));
      p.gapMs = k === 0 ? 0 : Math.round(timing.burstGap(info.stats, p.text, r.fork('gap', k), { timing: t }));
    });
    c.parts = parts;
    rt.candidateScore = Number.isFinite(result.candidateScore) ? result.candidateScore : 0;
    this.claims.transition(c.id, 'typing');

    /** @type {number|null} */
    let lastSent = null;
    for (let k = 0; k < parts.length; k++) {
      const p = parts[k];
      const now = this.clock.now();
      const times = k === 0
        ? timing.firstPartTimes({ sendAt: c.sendAt, tG: now, typingMs: p.typingMs })
        : { sendAt: Math.max(now, (lastSent ?? now) + p.gapMs), typingStart: Math.max(now, (lastSent ?? now) + p.gapMs - p.typingMs) };
      if (!(await this.typeUntil(rt, times.typingStart, times.sendAt))) return;
      let s2 = this.staleness(rt, 'S2', k);
      const typed = this.presence.lastHumanTypingTs(c.channelId);
      if (s2.action === 'send' && k >= 1 && typed !== null && this.clock.now() - typed <= S2_TYPING_RECENT_MS) {
        const until = this.clock.now() + S2_TYPING_WAIT_MS;
        if (!(await this.typeUntil(rt, this.clock.now(), until))) return;
        s2 = this.staleness(rt, 'S2', k);
      }
      if (s2.action !== 'send') {
        this.stopClaim(rt, s2.reason ?? 'stale');
        if (s2.action === 'tick') void this.tick(c.channelId, 'fresh', s2.turns ?? null, c.personaId);
        return;
      }
      if (k === 0 && p.replyTo === null) p.replyTo = this.replyTarget(rt);
      this.claims.transition(c.id, 'sending');
      const res = await this.sendPart(rt, k);
      if (rt.ended) return;
      if (!res) {
        this.endClaim(rt, k > 0 ? 'sent' : 'failed', 'envoi');
        return;
      }
      lastSent = res.ts;
      if (k === 0 && c.kind === 'initiative') this.noteInitiativeSent(c, res);
      // stopped while this part was being posted: it is out (cap unit and sentIds kept), the rest is dropped
      if (rt.stopReason !== null) {
        this.endClaim(rt, 'sent', rt.stopReason);
        return;
      }
      if (k < parts.length - 1) this.claims.transition(c.id, 'typing');
    }
    if (c.kind === 'initiative' && lastSent !== null) this.ch(c.channelId).lastInitiativeTs = lastSent;
    this.endClaim(rt, 'sent', null);
  }

  /**
   * §9.4 replyTo = anchor if forceReply, or (anchor not among the last 2 turns && u < replyRate.nonAdjacent),
   * or (anchor is the last turn && u < replyRate.adjacent).
   * @param {ClaimRuntime} rt
   * @returns {string|null}
   */
  replyTarget(rt) {
    const c = rt.claim;
    if (!c.anchorId) return null;
    const tr = this.transcripts.get(c.channelId);
    const anchor = tr.get(c.anchorId);
    if (!anchor || anchor.deleted) return null;
    if (c.forceReply) return anchor.id;
    const lastTwo = tr.turns().filter((t) => isSpeech(t)).slice(-2);
    const isLast = lastTwo.at(-1)?.id === anchor.id;
    const inLastTwo = lastTwo.some((t) => t.id === anchor.id);
    const rr = this.personas.get(c.personaId)?.stats?.replyRate ?? { adjacent: 0.1, nonAdjacent: 0.5 };
    const u = this.rng.fork('replyTo', c.id).u();
    return (!inLastTwo && u < rr.nonAdjacent) || (isLast && u < rr.adjacent) ? anchor.id : null;
  }

  /**
   * Sends one part (nonce `<claimId>.<partIdx>`), records it on the claim and in `outputs`. Dry run: nothing is sent.
   * @param {ClaimRuntime} rt @param {number} k
   * @returns {Promise<{ id: string, ts: number }|null>}
   */
  async sendPart(rt, k) {
    const c = rt.claim;
    const p = c.parts[k];
    const nonce = `${c.id}.${k}`;
    const anchorSeq = c.anchorId ? this.transcripts.get(c.channelId).get(c.anchorId)?.seq ?? null : null;
    boundedSet(this.nonces, nonce, { claimId: c.id, part: k, anchorSeq, anchorId: c.anchorId }, MAX_OWN_IDS);
    const info = /** @type {PersonaInfo} */ (this.personas.get(c.personaId));
    /** @type {{ id: string, ts: number }} */
    let res;
    if (this.dryRun) {
      res = { id: nonce, ts: this.clock.now() };
      this.log.info('dry-run : message non envoyé', { claim: c.id, persona: c.personaId, channel: c.channelId, part: k, chars: p.text.length });
    } else {
      try {
        res = await this.transport.send(c.personaId, c.channelId, {
          content: p.text,
          ...(p.replyTo ? { replyTo: p.replyTo } : {}),
          mentionUserIds: p.mentionIds.slice(0, 1),
          replyPing: info.cfg.replyPing,
          nonce,
        });
      } catch (e) {
        this.log.warn('envoi échoué', { claim: c.id, persona: c.personaId, error: e instanceof Error ? e.name : 'erreur' });
        return null;
      }
    }
    boundedSet(this.sentBy, res.id, { claimId: c.id, part: k, anchorSeq, anchorId: c.anchorId }, MAX_OWN_IDS);
    this.claims.markSent(c.id, res.id);
    try {
      // G14: `part` (0 = the reply's first message): the posted-cap rule 0d counts replies (staleness, postedCapHit)
      this.store.outputs.insert({
        id: res.id, personaId: c.personaId, channelId: c.channelId, ts: res.ts, text: p.text, score: { candidate: rt.candidateScore, part: k },
      });
    } catch (e) {
      this.log.warn('sortie non enregistrée', { claim: c.id, error: e instanceof Error ? e.name : 'erreur' });
    }
    return res;
  }

  /**
   * Waits until `typingStart`, then shows typing (refreshed every typingRefreshMs) until `sendAt`.
   * @param {ClaimRuntime} rt @param {number} typingStart @param {number} sendAt
   * @returns {Promise<boolean>} false if the claim ended meanwhile
   */
  async typeUntil(rt, typingStart, sendAt) {
    if (!(await this.waitUntil(rt, typingStart))) return false;
    while (this.clock.now() < sendAt) {
      if (rt.ended) return false;
      if (!this.dryRun) {
        this.transport.sendTyping(rt.claim.personaId, rt.claim.channelId)
          .catch((e) => this.log.debug('indicateur de frappe non envoyé', { claim: rt.claim.id, error: e instanceof Error ? e.name : 'erreur' }));
      }
      if (!(await this.waitUntil(rt, Math.min(sendAt, this.clock.now() + this.cfg.timing.typingRefreshMs)))) return false;
    }
    return !rt.ended;
  }

  /**
   * A cancellable wait on the clock.
   * @param {ClaimRuntime} rt @param {number} ts
   * @returns {Promise<boolean>} false if the claim ended
   */
  waitUntil(rt, ts) {
    if (rt.ended) return Promise.resolve(false);
    const delay = ts - this.clock.now();
    if (!(delay > 0)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const h = this.clock.setTimeout(() => {
        rt.wake = null;
        resolve(!rt.ended);
      }, delay);
      rt.wake = () => {
        this.clock.clearTimeout(h);
        rt.wake = null;
        resolve(false);
      };
    });
  }

  /**
   * §8.6: at most one claim composing, typing or sending per channel (a crossed message does not wait).
   * @param {ClaimRuntime} rt
   */
  async waitChannelFree(rt) {
    const until = this.clock.now() + CHANNEL_WAIT_MAX_MS;
    while (this.claims.busyIn(rt.claim.channelId).some((c) => c.id !== rt.claim.id)) {
      if (this.clock.now() >= until) {
        this.endClaim(rt, 'cancelled', 'salon-occupe');
        return false;
      }
      if (!(await this.waitUntil(rt, this.clock.now() + CHANNEL_WAIT_STEP_MS))) return false;
    }
    return !rt.ended;
  }

  /**
   * Ends a claim: state, caps released, waits interrupted, compose aborted.
   * @param {ClaimRuntime} rt @param {ClaimState} state @param {string|null} reason
   */
  endClaim(rt, state, reason) {
    if (rt.ended) return;
    rt.ended = true;
    rt.abort.abort();
    rt.wake?.();
    try {
      if (this.claims.get(rt.claim.id)) this.claims.transition(rt.claim.id, state, reason);
    } catch (e) {
      this.log.warn('fin de claim incohérente', { claim: rt.claim.id, state, error: e instanceof Error ? e.message.slice(0, 120) : 'erreur' });
    }
    this.runtimes.delete(rt.claim.id);
    // remaining parts dropped: the posted ones still form a bot burst that needs its tick (the last echo armed none)
    const c = rt.claim;
    // G15: a question its persona chose not to answer is not pressed when its window ends
    this.questionClaimEnded(c, state, reason);
    if (!this.dryRun && !this.stopped && c.sentIds.length > 0 && c.sentIds.length < c.parts.length) {
      this.armAt(this.ch(c.channelId), this.clock.now() + this.cfg.turnTaking.settle.afterBotMs);
    }
    this.log.debug('claim terminée', { claim: rt.claim.id, persona: rt.claim.personaId, state, reason });
  }

  /**
   * Cancels a claim; one that already posted parts ends as `sent` ("cancel remaining", §9.3).
   * @param {ClaimRuntime} rt @param {string} reason
   */
  stopClaim(rt, reason) {
    if (rt.ended) return;
    // a part is being posted and cannot be called back: ending now would release its cap unit and lose its id, so the
    // stop is applied when the send returns (deliver)
    if (rt.claim.state === 'sending') {
      rt.stopReason ??= reason;
      return;
    }
    const partial = rt.claim.sentIds.length > 0 && rt.claim.state === 'typing';
    this.endClaim(rt, partial ? 'sent' : 'cancelled', reason);
  }

  /**
   * Re-anchors a claim on a turn that addresses it (§9.3 rule 2). At S0 a claim that was not `addressed` resamples its
   * latency under `addressed` and keeps the earlier send time.
   * @param {ClaimRuntime} rt @param {Turn} turn @param {boolean} resample
   */
  reanchor(rt, turn, resample) {
    const c = rt.claim;
    c.anchorId = turn.id;
    rt.anchorText = turn.text;
    rt.anchorW = this.addrWeight(turn, c.personaId);
    rt.addrW = Math.max(rt.addrW, rt.anchorW);
    // G14: the plan's context follows the new anchor (a turn addressing p: question_to_me / addressed), so that the
    // cue's reason and its {X} are the new message's (persona/composer.js liveReason)
    const { scene, addressing } = this.sceneOfTurn(turn);
    // G15: an ask of a pressing question (core/questions.js) — asked again, or past its window: the reply answers it
    const q = c.kind === 'reply' ? this.questionOf(turn) : null;
    const pressed = q !== null && q.pressing;
    const ctxType = pressed && rt.anchorW < ADDRESSED_W ? (q.target === c.personaId ? 'question_to_me' : 'group_q')
      : ctxTypeOf(scene, addressing, { personaId: c.personaId });
    if (c.plan.ctxType !== ctxType && c.kind === 'reply') c.plan = { ...c.plan, ctxType };
    if (pressed && c.plan.answerQ !== q.id) c.plan = { ...c.plan, answerQ: q.id };
    // G14 review (replay of the live test: a claim moved onto « send your GIFs » kept the plan of its old message and
    // answered in words): a new anchor that asks this bot for a GIF / an emote gives the plan that form, as at planning
    // G16: … or follows that request in its author's consecutive messages (askAround), or is a « send it » to this bot
    const ask = c.kind === 'reply' && !c.plan.ask ? this.askAround(turn, c.personaId) : null;
    if (ask) {
      c.plan = this.withAsk(c.personaId, c.plan, ask);
      this.ch(c.channelId).lastAsk?.served.add(c.personaId);
    }
    if (resample && c.cond !== 'addressed') {
      const info = /** @type {PersonaInfo} */ (this.personas.get(c.personaId));
      const now = this.clock.now();
      // G14: within HOT_MAX_LATENCY_MS in a hot channel, like any addressed reply there
      const L = hotCapped(Math.round(timing.latency(info.stats, 'addressed', this.rng.fork('relatency', c.id), {
        scale: info.cfg.scales.latency, timingMult: timingMult(this.modeFor(c.personaId, c.channelId, now)),
        timing: this.cfg.timing, horizonSec: this.cfg.turnTaking.horizonSec,
      })), 'addressed', this.channelState(c.channelId, now).hot === true);
      c.sendAt = Math.min(c.sendAt, turn.ts + L);
      c.cond = 'addressed';
    }
    this.claims.save(c);
  }

  /**
   * §7.3 scene and addressing of a single turn (a one-turn burst): its ctxType for a persona, its GIF / emote request.
   * @param {Turn} turn
   * @returns {{ scene: import('../types').Scene, addressing: Addressing }}
   */
  sceneOfTurn(turn) {
    const tr = this.transcripts.get(turn.channelId);
    const scene = buildScene({ channelId: turn.channelId, authorId: turn.author.id, turns: [turn], startTs: turn.ts, endTs: turn.ts }, tr);
    return { scene, addressing: this.addressingOf(turn) };
  }

  /**
   * G14 review: a planned reply given the form a GIF / emote request asks for (persona/planner.js samplePlan `ask`): a
   * GIF when the persona's bank can send one, an emote alone (one XS message) for an emote; the other draws are kept.
   * @param {PersonaId} personaId @param {Plan} plan @param {'gif'|'emote'} ask
   * @returns {Plan}
   */
  withAsk(personaId, plan, ask) {
    const info = this.personas.get(personaId);
    const bank = /** @type {{ gifs?: { gifs?: { alive: boolean }[] }|null }} */ (info?.runtime ?? {}).gifs;
    const canGif = bank === undefined || Boolean(bank?.gifs?.some((g) => g.alive));
    // the drawn forms that cannot go with it are turned off (only those the plan carries: an absent one stays absent)
    const off = (/** @type {string} */ k) => (k in plan ? { [k]: false } : {});
    if (ask === 'gif' && canGif) return /** @type {Plan} */ ({ ...plan, ask, gifOk: true, ...off('emoteOnly'), ...off('question') });
    if (ask === 'emote') {
      return /** @type {Plan} */ ({ ...plan, ask, gifOk: false, emoteOnly: true, bucket: 'XS', parts: 1, ...off('question'),
        estChars: info?.stats?.length?.medianCharsByBucket?.XS ?? plan.estChars });
    }
    return { ...plan, ask };
  }

  /**
   * §9.3 staleness rules, evaluated in order, the first match wins.
   * S0 at genStartAt (relative to createdSeq), S1 after compose and S2 before each part (relative to composeSeq).
   * Δ = new non-trivial speech turns since the reference, the claim's own parts excluded.
   * G14 (live test 2026-10-18, see movedOn): rule 2 never moves a claim that answers a human onto a bot's message, and
   * rule 3b never sends a reply whose conversation moved on — moved onto the latest human message at S0 (G14 review;
   * without one: dropped, the persona draws again on the newer turns), composed again once on it at S1, dropped at S2;
   * a bot's message that re-addresses p after which a human spoke goes through rule 3b too (G14 review).
   * @param {ClaimRuntime} rt
   * @param {'S0'|'S1'|'S2'} stage
   * @param {number} [k]  S2: index of the part about to be posted
   * @returns {StaleVerdict}
   */
  staleness(rt, stage, k = 0) {
    const c = rt.claim;
    const now = this.clock.now();
    const tr = this.transcripts.get(c.channelId);
    const ref = stage === 'S0' ? c.createdSeq : c.composeSeq ?? c.createdSeq;
    /** @param {Turn} t */
    const own = (t) => t.author.kind === 'persona' && t.author.personaId === c.personaId
      && (c.sentIds.includes(t.id) || (t.nonce ?? '').startsWith(`${c.id}.`));
    const all = tr.since(ref).filter((t) => isSpeech(t) && !own(t));
    const delta = all.filter((t) => !isTrivialTurn(t));
    const anchor = c.anchorId ? tr.get(c.anchorId) ?? null : null;
    /** @param {string} reason @returns {StaleVerdict} */
    const cancel = (reason) => ({ action: 'cancel', reason });
    // A8.4: a regeneration also needs a persona call left in the claim's budget
    const canRegen = c.regen < Math.min(1, this.cfg.timing.maxRegen) && now - c.createdAt <= this.cfg.timing.regenMaxAgeMs
      && rt.llmCalls < MAX_PERSONA_CALLS;

    // 0. a mute or a distress silence set since planning (owner `pb mute`, the admin's kill phrase: written to the store
    //    by other modules, which cannot reach the live claims) wins over everything
    if (this.store.mutes.until(distressScope(c.channelId), now) !== null) return cancel('distress');
    if (this.store.mutes.isMuted({ personaId: c.personaId, channelId: c.channelId }, now)) return cancel('muted');
    // 0b. C6 hard cap (A9.1): never more than maxBotMsgsWithoutHuman bot messages since the last human turn, whatever
    //     planned them (a claim planned below the cap may carry 2–4 parts, or land after other bots' messages).
    //     An opener (§16) starts a new episode in a channel quiet for ≥ 45 min: its first part is not held to the
    //     previous episode's count, which its sending resets (noteInitiativeSent); its next parts are counted again.
    const freshOpener = c.kind === 'initiative' && c.sentIds.length === 0;
    if (!freshOpener && this.ch(c.channelId).botMsgs >= this.cfg.turnTaking.botChain.maxBotMsgsWithoutHuman) return cancel('chain-cap');
    // 0d. §8.6 caps on the replies actually POSTED (A9.5 gate): the units are reserved when the claim is planned, but
    //     its parts post up to H + typing later, so a rolling hour of posts could otherwise hold more than the cap
    //     (seen in closed runs: 13 posts of one persona within an hour). G14: the hourly caps count replies, not
    //     their messages — a reply is dropped before its first part when the persona, the channel or the server
    //     already posted the cap of replies within the last hour; its later parts belong to a reply already counted.
    if (stage === 'S2' && k === 0 && this.postedCapHit(c.personaId, c.channelId, now)) return cancel('posted-cap');
    // 0c. an opener (§16) is made for a quiet channel (its cue says so, its hint ignores what came after): once anyone
    //     else spoke there since it was planned, it is dropped before its first part. A turn that addressed p and was
    //     already decided while p was busy with the opener gets p a fresh tick on it (rule 2's path); a turn still
    //     settling gets its own tick, where p is free again.
    if (freshOpener && all.length) {
      const pending = new Set(tr.undecided().map((t) => t.id));
      const readdress = all.find((t) => !pending.has(t.id) && this.addrWeight(t, c.personaId) >= ADDRESSED_W);
      if (readdress) {
        return { action: 'tick', reason: 'readdressed', turns: all.filter((t) => !pending.has(t.id) && t.seq >= readdress.seq) };
      }
      return cancel('not-quiet');
    }
    // 1. anchor deleted or significantly edited
    if (anchor?.deleted) return cancel('anchor-deleted');
    if (anchor && rt.anchorText && jaccard3(rt.anchorText, anchor.text) < ANCHOR_EDIT_JACCARD) return cancel('anchor-edited');
    // 2. a new turn addresses p explicitly. G14 (live: a bot pinged by a human about a party was moved onto another
    //    bot's reply to its old message, and answered about the old game): a claim that answers a human is never moved
    //    onto a bot's message — the human's message wins; only a human's (or a teacher-forced) turn re-addresses it
    const humanAnchor = anchor !== null && humanLike(anchor);
    const readdress = delta.find((t) => !(t.author.kind === 'persona' && t.author.personaId === c.personaId)
      && (!humanAnchor || humanLike(t)) && this.addrWeight(t, c.personaId) >= ADDRESSED_W);
    // G14 review (replay of the live test: a claim moved at S0 onto a bot's ping that a human's message had already
    // followed answered that bot after the human, on the topic the human had left): a bot's message that re-addresses
    // p but that a human's message followed is itself stale — rule 3b judges it (`over`, after the twin rule 3)
    const over = readdress && !humanLike(readdress) ? this.movedOn(rt, ref, readdress) : null;
    if (readdress && !over) {
      const turns = delta.slice(delta.indexOf(readdress));
      if (stage === 'S0') return { action: 'reanchor', turn: readdress, reason: 'readdressed' };
      if (stage === 'S1' && canRegen) return { action: 'regen', turn: readdress, reason: 'readdressed' };
      return { action: 'tick', reason: 'readdressed', turns };
    }
    // 3. the twin posted and p was not explicitly bot-addressed (G14: config twin.cancelOnTwinAnswer, default true; a
    //    test server where the human IS the twin turns it off)
    const twin = this.personas.get(c.personaId)?.personId ?? null;
    if (this.cfg.turnTaking.twin.cancelOnTwinAnswer && twin && rt.addrW < EXPLICIT_BOT_W
      && all.some((t) => t.author.kind === 'human' && t.author.personId === twin)) return cancel('twin-answered');
    // 3a. G15 (live test 2026-10-20: a question to the group was asked three times, the replies planned on it were dropped
    //     as "moved on"): the claim answers a human's question that he asked again since — its cue asks for a real answer
    //     (plan.answerQ) and it moves onto the latest ask (S0; S1 composed again on it within the claim's budget, else
    //     sent as it is: it answers that question); a bare nudge (« allô ? », « t'as pas répondu ») says nothing more
    //     than the question: the claim stays on it
    const q = anchor && c.kind === 'reply' ? this.questionOf(anchor) : null;
    const ask = q && q.lastAskId !== anchor?.id ? tr.get(q.lastAskId) ?? null : null;
    if (q && ask && !ask.deleted && ask.seq > (anchor?.seq ?? 0)) {
      if (contentStems(ask, { names: namesOf(this.people) }).size === 0) {
        if (c.plan.answerQ !== q.id) c.plan = { ...c.plan, answerQ: q.id };
        if (stage === 'S2') return { action: 'send' };
        if (stage === 'S1') return { action: 'proceed', forceReply: true };
      } else if (stage === 'S0') return { action: 'reanchor', turn: ask, reason: 'asked-again' };
      if (stage === 'S1' && canRegen) return { action: 'regen', turn: ask, reason: 'asked-again' };
      if (stage === 'S2') return { action: 'send' };
      return { action: 'proceed', forceReply: true };
    }
    // 3c. G16: a reply planned on a request for a GIF / an emote (plan.ask) sends it while the request is open
    //     (ASK_OPEN_MS), whatever was said since — it is quoted as soon as other messages came in between
    if (c.plan.ask && c.kind === 'reply' && anchor && humanLike(anchor) && now - anchor.ts <= ASK_OPEN_MS && this.askAround(anchor, c.personaId)) {
      return stage === 'S2' ? { action: 'send' } : { action: 'proceed', forceReply: delta.length > 0 };
    }
    // 3b. G14: the conversation moved on (movedOn). Before composing (S0, no LLM call spent) the claim moves onto the
    //     latest human message (G14 review: the persona had drawn its turn — it now answers what the humans say; a new
    //     draw on those turns, A's first version, lost a third of the replies in the replay of the live test), or,
    //     with no such message, is dropped and the persona draws again on the newer turns; once composed (S1) it is
    //     composed again once on the fresh context, answering the latest human message, within the claim's budget of
    //     persona calls (A8.4); otherwise (S1 without budget, S2) it is dropped — no new draw, so that a hot channel
    //     cannot loop compositions; the next human message ticks with the persona free again
    const moved = over ?? this.movedOn(rt, ref, anchor);
    if (moved) {
      if (stage === 'S0' && moved.latest) return { action: 'reanchor', turn: moved.latest, reason: moved.reason };
      if (stage === 'S0') return moved.turns.length ? { action: 'tick', reason: moved.reason, turns: moved.turns } : cancel(moved.reason);
      if (stage === 'S1' && canRegen && moved.latest) return { action: 'regen', turn: moved.latest, reason: moved.reason };
      return cancel(moved.reason);
    }
    // 4. someone else answered the same anchor
    if (c.cond !== 'addressed' && anchor && this.answeredByOther(delta, anchor, c.personaId)) {
      if (stage === 'S2') return { action: 'send' };
      if (this.rng.fork('answered', c.id, stage).u() < ANSWERED_CANCEL_P) return cancel('answered');
      return { action: 'proceed', forceReply: true };
    }
    // 5. the anchor author continued
    if (anchor && delta.some((t) => t.author.id === anchor.author.id)) {
      if (stage === 'S1') return canRegen ? { action: 'regen', reason: 'anchor-continued' } : { action: 'proceed', forceReply: true };
      if (stage === 'S2') return delta.length <= 2 ? { action: 'send' } : cancel('stale');
    }
    // 6. too much happened
    if ((stage === 'S1' && delta.length >= 3) || (stage === 'S2' && delta.length >= 4)) {
      if (stage === 'S1' && c.cond === 'addressed' && canRegen) return { action: 'regen', reason: 'stale' };
      return cancel('stale');
    }
    // 7. otherwise
    if (stage === 'S2') return { action: 'send' };
    return { action: 'proceed', forceReply: stage === 'S1' && delta.length > 0 };
  }

  /**
   * G14 staleness rule 3b (live test 2026-10-18: replies sent minutes after the humans had moved to another subject,
   * and bots answering each other about a game the humans had left). After the claim's anchor and after what the stage
   * saw (`refSeq`: S0 the planning, S1/S2 the composition), the conversation moved on when:
   * - the anchor is a bot's message and a human wrote (not trivially): the human's latest message wins (`human-spoke`);
   * - else — unless the anchor is a human message addressing p (w ≥ 0.7): an addressed bot answers THAT message —
   *   MOVED_ON_HUMANS human messages arrived (`moved-on`), or one of them changes the subject of the anchor
   *   (core/topic.js changesSubject: `topic`).
   * Late answers and openers keep their own rules (§8.5, rule 0c). `turns`: the newer ones already decided (the persona
   * was busy with this claim when they ticked), for its new draw at S0 (a fresh tick, §9.3 rule 2's path; turns still
   * settling get their own tick, where it is free again); `latest`: the newest of those human messages that is not
   * explicitly meant for someone else (S1 re-anchors on it; null: S1 drops the claim).
   * @param {ClaimRuntime} rt @param {number} refSeq @param {Turn|null} anchor
   * @returns {{ reason: string, turns: Turn[], latest: Turn|null }|null}
   */
  movedOn(rt, refSeq, anchor) {
    const c = rt.claim;
    if (c.kind !== 'reply' || !anchor || anchor.deleted) return null;
    const tr = this.transcripts.get(c.channelId);
    const from = Math.max(anchor.seq, refSeq);
    // G15: the human asking the anchor's question again does not take the conversation away from it (rule 3a)
    const q = this.questionOf(anchor);
    const newer = tr.since(from).filter((t) => t.seq > from && isSpeech(t) && humanLike(t) && !isTrivialTurn(t) && !q?.askIds.includes(t.id));
    if (!newer.length) return null;
    /** @type {string|null} */
    let reason = null;
    // G15: a reply planned on a pressing question answers it (an addressed reply answers its message, below)
    if (c.plan.answerQ && this.questionOf(anchor)?.id === c.plan.answerQ) return null;
    if (isOwnBotTurn(anchor)) reason = 'human-spoke';
    // the address as it was decided (rt.anchorW: a name reaches the bot only while its twin is AWAY, which his own
    // message just changed) or as it reads now; G14 review: the CURRENT anchor's (rt.addrW keeps the highest weight
    // the claim ever had: a claim moved by rule 3b onto a message that does not address p is not exempt)
    else if (humanLike(anchor) && (rt.anchorW >= ADDRESSED_W || this.addrWeight(anchor, c.personaId) >= ADDRESSED_W)) return null;
    else if (newer.length >= MOVED_ON_HUMANS) reason = 'moved-on';
    else {
      const turns = tr.turns();
      const ref = anchorContext(anchor, turns);
      // a reply to the anchor, or to the persona's own message (rule 2 took those that address it), goes on with it
      const thread = new Set([anchor.id, ...turns.filter((t) => isOwnBotTurn(t) && t.author.personaId === c.personaId).map((t) => t.id)]);
      const o = { names: namesOf(this.people), thread, lookup: (/** @type {string} */ id) => tr.get(id) };
      if (newer.some((t) => changesSubject(t, ref, o))) reason = 'topic';
    }
    if (!reason) return null;
    const pending = new Set(tr.undecided().map((t) => t.id));
    const first = newer[0].seq;
    // the newest human message the persona may answer: not one explicitly meant for someone else
    const who = { personaId: c.personaId, personId: this.personas.get(c.personaId)?.personId ?? null };
    const latest = [...newer].reverse().find((t) => this.addrWeight(t, c.personaId) >= ADDRESSED_W
      || !explicitOtherTargetFor(this.addressingOf(t), who)) ?? null;
    return { reason, turns: tr.since(first - 1).filter((t) => t.seq >= first && isSpeech(t) && !pending.has(t.id)), latest };
  }

  /**
   * G14 review (live test 2026-10-18: the channel's hourly cap was burnt in 13 minutes of lively chat, then every tick
   * was gated `caps` — total silence for the rest of the hour, pings included): the cap pacing factor of a persona in a
   * channel, 1 until the fullest of its §8.6 counters (persona, channel, server) holds `caps.paceFrom` of its limit, then
   * falling linearly to 0 at the limit. turnTaking.decide scales the hazard with it before the "answer when pinged"
   * floor, so a bot near its caps stops chiming in unprompted but still answers a ping, and the hour's replies spread
   * over the hour. paceFrom 1 (the default) is no pacing.
   * @param {PersonaId} p @param {string} channelId @param {number} now
   * @returns {number}
   */
  capPace(p, channelId, now) {
    const from = this.cfg.turnTaking.caps.paceFrom ?? 1;
    if (!(from < 1)) return 1;
    const u = this.claims.capUsage(p, channelId, now);
    if (u <= from) return 1;
    return Math.max(0, (1 - u) / (1 - from));
  }

  /**
   * Which §8.6 cap one more reply now would break, counting the replies actually posted (store `outputs`, dry runs
   * included; G14: the first message of each reply, `score.part` 0 — a row without it, written before, counts as one)
   * in the rolling hour (now − 1 h, now]: 'persona', 'channel', 'server', or null. A store error counts as no hit (the
   * planning-time reservations still hold).
   * @param {PersonaId} p @param {string} channelId @param {number} now
   * @returns {'persona'|'channel'|'server'|null}
   */
  postedCapHit(p, channelId, now) {
    const caps = this.cfg.turnTaking.caps;
    const sinceTs = now - HOUR_MS + 1;
    // up to MAX_PARTS rows per reply
    const limit = (Math.max(caps.personaPerHour, caps.channelPerHour, caps.serverPerHour) + 1) * MAX_PARTS;
    /** @param {{ score?: any }} r */
    const firstPart = (r) => !Number.isInteger(r.score?.part) || r.score.part === 0;
    try {
      let channel = 0;
      let server = 0;
      for (const q of this.personas.keys()) {
        const rows = this.store.outputs.recent(q, { sinceTs, limit }).filter(firstPart);
        if (q === p && rows.length >= caps.personaPerHour) return 'persona';
        server += rows.length;
        for (const r of rows) if (r.channelId === channelId) channel++;
      }
      if (channel >= caps.channelPerHour) return 'channel';
      if (server >= caps.serverPerHour) return 'server';
      return null;
    } catch {
      return null;
    }
  }

  /**
   * §9.3 rule 4: a reply to the anchor by someone else, or the next turn of another author addressing the anchor author.
   * @param {Turn[]} delta @param {Turn} anchor @param {PersonaId} p
   */
  answeredByOther(delta, anchor, p) {
    const others = delta.filter((t) => t.author.id !== anchor.author.id && !(t.author.kind === 'persona' && t.author.personaId === p));
    if (others.some((t) => t.replyTo?.id === anchor.id)) return true;
    const next = others[0];
    if (!next) return false;
    const A = this.addressingOf(next);
    const a = anchor.author;
    if (a.kind === 'persona' && a.personaId && !anchor.teacherForced) return (A.bots[a.personaId]?.w ?? 0) >= ANSWER_ADDRESS_W;
    return Boolean(a.personId && (A.humans[a.personId]?.w ?? 0) >= ANSWER_ADDRESS_W);
  }

  /**
   * Addressing of a single turn (cached per turn object and text).
   * @param {Turn} t
   * @returns {Addressing}
   */
  addressingOf(t) {
    const hit = this.addrCache.get(t);
    if (hit && hit.text === t.text) return hit.A;
    const now = this.clock.now();
    const A = analyze(
      { channelId: t.channelId, authorId: t.author.id, turns: [t], startTs: t.ts, endTs: t.ts },
      this.transcripts.get(t.channelId), this.people, (p) => this.presence.twinState(p, t.channelId, now), null,
      { personaIds: [...this.personas.keys()] },
    );
    this.addrCache.set(t, { text: t.text, A });
    return A;
  }

  /** @param {Turn} t @param {PersonaId} p */
  addrWeight(t, p) {
    return this.addressingOf(t).bots[p]?.w ?? 0;
  }

  /**
   * §9.3 rule 3 run as soon as the twin posts: his persona's live claims in the channel stop unless the bot itself was
   * explicitly addressed.
   * @param {Turn} t
   */
  onTwinPosted(t) {
    if (t.author.kind !== 'human' || !t.author.personId) return;
    // G14: config twin.cancelOnTwinAnswer (default true); off, the twin's message keeps his bot's claims (test server)
    if (!this.cfg.turnTaking.twin.cancelOnTwinAnswer) return;
    for (const rt of [...this.runtimes.values()]) {
      const c = rt.claim;
      if (c.channelId !== t.channelId || rt.addrW >= EXPLICIT_BOT_W) continue;
      if (this.personas.get(c.personaId)?.personId === t.author.personId) this.stopClaim(rt, 'twin-answered');
    }
  }

  // ───────────────────────────── mutes, kill switches ─────────────────────────────

  /** @param {string} text */
  isKillPhrase(text) {
    const f = ` ${foldText(text).replace(/[^\p{L}\p{N}' -]+/gu, ' ').replace(/\s+/gu, ' ').trim()} `;
    return this.cfg.safety.killPhrases.some((k) => {
      const phrase = foldText(k).replace(/[^\p{L}\p{N}' -]+/gu, ' ').replace(/\s+/gu, ' ').trim();
      return phrase.length > 0 && f.includes(` ${phrase} `);
    });
  }

  /** §17.7 kill phrase: every bot muted in the channel for killMuteMin. @param {string} channelId @param {number} now */
  kill(channelId, now) {
    this.store.mutes.set(muteScope({ channelId }), now + this.cfg.safety.killMuteMin * MIN_MS);
    this.silenceChannel(channelId, 'kill');
    this.log.info('phrase stop : bots muets dans le salon', { channel: channelId, min: this.cfg.safety.killMuteMin });
  }

  /**
   * One persona muted in one channel for killMuteMin (a human deleted its message, its twin reacted 🛑/❌).
   * @param {PersonaId} p @param {string} channelId @param {number} now @param {string} reason
   */
  mutePersona(p, channelId, now, reason) {
    this.store.mutes.set(muteScope({ personaId: p, channelId }), now + this.cfg.safety.killMuteMin * MIN_MS);
    this.silenceChannel(channelId, 'muted', p);
    this.log.info('persona muette dans le salon', { persona: p, channel: channelId, reason, min: this.cfg.safety.killMuteMin });
  }

  /**
   * Stops live claims, pending reactions and late answers in a channel (of one persona, or all).
   * @param {string} channelId @param {string} reason @param {PersonaId|null} [personaId]
   */
  silenceChannel(channelId, reason, personaId = null) {
    /** @param {PersonaId} p */
    const hit = (p) => personaId === null || p === personaId;
    for (const rt of [...this.runtimes.values()]) {
      if (rt.claim.channelId === channelId && hit(rt.claim.personaId)) this.stopClaim(rt, reason);
    }
    for (const [key, r] of [...this.reactionTimers]) {
      if (r.channelId === channelId && hit(r.personaId)) {
        this.clock.clearTimeout(r.handle);
        this.reactionTimers.delete(key);
      }
    }
    for (const [key, l] of [...this.lateTimers]) {
      if (l.draft.channelId === channelId && hit(l.draft.personaId)) {
        this.clock.clearTimeout(l.handle);
        this.lateTimers.delete(key);
      }
    }
  }

  /** @param {string} channelId @param {number} now */
  channelSilenced(channelId, now) {
    return this.store.mutes.isMuted({ channelId }, now) !== null || this.store.mutes.until(distressScope(channelId), now) !== null;
  }

  // ───────────────────────────── reactions (§15) ─────────────────────────────

  /**
   * @param {string} channelId @param {Burst} burst @param {Decision} decision @param {Claim[]} created @param {number} now
   */
  planReactions(channelId, burst, decision, created, now) {
    const cfg = this.cfg.reactions;
    if (!cfg.enabled || !decision.scene || !decision.addressing || this.channelSilenced(channelId, now)) return;
    const tr = this.transcripts.get(channelId);
    const target = decision.botBurst
      ? lastSpeechTurn(burst)
      : tr.get(decision.addressing.anchorFor['*'] ?? '') ?? lastSpeechTurn(burst);
    if (!target || target.deleted) return;
    const speaking = new Set(created.map((c) => c.personaId));
    const chInfo = this.channelInfo(channelId);
    const decisions = decideReactions({
      turn: target,
      reactClass: decision.scene.reactClass,
      // the message reacted to, not the burst: a human burst's anchor can be a bot's message (× 0.5, §15)
      botMessage: isOwnBotTurn(target),
      personas: [...this.personas.values()].map((p) => ({
        id: p.id,
        stats: p.stats,
        scale: p.cfg.scales.reactions,
        engaged: this.presence.engaged(p.id, now),
        twin: this.presence.twinState(p.id, channelId, now),
        twinUserIds: this.twinUserIds(p.id),
        botUserId: this.people.botUserIdOf(p.id),
        // G9 (live: 0 reactions in 35 decisions — `online` asked the twin's online probability ≥ 0.4 at this hour, which 8
        // persons of 11 never reach): no status gate; the chance the persona is around (presence.aroundProb) weighs P
        eligible: p.cfg.enabled && chInfo !== null && this.policy.isAllowed(p.id, chInfo) && !speaking.has(p.id)
          && !this.store.mutes.isMuted({ personaId: p.id, channelId }, now)
          && !this.reactionTimers.has(`${target.id}|${p.id}`),
        around: this.presence.aroundProb(p.id, now),
        usedLastHour: this.store.counters.count(`react:${p.id}`, HOUR_MS, now),
      })),
      rng: this.rng.fork('reactions', channelId),
      cfg,
      now,
      botReactors: this.botReactors(target) + [...this.reactionTimers.values()].filter((r) => r.messageId === target.id).length,
      // G10: the person's rate is per message: the burst's speech messages are as many chances (core/reactions.js)
      messages: Math.max(1, burst.turns.filter(isSpeech).length),
    });
    for (const d of decisions) this.queueReaction(d.personaId, channelId, d.messageId, d.emoji, d.delayMs);
  }

  /** Discord ids of a persona's human twin. @param {PersonaId} p @returns {string[]} */
  twinUserIds(p) {
    const personId = this.personas.get(p)?.personId;
    return personId ? this.people.person(personId)?.userIds ?? [] : [];
  }

  /** Persona bots that reacted to a message. @param {Turn} msg */
  botReactors(msg) {
    const ids = new Set([...this.personas.keys()].map((p) => this.people.botUserIdOf(p)).filter((x) => x));
    const who = new Set();
    for (const r of msg.reactions) for (const u of r.userIds) if (ids.has(u)) who.add(u);
    return who.size;
  }

  /**
   * @param {PersonaId} p @param {string} channelId @param {string} messageId @param {string} emoji @param {number} delayMs
   */
  queueReaction(p, channelId, messageId, emoji, delayMs) {
    const key = `${messageId}|${p}`;
    if (this.reactionTimers.has(key)) return;
    const handle = this.clock.setTimeout(() => this.safely('reaction', () => this.fireReaction(key)), Math.max(0, delayMs));
    this.reactionTimers.set(key, { handle, channelId, messageId, personaId: p, emoji });
  }

  /** @param {string} key */
  async fireReaction(key) {
    const r = this.reactionTimers.get(key);
    if (!r) return;
    this.reactionTimers.delete(key);
    const now = this.clock.now();
    const msg = this.transcripts.get(r.channelId).get(r.messageId);
    const cfg = this.cfg.reactions;
    if (!msg || msg.deleted || now - msg.ts > cfg.maxAgeMin * MIN_MS) return;
    if (this.channelSilenced(r.channelId, now) || this.store.mutes.isMuted({ personaId: r.personaId, channelId: r.channelId }, now)) return;
    if (this.botReactors(msg) >= cfg.maxBotPerMessage) return;
    // §15 never on its own message; §8.7 never an emoji its twin already put there (also for a composer's [réaction])
    if (isOwnBotTurn(msg) && msg.author.personaId === r.personaId) return;
    const twinIds = this.twinUserIds(r.personaId);
    if (msg.reactions.some((x) => x.key === r.emoji && x.userIds.some((u) => twinIds.includes(u)))) return;
    const { reservation } = this.store.counters.reserve([{ name: `react:${r.personaId}`, limit: cfg.personaPerHour, windowMs: HOUR_MS }], now, 1);
    if (!reservation) return;
    if (this.dryRun) {
      this.log.info('dry-run : réaction non envoyée', { persona: r.personaId, channel: r.channelId });
      return;
    }
    try {
      await this.transport.react(r.personaId, r.channelId, r.messageId, r.emoji);
    } catch (e) {
      this.store.counters.release(reservation);
      this.log.debug('réaction non envoyée', { persona: r.personaId, error: e instanceof Error ? e.name : 'erreur' });
    }
  }

  // ───────────────────────────── initiative (§16) ─────────────────────────────

  /** Channels the initiative may consider: every registered channel and every channel with a transcript. */
  initiativeChannelIds() {
    return [...new Set([...this.channelInfos.keys(), ...this.transcripts.channelIds()])].sort();
  }

  /**
   * The §16 view of one channel.
   * @param {string} id @param {number} now @param {readonly Claim[]} live  live initiative claims
   * @returns {InitiativeChannel}
   */
  initiativeChannel(id, now, live) {
    // a channel without a transcript yet keeps none (no RAM ring, no summary pass for it): its stored turns are read
    const turns = this.transcripts.has(id)
      ? this.transcripts.get(id).turns()
      : this.store.turns.recent(id, { limit: 50, sinceTs: now - this.cfg.transcript.keepDays * initiative.DAY_MS });
    /** @type {number|null} */
    let last = null;
    for (let i = turns.length - 1; i >= 0; i--) {
      if (isSpeech(turns[i])) {
        last = turns[i].ts;
        break;
      }
    }
    // not watched since the start (no history merged, no live message): what happened while the engine was down is
    // unknown, so the channel is not older-quiet than the start
    if (!this.watched.has(id) && this.startedAt !== null) last = Math.max(last ?? -Infinity, this.startedAt);
    const cooldownMs = this.cfg.initiative.channelCooldownMin * MIN_MS;
    const lastInit = this.channels.get(id)?.lastInitiativeTs ?? null;
    const cooldown = this.store.counters.count(initiative.COUNTERS.channel(id), cooldownMs, now) > 0
      || (lastInit !== null && now - lastInit < cooldownMs);
    return {
      id,
      lastSpeechTs: last,
      silenced: this.channelSilenced(id, now),
      lastTypingTs: this.presence.lastHumanTypingTs(id),
      cooldown,
      initiativeLive: live.some((c) => c.channelId === id),
    };
  }

  /**
   * §5.6 / §16 initiative tick of the 60 s loop (also in dryRun): core/initiative.js decides, each opener is planned
   * through submit.
   * @returns {Claim[]} the claims planned
   */
  initiativeLoop() {
    const cfg = this.cfg.initiative;
    if (!cfg.enabled || this.stopped || !this.personas.size) return [];
    const now = this.clock.now();
    const DAY = initiative.DAY_MS;
    const live = [...this.runtimes.values()].filter((rt) => !rt.ended && rt.claim.kind === 'initiative').map((rt) => rt.claim);
    const channels = this.initiativeChannelIds().filter((id) => this.channelInfo(id) !== null).map((id) => this.initiativeChannel(id, now, live));
    if (!channels.length) return [];
    const decision = initiative.initiativeTick({
      now,
      timeZone: this.cfg.timeZone,
      personas: [...this.personas.values()].map((p) => ({
        id: p.id, stats: p.stats, scale: p.cfg.scales.initiative, enabled: p.cfg.enabled && p.cfg.initiative.enabled,
      })),
      channels,
      presence: { status: (p) => this.presence.status(p, now), lastHumanPostTs: () => this.presence.lastHumanPostTs() },
      counters: {
        persona: (p) => this.store.counters.count(initiative.COUNTERS.persona(p), DAY, now) + live.filter((c) => c.personaId === p).length,
        server: () => this.store.counters.count(initiative.COUNTERS.server, DAY, now) + live.length,
      },
      allowed: (p, ch) => {
        const info = this.channelInfo(ch);
        return info !== null && this.policy.initiativeAllowed(p, info);
      },
      gate: (p, ch) => this.gateFor(p, ch, now),
      rng: this.rng,
      cfg,
      budgetLevel: this.budgetLevel(),
      breakerOpen: this.breakerOpen(),
      statuses: cfg.statuses,
    });
    /** @type {Claim[]} */
    const out = [];
    for (const f of decision.fired) {
      const c = this.planInitiative(f, now);
      if (c) out.push(c);
    }
    return out;
  }

  /**
   * An opener that fired → a claim of kind `initiative` (plan `opener`, no anchor), through submit.
   * @param {InitiativeFire} f @param {number} now
   * @returns {Claim|null}
   */
  planInitiative(f, now) {
    const info = this.personas.get(f.personaId);
    if (!info) return null;
    const tr = this.transcripts.get(f.channelId);
    const minute = Math.floor(now / MIN_MS);
    const twin = this.presence.twinState(f.personaId, f.channelId, now);
    const mode = this.modeFor(f.personaId, f.channelId, now);
    const plan = this.planFor(f.personaId, { ctxType: 'opener', scene: OPENER_SCENE, twin, mode, anchor: null, quietMs: f.quietMs },
      this.rng.fork('plan-initiative', f.personaId, f.channelId, minute));
    const extras = this.openerExtras(info, f.channelId, now, mode, this.rng.fork('opener', f.personaId, f.channelId, minute));
    const typing = Math.round(timing.typingMs(info.stats, plan.estChars, null, { timing: this.cfg.timing }));
    /** @type {import('../types').ClaimCond} */
    const cond = this.presence.engaged(f.personaId, now) ? 'engaged' : 'cold';
    return this.submit({
      personaId: f.personaId, channelId: f.channelId, kind: 'initiative', anchorId: null, createdSeq: tr.version, cond,
      L: typing, sendAt: now + typing, plan, forceReply: false,
    }, {
      reason: `initiative ${f.personaId}${extras.hook ? ` ${extras.hook}` : ''}${extras.pingUserId ? ' ping' : ''}`,
      initiative: extras,
      cand: { gate: null, h: Number(f.p.toPrecision(4)), u: Number(f.u.toFixed(6)), fired: true, twin, cond, L: typing },
    });
  }

  /**
   * §16 opener material: the hint (a plan fact due today, an open question of the channel's last summary, else a seed
   * in its window or a mode seed) and the only ping allowed. Read failures leave the hint out.
   * @param {PersonaInfo} info @param {string} channelId @param {number} now @param {Mode} mode @param {Rng} rng
   * @returns {InitiativeExtras}
   */
  openerExtras(info, channelId, now, mode, rng) {
    const tz = this.cfg.timeZone;
    const twin = info.personId;
    /** @type {import('./initiative').HookFact[]} */
    let facts = [];
    /** @type {import('./initiative').HookSummary|null} */
    let summary = null;
    /** @type {string[]} */
    let modeSeeds = [];
    try {
      facts = this.usableFacts(this.store.facts.active({ now, origin: 'chat', limit: 500 }));
    } catch (e) {
      this.log.debug('faits indisponibles pour une initiative', { error: e instanceof Error ? e.name : 'erreur' });
    }
    try {
      summary = this.store.summaries.list(channelId, 20).find((r) => !r.stale) ?? null;
    } catch (e) {
      this.log.debug('résumé indisponible pour une initiative', { error: e instanceof Error ? e.name : 'erreur' });
    }
    try {
      const s = mode.initiativeSeeds?.(info.runtime, { channelId, now, personaId: info.id });
      if (Array.isArray(s)) modeSeeds = s;
    } catch {
      modeSeeds = [];
    }
    const seeds = initiative.activeSeeds(info.cfg.initiative.seeds, modeSeeds, now, tz);
    // G15 (live test 2026-10-20: openers brought the last session's gags back): the hint's facts and open questions under
    // the memory's reuse rules (persona/memory.js forHook: cooldown, the persona's own recent outputs, no comment on bots)
    const m = this.memory;
    if (m && typeof m.forHook === 'function') {
      try {
        ({ facts, summary } = m.forHook(info.id, { facts, summary }, now));
      } catch (e) {
        this.log.debug('mémoire indisponible pour une initiative', { error: e instanceof Error ? e.name : 'erreur' });
      }
    }
    const hook = initiative.pickHook({
      facts, summary, seeds, twinPersonId: twin, isPerson: (p) => this.people.person(p) !== null, now, timeZone: tz, rng,
    });
    if (hook && m && typeof m.noteHook === 'function') {
      try {
        m.noteHook(info.id, hook, now);
      } catch {
        // a mark not written: the hint may come back sooner
      }
    }
    const candidates = [...this.people.persons.values()].filter((p) => p.userIds.length > 0).map((p) => ({
      personId: p.personId, userId: p.userIds[0], name: this.people.displayName(p.personId), lastPostTs: this.presence.lastAnywhere(`h:${p.personId}`),
    }));
    const pingRate = info.stats?.initiative?.pingRate ?? 0;
    const ping = initiative.pickPing({ pingRate, candidates, twinPersonId: twin, affinity: info.stats?.affinity, now, rng });
    // G15: the hint's names as the persona reads them (another bot by its plain first name, People.viewText)
    const cue = this.people.viewText(initiative.openerCue({ hook, subjectName: hook?.kind === 'plan' ? this.people.displayName(hook.subject) : null, ping }), info.id);
    return { cue, pingUserId: ping?.userId ?? null, pingRate, hook: hook?.kind ?? null };
  }

  /**
   * The facts an opener's hint may read, through the same read-time gate as the prompt's MÉMOIRE section: the injected
   * Memory's (persona/memory.js: the privacy gate with its denylist, nothing derived from a summary gone stale, A7.9),
   * else the privacy gate alone. The hint must not be a weaker path to the prompt than the memory block.
   * @param {readonly import('../store/repos').Fact[]} facts
   * @returns {import('../store/repos').Fact[]}
   */
  usableFacts(facts) {
    const m = this.memory;
    if (m && typeof m._usable === 'function' && typeof m._staleCache === 'function') {
      const staleOf = m._staleCache();
      return facts.filter((f) => m._usable(f, staleOf));
    }
    return facts.filter((f) => factAllowed({ category: f.category, text: f.text }));
  }

  /**
   * A sent opener (its first part) counts in the rolling 24 h windows (persona, server) and starts the channel's
   * cooldown (store counters: they survive a restart). It also starts a new episode for the chain caps (§16 "replies to
   * openers follow normal turn-taking, so the chain caps apply"): the channel was quiet for ≥ 45 min, so the bot
   * chain counters restart from the opener itself (k = 0 until its own tick counts it; one bot message, counted here
   * when the gateway echoed it before the send returned, else by the echo). Without it, a channel that once reached
   * maxBotMsgsWithoutHuman without a human would never hear an opener (S0 rule 0b) nor any reply to one.
   * @param {Claim} c @param {{ id: string, ts: number }} sent
   */
  noteInitiativeSent(c, sent) {
    const ts = sent.ts;
    const ch = this.ch(c.channelId);
    ch.lastInitiativeTs = ts;
    ch.k = 0;
    ch.botMsgs = this.transcripts.get(c.channelId).get(sent.id) ? 1 : 0;
    try {
      this.store.counters.add(initiative.COUNTERS.persona(c.personaId), 1, ts);
      this.store.counters.add(initiative.COUNTERS.server, 1, ts);
      this.store.counters.add(initiative.COUNTERS.channel(c.channelId), 1, ts);
    } catch (e) {
      this.log.warn('compteurs d’initiative non mis à jour', { claim: c.id, error: e instanceof Error ? e.name : 'erreur' });
    }
  }

  // ───────────────────────────── late answers (§8.5) ─────────────────────────────

  /** @param {LateDraft} d @param {number} now */
  scheduleLate(d, now) {
    const key = `${d.personaId}|${d.channelId}`;
    if (this.lateTimers.has(key)) return;
    const handle = this.clock.setTimeout(() => this.safely('late', () => this.fireLate(key)), Math.max(0, d.dueAt - now));
    this.lateTimers.set(key, { handle, draft: d, createdAt: now });
  }

  /** @param {string} key */
  fireLate(key) {
    const l = this.lateTimers.get(key);
    if (!l) return;
    this.lateTimers.delete(key);
    const d = l.draft;
    const now = this.clock.now();
    const info = this.personas.get(d.personaId);
    const tr = this.transcripts.get(d.channelId);
    const anchor = d.anchorId ? tr.get(d.anchorId) : undefined;
    if (!info || !anchor || anchor.deleted || this.channelSilenced(d.channelId, now)) return;
    if (this.gateFor(d.personaId, d.channelId, now) || this.breakerOpen() || this.budgetLevel() >= 3) return;
    const spoke = this.presence.lastIn(`p:${d.personaId}`, d.channelId);
    // G14: the twin answering cancels the late answer only under twin.cancelOnTwinAnswer (default true)
    const twinSpoke = info.personId && this.cfg.turnTaking.twin.cancelOnTwinAnswer ? this.presence.lastIn(`h:${info.personId}`, d.channelId) : null;
    if ((spoke !== null && spoke > l.createdAt) || (twinSpoke !== null && twinSpoke > l.createdAt)) return;
    if (tr.version - d.createdSeq > LATE_MAX_TURNS) return;
    const mode = this.modeFor(d.personaId, d.channelId, now);
    const twin = this.presence.twinState(d.personaId, d.channelId, now);
    const scene = buildScene({ channelId: d.channelId, authorId: anchor.author.id, turns: [anchor], startTs: anchor.ts, endTs: anchor.ts }, tr);
    const lateMs = now - anchor.ts;
    const plan = this.planFor(d.personaId, { ctxType: 'late', scene, twin, mode, anchor, lateMs }, this.rng.fork('plan-late', d.personaId, anchor.id));
    const sendAt = now + Math.round(timing.typingMs(info.stats, plan.estChars, null, { timing: this.cfg.timing }));
    this.submit({
      personaId: d.personaId, channelId: d.channelId, kind: 'late', anchorId: anchor.id, createdSeq: tr.version, cond: 'addressed',
      L: sendAt - anchor.ts, sendAt, plan, forceReply: true,
    }, { addrW: d.addrW, reason: `late ${d.personaId}` });
  }
}

module.exports = { Director, jaccard3, distressScope, STOP_EMOJIS, MAX_PERSONA_CALLS, humanCut };
