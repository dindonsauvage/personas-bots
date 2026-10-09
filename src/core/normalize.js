'use strict';
/**
 * Message normalization (SPEC §6.2). `fromDiscord` (live, a discord.js Message, duck-typed) and `fromExport`
 * (a DiscordChatExporter JSON message, offline pipeline) both reduce their input to one RawMessage; the same
 * rules then build the Turn, so the text the bots see live is exactly the text the pipeline mined.
 *
 * - System messages other than pins are dropped: both functions then return null.
 * - `media[].label` is the exact placeholder written into `text` (e.g. "[gif : crying cat]").
 * - Unknown users' display names are remembered in People (labels for people outside people.json).
 */
const { compileLexicons } = require('./lexicons');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').TurnMedia} TurnMedia */
/** @typedef {import('../types').TurnReaction} TurnReaction */
/** @typedef {import('../types').TurnAuthor} TurnAuthor */
/** @typedef {import('../types').TurnReplyRef} TurnReplyRef */
/** @typedef {import('./people').People} People */

const LEX = compileLexicons();
const DEFAULT_TZ = 'Europe/Paris';

// ───────────────────────────── folding ─────────────────────────────

const MARKS = /\p{M}/gu;
const APOSTROPHES = /[’‘ʼ´]/g;
const ODD_SPACES = new RegExp(`[${String.fromCharCode(0xa0, 0x2007, 0x202f)}]`, 'g'); // no-break spaces (French "?" spacing)

/**
 * foldText plus a case-preserving twin of the same length (char-aligned), for case-sensitive aliases.
 * Folding: NFD without combining marks, lowercase, curly apostrophes → ', non-breaking spaces → space,
 * runs of ≥ 3 identical characters collapsed to 2.
 * @param {string} s
 * @returns {{ folded: string, cased: string }}
 */
function foldPair(s) {
  const base = String(s ?? '').normalize('NFD').replace(MARKS, '').replace(APOSTROPHES, "'").replace(ODD_SPACES, ' ');
  let folded = '';
  let cased = '';
  let prev = '';
  let run = 0;
  for (const ch of base) {
    let low = ch.toLowerCase();
    if (low.length !== ch.length) low = low.normalize('NFD').replace(MARKS, '');
    run = low === prev ? run + 1 : 1;
    prev = low;
    if (run > 2) continue;
    folded += low;
    cased += low.length === ch.length ? ch : low;
  }
  return { folded, cased };
}

/**
 * Lowercase, accents stripped (NFD), ≥ 3 repeated characters collapsed to 2 ("mdrrrr" → "mdrr").
 * Also maps curly apostrophes to ' and non-breaking spaces to a space. Idempotent.
 * @param {string} s
 */
function foldText(s) {
  return foldPair(s).folded;
}

/**
 * Bot command (§6.2): `^[!$%?;/.]\w`, `m!` or a known prefix (lexicons/commandPrefixes.json), leading spaces ignored.
 * @param {string} text raw message text
 */
function isCommand(text) {
  return LEX.isCommand(String(text ?? ''));
}

// ───────────────────────────── small text helpers ─────────────────────────────

/**
 * Single line, at most n characters (code points) including the final "…".
 * @param {string} s
 * @param {number} n
 */
function clip(s, n) {
  const flat = String(s ?? '').replace(/\s+/g, ' ').trim();
  const cps = [...flat];
  if (cps.length <= n) return flat;
  return cps.slice(0, Math.max(0, n - 1)).join('').trimEnd() + '…';
}

/**
 * Like clip, but at most n UTF-16 code units (String#length, what the zod `max` of TurnSchema counts), so an
 * emoji-heavy reply excerpt still fits "≤ 80 chars"; never splits a surrogate pair.
 * @param {string} s
 * @param {number} n
 */
function clipUnits(s, n) {
  const flat = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= n) return flat;
  let out = '';
  for (const cp of flat) {
    if (out.length + cp.length > n - 1) break;
    out += cp;
  }
  return out.trimEnd() + '…';
}

/** @param {string} s */
function decodeSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** @param {string} name file name or URL path @returns {string} lowercase extension without the dot */
function extOf(name) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name);
  return m ? m[1].toLowerCase() : '';
}

/** @param {string} path */
function basename(path) {
  const segs = path.split('/').filter(Boolean);
  return decodeSafe(segs[segs.length - 1] ?? '');
}

/** @type {Map<string, Intl.DateTimeFormat>} */
const dateFormats = new Map();
/** @param {string} tz */
function dateFormat(tz) {
  let f = dateFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('fr-FR', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });
    dateFormats.set(tz, f);
  }
  return f;
}

// ───────────────────────────── file names and media placeholders ─────────────────────────────

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'jfif', 'webp', 'bmp', 'heic', 'heif', 'avif', 'tif', 'tiff']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'wmv', 'flv', '3gp']);
const AUDIO_EXT = new Set(['mp3', 'ogg', 'oga', 'opus', 'wav', 'm4a', 'flac', 'aac', 'wma']);

const GENERIC_NAME = /^(?:image|img|unknown|video|vid|file|fichier|photo|picture|pic|screenshot|screen|capture|clip|attachment|voice-message|audio|message|tenor|giphy|download|temp|untitled|sans[ _-]?titre)(?:[\s_()-]*\d+)*$/i;
const CAMERA_NAME = /^(?:img|vid|pxl|dsc|dscn|dcim|mvimg|screenshot|screen ?shot|capture|snapchat|whatsapp|signal|received|photo|image|video|record|rec|enregistrement|trim|lv)[\s_-]/i;

/**
 * A file name worth showing (§6.2): not `image.png`, `IMG_123`, a hash, a date or a random id.
 * @param {string} base file name without extension
 */
function meaningfulName(base) {
  const b = base.trim();
  if (!b || GENERIC_NAME.test(b) || CAMERA_NAME.test(b)) return false;
  if (/^[\d\s_.,()-]+$/.test(b)) return false;
  if (/^[0-9a-f]{8,}$/i.test(b.replace(/-/g, ''))) return false;
  if ((b.match(/\p{L}/gu) ?? []).length < 3) return false;
  const oneToken = !/[\s_.-]/.test(b);
  if (oneToken && b.length >= 10 && /\d/.test(b)) return false;
  if (oneToken && b.length >= 12 && /[a-z]/.test(b) && /[A-Z]/.test(b.slice(1))) return false;
  return true;
}

/** @param {string} base */
function nameLabel(base) {
  return clip(base.replace(/[_.+]+/g, ' ').replace(/-+/g, ' '), 40);
}

/**
 * @typedef {object} RawAttachment
 * @property {string} name
 * @property {string} url
 * @property {string|null} contentType
 * @property {boolean} isVoice
 */

/**
 * @param {RawAttachment} a
 * @returns {TurnMedia}
 */
function attachmentPlaceholder(a) {
  const spoiler = /^SPOILER_/i.test(a.name);
  const name = a.name.replace(/^SPOILER_/i, '') || 'fichier';
  const ext = extOf(name);
  const ct = (a.contentType ?? '').toLowerCase();
  const base = name.replace(/\.[^.]+$/, '');
  const nice = meaningfulName(base) ? nameLabel(base) : null;
  /** @type {TurnMedia} */
  let m;
  if (a.isVoice) m = { kind: 'audio', label: '[vocal]' };
  else if (ct === 'image/gif' || ext === 'gif') m = { kind: 'gif', label: nice ? `[gif : ${nice}]` : '[gif]' };
  else if (ct.startsWith('image/') || IMAGE_EXT.has(ext)) m = { kind: 'image', label: nice ? `[image : ${nice}]` : '[image]' };
  else if (ct.startsWith('video/') || VIDEO_EXT.has(ext)) m = { kind: 'video', label: '[vidéo]' };
  else if (ct.startsWith('audio/') || AUDIO_EXT.has(ext)) m = { kind: 'audio', label: nice ? `[audio : ${nice}]` : '[audio]' };
  else m = { kind: 'file', label: `[fichier : ${clip(name, 60)}]` };
  return spoiler ? { kind: m.kind, label: `||${m.label}||` } : m;
}

// ───────────────────────────── links ─────────────────────────────

/**
 * @typedef {object} RawEmbed
 * @property {string|null} type  Discord embed type (live); null in exports, which do not carry it
 * @property {string|null} url
 * @property {string} title
 * @property {string} description
 */

const GIF_HOST = /(?:^|\.)(?:tenor\.com|tenor\.co|giphy\.com|klipy\.com)$/;
const YOUTUBE_HOST = /^(?:youtube\.com|music\.youtube\.com|youtu\.be|youtube-nocookie\.com)$/;
const TWITTER_HOST = /^(?:twitter\.com|x\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com|nitter\.[a-z.]+)$/;
const DISCORD_CDN = /^(?:cdn\.discordapp\.com|media\.discordapp\.net)$/;
const DISCORD_APP = /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/;

/** @param {string} hostname */
function shortHost(hostname) {
  return hostname.toLowerCase().replace(/^(?:www|m|mobile)\./, '');
}

/** @param {URL} u @param {string} host */
function youtubeId(u, host) {
  if (!YOUTUBE_HOST.test(host)) return null;
  if (host === 'youtu.be') return u.pathname.split('/')[1] || null;
  const v = u.searchParams.get('v');
  if (v) return v;
  const m = /^\/(?:shorts|embed|live|v)\/([^/?#]+)/.exec(u.pathname);
  return m ? m[1] : null;
}

/**
 * Comparison key of a URL, so that `youtu.be/x` in the text finds the embed of `youtube.com/watch?v=x`.
 * @param {string} raw
 */
function urlKey(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return raw.toLowerCase();
  }
  const host = shortHost(u.hostname);
  const yt = youtubeId(u, host);
  if (yt) return `yt:${yt}`;
  const tw = TWITTER_HOST.test(host) ? /\/status(?:es)?\/(\d+)/.exec(u.pathname) : null;
  if (tw) return `tw:${tw[1]}`;
  return host + decodeSafe(u.pathname).replace(/\/+$/, '').toLowerCase();
}

/** @param {string} slug */
function slugWords(slug) {
  const words = slug.replace(/[-_+.]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\s*\bgif\b$/i, '').trim();
  return words.split(' ').filter(Boolean).slice(0, 8).join(' ');
}

/**
 * Words of a GIF URL: tenor.com/view/crying-cat-gif-123 → "crying cat".
 * @param {URL} u
 * @param {string} host
 */
function gifWords(u, host) {
  const segs = u.pathname.split('/').filter(Boolean).map(decodeSafe);
  const after = (/** @type {string[]} */ keys) => {
    const i = segs.findIndex((s) => keys.includes(s));
    return i >= 0 ? segs[i + 1] ?? '' : '';
  };
  let slug = '';
  if (/^(?:tenor\.com|tenor\.co)$/.test(host)) {
    slug = after(['view']).replace(/-gif-\d+$/i, '').replace(/-\d+$/, '');
  } else if (host === 'giphy.com') {
    const s = after(['gifs', 'stickers']);
    slug = s.includes('-') ? s.replace(/-(?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{6,}$/, '') : '';
  } else if (host === 'klipy.com') {
    slug = after(['gifs', 'gif', 'stickers']).replace(/-\d+$/, '');
  } else {
    const file = (segs[segs.length - 1] ?? '').replace(/\.[a-z0-9]+$/i, '');
    if (!/^(?:tenor|giphy|giphy-downsized|source|\d+[a-z]?)$/i.test(file) && meaningfulName(file)) slug = file;
  }
  return slugWords(slug);
}

/** @param {string|undefined} title */
function gifTitleWords(title) {
  if (!title) return '';
  return clip(title.replace(/\s*[-|]\s*(?:discover|find|share).*$/i, '').replace(/\bgifs?\b/gi, ''), 60);
}

/**
 * Embed text without its own links (tweets end with t.co URLs), on one line, ≤ n chars.
 * @param {string|null|undefined} s
 * @param {number} n
 */
function embedText(s, n) {
  return s ? clip(s.replace(/\[([^\]\n]*)\]\(\s*<?https?:\/\/[^\s)]*>?\s*\)/g, '$1').replace(/https?:\/\/\S+/g, ''), n) : '';
}

/**
 * @param {string} head e.g. "lien youtube"
 * @param {string|null|undefined} title
 */
function titled(head, title) {
  const t = embedText(title, 60);
  return t ? `[${head} : « ${t} »]` : `[${head}]`;
}

/**
 * Placeholder of one URL found in the text (§6.2); the bare URL collapses into it.
 * @param {string} url
 * @param {RawEmbed|null} embed the embed Discord built for this URL, if any
 * @param {string|null} maskText text of a masked link [texte](url)
 * @returns {TurnMedia}
 */
function linkPlaceholder(url, embed, maskText) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return { kind: 'link', label: '[lien]' };
  }
  const host = shortHost(u.hostname);
  const ext = extOf(u.pathname);
  if (GIF_HOST.test(host) || embed?.type === 'gifv') {
    const words = gifWords(u, host) || gifTitleWords(embed?.title);
    return { kind: 'gif', label: words ? `[gif : ${words}]` : '[gif]' };
  }
  if (DISCORD_CDN.test(host)) {
    return attachmentPlaceholder({ name: basename(u.pathname) || 'fichier', url, contentType: null, isVoice: false });
  }
  if (YOUTUBE_HOST.test(host)) return { kind: 'link', label: titled('lien youtube', embed?.title || maskText) };
  if (TWITTER_HOST.test(host)) {
    const t = embedText(embed?.description, 100) || embedText(embed?.title, 100);
    return { kind: 'link', label: t ? `[tweet : « ${t} »]` : '[tweet]' };
  }
  if (DISCORD_APP.test(host) && u.pathname.startsWith('/channels/')) return { kind: 'link', label: '[lien message discord]' };
  if (ext === 'gif') return { kind: 'gif', label: '[gif]' };
  if (IMAGE_EXT.has(ext) || embed?.type === 'image') return { kind: 'image', label: '[image]' };
  if (VIDEO_EXT.has(ext)) return { kind: 'video', label: '[vidéo]' };
  return { kind: 'link', label: titled(`lien ${host}`, embed?.title || maskText) };
}

/**
 * Masked link [texte](url), suppressed-embed link <url>, or bare URL.
 * Group 1/2: masked text/url; group 3: <url>; group 4: bare url.
 */
const LINK_RE = /\[([^\]\n]{1,200})\]\(\s*<?(https?:\/\/[^\s)<>]+)>?\s*\)|<(https?:\/\/[^\s<>]+)>|(https?:\/\/[^\s<>]+)/g;

/**
 * Splits trailing punctuation or markup off a bare URL ("…/x)." in a sentence, "||" of a spoiler).
 * @param {string} url
 * @returns {[string, string]} [url, tail]
 */
function splitUrlTail(url) {
  let end = url.length;
  for (;;) {
    const c = url[end - 1];
    if (/[.,;:!?'"»*_~|]/.test(c)) end--;
    else if (c === ')' && !url.slice(0, end).includes('(')) end--;
    else break;
  }
  return [url.slice(0, end), url.slice(end)];
}

// ───────────────────────────── raw message (shared by both sources) ─────────────────────────────

/**
 * @typedef {object} RawContent
 * @property {string} content
 * @property {RawAttachment[]} attachments
 * @property {RawEmbed[]} embeds
 * @property {string[]} stickers
 * @property {string|null} poll  question text
 */

/** @typedef {'default'|'reply'|'pin'|'command'|'drop'} RawKind */

/**
 * @typedef {RawContent & {
 *   id: string, channelId: string, guildId: string, parentId: string|null, ts: number, editedTs: number|null,
 *   kind: RawKind,
 *   author: { id: string, isBot: boolean, isWebhook: boolean, name: string|null },
 *   reference: { messageId: string, forward: boolean } | null,
 *   forwarded: RawContent|null,
 *   reactions: TurnReaction[],
 *   mentionNames: [string, string][],
 *   replyAuthorId: string|null,
 *   interaction: boolean,
 *   nonce: string|null,
 * }} RawMessage
 */

/**
 * @typedef {object} NormalizeCtx
 * @property {People} people
 * @property {string} [guildId]
 * @property {{ id?: string, roles?: { cache?: { get(id: string): { name?: string }|undefined } } }|null} [guild]
 * @property {Map<string, string>|Record<string, string>} [channelNames]  channel id → name, for <#id>
 * @property {Map<string, string>|Record<string, string>} [roleNames]  role id → name, for <@&id>
 * @property {(id: string) => Turn|null|undefined} [lookup]  reply targets (e.g. transcript.get); gives the excerpt
 * @property {string} [tz]  for <t:…> timestamps (default Europe/Paris)
 */

/**
 * @param {Map<string, string>|Record<string, string>|undefined} m
 * @param {string} id
 * @returns {string|undefined}
 */
function lookupName(m, id) {
  if (!m) return undefined;
  if (m instanceof Map) return m.get(id);
  return Object.hasOwn(m, id) ? m[id] : undefined;
}

const INLINE_RE = /<@!?(\d+)>|<@&(\d+)>|<#(\d+)>|<a?:(\w+):\d+>|<t:(-?\d+)(?::[tTdDfFR])?>|<\/([\w -]+):\d+>/g;

/**
 * Mentions, roles, channels, custom emojis, timestamps and slash-command mentions of a text segment.
 * @param {string} s
 * @param {NormalizeCtx} ctx
 */
function inline(s, ctx) {
  return s.replace(INLINE_RE, (whole, userId, roleId, chanId, emoji, unix, slash) => {
    if (userId) return `@${ctx.people.label(userId, null)}`;
    if (roleId) {
      const name = lookupName(ctx.roleNames, roleId) ?? ctx.guild?.roles?.cache?.get(roleId)?.name;
      return `@${name || 'rôle'}`;
    }
    if (chanId) return `#${lookupName(ctx.channelNames, chanId) || 'salon'}`;
    if (emoji) return `:${emoji}:`;
    if (unix) {
      const ms = Number(unix) * 1000;
      return Number.isFinite(ms) ? dateFormat(ctx.tz ?? DEFAULT_TZ).format(ms) : whole;
    }
    if (slash) return `/${slash}`;
    return whole;
  });
}

/**
 * Prompt-facing text and media of a message body (§6.2).
 * @param {RawContent} rc
 * @param {NormalizeCtx} ctx
 * @returns {{ text: string, media: TurnMedia[] }}
 */
function renderContent(rc, ctx) {
  /** @type {TurnMedia[]} */
  const media = [];
  const embeds = rc.embeds.map((e) => ({ e, key: e.url ? urlKey(e.url) : null, used: false }));
  /** @param {string} url */
  const takeEmbed = (url) => {
    const key = urlKey(url);
    const hit = embeds.find((x) => !x.used && x.key === key);
    if (!hit) return null;
    hit.used = true;
    return hit.e;
  };

  /** @type {string[]} */
  const pieces = [];
  let last = 0;
  for (const m of rc.content.matchAll(LINK_RE)) {
    const start = m.index ?? 0;
    pieces.push(inline(rc.content.slice(last, start), ctx));
    let url;
    let tail = '';
    /** @type {string|null} */
    let maskText = null;
    if (m[2] !== undefined) {
      maskText = m[1];
      url = m[2];
    } else if (m[3] !== undefined) {
      url = m[3];
    } else {
      [url, tail] = splitUrlTail(m[4]);
    }
    const ph = linkPlaceholder(url, takeEmbed(url), maskText);
    media.push(ph);
    pieces.push(ph.label + tail);
    last = start + m[0].length;
  }
  pieces.push(inline(rc.content.slice(last), ctx));

  /** @type {string[]} */
  const extra = [];
  for (const a of rc.attachments) {
    const ph = attachmentPlaceholder(a);
    media.push(ph);
    extra.push(ph.label);
  }
  for (const name of rc.stickers) {
    const ph = /** @type {TurnMedia} */ ({ kind: 'sticker', label: `[sticker : ${clip(name, 40) || '?'}]` });
    media.push(ph);
    extra.push(ph.label);
  }
  if (rc.poll !== null) {
    const q = clip(rc.poll, 100);
    const ph = /** @type {TurnMedia} */ ({ kind: 'poll', label: q ? `[sondage : « ${q} »]` : '[sondage]' });
    media.push(ph);
    extra.push(ph.label);
  }
  const text = [pieces.join('').trim(), ...extra].filter(Boolean).join(' ');
  return { text, media };
}

/** @param {string} content raw */
function parseMentions(content) {
  const userIds = [...new Set([...content.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
  const roleIds = [...new Set([...content.matchAll(/<@&(\d+)>/g)].map((m) => m[1]))];
  return { userIds, roleIds, everyone: /@(?:everyone|here)\b/.test(content) };
}

/**
 * @param {People} people
 * @param {RawMessage} raw
 * @returns {TurnAuthor}
 */
function resolveAuthor(people, raw) {
  const id = raw.author.id;
  const c = people.classify(id, raw.ts);
  if (c.kind !== 'unknown') return { id, kind: c.kind, personId: c.personId, personaId: c.personaId };
  return { id, kind: raw.author.isBot || raw.author.isWebhook ? 'extbot' : 'human', personId: null, personaId: null };
}

/** Text of a pin system turn (§6.2); render.js rewrites it with the viewer's label. @param {string} label */
function pinText(label) {
  return `[${label} a épinglé un message]`;
}

/**
 * @param {RawMessage} raw
 * @param {NormalizeCtx} ctx
 * @returns {Turn|null}
 */
function buildTurn(raw, ctx) {
  if (raw.kind === 'drop') return null;
  const people = ctx.people;
  for (const [id, name] of raw.mentionNames) people.rememberName(id, name);
  if (raw.author.name) people.rememberName(raw.author.id, raw.author.name);
  const author = resolveAuthor(people, raw);

  const base = {
    id: raw.id,
    channelId: raw.channelId,
    parentId: raw.parentId,
    guildId: raw.guildId,
    seq: 0,
    ts: raw.ts,
    editedTs: raw.editedTs,
    deleted: false,
    textRaw: raw.content,
    mentions: parseMentions(raw.content),
    reactions: raw.reactions,
    nonce: raw.nonce,
  };

  if (raw.kind === 'pin') {
    return {
      ...base,
      author: { ...author, kind: 'system' },
      text: pinText(people.authorLabel(author, null)),
      replyTo: null,
      media: [],
      isCommand: false,
    };
  }

  const body = renderContent(raw, ctx);
  let text = body.text;
  const media = body.media;
  if (raw.forwarded) {
    const fw = renderContent(raw.forwarded, ctx);
    text = [text, fw.text ? `[transfert : « ${fw.text} »]` : '[transfert]'].filter(Boolean).join(' ');
    media.push(...fw.media);
  }

  /** @type {TurnReplyRef|null} */
  let replyTo = null;
  if (raw.reference && !raw.reference.forward) {
    const target = ctx.lookup?.(raw.reference.messageId) ?? null;
    replyTo = {
      id: raw.reference.messageId,
      authorId: target?.author.id ?? raw.replyAuthorId ?? null,
      excerpt: target && !target.deleted ? clipUnits(target.text, 80) : '',
    };
  }

  const command = author.kind === 'extbot' || raw.kind === 'command' || raw.interaction
    || (author.kind === 'human' && isCommand(raw.content));
  return { ...base, author, text, replyTo, media, isCommand: author.kind !== 'persona' && command };
}

// ───────────────────────────── live: discord.js ─────────────────────────────

/**
 * @template T
 * @typedef {{ values(): Iterable<T> }} Coll  a discord.js Collection, a Map or an array
 */

/**
 * @template T
 * @param {Coll<T>|null|undefined} c
 * @returns {T[]}
 */
function vals(c) {
  return c ? [...c.values()] : [];
}

/**
 * @typedef {object} DiscordEmbedLike
 * @property {{ type?: string, url?: string, title?: string, description?: string }} [data]
 * @property {string|null} [url]
 * @property {string|null} [title]
 * @property {string|null} [description]
 */

/**
 * @typedef {object} DiscordContentLike
 * @property {string|null} [content]
 * @property {Coll<{ name?: string|null, url?: string, contentType?: string|null, duration?: number|null, waveform?: string|null }>} [attachments]
 * @property {Coll<DiscordEmbedLike>} [embeds]
 * @property {Coll<{ name?: string|null }>} [stickers]
 * @property {{ has(bit: number): boolean }|number|null} [flags]
 */

/**
 * The subset of a discord.js Message that fromDiscord reads (core never imports discord.js).
 * @typedef {DiscordContentLike & {
 *   id: string, channelId: string, guildId?: string|null, type?: number,
 *   createdTimestamp: number, editedTimestamp?: number|null, nonce?: string|number|null, webhookId?: string|null,
 *   author: { id: string, bot?: boolean, username?: string, globalName?: string|null },
 *   member?: { displayName?: string|null }|null,
 *   poll?: { question?: { text?: string|null } }|null,
 *   reference?: { messageId?: string|null, type?: number|null }|null,
 *   messageSnapshots?: Coll<DiscordContentLike>,
 *   reactions?: { cache?: Coll<{ emoji: { id?: string|null, name?: string|null }, count?: number|null, users?: { cache?: Coll<{ id: string }> } }> },
 *   mentions?: { users?: Coll<{ id: string, username?: string, globalName?: string|null }>, members?: Coll<{ id: string, displayName?: string|null }>|null, repliedUser?: { id: string }|null },
 *   interaction?: unknown, interactionMetadata?: unknown,
 *   channel?: { isThread?: () => boolean, parentId?: string|null },
 * }} DiscordMessageLike
 */

const IS_VOICE_MESSAGE = 8192;
const REFERENCE_FORWARD = 1;

/** @param {number|undefined} type Discord MessageType @returns {RawKind} */
function discordTypeKind(type) {
  switch (type ?? 0) {
    case 0: return 'default';
    case 19: return 'reply';
    case 6: return 'pin';
    case 20: case 23: return 'command';
    default: return 'drop';
  }
}

/** @param {DiscordContentLike['flags']} flags @param {number} bit */
function hasFlag(flags, bit) {
  if (typeof flags === 'number') return (flags & bit) !== 0;
  return Boolean(flags?.has?.(bit));
}

/** @param {DiscordEmbedLike} e @returns {RawEmbed} */
function embedFromDiscord(e) {
  const d = e.data ?? {};
  return {
    type: d.type ?? null,
    url: e.url ?? d.url ?? null,
    title: e.title ?? d.title ?? '',
    description: e.description ?? d.description ?? '',
  };
}

/** @param {DiscordContentLike} m @returns {RawContent} */
function contentFromDiscord(m) {
  const voice = hasFlag(m.flags, IS_VOICE_MESSAGE);
  return {
    content: m.content ?? '',
    attachments: vals(m.attachments).map((a) => ({
      name: a.name || basename(a.url ?? '') || 'fichier',
      url: a.url ?? '',
      contentType: a.contentType ?? null,
      isVoice: voice || a.duration != null || a.waveform != null,
    })),
    embeds: vals(m.embeds).map(embedFromDiscord),
    stickers: vals(m.stickers).map((s) => s.name ?? ''),
    poll: null,
  };
}

/**
 * Live message → Turn (null for dropped system messages, and for an unfetched partial message without
 * author: the gateway fetches partials first).
 * @param {DiscordMessageLike} msg
 * @param {NormalizeCtx & { parentId?: string|null }} ctx  parentId overrides the thread parent read from msg.channel
 * @returns {Turn|null}
 */
function fromDiscord(msg, ctx) {
  if (!msg.author?.id) return null;
  const ref = msg.reference?.messageId ? msg.reference : null;
  const forward = ref?.type === REFERENCE_FORWARD;
  const snapshot = forward ? vals(msg.messageSnapshots)[0] ?? null : null;
  /** @type {[string, string][]} */
  const mentionNames = [];
  for (const u of vals(msg.mentions?.users)) mentionNames.push([u.id, u.globalName ?? u.username ?? '']);
  for (const mb of vals(msg.mentions?.members)) if (mb.displayName) mentionNames.push([mb.id, mb.displayName]);
  const isThread = typeof msg.channel?.isThread === 'function' && msg.channel.isThread();

  /** @type {RawMessage} */
  const raw = {
    ...contentFromDiscord(msg),
    poll: msg.poll ? msg.poll.question?.text ?? '' : null,
    id: msg.id,
    channelId: msg.channelId,
    guildId: msg.guildId ?? ctx.guild?.id ?? ctx.guildId ?? '',
    parentId: ctx.parentId !== undefined ? ctx.parentId : isThread ? msg.channel?.parentId ?? null : null,
    ts: msg.createdTimestamp,
    editedTs: msg.editedTimestamp ?? null,
    kind: discordTypeKind(msg.type),
    author: {
      id: msg.author.id,
      isBot: Boolean(msg.author.bot),
      isWebhook: Boolean(msg.webhookId),
      name: msg.member?.displayName ?? msg.author.globalName ?? msg.author.username ?? null,
    },
    reference: ref?.messageId ? { messageId: ref.messageId, forward } : null,
    forwarded: snapshot ? contentFromDiscord(snapshot) : null,
    reactions: vals(msg.reactions?.cache).map((r) => {
      const userIds = vals(r.users?.cache).map((u) => u.id);
      return { key: r.emoji.id ? `:${r.emoji.name ?? '?'}:` : r.emoji.name ?? '?', count: r.count ?? userIds.length, userIds };
    }),
    mentionNames,
    replyAuthorId: msg.mentions?.repliedUser?.id ?? null,
    interaction: Boolean(msg.interaction || msg.interactionMetadata),
    nonce: msg.nonce === null || msg.nonce === undefined ? null : String(msg.nonce),
  };
  return buildTurn(raw, ctx);
}

// ───────────────────────────── offline: DiscordChatExporter JSON ─────────────────────────────

/**
 * @typedef {object} ExportContentLike
 * @property {string} [content]
 * @property {{ fileName: string, url?: string }[]} [attachments]
 * @property {{ url?: string|null, title?: string|null, description?: string|null }[]} [embeds]
 * @property {{ name: string }[]} [stickers]
 */

/**
 * A message object of a DiscordChatExporter JSON export (the fields fromExport reads).
 * @typedef {ExportContentLike & {
 *   id: string, type?: string, timestamp: string, timestampEdited?: string|null,
 *   author: { id: string, name?: string, nickname?: string, isBot?: boolean },
 *   reactions?: { emoji: { id?: string|null, name: string }, count: number, users?: { id: string }[] }[],
 *   mentions?: { id: string, name?: string, nickname?: string }[],
 *   reference?: { messageId?: string|null, type?: string|null }|null,
 *   forwardedMessage?: ExportContentLike|null,
 *   interaction?: unknown,
 *   poll?: { question?: { text?: string|null }|string|null }|null,
 * }} ExportMessage
 */

/** @param {string|undefined} type exporter MessageKind name, or the number for kinds it does not name @returns {RawKind} */
function exportTypeKind(type) {
  switch (String(type ?? 'Default')) {
    case 'Default': case '0': return 'default';
    case 'Reply': case '19': return 'reply';
    case 'ChannelPinnedMessage': case '6': return 'pin';
    case 'ChatInputCommand': case '20': case 'ContextMenuCommand': case '23': return 'command';
    default: return 'drop';
  }
}

/**
 * Exporter timestamps carry the exporter's offset (e.g. -04:00): parsed to UTC ms. No offset → UTC.
 * @param {string} s
 */
function parseExportTs(s) {
  const iso = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`horodatage invalide dans l'export : ${String(s).slice(0, 40)}`);
  return ms;
}

/** @param {ExportContentLike} m @returns {RawContent} */
function contentFromExport(m) {
  return {
    content: m.content ?? '',
    attachments: (m.attachments ?? []).map((a) => ({
      name: a.fileName || basename(a.url ?? '') || 'fichier',
      url: a.url ?? '',
      contentType: null,
      isVoice: /^voice-message\.[a-z0-9]+$/i.test(a.fileName ?? ''),
    })),
    embeds: (m.embeds ?? []).map((e) => ({ type: null, url: e.url ?? null, title: e.title ?? '', description: e.description ?? '' })),
    stickers: (m.stickers ?? []).map((s) => s.name ?? ''),
    poll: null,
  };
}

/**
 * Exported message → Turn (null for dropped system messages).
 * @param {ExportMessage} rec
 * @param {Omit<NormalizeCtx, 'guild'> & { channel: { id: string, type?: string, categoryId?: string|null, guildId?: string }, guild?: { id?: string }|null }} ctx
 *   `channel` is the export file's `channel` object; a thread's parent is its `categoryId`.
 * @returns {Turn|null}
 */
function fromExport(rec, ctx) {
  const ref = rec.reference?.messageId ? rec.reference : null;
  const forward = ref?.type === 'Forward';
  const pollQ = rec.poll ? (typeof rec.poll.question === 'string' ? rec.poll.question : rec.poll.question?.text ?? '') : null;
  const isThread = /thread/i.test(ctx.channel.type ?? '');

  /** @type {RawMessage} */
  const raw = {
    ...contentFromExport(rec),
    poll: pollQ,
    id: rec.id,
    channelId: ctx.channel.id,
    guildId: ctx.guildId ?? ctx.guild?.id ?? ctx.channel.guildId ?? '',
    parentId: isThread ? ctx.channel.categoryId ?? null : null,
    ts: parseExportTs(rec.timestamp),
    editedTs: rec.timestampEdited ? parseExportTs(rec.timestampEdited) : null,
    kind: exportTypeKind(rec.type),
    author: {
      id: rec.author.id,
      isBot: Boolean(rec.author.isBot),
      isWebhook: false,
      name: rec.author.nickname || rec.author.name || null,
    },
    reference: ref?.messageId ? { messageId: ref.messageId, forward } : null,
    forwarded: forward && rec.forwardedMessage ? contentFromExport(rec.forwardedMessage) : null,
    reactions: (rec.reactions ?? []).map((r) => ({
      key: r.emoji.id ? `:${r.emoji.name}:` : r.emoji.name,
      count: r.count,
      userIds: (r.users ?? []).map((u) => u.id),
    })),
    mentionNames: (rec.mentions ?? []).map((u) => /** @type {[string, string]} */ ([u.id, u.nickname || u.name || ''])),
    replyAuthorId: null,
    interaction: Boolean(rec.interaction),
    nonce: null,
  };
  return buildTurn(raw, { ...ctx, guild: null });
}

module.exports = {
  fromDiscord,
  fromExport,
  foldText,
  foldPair,
  isCommand,
  clip,
  clipUnits,
  pinText,
  urlKey,
  meaningfulName,
  attachmentPlaceholder,
  linkPlaceholder,
  parseExportTs,
};
