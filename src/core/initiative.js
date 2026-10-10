'use strict';
/**
 * Spontaneous initiative (SPEC §16; AMENDMENTS A8.9, A10.4e).
 *
 * Every 60 s (the Director's background loop, §5.6), for each persona whose bot shows `online` and each channel c where
 * `initiativeAllowed`:
 *
 *   P = stats.initiative.openerRatePerHour[how] / 60 × initiative.scale × scales.initiative
 *       × [c quiet ≥ max(quietMin, stats.initiative.quietGapMinMedian)]
 *       × [some human posted on the server ≤ requireHumanActiveMin]   × [no initiative in c ≤ channelCooldownMin]
 *       × [persona < personaPerDay]   × [server < serverPerDay]   × [no human typing in c ≤ 2 min]
 *
 * plus the persona gates of a tick (disabled, not allowed, muted, busy, hourly caps: the Director's gateFor), never in
 * a muted or distressed channel (§17.2, §17.7), nothing while the reply breaker is open or the budget ladder is at
 * "addressed only" (§13.2), × 0.5 at its first level (like chattiness). "Per day" is a rolling 24 h window (store
 * counters, so it survives a restart); a live initiative claim counts as one. One draw per (persona, channel, minute)
 * from `rng.fork('initiative', persona, channel, minute)`: a run is reproducible. At most one opener per persona and
 * per channel in a tick; the personas are taken in a fresh random order each minute, so none has priority.
 *
 * `initiativeTick` only decides (pure). The Director turns a fired opener into a claim of kind `initiative` through
 * Director.submit (the tick's gates and caps hold there too), with the opener material built here:
 * - the shots come from the persona's opener units (persona/composer.js, retrieval kind `opener`) and the prompt
 *   always gets the channel's last summary (A8.9 `includeSummary`), whose open questions are part of it;
 * - memory hooks are preferred as the cue's one-line hint (§16): a plan fact whose deadline is today, else an open
 *   question of the channel's last summary (≤ 24 h old); never about the persona's own twin (§8.7);
 * - otherwise a persona `initiative.seeds` entry whose `between` window holds now (or a mode's initiativeSeeds) is the
 *   optional hint;
 * - a ping only if the persona's opener `pingRate` ≥ 5 % (drawn at that rate), and only to a human who posted on the
 *   server in the last 24 h (not the twin), picked by the persona's affinity; the composer then lets that person, and
 *   nobody else, be mentioned (A10.4e: never a spontaneous mass ping).
 * Replies to an opener follow normal turn-taking, so the chain caps apply (§16): a sent opener starts a new episode for
 * them (the Director resets the channel's chain counters, see Director#noteInitiativeSent).
 * `statuses` (input, config `initiative.statuses`) is the set of bot statuses allowed to open, ['online'] as §16 says
 * by default (WP17 report: that gate leaves most personas without any opener, against A10.5; the config may widen it).
 * `scale` (per persona) is its `scales.initiative`, the global `personaScales` entry included (A11.7).
 *
 * Pure (SPEC §1): time, presence, counters, rng and the store ports are injected. Nothing here logs text; the hint is
 * prompt material only.
 */
const { hourOfWeek } = require('./features');
const { foldText } = require('./normalize');

/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').PresenceStatus} PresenceStatus */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').GlobalConfig} GlobalConfig */
/** @typedef {GlobalConfig['initiative']} InitiativeCfg */

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** §16 "no human typing in c ≤ 2 min". */
const TYPING_QUIET_MS = 2 * MIN_MS;
/** §16 pings only if the opener ping rate is at least this. */
const PING_MIN_RATE = 0.05;
/** §16 a ping only to a human active on the server in the last 24 h. */
const PING_ACTIVE_MS = DAY_MS;
/** An open question is a hook only while the summary that holds it is this fresh. */
const QUESTION_MAX_AGE_MS = DAY_MS;
/**
 * persona/memory.js stores a dated plan with expiresAt = UTC midnight of its deadline + 1 day + 2 days of grace
 * (§12 "plans expire at their deadline + 2 d"); undated plans get now + 14 d (never a UTC midnight).
 */
const PLAN_EXPIRY_AFTER_DEADLINE_MS = 3 * DAY_MS;
/** A fact or question longer than this is clipped in the hint. */
const HINT_MAX_CHARS = 160;

/** Store counter names (no '#', see store/repos.js CounterRepo). */
const COUNTERS = Object.freeze({
  /** @param {PersonaId} p */
  persona: (p) => `init:persona:${p}`,
  server: 'init:server',
  /** @param {string} channelId */
  channel: (channelId) => `init:channel:${channelId}`,
});

// ───────────────────────────── decision ─────────────────────────────

/**
 * Openers per hour the person starts at this hour of the week (§20 `initiative.openerRatePerHour`, 168 values).
 * @param {PersonStats|null|undefined} stats @param {number} how
 */
function openerRate(stats, how) {
  const v = stats?.initiative?.openerRatePerHour?.[how];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * §16 per-minute probability before the gates: rate/60 × scale × scales.initiative (× 0.5 at budget level 1).
 * @param {PersonStats|null|undefined} stats
 * @param {{ how: number, cfg: Pick<InitiativeCfg, 'scale'>, scale: number, budgetLevel?: number }} o
 */
function openerProbability(stats, { how, cfg, scale, budgetLevel = 0 }) {
  const p = (openerRate(stats, how) / 60) * cfg.scale * (Number.isFinite(scale) ? Math.max(0, scale) : 1) * (budgetLevel === 1 ? 0.5 : 1);
  return Math.min(1, Math.max(0, p));
}

/**
 * §16 quiet time a channel needs before this persona opens: max(quietMin, the person's median quiet gap before an
 * opener), in ms.
 * @param {PersonStats|null|undefined} stats @param {Pick<InitiativeCfg, 'quietMin'>} cfg
 */
function quietNeededMs(stats, cfg) {
  const median = stats?.initiative?.quietGapMinMedian;
  return Math.max(cfg.quietMin, typeof median === 'number' && Number.isFinite(median) ? median : 0) * MIN_MS;
}

/**
 * @typedef {object} InitiativePersona
 * @property {PersonaId} id
 * @property {PersonStats|null} stats
 * @property {number} scale  persona scales.initiative
 * @property {boolean} enabled  the persona is enabled and its own `initiative.enabled` is on
 */

/**
 * @typedef {object} InitiativeChannel
 * @property {string} id
 * @property {number|null} lastSpeechTs  newest speech turn of any author the engine knows of (null: none ever);
 *   the Director never lets it be older than its own start for a channel it has not watched (restart)
 * @property {boolean} silenced  kill phrase, owner mute of the channel, distress (§17)
 * @property {number|null} lastTypingTs  a human's latest typing indicator in the channel
 * @property {boolean} cooldown  an initiative was posted here within channelCooldownMin
 * @property {boolean} initiativeLive  an initiative claim is live in the channel
 */

/**
 * @typedef {object} InitiativeTickInput  SPEC §4 initiativeTick({now, personas, channels, presence, counters, rng, cfg})
 * @property {number} now
 * @property {string} timeZone
 * @property {readonly InitiativePersona[]} personas
 * @property {readonly InitiativeChannel[]} channels
 * @property {{ status: (personaId: PersonaId) => PresenceStatus, lastHumanPostTs: () => number|null }} presence
 * @property {{ persona: (personaId: PersonaId) => number, server: () => number }} counters  initiatives in the last
 *   24 h, live claims included
 * @property {(personaId: PersonaId, channelId: string) => boolean} allowed  channelPolicy.initiativeAllowed
 * @property {(personaId: PersonaId, channelId: string) => string|null} gate  the Director's persona gates
 * @property {Rng} rng  the root rng (forked per persona, channel and minute)
 * @property {InitiativeCfg} cfg
 * @property {number} [budgetLevel]  0..3 (§13.2)
 * @property {boolean} [breakerOpen]
 * @property {readonly PresenceStatus[]} [statuses]  bot statuses that may open (§16: ['online'], the default)
 */

/**
 * @typedef {object} InitiativeFire
 * @property {PersonaId} personaId
 * @property {string} channelId
 * @property {number} p  the per-minute probability drawn against
 * @property {number} u  the draw
 * @property {number} quietMs  how long the channel has been quiet (Infinity: nothing known in it)
 */

/**
 * @typedef {object} InitiativeDecision
 * @property {InitiativeFire[]} fired
 * @property {string|null} reason  why nothing could fire at all this minute (null when personas were considered)
 * @property {Record<string, number>} gates  counts of (persona, channel) pairs stopped by each gate (numbers only)
 */

/**
 * SPEC §4 initiativeTick: which personas open a conversation in which channel this minute (pure).
 * @param {InitiativeTickInput} t
 * @returns {InitiativeDecision}
 */
function initiativeTick(t) {
  const { now, cfg } = t;
  /** @type {Record<string, number>} */
  const gates = {};
  /** @param {string} g */
  const count = (g) => {
    gates[g] = (gates[g] ?? 0) + 1;
  };
  /** @param {string} reason @returns {InitiativeDecision} */
  const none = (reason) => ({ fired: [], reason, gates });
  if (!cfg.enabled) return none('disabled');
  if (t.breakerOpen) return none('breaker');
  if ((t.budgetLevel ?? 0) >= 2) return none('budget');
  const lastHuman = t.presence.lastHumanPostTs();
  if (lastHuman === null || now - lastHuman > cfg.requireHumanActiveMin * MIN_MS) return none('no-human');
  let server = t.counters.server();
  if (server >= cfg.serverPerDay) return none('server-day');

  const how = hourOfWeek(now, t.timeZone);
  const minute = Math.floor(now / MIN_MS);
  const statuses = new Set(t.statuses ?? ['online']);
  const channels = [...t.channels].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  /** @type {Set<string>} channels gated for every persona (computed once) */
  const closed = new Set();
  for (const c of channels) {
    const g = c.silenced ? 'silenced'
      : c.initiativeLive ? 'live'
        : c.cooldown ? 'cooldown'
          : c.lastTypingTs !== null && now - c.lastTypingTs <= TYPING_QUIET_MS ? 'typing'
            : null;
    if (g) {
      closed.add(c.id);
      count(`channel-${g}`);
    }
  }
  /** @type {Set<string>} */
  const used = new Set();
  /** @type {InitiativeFire[]} */
  const fired = [];
  // a fresh order each minute (reproducible): when two personas draw the same channel, neither id wins by default
  const personas = [...t.personas].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const order = t.rng.fork('initiative-order', minute);
  for (let i = personas.length - 1; i > 0; i--) {
    const j = Math.floor(order.u() * (i + 1));
    [personas[i], personas[j]] = [personas[j], personas[i]];
  }
  for (const p of personas) {
    if (server >= cfg.serverPerDay) break;
    if (!p.enabled) {
      count('disabled');
      continue;
    }
    if (!statuses.has(t.presence.status(p.id))) {
      count('offline');
      continue;
    }
    if (t.counters.persona(p.id) >= cfg.personaPerDay) {
      count('persona-day');
      continue;
    }
    const P = openerProbability(p.stats, { how, cfg, scale: p.scale, budgetLevel: t.budgetLevel });
    if (!(P > 0)) {
      count('rate-zero');
      continue;
    }
    const need = quietNeededMs(p.stats, cfg);
    for (const c of channels) {
      if (closed.has(c.id) || used.has(c.id)) continue;
      if (!t.allowed(p.id, c.id)) {
        count('not-allowed');
        continue;
      }
      const quietMs = c.lastSpeechTs === null ? Infinity : now - c.lastSpeechTs;
      if (quietMs < need) {
        count('not-quiet');
        continue;
      }
      const g = t.gate(p.id, c.id);
      if (g) {
        count(g);
        continue;
      }
      const u = t.rng.fork('initiative', p.id, c.id, minute).u();
      if (u < P) {
        fired.push({ personaId: p.id, channelId: c.id, p: P, u, quietMs });
        used.add(c.id);
        server += 1;
        break;
      }
      count('draw');
    }
  }
  return { fired, reason: null, gates };
}

// ───────────────────────────── opener material ─────────────────────────────

/** @type {Map<string, Intl.DateTimeFormat>} */
const formats = new Map();

/** @param {string} tz */
function partsFormat(tz) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    formats.set(tz, f);
  }
  return f;
}

/** Local date and time of a timestamp. @param {number} ts @param {string} tz */
function localParts(ts, tz) {
  /** @type {Record<string, number>} */
  const p = {};
  for (const part of partsFormat(tz).formatToParts(ts)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { year: p.year, month: p.month, day: p.day, minuteOfDay: (p.hour % 24) * 60 + p.minute };
}

/** UTC midnight of the local calendar day of `ts` (how memory.js encodes a plan's deadline day). @param {number} ts @param {string} tz */
function localDayUtc(ts, tz) {
  const p = localParts(ts, tz);
  return Date.UTC(p.year, p.month - 1, p.day);
}

/** "18:30" → 1110; null if invalid. @param {string} hhmm */
function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h <= 24 && min < 60 ? (h * 60 + min) % (24 * 60) : null;
}

/**
 * Whether the local time of `now` falls in a seed's `between` window (["22:00", "02:00"] wraps past midnight; equal
 * bounds mean the whole day).
 * @param {readonly [string, string]|readonly string[]} between @param {number} now @param {string} tz
 */
function inWindow(between, now, tz) {
  const a = minutesOf(between?.[0] ?? '');
  const b = minutesOf(between?.[1] ?? '');
  if (a === null || b === null) return false;
  if (a === b) return true;
  const m = localParts(now, tz).minuteOfDay;
  return a < b ? m >= a && m < b : m >= a || m < b;
}

/**
 * The persona's `initiative.seeds` whose window holds now, then the mode's initiativeSeeds (§18), as hint texts.
 * @param {readonly { between: readonly string[], seed: string }[]} seeds
 * @param {readonly string[]} modeSeeds
 * @param {number} now @param {string} tz
 * @returns {string[]}
 */
function activeSeeds(seeds, modeSeeds, now, tz) {
  const own = (seeds ?? []).filter((s) => s && typeof s.seed === 'string' && s.seed.trim() && inWindow(s.between, now, tz)).map((s) => s.seed.trim());
  const extra = (modeSeeds ?? []).filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim());
  return [...own, ...extra];
}

/**
 * The deadline day (UTC midnight) of a dated plan fact as persona/memory.js stores it, else null.
 * @param {{ category: string, expiresAt: number }} fact
 */
function planDeadlineUtc(fact) {
  const cat = foldText(String(fact?.category ?? '')).trim();
  if (cat !== 'plans' && cat !== 'plan') return null;
  const d = Number(fact.expiresAt) - PLAN_EXPIRY_AFTER_DEADLINE_MS;
  return Number.isFinite(d) && d % DAY_MS === 0 ? d : null;
}

/** @param {string} s */
function clip(s) {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim().replace(/[\s.;,]+$/u, '');
  if (one.length <= HINT_MAX_CHARS) return one;
  const cut = one.slice(0, HINT_MAX_CHARS);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > 40 ? cut.slice(0, sp) : cut).trim()}…`;
}

/**
 * @typedef {object} HookFact  a store fact (store/repos.js Fact), the fields the hooks read
 * @property {string} subject
 * @property {string} category
 * @property {string} text
 * @property {number} expiresAt
 */

/**
 * @typedef {object} HookSummary  the channel's newest valid summary (store/repos.js SummaryRow)
 * @property {number} ts
 * @property {boolean} [stale]
 * @property {any} data  §12 summary JSON (`questions_ouvertes`)
 */

/**
 * @typedef {{ kind: 'plan', subject: PersonId, text: string } | { kind: 'question', text: string } | { kind: 'seed', text: string }} OpenerHook
 */

/**
 * §16 "memory hooks preferred: a plan fact expiring today, an open question", else a seed in its window.
 * @param {object} o
 * @param {readonly HookFact[]} o.facts  active facts (origin chat)
 * @param {HookSummary|null} o.summary
 * @param {readonly string[]} o.seeds  activeSeeds(…)
 * @param {PersonId|null} o.twinPersonId  never a fact about the persona's own twin (§8.7)
 * @param {(personId: PersonId) => boolean} [o.isPerson]  a subject must be a known person
 * @param {number} o.now
 * @param {string} o.timeZone
 * @param {Rng} o.rng
 * @returns {OpenerHook|null}
 */
function pickHook({ facts, summary, seeds, twinPersonId, isPerson = () => true, now, timeZone, rng }) {
  const today = localDayUtc(now, timeZone);
  const plans = (facts ?? []).filter((f) => f && f.subject && f.subject !== twinPersonId && isPerson(f.subject)
    && typeof f.text === 'string' && f.text.trim() && planDeadlineUtc(f) === today);
  if (plans.length) {
    const f = rng.fork('plan').pick(plans);
    return { kind: 'plan', subject: f.subject, text: clip(f.text) };
  }
  if (summary && !summary.stale && Number.isFinite(summary.ts) && now - summary.ts <= QUESTION_MAX_AGE_MS && summary.ts <= now) {
    const qs = (Array.isArray(summary.data?.questions_ouvertes) ? summary.data.questions_ouvertes : [])
      .filter((/** @type {unknown} */ q) => typeof q === 'string' && q.trim());
    if (qs.length) return { kind: 'question', text: clip(rng.fork('question').pick(qs)) };
  }
  if (seeds.length) return { kind: 'seed', text: clip(rng.fork('seed').pick(seeds)) };
  return null;
}

/**
 * @typedef {object} PingCandidate
 * @property {PersonId} personId
 * @property {string} userId  the account a mention resolves to (People.resolveOutputMention: the person's first id)
 * @property {string} name  how the persona writes the name ("@Alex")
 * @property {number|null} lastPostTs  last post anywhere on the server
 */

/**
 * §16 ping rule: only if the persona's opener ping rate is ≥ 5 % (and drawn at that rate), only to a human who posted
 * on the server in the last 24 h, never the twin; picked by the persona's affinity (mean 1, unknown 1).
 * @param {object} o
 * @param {number} o.pingRate  stats.initiative.pingRate
 * @param {readonly PingCandidate[]} o.candidates
 * @param {PersonId|null} o.twinPersonId
 * @param {Record<string, number>|null|undefined} o.affinity  stats.affinity
 * @param {number} o.now
 * @param {Rng} o.rng
 * @returns {PingCandidate|null}
 */
function pickPing({ pingRate, candidates, twinPersonId, affinity, now, rng }) {
  if (!(pingRate >= PING_MIN_RATE)) return null;
  if (!(rng.fork('ping').u() < pingRate)) return null;
  const pool = (candidates ?? []).filter((c) => c.personId !== twinPersonId && c.userId && c.name
    && c.lastPostTs !== null && c.lastPostTs <= now && now - c.lastPostTs <= PING_ACTIVE_MS);
  if (!pool.length) return null;
  const w = pool.map((c) => {
    const a = affinity?.[c.personId];
    return typeof a === 'number' && Number.isFinite(a) && a > 0 ? a : 1;
  });
  const total = w.reduce((s, x) => s + x, 0);
  let u = rng.fork('ping-who').u() * total;
  for (let i = 0; i < pool.length; i++) {
    u -= w[i];
    if (u < 0) return pool[i];
  }
  return pool[pool.length - 1];
}

/**
 * The opener's cue suffix (French, appended to the final cue): the hint, then the ping. Prompt material only.
 * A plan hook is real life by definition, while the opener's own plan has no real-world scene (no noCommit line):
 * the hint carries the no-commitment reminder itself (A10.4 f, §10.3 noCommitLine).
 * @param {{ hook: OpenerHook|null, subjectName?: string|null, ping: { name: string }|null }} o
 */
function openerCue({ hook, subjectName = null, ping }) {
  let s = '';
  if (hook?.kind === 'plan') s += ` Piste si ça te dit : ${subjectName ?? 'quelqu’un'} ${hook.text} (c’est prévu pour aujourd’hui ; aucun engagement de ta part).`;
  else if (hook?.kind === 'question') s += ` Piste si ça te dit : une question restée sans réponse ici, « ${hook.text} ».`;
  else if (hook?.kind === 'seed') s += ` Piste si ça te dit : ${hook.text}.`;
  if (ping) s += ` Tu peux interpeller @${ping.name}.`;
  return s;
}

/**
 * What the Director hands the composer with an initiative claim (persona/composer.js `deps.initiative`).
 * @typedef {object} InitiativeExtras
 * @property {string} cue  openerCue(…), appended to the final cue
 * @property {string|null} pingUserId  the only account the opener may mention (null: no ping at all)
 * @property {number} pingRate  the persona's opener ping rate (the mention step's rate gate for that ping)
 * @property {'plan'|'question'|'seed'|null} hook  kind of hint (traces: never the text)
 */

module.exports = {
  initiativeTick,
  openerRate,
  openerProbability,
  quietNeededMs,
  activeSeeds,
  inWindow,
  localDayUtc,
  planDeadlineUtc,
  pickHook,
  pickPing,
  openerCue,
  COUNTERS,
  TYPING_QUIET_MS,
  PING_MIN_RATE,
  PING_ACTIVE_MS,
  QUESTION_MAX_AGE_MS,
  DAY_MS,
  HOUR_MS,
};
