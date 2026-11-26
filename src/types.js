'use strict';
/*
 * Shared JSDoc typedefs (SPEC §3, §18, §20). Use them as `import('../types').Turn` in a typedef or type tag.
 * The §20 data typedefs mirror the zod schemas in src/data/schemas.js; test/foundation/schema-types.test.js
 * makes tsc check that both stay identical. Config types are inferred from their schemas.
 * Owned by WP0: other packages request changes through their report.
 */

// ───────────────────────────── §3 identifiers and enums ─────────────────────────────

/** @typedef {string} PersonId   human, e.g. "camille" */
/** @typedef {string} PersonaId  bot config id, e.g. "exemple" */
/** @typedef {'XS'|'S'|'M'|'L'|'XL'} Bucket  words: 1–3, 4–8, 9–20, 21–45, >45 */
/** @typedef {'question_to_me'|'addressed'|'group_q'|'media'|'banter'|'statement'|'opener'|'late'} CtxType */
/** @typedef {'HERE'|'ELSEWHERE'|'AWAY'} TwinState */
/** @typedef {'laugh'|'media'|'question'|'announce'|'sad'|'other'} ReactClass */
/** @typedef {'human'|'persona'|'extbot'|'system'} AuthorKind */
/** @typedef {'image'|'video'|'audio'|'file'|'gif'|'link'|'sticker'|'poll'} MediaKind */
/** @typedef {'online'|'idle'|'invisible'} PresenceStatus */
/** @typedef {import('./core/channelKinds').ChannelKind} ChannelKind  retrieval feature (A8.6), core/channelKinds.js */

// ───────────────────────────── §3 turns ─────────────────────────────

/**
 * @typedef {object} TurnAuthor
 * @property {string} id
 * @property {AuthorKind} kind
 * @property {PersonId|null} personId
 * @property {PersonaId|null} personaId
 */

/**
 * @typedef {object} TurnReplyRef
 * @property {string} id
 * @property {string|null} authorId
 * @property {string} excerpt  ≤ 80 chars
 */

/**
 * @typedef {object} TurnMentions
 * @property {string[]} userIds
 * @property {string[]} roleIds
 * @property {boolean} everyone
 */

/**
 * @typedef {object} TurnMedia
 * @property {MediaKind} kind
 * @property {string} label  the exact placeholder written into `text` (core/normalize.js), e.g. "[gif : crying cat]"
 */

/**
 * @typedef {object} TurnReaction
 * @property {string} key  unicode or ":name:"
 * @property {number} count
 * @property {string[]} userIds
 */

/**
 * @typedef {object} Turn
 * @property {string} id
 * @property {string} channelId
 * @property {string|null} parentId
 * @property {string} guildId
 * @property {number} seq  per-channel monotonic, assigned by the transcript
 * @property {number} ts  UTC ms
 * @property {number|null} editedTs  UTC ms
 * @property {boolean} deleted
 * @property {TurnAuthor} author
 * @property {boolean} [teacherForced]  sim shadow: real human P replayed as persona P (counts as HUMAN for chain/caps)
 * @property {string} textRaw  raw content (never logged)
 * @property {string} text  normalized, prompt-facing (§6.2)
 * @property {TurnReplyRef|null} replyTo
 * @property {TurnMentions} mentions
 * @property {TurnMedia[]} media
 * @property {TurnReaction[]} reactions
 * @property {boolean} isCommand
 * @property {string|null} nonce
 */

/**
 * @typedef {object} Burst
 * @property {string} channelId
 * @property {string} authorId
 * @property {Turn[]} turns
 * @property {number} startTs
 * @property {number} endTs
 */

// ───────────────────────────── §3 addressing, scene, plan ─────────────────────────────

/** @typedef {'mention'|'reply'|'botAlias'|'name'|'followUp'|'continuity'} BotAddressWhy */
/** @typedef {'mention'|'reply'|'name'|'followUp'|'continuity'} HumanAddressWhy */

/**
 * @typedef {object} Addressing
 * @property {Record<PersonaId, { w: number, why: BotAddressWhy }>} bots
 * @property {Record<PersonId, { w: number, why: HumanAddressWhy }>} humans
 * @property {boolean} group
 * @property {boolean} question
 * @property {boolean} explicitOtherTarget
 * @property {Record<PersonaId, string>} anchorFor  per-persona anchor message id (§7.2)
 */

/**
 * @typedef {object} Scene
 * @property {boolean} question
 * @property {boolean} group
 * @property {boolean} laughOnly
 * @property {boolean} mediaOnly
 * @property {boolean} linkOnly
 * @property {boolean} realWorld
 * @property {boolean} distressCue
 * @property {ReactClass} reactClass
 * @property {(personaId: PersonaId) => CtxType} ctxTypeFor
 * @property {number} words
 * @property {'gif'|'emote'|null} [ask]  G14: a human message of the burst asks for a GIF / an emote (core/scene.js askOf)
 */

/**
 * @typedef {object} Plan
 * @property {CtxType} ctxType
 * @property {Bucket} bucket
 * @property {1|2|3|4} parts
 * @property {boolean} laugh
 * @property {boolean} gifOk
 * @property {string} reasonText
 * @property {TwinState} twin
 * @property {boolean} noCommit
 * @property {number} [lateMs]
 * @property {number} estChars
 * @property {boolean} [emoteOnly]  A11.1: an emote alone, drawn at the person's real rate (absent: no measured rate)
 * @property {boolean} [emoji]  G7: an emoji in a reply with words, drawn at the person's real rate; the post pipeline
 *   adds one / drops them to match (post/forms.js; absent: no measured rate, the reply keeps what it has)
 * @property {boolean} [question]  G9: a question (a « ? »), drawn at the person's share of text replies with one in this
 *   ctxType; the cue asks for one when drawn (persona/promptBuilder.js), nothing is enforced (absent: no measured rate)
 * @property {'gif'|'emote'} [ask]  G14: the claim answers a request for a GIF / an emote meant for this bot (the
 *   Director, from Scene.ask): the planner drew that form, and a reply that promises a GIF sends one (persona/composer.js)
 * @property {string} [answerQ]  G15: the id of a human's question that is still waiting for an answer (asked again, or
 *   left unanswered past its window — core/questions.js): the cue asks for a real answer to it (persona/promptBuilder.js)
 */

// ───────────────────────────── §3 claims and composition ─────────────────────────────

/** @typedef {'reply'|'late'|'initiative'} ClaimKind */
/** @typedef {'addressed'|'engaged'|'cold'} ClaimCond */
/** @typedef {'planned'|'composing'|'typing'|'sending'|'sent'|'cancelled'|'failed'} ClaimState */

/**
 * @typedef {object} Part
 * @property {string} text
 * @property {string[]} mentionIds
 * @property {string|null} replyTo
 * @property {number} typingMs
 * @property {number} gapMs
 */

/**
 * @typedef {object} Claim
 * @property {string} id
 * @property {PersonaId} personaId
 * @property {string} channelId
 * @property {ClaimKind} kind
 * @property {string|null} anchorId
 * @property {number} createdSeq
 * @property {number|null} composeSeq
 * @property {number} createdAt
 * @property {ClaimCond} cond
 * @property {number} L  sampled latency, ms
 * @property {number} sendAt
 * @property {number} genStartAt
 * @property {Plan} plan
 * @property {ClaimState} state
 * @property {0|1} regen
 * @property {boolean} forceReply
 * @property {string|null} reason
 * @property {Part[]} parts
 * @property {string[]} sentIds
 * @property {string} traceId
 * @property {string[]} [rejects]  G9: a silent composition's reject reasons per persona call ("echo+tic-quota"; reasons
 *   only, never text)
 */

/**
 * @typedef {{ kind: 'speak', parts: Part[], candidateScore: number }
 *   | { kind: 'react', emoji: string }
 *   | { kind: 'silence', reason: string }} ComposeResult
 */

// ───────────────────────────── §3 events and transport ─────────────────────────────

/**
 * @typedef {{ type: 'message', turn: Turn, bootstrap?: boolean }
 *   | { type: 'edit', turn: Turn, contentChanged: boolean }
 *   | { type: 'delete', channelId: string, id: string }
 *   | { type: 'reaction', channelId: string, messageId: string, key: string, userId: string, add: boolean }
 *   | { type: 'typing', channelId: string, userId: string, ts: number }
 *   | { type: 'ready', botUserIds: Record<PersonaId, string> }} CoreEvent
 */

/**
 * @typedef {object} SendRequest
 * @property {string} content
 * @property {string} [replyTo]
 * @property {string[]} mentionUserIds
 * @property {boolean} replyPing
 * @property {string} nonce
 */

/**
 * @typedef {object} Transport
 * @property {(personaId: PersonaId, channelId: string) => Promise<void>} sendTyping
 * @property {(personaId: PersonaId, channelId: string, m: SendRequest) => Promise<{ id: string, ts: number }>} send
 * @property {(personaId: PersonaId, channelId: string, messageId: string, emojiKey: string) => Promise<void>} react
 * @property {(personaId: PersonaId, status: PresenceStatus) => Promise<void>} setStatus
 * @property {(channelId: string, id: string) => Promise<Turn|null>} fetchMessage
 * @property {(channelId: string, o: { limit: number, after?: string }) => Promise<Turn[]>} fetchHistory
 * @property {() => Map<string, { id: string, animated: boolean }>} guildEmojis
 * @property {(personaId: PersonaId, channelId: string) => Promise<void>} [startTyping]  transport-owned typing loop (timing.typingRefreshMs) until send / stopTyping
 * @property {(personaId: PersonaId, channelId: string) => void} [stopTyping]  ends that loop at once (a cancel, §9.3)
 * @property {(channelId: string) => import('./core/channelPolicy').ChannelInfo|null} [channelInfo]  names from the Discord cache
 */

// ───────────────────────────── infrastructure (§1, §4) ─────────────────────────────

/** @typedef {object} TimerHandle  opaque, returned by Clock.setTimeout / setInterval */

/**
 * Every timer goes through a Clock (RealClock in prod, VirtualClock in sim/tests).
 * @typedef {object} Clock
 * @property {() => number} now  UTC ms
 * @property {(fn: () => void, ms: number) => TimerHandle} setTimeout
 * @property {(h: TimerHandle|null|undefined) => void} clearTimeout
 * @property {(fn: () => void, ms: number) => TimerHandle} setInterval
 * @property {(h: TimerHandle|null|undefined) => void} clearInterval
 * @property {(ms: number) => Promise<void>} sleep
 */

/** @typedef {string|number} RngKey */

/**
 * Seeded RNG; every random draw goes through `rng.fork(...keys)` so results do not depend on call order.
 * @typedef {object} Rng
 * @property {string} seed  the key path this generator was derived from
 * @property {() => number} u  uniform in [0, 1)
 * @property {(...keys: RngKey[]) => Rng} fork  independent child, a pure function of (seed, keys)
 * @property {() => number} normal  standard normal
 * @property {<T>(arr: readonly T[]) => T} pick
 */

/** @typedef {'error'|'warn'|'info'|'debug'} LogLevel */
/** @typedef {Record<string, unknown>} LogFields  ids, labels, numbers, reasons; never message text at info */

/**
 * @typedef {object} Logger
 * @property {LogLevel} level
 * @property {(level: LogLevel) => boolean} enabled
 * @property {(msg: string, fields?: LogFields) => void} error
 * @property {(msg: string, fields?: LogFields) => void} warn
 * @property {(msg: string, fields?: LogFields) => void} info
 * @property {(msg: string, fields?: LogFields) => void} debug
 * @property {(bindings: LogFields) => Logger} child
 */

/**
 * Live/offline activity view used by features.compute (§4, §8.1).
 * @typedef {object} ActivityView
 * @property {(id: string) => number|null} lastPostAnywhere
 * @property {(id: string, channelId: string) => number|null} lastPostInChannel
 * @property {(id: string, channelId: string, sinceTs: number) => number} countInChannel
 */

// ───────────────────────────── §18 mode hook ─────────────────────────────

/** @typedef {Record<string, any>} ModeContext  refined by the modes package */

/**
 * @typedef {object} Mode
 * @property {string} id  'realistic' (identity), later 'entraide', 'bagarre'
 * @property {(ctx: ModeContext) => string|null} [promptSection]  inserted before RÈGLES, ≤ 200 tokens
 * @property {(ctx: ModeContext) => string|null} [cueSuffix]
 * @property {(personaId: PersonaId, h: number, x: Float64Array, ctx: ModeContext) => number} [adjustHazard]  clamped [0.25, 4]
 * @property {{ boostTags?: Record<string, number>, filter?: (unit: any) => boolean }} [retrieval]
 * @property {(plan: Plan, ctx: ModeContext) => Plan} [plannerAdjust]
 * @property {(p: { temperature: number, maxTokens: number }) => { temperature: number, maxTokens: number }} [generationParams]
 * @property {number} [timingMult]  clamped [0.5, 2]
 * @property {(lines: string[], ctx: ModeContext) => string[]} [postprocess]  runs after idiolect; safety re-runs after it
 * @property {(persona: any, ctx: ModeContext) => string[]} [initiativeSeeds]
 */

// ───────────────────────────── cross-package shapes (provisional) ─────────────────────────────

/**
 * Parsed bible (§20, parseBible). Provisional: owned by the persona package.
 * @typedef {object} Bible
 * @property {BibleFrontmatter} front
 * @property {string} noyau
 * @property {string} voix
 * @property {string} humour
 * @property {string} neFaitJamais
 * @property {{ subject: string, keywords: string[], position: string, era: string|null }[]} opinions
 * @property {{ subject: string, keywords: string[] }[]} interets
 * @property {Record<PersonId, string>} relations
 * @property {{ title: string, keywords: string[], persons: PersonId[], text: string }[]} lore
 * @property {string} meta  section "## Méta"
 * @property {string[]} aEviter  never injected; feeds the denylist
 */

/**
 * Memory injected in the prompt (§12). Provisional: owned by the memory package.
 * @typedef {object} MemoryBlock
 * @property {string|null} summary
 * @property {{ subject: PersonId, category: string, text: string }[]} facts  ≤ 5, never about the twin
 * @property {string[]} selfClaims  ≤ 3
 */

/**
 * Retrieved few-shot example (§10.3, §11). Provisional: owned by the retrieval package.
 * @typedef {object} Shot
 * @property {number} unitId
 * @property {boolean} isAnchor
 * @property {string} channelId
 * @property {number} ts
 * @property {string} ctxRender  renderShotContext, viewer = P
 * @property {string[]} target  real reply lines
 * @property {Bucket} bucket
 * @property {number} parts
 * @property {CtxType} ctxType
 * @property {number} score
 */

// ───────────────────────────── §20 data files ─────────────────────────────

/** @typedef {number[]} Quantiles  21 points q0, q5, …, q100 */

/**
 * @typedef {object} PersonAlias
 * @property {string} a
 * @property {'word'|'case'|'vocativeOnly'} m
 */

/**
 * @typedef {object} Person
 * @property {PersonId} personId
 * @property {string} firstName
 * @property {'il'|'elle'} pronoun
 * @property {string[]} userIds
 * @property {{ userId: string, from?: string, to?: string }[]} [idRanges]  e.g. a shared "Deleted User" id, by date range
 * @property {PersonAlias[]} aliases
 * @property {PersonaId|null} personaId
 * @property {string} [displayFallback]
 */

/**
 * data/identity/people.json (called `People` in §20; the People class lives in core/people.js).
 * @typedef {object} PeopleFile
 * @property {1} version
 * @property {Person[]} persons
 * @property {string[]} thirdPartyBotIds
 * @property {string[]} legacyPersonaBotIds
 */

/** @typedef {{ key: string, p: number }} EmojiP */

/**
 * data/stats/<personId>.json. how = dow*24+hour, dow 0 = Monday, Europe/Paris.
 * @typedef {object} PersonStats
 * @property {1} version
 * @property {PersonId} personId
 * @property {string} inputHash
 * @property {{ from: string, to: string, halfLifeDays: number|null }} window
 * @property {{ messages: number, turns: number, recent540d: number }} counts
 * @property {{ how: number[], onlineProb: number[] }} activity  168 values each, how mean 1
 * @property {{ intraGapMs: Quantiles, sizeDist: number[] }} bursts  sizeDist = P(1), P(2), P(3), P(4+)
 * @property {{ addressed: Quantiles, engaged: Quantiles, cold: Quantiles, late: { rate: number, delayMs: Quantiles } }} latency
 * @property {{ cps: number, overheadMs: number }} typing
 * @property {number} answerWhenAddressedEngaged
 * @property {number} overlapRate
 * @property {{ adjacent: number, nonAdjacent: number }} replyRate
 * @property {number} mentionRate
 * @property {{ words: Quantiles, chars: Quantiles, p99Tokens: number, medianCharsByBucket: Record<Bucket, number>, byCtx: Record<CtxType, number[]> }} length  byCtx: P(XS..XL)
 * @property {Record<Bucket, number[]>} partsByBucket  P(1..4)
 * @property {{ lowerStart: number, allCapsMsg: number }} casing
 * @property {{ endPeriod: number, endQuestionGivenQ: number, spaceBeforeQ: number, multiExcl: number, ellipsis: number, curlyApostrophe: number }} punct
 * @property {number} accentOmission
 * @property {number} negationNeKeep
 * @property {Record<string, Record<string, number>>} variants  canonical → { variant: p }
 * @property {{ rate: number, forms: Record<string, number>, allCapsShare: number }} laughs
 * @property {{ rate: number, p95PerMsg: number, repertoire: EmojiP[] }} emoji
 * @property {{ swear: number, english: number, link: number, gif: number, image: number, selfCorrection: number, edit: number }} rates
 * @property {{ perSeen: number, perIdle?: number, idleAround?: number, byClass: Record<ReactClass, { lift: number, emojis: EmojiP[] }>, pileOnLift: number, pileSame: number }} reactions
 *   G9 review: `perIdle` the rate on the messages the person did not see while engaged, `idleAround` that rate per unit of
 *   their online probability at the hour (step 05; core/reactions.js)
 * @property {Record<PersonId, number>} affinity  reply/exposure, shrunk n/(n+50), mean 1
 * @property {{ p90Per10Min: number }} [fatigue]  P's p90 of own turns per 10 min in a channel (§8.1 fatigue; absent = 3)
 * @property {number} [scoreThreshold]  threshold_P of §14 (A8.5, WP15: p10 of S on real dev replies); absent = none
 * @property {{ openerRatePerHour: number[], quietGapMinMedian: number, pingRate: number }} initiative  168 values
 * @property {Record<string, string[]>} aliasesUsedFor
 * @property {{ words: Record<string, number>, bigrams: Record<string, number> }} [openers]  G10 (step 05): the person's
 *   opener shares on TRAIN, first words and first two words (post/tics.js openerKeys / openerQuota)
 * @property {{ period: number, comma: number, upper: number }} [joins]  G10 (step 05): among the messages of ≥ 6 words, a
 *   sentence mark inside, a comma inside, a capital after the mark (post/forms.js joinSepOf)
 */

/**
 * data/stats/_global.json
 * @typedef {object} GlobalStats
 * @property {1} version
 * @property {Record<string, { q80IntraGapMs: number, pBurst2: number }>} settleByUserId
 * @property {Record<string, number>} convGapMinByChannel
 * @property {Partial<PersonStats>} serverMeans
 * @property {Record<string, string>} inlineEmojiMap
 */

/**
 * data/stats/<personId>.lexicon.json
 * @typedef {object} Lexicon
 * @property {PersonId} personId
 * @property {{ t: string, z: number }[]} terms  top 300, Fightin' Words vs server
 * @property {LexiconTic[]} tics  mined (z > 4, ≥ 20 occurrences, no `mode`), then the formulas of pipeline step 15
 * @property {{ year: number, clock: number }} [dates]  step 15: share of the person's train messages naming a year /
 *   a clock time (post/dates.js), the real rates of the `invented-date` cap
 * @property {{ start: number, seq: Record<string, number> }} [casing]  G8 B, step 15: session casing — P(lowercase start)
 *   of a session's first message and after "k/m" (k lowercase among the session's last m ≤ 3), post/forms.js
 * @property {Record<string, Record<string, number>>} [variants]  G9 B, step 06: raw variant shares per canonical form (no
 *   shrinkage; persona/persona.js ownVariants)
 * @property {Record<string, number>} [variantN]  G9 B, step 06: the person's uses of each variant family
 */

/**
 * One tic of a lexicon. Without `mode`: a mined tic (post/repetition.js: 1.5 × its rate over the last 40 outputs,
 * at least one, removed when pure). With `mode` (G7, pipeline step 15 from data/lexicon/formulas.json): a formula the
 * bots over-played, allowed floor(1.5 × rate × N) over the whole known history (≤ 500 outputs), never advertised by
 * the style card; over quota `reject` rejects the candidate, `remove` removes it when pure (else rejects).
 * @typedef {object} LexiconTic
 * @property {string} id
 * @property {string} regex  compiled with flags "gi" (accents and apostrophes spelled out in the source)
 * @property {number} ratePerMsg  real rate per message (train split)
 * @property {'remove'|'reject'} [mode]
 * @property {'formula'|'opener'|'laugh'|'word'} [kind]
 * @property {string} [label]  short French label the composer may name in the prompt ("cette fois, évite : …")
 * @property {string} [insert]  G8 B: the form post/tics.js adds when the persona uses the tic below its real rate
 *   ("{NAME}": the first name of the person answered)
 * @property {string} [when]  G8 B: a regex (folded text, flag i) the line must match for `insert`
 */

/**
 * data/stats/<personId>.charlm.json.gz and _server.charlm.json.gz
 * @typedef {object} CharLm
 * @property {4} order
 * @property {string} vocab
 * @property {Record<string, Record<string, number>>} ctx
 * @property {Record<string, number>} total
 * @property {Record<string, number>} wb
 * @property {number} mu
 * @property {number} sd
 */

/**
 * data/models/turntaking.json
 * @typedef {object} TurnTakingModel
 * @property {1} version
 * @property {number} horizonSec
 * @property {string[]} features
 * @property {{ mean: number[], sd: number[] }} norm
 * @property {number[]} w
 * @property {Record<PersonId, { b: number, delta: { addr: number, aff: number, engaged: number } }>} persons
 * @property {{ b: number }} defaultPerson
 * @property {Record<string, { auc: number, brier: number, ece: number, nPos: number }>} metrics
 * @property {{ from: string, to: string, rows: number, inputHash: string }} trainedOn
 * @property {{ halfLifeDays: number|null, refDate: string, chosenOn: { from: string, to: string } }} [recency]  A9.3
 * @property {{ from: string, to: string, lambda: number, persons: Record<PersonId, { a: number, s: number, n: number, nPos: number }> }} [recalibration]
 *   A9.3: logit h = a + s · logit h_model, applied by the live scorer
 */

/**
 * data/gifs/<personaId>.json
 * @typedef {object} GifBank
 * @property {1} version
 * @property {PersonaId} personaId
 * @property {{ url: string, slug: string, tokens: string[], uses: number, alive: boolean, checkedAt: string }[]} gifs
 */

/**
 * data/safety/denylist.json — folded terms or "/regex/"
 * @typedef {object} Denylist
 * @property {1} version
 * @property {string[]} global
 * @property {Record<PersonId, string[]>} byPerson
 */

/**
 * data/eval/split.json
 * @typedef {object} Split
 * @property {1} version
 * @property {string} trainEnd
 * @property {string} testStart
 * @property {string} testEnd
 * @property {'hash(convId)%20==0'} devRule
 * @property {string[]} lowDataPersons
 * @property {'hash(convId)%10==0'} lowDataRule
 * @property {Record<string, { train: number, dev: number, test: number }>} counts
 */

/**
 * data/eval/cases/<personaId>.jsonl (one per line)
 * @typedef {object} EvalCase
 * @property {string} caseId
 * @property {PersonaId} personaId
 * @property {string} channelId
 * @property {number} convId
 * @property {string[]} contextMsgIds  ≤ 60
 * @property {string[]} realReply
 * @property {number} realLatencyMs
 * @property {CtxType} ctxType
 * @property {boolean} wasAddressed
 * @property {Bucket} bucket
 * @property {'dev'|'test'} split
 */

/**
 * data/bibles/<personaId>.md front matter
 * @typedef {object} BibleFrontmatter
 * @property {PersonaId} personaId
 * @property {PersonId} personId
 * @property {string} firstName
 * @property {'il'|'elle'} pronoun
 * @property {string} writtenFrom
 */

// ───────────────────────────── §19 configuration (inferred from the schemas) ─────────────────────────────

/** @typedef {import('zod').output<typeof import('./data/schemas').GlobalConfigSchema>} GlobalConfig */
/** @typedef {import('zod').output<typeof import('./data/schemas').PersonaConfigSchema>} PersonaConfig */
/** @typedef {GlobalConfig['llm']['routes']['cheap']} LlmRoute */
/** @typedef {GlobalConfig['llm']['providers'][string]} LlmProviderConfig */

// ───────────────────────────── package interfaces (re-exported for one import place) ─────────────────────────────

/** @typedef {import('./llm/client').LlmClient} LlmClient */
/** @typedef {import('./llm/types').ChatOptions} LlmChatOptions */
/** @typedef {import('./llm/types').ChatResult} LlmChatResult */
/** @typedef {import('./llm/types').UsageRecord} LlmUsageRecord */
/** @typedef {import('./store/repos').Store} Store */
/** @typedef {import('./store/repos').Reservation} CapReservation */
/** @typedef {import('./obs/trace').DecisionTrace} DecisionTrace */
/** @typedef {import('./obs/trace').CandTrace} CandTrace */
/** @typedef {import('./core/director').Director} Director */
/** @typedef {import('./core/director').ComposeContext} ComposeContext  what the Director hands to compose */
/** @typedef {import('./core/director').ComposeFn} ComposeFn */
/** @typedef {import('./core/director').SamplePlanFn} SamplePlanFn */
/** @typedef {import('./persona/persona').PersonaRuntime} PersonaRuntime */
/** @typedef {import('./persona/persona').DataLoader} DataLoader  injected file access (A7.2), built by src/main.js */
/** @typedef {import('./persona/memory').Memory} Memory */
/** @typedef {import('./discord/gateway').Gateway} Gateway */

/**
 * Secrets resolved from the environment (or a tolerated inline persona token). JSON.stringify and
 * util.inspect print "[redacted]".
 * @typedef {object} Secrets
 * @property {(providerName: string) => string|null} llmKey
 * @property {(personaId: PersonaId) => string|null} discordToken
 */

/**
 * @typedef {object} LoadedConfig
 * @property {GlobalConfig} global
 * @property {PersonaConfig[]} personas  inline tokens removed (see secrets)
 * @property {Secrets} secrets
 * @property {{ global: string, personas: string[], migrated: string[] }} sources  file names relative to the data dir
 */

module.exports = {};
