'use strict';
/**
 * Transcript rendering (SPEC §6.3): one shared, labelled, timestamped French script, written for a viewer
 * persona and placed inside the final user message. Live bot lines are labels ("Camille (toi)"), never
 * `assistant` turns. The header and twin line around it are the prompt builder's (§10.3): see headerLine.
 *
 *   — 25 min plus tard —
 *   [21:17] Alex : qqn a vu le trailer du dlc
 *   [21:20] Sam ↪ Alex « [lien youtube : « Silksong… » » : ça a l'air éclaté   (réactions : 💀×2)
 *
 * - `↪ Cible « extrait »` only when the reply target is not the turn immediately before;
 * - reactions only on turns from the last 30 min with ≥ 2 reactions in total;
 * - gap markers from 15 min; times in Europe/Paris (Intl);
 * - window: newest ≤ 40 turns and ≤ 1,400 tokens, cut on turn boundaries; pinned turns (the claim's anchor,
 *   turns addressing the viewer) stay, labelled " (plus haut)" when they fall outside the window, with a
 *   "[…]" line where turns were skipped;
 * - deleted turns, commands, external-bot output and empty turns are never rendered; > 300 chars → "…".
 */
const { clip, pinText } = require('./normalize');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').TurnReplyRef} TurnReplyRef */
/** @typedef {import('./people').People} People */
/** @typedef {import('./people').Viewer} Viewer */

const DEFAULT_TZ = 'Europe/Paris';
const MIN_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * @typedef {object} RenderOptions
 * @property {Viewer} viewer  persona the transcript is written for (null: neutral render, e.g. summaries)
 * @property {People} people
 * @property {string} [tz]  default Europe/Paris
 * @property {number} [now]  UTC ms; default: the newest turn
 * @property {number} [maxTokens]  default 1,400 (config transcript.promptTokens)
 * @property {number} [maxTurns]  default 40 (config transcript.promptTurns)
 * @property {Iterable<string>} [pinIds]  turn ids that must stay (claim anchor, turns addressing the viewer)
 * @property {(id: string) => Turn|null|undefined} [lookup]  reply targets outside `turns` (e.g. transcript.get)
 * @property {number} [gapMarkerMin]  default 15 (config transcript.gapMarkerMin)
 * @property {number} [reactionsMaxAgeMin]  default 30
 * @property {number} [maxChars]  default 300
 */

/**
 * @typedef {object} LineOptions
 * @property {People} people
 * @property {Viewer} viewer
 * @property {string} tz
 * @property {number} now
 * @property {number} gapMarkerMin
 * @property {number} reactionsMaxAgeMin
 * @property {number} maxChars
 * @property {boolean} showReactions
 * @property {Map<string, Turn>} byId
 * @property {((id: string) => Turn|null|undefined)|undefined} lookup
 */

const EXCERPT_CHARS = 50;
const PIN_RE = /^\[.* a épinglé un message\]$/u;
/** Under this gap, a change of calendar day still reads as "N min / N h plus tard" (a chat going past midnight). */
const DAY_GAP_MIN_MS = 6 * 3_600_000;

/** @type {Map<string, Intl.DateTimeFormat>} */
const formats = new Map();

/**
 * @param {string} tz
 * @param {'time'|'ymd'|'long'} kind
 */
function fmt(tz, kind) {
  const key = `${tz}|${kind}`;
  let f = formats.get(key);
  if (!f) {
    /** @type {Intl.DateTimeFormatOptions} */
    const opts = kind === 'time' ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
      : kind === 'ymd' ? { year: 'numeric', month: 'numeric', day: 'numeric' }
        : { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' };
    f = new Intl.DateTimeFormat('fr-FR', { ...opts, timeZone: tz });
    formats.set(key, f);
  }
  return f;
}

/** "21:42" in the time zone. @param {number} ts @param {string} [tz] */
function hhmm(ts, tz = DEFAULT_TZ) {
  return fmt(tz, 'time').format(ts);
}

/** Local calendar day number (days since 1970-01-01 of the local date). @param {number} ts @param {string} tz */
function dayNumber(ts, tz) {
  /** @type {Record<string, number>} */
  const p = {};
  for (const part of fmt(tz, 'ymd').formatToParts(ts)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Math.round(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS);
}

/** Token estimate used for every budget: chars / 3.6. @param {string} s */
function estimateTokens(s) {
  return Math.ceil(s.length / 3.6);
}

/**
 * "— 25 min plus tard —", "— 2 h 30 plus tard —", "— le lendemain —", "— 3 jours plus tard —", or null under
 * the threshold. Days are calendar days in the time zone, counted only for gaps of 6 h or more: 23:50 → 00:10
 * is "20 min plus tard", not "le lendemain".
 * @param {number} prevTs
 * @param {number} ts
 * @param {string} [tz]
 * @param {number} [minMin] threshold in minutes (default 15)
 * @returns {string|null}
 */
function gapMarker(prevTs, ts, tz = DEFAULT_TZ, minMin = 15) {
  const gap = ts - prevTs;
  if (!(gap >= minMin * MIN_MS)) return null;
  const days = gap >= DAY_GAP_MIN_MS ? dayNumber(ts, tz) - dayNumber(prevTs, tz) : 0;
  if (days >= 2) return `— ${days} jours plus tard —`;
  if (days === 1) return '— le lendemain —';
  const min = Math.round(gap / MIN_MS);
  if (min < 60) return `— ${min} min plus tard —`;
  const h = Math.floor(min / 60);
  const m = Math.round((min % 60) / 5) * 5;
  if (m === 0) return `— ${h} h plus tard —`;
  if (m === 60) return `— ${h + 1} h plus tard —`;
  return `— ${h} h ${String(m).padStart(2, '0')} plus tard —`;
}

/**
 * Rendered at all: not deleted, not a command or external-bot output, not empty.
 * @param {Turn} t
 */
function isRenderable(t) {
  return !t.deleted && !t.isCommand && t.text.trim() !== '';
}

/** One line per Discord message: inner line breaks become " / ". @param {string} s */
function flat(s) {
  return s.replace(/\s*\n+\s*/g, ' / ').trim();
}

/** @param {string} s @param {number} max */
function truncate(s, max) {
  const cps = [...s];
  return cps.length <= max ? s : cps.slice(0, max).join('').trimEnd() + '…';
}

/** Reply excerpt cut on a word boundary. @param {string} s @param {number} n */
function shortExcerpt(s, n) {
  const f = s.replace(/\s+/g, ' ').trim();
  const cps = [...f];
  if (cps.length <= n) return f;
  const cut = cps.slice(0, n - 1).join('');
  const sp = cut.lastIndexOf(' ');
  return (sp > n / 2 ? cut.slice(0, sp) : cut).trimEnd() + '…';
}

/**
 * G15: a turn's text as the viewer reads it (People.viewText: the « Prénom (bot) » of a mention of a persona bot becomes
 * the viewer's label of it, « Prénom » or « Prénom (toi) »; a neutral viewer reads it as stored).
 * @param {string} text @param {LineOptions} o
 */
function viewed(text, o) {
  return typeof o.people.viewText === 'function' ? o.people.viewText(text, o.viewer) : text;
}

/**
 * G15 review: a persona viewer of a window where a persona bot and its human both are reads that bot as « Prénom (bot) »
 * (People.twinsHereIn); a viewer that already says it (twinsHere) or a neutral one is kept.
 * @param {Viewer} viewer @param {readonly Turn[]} turns @param {People} people
 * @returns {Viewer}
 */
function withTwinsHere(viewer, turns, people) {
  if (!viewer || typeof people.twinsHereIn !== 'function') return viewer;
  if (typeof viewer !== 'string' && (viewer.twinsHere || !viewer.personaId)) return viewer;
  const personaId = typeof viewer === 'string' ? viewer : viewer.personaId;
  const twinsHere = people.twinsHereIn(turns, personaId);
  return twinsHere.size ? { ...(typeof viewer === 'string' ? {} : viewer), personaId, twinsHere } : viewer;
}

/** @param {readonly Turn[]} turns */
function chronological(turns) {
  return [...turns].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
}

/**
 * @param {Turn} t
 * @param {LineOptions} o
 */
function reactionsSuffix(t, o) {
  if (!o.showReactions || o.now - t.ts > o.reactionsMaxAgeMin * MIN_MS) return '';
  const rs = t.reactions.filter((r) => r.count > 0);
  if (rs.reduce((s, r) => s + r.count, 0) < 2) return '';
  const parts = [...rs].sort((a, b) => b.count - a.count).map((r) => (r.count > 1 ? `${r.key}×${r.count}` : r.key));
  return `   (réactions : ${parts.join(', ')})`;
}

/**
 * " ↪ Alex « extrait »" (empty when nothing is known about the target).
 * @param {TurnReplyRef} ref
 * @param {LineOptions} o
 */
function replyArrow(ref, o) {
  const target = o.byId.get(ref.id) ?? o.lookup?.(ref.id) ?? null;
  const who = target ? o.people.authorLabel(target.author, o.viewer) : ref.authorId ? o.people.label(ref.authorId, o.viewer) : '';
  let ex = '';
  if (target?.deleted) ex = '(supprimé)';
  else if (target) ex = target.isCommand ? '' : shortExcerpt(flat(viewed(target.text, o)), EXCERPT_CHARS);
  else if (ref.excerpt) ex = shortExcerpt(viewed(ref.excerpt, o), EXCERPT_CHARS);
  if (!who && !ex) return '';
  return ` ↪${who ? ` ${who}` : ''}${ex ? ` « ${ex} »` : ''}`;
}

/**
 * @param {Turn} t
 * @param {Turn|null} prevShown the turn rendered right before, if it is also the previous visible turn
 * @param {boolean} above pinned turn shown outside the window
 * @param {LineOptions} o
 */
function turnLine(t, prevShown, above, o) {
  const time = `[${hhmm(t.ts, o.tz)}]`;
  if (t.author.kind === 'system') {
    // normalize wrote the pin with the neutral label: give it the viewer's "(toi)" / "(le vrai)"
    const text = PIN_RE.test(t.text) ? pinText(o.people.authorLabel(t.author, o.viewer)) : t.text;
    return `${time} ${flat(text)}`;
  }
  const label = o.people.authorLabel(t.author, o.viewer) + (above ? ' (plus haut)' : '');
  const arrow = t.replyTo && t.replyTo.id !== prevShown?.id ? replyArrow(t.replyTo, o) : '';
  return `${time} ${label}${arrow} : ${truncate(flat(viewed(t.text, o)), o.maxChars)}${reactionsSuffix(t, o)}`;
}

/**
 * Lines for the visible turns at `indices` (ascending), with gap markers against the previous visible turn
 * and "[…]" where visible turns were skipped.
 * @param {Turn[]} vis chronological renderable turns
 * @param {number[]} indices
 * @param {Set<number>} above indices rendered with " (plus haut)"
 * @param {LineOptions} o
 */
function compose(vis, indices, above, o) {
  /** @type {string[]} */
  const lines = [];
  let prev = -1;
  for (const i of indices) {
    if (prev >= 0 && i > prev + 1) lines.push('[…]');
    if (i > 0) {
      const g = gapMarker(vis[i - 1].ts, vis[i].ts, o.tz, o.gapMarkerMin);
      if (g) lines.push(g);
    }
    lines.push(turnLine(vis[i], prev === i - 1 && i > 0 ? vis[i - 1] : null, above.has(i), o));
    prev = i;
  }
  return lines;
}

/**
 * @param {readonly Turn[]} turns chronological candidates (e.g. transcript.window(), or the whole ring)
 * @param {RenderOptions} opts
 * @returns {{ text: string, tokens: number }}
 */
function render(turns, opts) {
  const vis = chronological(turns.filter(isRenderable));
  if (!vis.length) return { text: '', tokens: 0 };
  const maxTurns = opts.maxTurns ?? 40;
  const maxTokens = opts.maxTokens ?? 1400;
  const pins = new Set(opts.pinIds ?? []);
  /** @type {LineOptions} */
  const o = {
    people: opts.people,
    viewer: withTwinsHere(opts.viewer, vis, opts.people),
    tz: opts.tz ?? DEFAULT_TZ,
    now: opts.now ?? vis[vis.length - 1].ts,
    gapMarkerMin: opts.gapMarkerMin ?? 15,
    reactionsMaxAgeMin: opts.reactionsMaxAgeMin ?? 30,
    maxChars: opts.maxChars ?? 300,
    showReactions: true,
    byId: new Map(turns.map((t) => [t.id, t])),
    lookup: opts.lookup,
  };
  // Drop the oldest window turn until the text fits; the newest turn always stays.
  for (let start = Math.max(0, vis.length - maxTurns); ; start++) {
    /** @type {number[]} */
    const above = [];
    for (let i = 0; i < start; i++) if (pins.has(vis[i].id)) above.push(i);
    const indices = [...above];
    for (let i = start; i < vis.length; i++) indices.push(i);
    const text = compose(vis, indices, new Set(above), o).join('\n');
    const tokens = estimateTokens(text);
    if (tokens <= maxTokens || start >= vis.length - 1) return { text, tokens };
  }
}

/**
 * Context of a retrieval shot (§10.3, §11.1): ≤ 4 corpus turns, the viewer PERSON's own lines labelled "(toi)".
 * No window, pins or reactions.
 * @param {readonly Turn[]} turns
 * @param {string|null} viewerPersonId
 * @param {People} people
 * @param {string} [tz]
 */
function renderShotContext(turns, viewerPersonId, people, tz = DEFAULT_TZ) {
  const vis = chronological(turns.filter(isRenderable));
  /** @type {LineOptions} */
  const o = {
    people,
    viewer: { personId: viewerPersonId },
    tz,
    now: 0,
    gapMarkerMin: 15,
    reactionsMaxAgeMin: 0,
    maxChars: 300,
    showReactions: false,
    byId: new Map(turns.map((t) => [t.id, t])),
    lookup: undefined,
  };
  return compose(vis, vis.map((_, i) => i), new Set(), o).join('\n');
}

/**
 * "[maintenant — #spam-de-bots · vendredi 9 octobre 2026 · 21:42]" (§6.3, §10.3).
 * @param {string} channelName
 * @param {number} now
 * @param {string} [tz]
 */
function headerLine(channelName, now, tz = DEFAULT_TZ) {
  return `[maintenant — #${clip(channelName, 60)} · ${fmt(tz, 'long').format(now)} · ${hhmm(now, tz)}]`;
}

/**
 * French duration for the prompt cues (twin line, opener, late answer): "25 min", "3 h", "3 jours", "2 semaines".
 * @param {number} ms
 */
function frDuration(ms) {
  const min = Math.round(ms / MIN_MS);
  if (min < 1) return 'quelques secondes';
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h`;
  const d = Math.round(h / 24);
  if (d < 14) return d === 1 ? '1 jour' : `${d} jours`;
  if (d < 60) return `${Math.round(d / 7)} semaines`;
  if (d < 365) return `${Math.round(d / 30)} mois`;
  const y = Math.round(d / 365);
  return y === 1 ? 'un an' : `${y} ans`;
}

module.exports = {
  render,
  renderShotContext,
  gapMarker,
  estimateTokens,
  isRenderable,
  headerLine,
  frDuration,
  hhmm,
};
