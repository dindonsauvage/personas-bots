'use strict';
/**
 * Operator surface (SPEC §2, §8.8, §12, §13.2, §17.7, §18).
 * - `@bot info` (any human): one line about the mentioned persona, no chat text; at most once per 30 s per bot and
 *   channel.
 * - Owner commands (`admin.ownerIds`), in any channel the bots read or in `admin.controlChannel`:
 *     pb mute <persona|all> [durée] [ici] · pb unmute [persona|all] [ici] · pb why <lien|id>
 *     pb forget <personId|all> · pb mode <id|reset> [durée] [ici] [persona] · pb statut · pb aide
 *   "pb" is also French slang for "problème": only an owner's message whose second word is a known sub-command is a
 *   command. Anything else is ordinary chat.
 * - Kill switches (§17.7): a kill phrase from any human mutes every bot in the channel for `safety.killMuteMin`; a
 *   persona's message deleted (only humans delete them: the bots never do), or the twin reacting 🛑/❌ to it, mutes
 *   that persona in that channel for the same time.
 * State lives in the store: `mutes` (scopes of store/repos.js muteScope; the Director's gate reads them), the mode
 * overrides (kv `admin.modeOverrides`, modes/index.js ModeOverride[]: see readModeOverrides; they win over every other
 * mode source, A8.1), facts. `pb forget` goes through persona/memory.js Memory.forget when it is given (A8.9: facts
 * naming the person, his bot's self-claims, and the time of the forget, so that a later summary cannot bring them
 * back). Replies go through the injected `reply` (operator messages: no ping, never ingested back; dryRun handling is
 * the gateway's).
 */
const { foldText } = require('../core/normalize');
const { muteScope } = require('../store/repos');
const { explain, formatExplain } = require('../obs/trace');
const { nullLogger } = require('../obs/log');
const { DEFAULT_REGISTRY } = require('../modes');
const { resolveModeA8 } = require('../core/director');

/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').PersonaConfig} PersonaConfig */
/** @typedef {import('../types').GlobalConfig} GlobalConfig */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../store/repos').Store} Store */
/** @typedef {import('../core/people').People} People */
/** @typedef {import('../modes').ModeOverride} ModeOverride */

const MIN_MS = 60_000;
const MAX_MUTE_MS = 30 * 86_400_000;
const INFO_COOLDOWN_MS = 30_000;
const REPLY_MAX = 1900;
const MODE_OVERRIDE_KEY = 'admin.modeOverrides';
/** 🛑 and ❌ (§17.7), compared without variation selectors. */
const STOP_KEYS = new Set(['\u{1F6D1}', '❌']);

/** Sub-commands, French names first (aliases accepted). */
const COMMANDS = /** @type {const} */ ({
  mute: 'mute', unmute: 'unmute', why: 'why', forget: 'forget', mode: 'mode',
  statut: 'statut', status: 'statut', aide: 'aide', help: 'aide',
});
/** @typedef {typeof COMMANDS[keyof typeof COMMANDS]} CommandName */

const HELP = [
  'commandes (propriétaires) :',
  '`pb mute <persona|all> [durée] [ici]` · `pb unmute [persona|all] [ici]` (durée : 30m, 2h, 1j ; défaut {kill} min)',
  '`pb why <lien|id>` · `pb forget <personId|all>` · `pb mode <id|reset> [durée] [ici] [persona]` · `pb statut` · `pb aide`',
  '`@bot info` (tout le monde) ; « les bots taisez-vous » coupe les bots du salon.',
].join('\n');

// ───────────────────────────── pure helpers ─────────────────────────────

/**
 * "30m", "30 min", "2h", "1h30", "1j", "1d", "90s", or a bare number of minutes. Null if unreadable or not positive.
 * @param {string|null|undefined} s
 * @returns {number|null} ms
 */
function parseDuration(s) {
  const t = String(s ?? '').trim().toLowerCase().replace(',', '.');
  let m = /^(\d+(?:\.\d+)?)$/.exec(t);
  if (m) return toPositive(Number(m[1]) * MIN_MS);
  m = /^(\d+)\s*h\s*(\d{1,2})$/.exec(t);
  if (m) return toPositive(Number(m[1]) * 60 * MIN_MS + Number(m[2]) * MIN_MS);
  m = /^(\d+(?:\.\d+)?)\s*(s|sec|secondes?|m|mn|min|minutes?|h|heures?|j|jours?|d|days?)$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2][0];
  const factor = unit === 's' ? 1000 : unit === 'm' ? MIN_MS : unit === 'h' ? 60 * MIN_MS : 1440 * MIN_MS;
  return toPositive(n * factor);
}

/** @param {number} ms */
function toPositive(ms) {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}

/** "45 min", "2 h", "1 h 30", "3 j". @param {number} ms */
function formatDuration(ms) {
  const min = Math.max(1, Math.round(ms / MIN_MS));
  if (min < 60) return `${min} min`;
  if (min < 1440) return min % 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}` : `${min / 60} h`;
  const d = Math.round((min / 1440) * 10) / 10;
  return `${String(d).replace('.', ',')} j`;
}

/**
 * Owner command in a raw message, or null. Only known sub-commands count ("pb de co" is chat).
 * @param {string|null|undefined} content raw message text
 * @returns {{ name: CommandName, args: string[] }|null}
 */
function parseCommand(content) {
  const words = String(content ?? '').trim().split(/\s+/);
  if (words.length < 2 || words[0].toLowerCase() !== 'pb') return null;
  const key = foldText(words[1]);
  if (!Object.hasOwn(COMMANDS, key)) return null;
  return { name: COMMANDS[/** @type {keyof typeof COMMANDS} */ (key)], args: words.slice(2) };
}

/**
 * `@bot info`: the mentioned bot's user id, or null. The mention must open the message.
 * @param {string|null|undefined} content raw message text
 * @returns {string|null}
 */
function parseInfoRequest(content) {
  const m = /^\s*<@!?(\d+)>\s+info\s*[!?.]*\s*$/i.exec(String(content ?? ''));
  return m ? m[1] : null;
}

/**
 * Whether a message contains a kill phrase (folded, on word boundaries: "bon les bots taisez-vous" counts).
 * @param {string|null|undefined} content
 * @param {readonly string[]} phrases
 */
function isKillPhrase(content, phrases) {
  const text = ` ${foldText(String(content ?? '')).replace(/[^\p{L}\p{N}']+/gu, ' ')} `;
  return phrases.some((p) => {
    const f = foldText(p).replace(/[^\p{L}\p{N}']+/gu, ' ').trim();
    return f.length > 0 && text.includes(` ${f} `);
  });
}

/**
 * Message link (https://discord.com/channels/<guild>/<channel>/<message>) → message id; a bare id, trace id or claim
 * id is returned as is. Null if nothing usable.
 * @param {string|null|undefined} s
 */
function parseMessageRef(s) {
  const t = String(s ?? '').trim().replace(/^<|>$/g, '');
  const link = /^https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/[\d@me]+\/(\d+)\/(\d+)\/?$/i.exec(t);
  if (link) return link[2];
  return /^[\w.-]{2,64}$/.test(t) ? t : null;
}

/**
 * Live `pb mode` overrides (expired ones dropped), the `overrides` argument of modes/index.js resolveMode (§18).
 * @param {Pick<Store, 'kv'>|null|undefined} store
 * @param {number} now
 * @returns {ModeOverride[]}
 */
function readModeOverrides(store, now) {
  const v = store?.kv.get(MODE_OVERRIDE_KEY, /** @type {unknown} */ ([]));
  if (!Array.isArray(v)) return [];
  return v.filter((o) => o && typeof o.mode === 'string' && (o.until == null || (typeof o.until === 'number' && o.until > now)))
    .map((o) => ({ mode: o.mode, personaId: o.personaId ?? null, channel: o.channel ?? null, until: o.until ?? null }));
}

/** @param {string} s */
function clipReply(s) {
  return s.length <= REPLY_MAX ? s : `${s.slice(0, REPLY_MAX - 1)}…`;
}

/** @param {string} emojiKey */
function isStopKey(emojiKey) {
  return STOP_KEYS.has(String(emojiKey).replace(/️/g, ''));
}

// ───────────────────────────── admin ─────────────────────────────

/**
 * @typedef {object} AdminMessage  what the gateway passes for each message it reads (raw text, never logged)
 * @property {string} id
 * @property {string} channelId
 * @property {string|null} channelName
 * @property {boolean} allowed  the channel passes allowedForAny
 * @property {boolean} control  the channel is admin.controlChannel
 * @property {string} authorId
 * @property {boolean} authorIsBot  a bot account (ours, or an external bot)
 * @property {string} content  raw text
 */

/**
 * @typedef {(channelId: string, content: string, o: { personaId: PersonaId|null, control: boolean }) => Promise<void>} AdminReply
 */

/**
 * @param {{
 *   config: { global: GlobalConfig, personas: readonly PersonaConfig[] },
 *   store: Store|null,
 *   people: People,
 *   clock: Clock,
 *   log?: Logger,
 *   reply: AdminReply,
 *   llm?: { budget(): { usdToday: number, level: number, dailyUsd: number }, breakerState?(route?: string): string }|null,
 *   status?: () => Record<string, unknown>,
 *   channelName?: (id: string) => string|null,
 *   knownModes?: readonly string[],
 *   memory?: { forget(who: string): number }|null,
 * }} o
 *   status: connection summary for `pb statut` (the gateway's).
 *   knownModes: accepted `pb mode` ids; default: the modes registered in modes/index.js.
 *   memory: persona/memory.js Memory (`pb forget`); without it, only the store's facts of the subject are deleted.
 */
function createAdmin({ config, store, people, clock, log = nullLogger, reply, llm = null, status, channelName = () => null, knownModes, memory = null }) {
  const g = config.global;
  const owners = new Set(g.admin.ownerIds);
  const killMs = g.safety.killMuteMin * MIN_MS;
  const control = foldText(g.admin.controlChannel);
  const modes = new Set(knownModes ?? DEFAULT_REGISTRY.ids());
  const modeCfg = { modes: g.modes, personas: config.personas };
  const personas = new Map(config.personas.map((p) => [p.id, p]));
  /** @type {Map<string, number>} persona|channel → last info reply */
  const infoAt = new Map();
  const dayTime = new Intl.DateTimeFormat('fr-FR', { timeZone: g.timeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const time = new Intl.DateTimeFormat('fr-FR', { timeZone: g.timeZone, hour: '2-digit', minute: '2-digit' });
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: g.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });

  /** "21:42" today, "10/10 21:42" another day. @param {number} ts */
  function when(ts) {
    return day.format(ts) === day.format(clock.now()) ? time.format(ts) : dayTime.format(ts).replace(',', '');
  }

  /** @param {string} id */
  function chLabel(id) {
    const n = channelName(id);
    return n ? `#${n}` : `salon ${id}`;
  }

  /**
   * A persona id, "all", or the twin's personId / first name.
   * @param {string|undefined} arg
   * @returns {PersonaId|'all'|null}
   */
  function personaArg(arg) {
    if (!arg) return null;
    const f = foldText(arg);
    if (f === 'all' || f === 'tous' || f === 'tout') return 'all';
    for (const id of personas.keys()) if (foldText(id) === f) return id;
    const pids = people.personIdsNamed(f);
    const ids = [...new Set(pids.map((pid) => people.personaOfPerson(pid)).filter((x) => x !== null && personas.has(x)))];
    return ids.length === 1 ? /** @type {PersonaId} */ (ids[0]) : null;
  }

  /** @param {string} scope */
  function scopeLabel(scope) {
    if (scope === 'all') return 'tous les bots partout';
    const segs = scope.split('|');
    /** @param {string} k */
    const get = (k) => segs.find((s) => s.startsWith(`${k}:`))?.slice(k.length + 1) ?? null;
    const persona = get('persona');
    const channel = get('channel');
    const where = channel ? chLabel(channel) : '?';
    if (segs[0] === 'distress') return `détresse dans ${where}`;
    if (persona && channel) return `${persona} dans ${where}`;
    if (persona) return `${persona} partout`;
    if (channel) return `tous les bots dans ${where}`;
    return scope;
  }

  /** @param {string} channelId @param {string} content @param {PersonaId|null} [personaId] @param {boolean} [ctl] */
  async function say(channelId, content, personaId = null, ctl = false) {
    try {
      await reply(channelId, clipReply(content), { personaId, control: ctl });
    } catch (e) {
      log.warn('réponse admin en échec', { channel: channelId, error: e instanceof Error ? e.name : 'erreur' });
    }
  }

  /** @param {string[]} args @param {AdminMessage} m */
  function cmdMute(args, m) {
    const target = personaArg(args[0]);
    if (!target) return 'usage : `pb mute <persona|all> [durée] [ici]`';
    const here = args.slice(1).some((a) => foldText(a) === 'ici');
    const durArg = args.slice(1).find((a) => foldText(a) !== 'ici');
    const ms = durArg === undefined ? killMs : parseDuration(durArg);
    if (ms === null) return `durée illisible : ${durArg}`;
    const until = clock.now() + Math.min(ms, MAX_MUTE_MS);
    const scope = muteScope({ personaId: target === 'all' ? null : target, channelId: here ? m.channelId : null });
    const effective = /** @type {Store} */ (store).mutes.set(scope, until);
    log.info('bots rendus muets (admin)', { scope, until: effective, by: m.authorId });
    return `muet : ${scopeLabel(scope)} jusqu'à ${when(effective)}`;
  }

  /** @param {string[]} args @param {AdminMessage} m */
  function cmdUnmute(args, m) {
    const s = /** @type {Store} */ (store);
    const here = args.some((a) => foldText(a) === 'ici');
    const first = args.find((a) => foldText(a) !== 'ici');
    const target = first === undefined ? 'all' : personaArg(first);
    if (!target) return 'usage : `pb unmute [persona|all] [ici]`';
    const now = clock.now();
    const cleared = s.mutes.active(now).map((x) => x.scope).filter((scope) => {
      if (scope.startsWith('distress|')) return false; // distress silence (§17.2) is never lifted by hand
      const persona = /persona:([^|]+)/.exec(scope)?.[1] ?? null;
      const channel = /channel:([^|]+)/.exec(scope)?.[1] ?? null;
      if (here && channel !== m.channelId) return false;
      if (target !== 'all' && persona !== target) return false;
      return true;
    });
    for (const scope of cleared) s.mutes.clear(scope);
    log.info('mutes levés (admin)', { count: cleared.length, by: m.authorId });
    return cleared.length ? `levé : ${cleared.map(scopeLabel).join(' ; ')}` : 'aucun mute à lever';
  }

  /** @param {string[]} args */
  function cmdWhy(args) {
    const ref = parseMessageRef(args[0]);
    if (!ref) return 'usage : `pb why <lien du message|id>`';
    const report = formatExplain(explain(/** @type {Store} */ (store), ref), { timeZone: g.timeZone });
    return `\`\`\`\n${report.slice(0, REPLY_MAX - 10)}\n\`\`\``;
  }

  /** @param {string[]} args @param {AdminMessage} m */
  function cmdForget(args, m) {
    const arg = args[0];
    if (!arg) return 'usage : `pb forget <personId|all>`';
    const f = foldText(arg);
    /** @type {string|null} */
    let subject = f === 'all' || f === 'tous' ? 'all' : people.person(f) ? f : null;
    if (!subject) {
      const pids = people.personIdsNamed(f);
      subject = pids.length === 1 ? pids[0] : null;
    }
    if (!subject) return `personne inconnue : ${arg}`;
    const n = memory ? memory.forget(subject) : /** @type {Store} */ (store).facts.forget(subject);
    log.info('faits oubliés (admin)', { subject, count: n, by: m.authorId, viaMemory: memory !== null });
    return subject === 'all'
      ? `mémoire effacée : ${n} fait(s) et engagements des bots oubliés`
      : `${n} fait(s) oublié(s) sur ${people.displayName(subject)}`;
  }

  /** @param {ModeOverride} o */
  function overrideLabel(o) {
    const scope = [o.personaId ?? null, o.channel ? chLabel(o.channel) : null].filter((x) => x !== null).join(' dans ') || 'partout';
    return `${o.mode} (${scope})${o.until ? ` jusqu'à ${when(o.until)}` : ''}`;
  }

  /**
   * `pb mode <id|reset> [durée] [ici] [persona]`: one override per scope (persona and/or this channel), the newest wins.
   * @param {string[]} args @param {AdminMessage} m
   */
  function cmdMode(args, m) {
    const s = /** @type {Store} */ (store);
    const now = clock.now();
    const [id, ...rest] = args;
    const live = readModeOverrides(s, now);
    if (!id) return live.length ? `modes forcés : ${live.map(overrideLabel).join(' ; ')}` : `pas de mode forcé (défaut : ${g.modes.default})`;
    /** @type {PersonaId|null} */
    let personaId = null;
    /** @type {number|null} */
    let ms = null;
    let here = false;
    for (const a of rest) {
      if (foldText(a) === 'ici') here = true;
      else if (parseDuration(a) !== null) ms = parseDuration(a);
      else {
        const p = personaArg(a);
        if (!p || p === 'all') return `argument illisible : ${a}`;
        personaId = p;
      }
    }
    const channel = here ? m.channelId : null;
    /** @param {ModeOverride} o */
    const sameScope = (o) => (o.personaId ?? null) === personaId && (o.channel ?? null) === channel;
    if (['reset', 'off', 'aucun', 'defaut'].includes(foldText(id))) {
      const scoped = personaId !== null || channel !== null;
      const kept = live.filter((o) => scoped && !sameScope(o));
      s.kv.set(MODE_OVERRIDE_KEY, kept);
      log.info('mode forcé retiré (admin)', { removed: live.length - kept.length, by: m.authorId });
      return live.length > kept.length ? 'mode forcé retiré' : 'aucun mode forcé à retirer';
    }
    // mode ids are lower case (modes/index.js MODE_ID_RE): "pb mode Bagarre" is "bagarre"
    const modeId = [...modes].find((x) => foldText(x) === foldText(id)) ?? null;
    if (!modeId) return `mode inconnu : ${id} (connus : ${[...modes].join(', ')})`;
    const until = ms === null ? null : now + Math.min(ms, MAX_MUTE_MS);
    /** @type {ModeOverride} */
    const o = { mode: modeId, personaId, channel, until };
    s.kv.set(MODE_OVERRIDE_KEY, [...live.filter((x) => !sameScope(x)), { ...o, by: m.authorId, at: now }]);
    log.info('mode forcé (admin)', { mode: modeId, persona: personaId, channel, until, by: m.authorId });
    return `mode forcé : ${overrideLabel(o)}`;
  }

  function cmdStatus() {
    const s = /** @type {Store} */ (store);
    const now = clock.now();
    const st = status?.() ?? {};
    /** @type {string[]} */
    const parts = [`dryRun ${g.dryRun ? 'oui' : 'non'}`];
    if (typeof st.ready === 'number' && typeof st.clients === 'number') parts.unshift(`${st.ready}/${st.clients} clients connectés`);
    try {
      const b = llm?.budget();
      if (b) parts.push(`budget LLM ${b.usdToday.toFixed(2)} $ / ${b.dailyUsd.toFixed(2)} $ (palier ${b.level})`);
      const br = llm?.breakerState?.();
      if (br) parts.push(`disjoncteur ${br}`);
    } catch {
      parts.push('LLM : état inconnu');
    }
    const mutes = s.mutes.active(now).map((x) => `${scopeLabel(x.scope)} jusqu'à ${when(x.until)}`);
    const forced = readModeOverrides(s, now);
    return [
      `statut : ${parts.join(' · ')}`,
      `muets : ${mutes.length ? mutes.join(' ; ') : 'aucun'}`,
      forced.length ? `modes forcés : ${forced.map(overrideLabel).join(' ; ')}` : null,
    ].filter((x) => x !== null).join('\n');
  }

  /**
   * Runs an owner command and returns the reply (French).
   * @param {{ name: CommandName, args: string[] }} cmd @param {AdminMessage} m
   */
  function run(cmd, m) {
    if (cmd.name === 'aide') return HELP.replace('{kill}', String(g.safety.killMuteMin));
    if (!store) return 'stockage indisponible : commande impossible';
    switch (cmd.name) {
      case 'mute': return cmdMute(cmd.args, m);
      case 'unmute': return cmdUnmute(cmd.args, m);
      case 'why': return cmdWhy(cmd.args);
      case 'forget': return cmdForget(cmd.args, m);
      case 'mode': return cmdMode(cmd.args, m);
      case 'statut': return cmdStatus();
      default: return HELP.replace('{kill}', String(g.safety.killMuteMin));
    }
  }

  /**
   * One line about a persona, no chat text.
   * @param {PersonaId} personaId @param {string} channelId @param {string|null} name
   */
  function info(personaId, channelId, name) {
    const p = personas.get(personaId);
    if (!p) return `${personaId} : persona inconnue`;
    const now = clock.now();
    const twin = people.twinOf(personaId);
    const parts = [twin ? `${personaId} (bot de ${people.displayName(twin.personId)})` : personaId];
    parts.push(p.enabled ? 'activé' : 'désactivé');
    parts.push(`mode ${resolveModeA8(name, personaId, modeCfg, readModeOverrides(store, now), { now, channelId }).id}`);
    const muted = store?.mutes.isMuted({ personaId, channelId }, clock.now()) ?? null;
    if (muted) parts.push(`muet ici jusqu'à ${when(muted.until)}`);
    if (g.dryRun) parts.push('dryRun');
    return parts.join(' · ');
  }

  return {
    /** @param {{ name?: string|null, isThread?: boolean }} channel */
    isControlChannel(channel) {
      return !channel.isThread && Boolean(channel.name) && foldText(String(channel.name)) === control;
    },

    /**
     * Whether a message is an admin command (owner `pb …`) or `@bot info`, without acting on it (edits, history).
     * @param {string} authorId @param {string} content raw text
     */
    isCommandMessage(authorId, content) {
      if (owners.has(authorId) && parseCommand(content)) return true;
      const u = parseInfoRequest(content);
      return u !== null && people.classify(u).kind === 'persona';
    },

    /**
     * Admin side of a message: commands, `@bot info`, kill phrase. Never throws.
     * @param {AdminMessage} m
     * @returns {Promise<{ command: boolean, kill: boolean }>} command: an admin command or `@bot info` (the gateway
     *   stores it with isCommand: never rendered, never a trigger)
     */
    async onMessage(m) {
      try {
        if (m.authorIsBot) return { command: false, kill: false };
        const kind = people.classify(m.authorId).kind;
        if (kind === 'persona' || kind === 'extbot') return { command: false, kill: false };

        const infoUser = parseInfoRequest(m.content);
        if (infoUser) {
          const c = people.classify(infoUser);
          if (c.kind !== 'persona' || !c.personaId) return { command: false, kill: false };
          const k = `${c.personaId}|${m.channelId}`;
          const last = infoAt.get(k);
          if (last === undefined || clock.now() - last >= INFO_COOLDOWN_MS) {
            infoAt.set(k, clock.now());
            await say(m.channelId, info(c.personaId, m.channelId, m.channelName), c.personaId, m.control);
          }
          return { command: true, kill: false };
        }

        const cmd = parseCommand(m.content);
        if (cmd) {
          if (!owners.has(m.authorId)) {
            log.info('commande pb ignorée (pas propriétaire)', { user: m.authorId, command: cmd.name });
            return { command: false, kill: false };
          }
          await say(m.channelId, run(cmd, m), null, m.control);
          return { command: true, kill: false };
        }

        if (m.allowed && isKillPhrase(m.content, g.safety.killPhrases) && store) {
          const until = store.mutes.set(muteScope({ channelId: m.channelId }), clock.now() + killMs);
          log.info('phrase d’arrêt : bots muets dans le salon', { channel: m.channelId, until, by: m.authorId });
          return { command: false, kill: true };
        }
      } catch (e) {
        log.warn('traitement admin en échec', { channel: m.channelId, error: e instanceof Error ? e.name : 'erreur' });
      }
      return { command: false, kill: false };
    },

    run,

    /**
     * §17.7: a human deleted a persona's message → that persona is muted in the channel.
     * @param {{ personaId: PersonaId, channelId: string }} o
     */
    onPersonaMessageDeleted({ personaId, channelId }) {
      if (!store) return false;
      const until = store.mutes.set(muteScope({ personaId, channelId }), clock.now() + killMs);
      log.info('message de bot supprimé : persona muette dans le salon', { persona: personaId, channel: channelId, until });
      return true;
    },

    /**
     * §17.7: the twin adds 🛑/❌ on his persona's message → that persona is muted in the channel.
     * @param {{ channelId: string, authorPersonaId: PersonaId|null, userId: string, key: string, add: boolean }} o
     */
    onReaction({ channelId, authorPersonaId, userId, key, add }) {
      if (!store || !add || !authorPersonaId || !isStopKey(key)) return false;
      const twin = people.twinOf(authorPersonaId);
      const who = people.classify(userId);
      if (!twin || who.kind !== 'human' || who.personId !== twin.personId) return false;
      const until = store.mutes.set(muteScope({ personaId: authorPersonaId, channelId }), clock.now() + killMs);
      log.info('réaction stop du jumeau : persona muette dans le salon', { persona: authorPersonaId, channel: channelId, until });
      return true;
    },

    /**
     * §13.2: text of a budget level change for the control channel.
     * @param {{ level: number, prev: number, usdToday: number, dailyUsd: number }} ev
     */
    budgetAnnouncement(ev) {
      const effect = ['normal', 'bavardage × 0,5', 'réponses adressées seulement', 'LLM coupé'][ev.level] ?? `palier ${ev.level}`;
      const dir = ev.level > ev.prev ? 'monte' : 'descend';
      return `budget LLM : le palier ${dir} à ${ev.level} (${effect}) · ${ev.usdToday.toFixed(2)} $ dépensés sur ${ev.dailyUsd.toFixed(2)} $ aujourd'hui`;
    },

    info,
  };
}

/** @typedef {ReturnType<typeof createAdmin>} Admin */

module.exports = {
  createAdmin, parseCommand, parseDuration, formatDuration, parseInfoRequest, isKillPhrase, parseMessageRef,
  readModeOverrides, isStopKey, MODE_OVERRIDE_KEY, COMMANDS,
};
