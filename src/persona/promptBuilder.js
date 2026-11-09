'use strict';
/**
 * Prompt builder (SPEC §10): one system message, K few-shot pairs, one final user message.
 *
 *   [system]     sections A–I (A CADRE, B QUI TU ES, C COMMENT TU ÉCRIS, D CE QUE TU PENSES, E LES GENS ICI,
 *                F LORE, G MÉMOIRE, mode section, H RÈGLES, I FORMAT); empty sections are omitted
 *   [user]       shot context + cue          [assistant] the shot's real reply (parts joined by "\n")
 *   …            anchors first, then situational shots by ascending score (best last)
 *   [user]       live header + twin line + rendered transcript (§6.3) + cue
 *
 * Invariants (asserted on every build, unit-tested): strict alternation, ending on `user`; an `assistant` turn is
 * only ever a shot's real reply, never a live line (live bot lines are labels inside the final user message);
 * budgets are met by dropping sections F, D, G (in that order), then shots down to 4 (lowest-scored situational
 * first; anchors kept).
 * Also home of the French cue texts (§10.3): bucketText, reasonText, twinLine, noCommitLine, and the reply-form texts
 * (an emote alone / a GIF, drawn by the planner: they replace the length hint, in the live cue and in the shots' cues).
 */
const { render, estimateTokens, headerLine, gapMarker, frDuration } = require('../core/render');
const { foldText } = require('../core/normalize');
const { countWords, bucketOf, formOfLines, formOfPlan, emojiTokens } = require('../post/text');
const { selectBible, RECENT_TURNS, TOPIC_TURNS } = require('./bible');
const { EMOJI_MIN_P } = require('../post/idiolect');
const { talksAboutBots } = require('../post/character');

/** G14: the others' last turns the CADRE's bot line looks at (the post pipeline's meta-bot / character window). */
const BOT_TALK_TURNS = 5;

/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').Bucket} Bucket */
/** @typedef {import('../types').CtxType} CtxType */
/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').Mode} Mode */
/** @typedef {import('../types').ModeContext} ModeContext */
/** @typedef {import('../types').MemoryBlock} MemoryBlock */
/** @typedef {import('../types').Bible} Bible */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../core/people').People} People */
/** @typedef {import('./retrieval').RetrievedShot} RetrievedShot */
/** @typedef {import('../llm/types').ChatMessage} ChatMessage */

const DEFAULT_TZ = 'Europe/Paris';

// ───────────────────────────── §10.3 cue texts ─────────────────────────────

/** @type {Readonly<Record<Bucket, string>>} */
const BUCKET_TEXT = Object.freeze({
  XS: 'très court (1–3 mots)',
  S: 'court (4–8 mots)',
  M: 'moyen (9–20 mots)',
  L: 'long (21–45 mots)',
  XL: 'très long',
});

/**
 * G8 repair 2: the bucket's name before a target length (« court (environ 6 mots) »).
 * @type {Readonly<Record<Bucket, string>>}
 */
const BUCKET_NAME = Object.freeze({ XS: 'très court', S: 'court', M: 'moyen', L: 'long', XL: 'très long' });

/**
 * The length hint. G8 repair 2 (DEV check n° 2: first answers at 4.8 words under « court (4–8 mots) », 11.5 under
 * « moyen (9–20 mots) », 18 under « long (21–45 mots) », where the persons' replies of these buckets have 5.8, 12.9 and
 * 27 words on TRAIN: the model aims at the range's low end): with `words`, a target « environ N mots » (the live cue: the
 * person's mean in the bucket, styleRates.wordsByBucket; a shot: its real reply's count, so that the shots teach what
 * the number means); XS keeps its range (1–3 words, written as asked).
 * @param {Bucket} b @param {number|null} [words]
 */
const bucketText = (b, words = null) => {
  if (b === 'XS' || !Number.isFinite(words) || /** @type {number} */ (words) < 1) return BUCKET_TEXT[b] ?? BUCKET_TEXT.S;
  return `${BUCKET_NAME[b] ?? BUCKET_NAME.S} (environ ${Math.round(/** @type {number} */ (words))} mots)`;
};

/**
 * @typedef {object} ReasonOptions
 * @property {string|null} [who]  label of X (the anchor author, as the viewer sees it), e.g. "Alex"
 * @property {boolean} [whoIsTwin]  X is the persona's own twin: "le vrai Camille te parle" (§10.5)
 * @property {string} [firstName]  the persona's first name (needed with whoIsTwin)
 * @property {number|null} [durationMs]  opener: quiet time of the channel; late: time since X spoke
 * @property {string} [durationText]  the same, already in French ("2 h"); wins over durationMs
 */

/**
 * §10.3 `reason` by ctxType (no final period: the cue adds it).
 * @param {CtxType} ctxType
 * @param {ReasonOptions} [o]
 */
function reasonText(ctxType, o = {}) {
  const x = o.whoIsTwin && o.firstName ? `le vrai ${o.firstName}` : (o.who || "quelqu'un");
  const dur = o.durationText?.trim()
    || (o.durationMs !== null && o.durationMs !== undefined && o.durationMs > 0 ? frDuration(o.durationMs) : null);
  switch (ctxType) {
    case 'question_to_me': return `${x} te pose une question`;
    case 'addressed': return `${x} te parle`;
    case 'group_q': return `${x} demande au groupe`;
    case 'media': return `${x} a posté un truc`;
    case 'banter': return 'ça chambre';
    case 'opener': return `le salon est calme depuis ${dur ?? 'un moment'} ; tu lances un truc si t'en as envie`;
    case 'late': return `${x} t'a parlé il y a ${dur ?? 'un moment'}, tu reviens seulement maintenant`;
    case 'statement':
    default: return "tu rebondis si t'as un truc à dire";
  }
}

/**
 * §10.3 twin line.
 * @param {TwinState} state
 * @param {string} firstName
 * @param {{ now: number, lastPostTs?: number|null }} o
 */
function twinLine(state, firstName, { now, lastPostTs = null }) {
  if (state === 'HERE') return `Le vrai ${firstName} est là et lit.`;
  if (state === 'ELSEWHERE') return `Le vrai ${firstName} est connecté ailleurs sur le serveur.`;
  const since = lastPostTs !== null && lastPostTs <= now ? frDuration(now - lastPostTs) : 'longtemps';
  return `Le vrai ${firstName} n'a rien écrit depuis ${since}.`;
}

const NO_COMMIT_LINE = ' On te demande un truc de la vraie vie : aucun engagement.';

/**
 * G9 (G9 diag P2 §4, P3 §5: in their own thread the bots dropped the point they were making for a dry word or a
 * joke): the persona's own last message quoted (FOCUS_WORDS words at most), to continue or defend it.
 * @param {{ text: string }|null} own
 */
function ownThreadText(own) {
  if (!own) return '';
  const words = oneLine(String(own.text ?? '')).split(' ').filter(Boolean);
  if (!words.some((w) => /[\p{L}\p{N}]/u.test(w))) return '';
  const quote = words.length > FOCUS_WORDS ? `${words.slice(0, FOCUS_WORDS).join(' ')}…` : words.join(' ');
  return ` Tu disais : « ${quote} » : continue ton idée ou défends-la, sans la répéter.`;
}

/**
 * The cue's form part for the two non-text forms (the length hint otherwise). The shots' cues are computed the same
 * way from their real reply, so the model learns that an emote alone or a GIF answers these cues and nothing else
 * (smoke-2: with the length hint only, 12 % of the choices were an emote alone and 3 % a GIF, regardless of the
 * plan, and the planner's draws never met them: 0 emote alone and 0 GIF sent out of 323 cases).
 * @type {Readonly<Record<'emote'|'gif', string>>}
 */
const FORM_TEXT = Object.freeze({
  emote: 'Réponds juste par un emote, sans texte.',
  gif: 'Réponds par un GIF : [gif: description courte], seul ou avec un petit message.',
});

/** GIF favourites listed in a GIF cue; emote favourites listed in an emote cue (an emote alone; G8: no longer in the
 * cue of an emoji drawn in a reply with words). */
const GIF_FAVOURITES = 6;
const EMOTE_FAVOURITES = 6;

/**
 * The person's most used emotes (their repertoire, as idiolect keeps it: p ≥ EMOJI_MIN_P), listed in the live emote
 * cue: an emote the person never uses is dropped by idiolect (A11.2 "seulement tes propres emotes"), which left the
 * drawn reply empty (live dev run: 1 of 5 drawn emotes lost that way, then silence).
 * @param {{ emoji?: { repertoire: readonly { key: string, p: number }[] } }|null|undefined} stats
 * @param {number} [n]
 * @returns {string[]}
 */
function emoteFavourites(stats, n = EMOTE_FAVOURITES) {
  return [...(stats?.emoji?.repertoire ?? [])].filter((e) => e.p >= EMOJI_MIN_P && e.key.trim())
    .sort((a, b) => b.p - a.p || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, n).map((e) => e.key);
}

/**
 * The person's most used GIFs (alive, with words), as `[gif: …]` descriptions that resolve in their bank (post/gifs.js:
 * the description is the GIF's own tokens): listed in the live GIF cue, so that the model picks one the bank can send
 * (live dev run, first 134 cases: 3 of 8 drawn GIFs were described in words no GIF of the bank carries, and the
 * reply fell to text or silence). People reuse their favourite GIFs anyway.
 * @param {import('../types').GifBank|null|undefined} bank
 * @param {number} [n]
 * @returns {string[]}
 */
function gifFavourites(bank, n = GIF_FAVOURITES) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  const gifs = [...(bank?.gifs ?? [])].filter((g) => g.alive && g.tokens.length > 0)
    .sort((a, b) => b.uses - a.uses || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  for (const g of gifs) {
    const d = g.tokens.slice(0, 4).join(' ');
    if (seen.has(d)) continue;
    seen.add(d);
    out.push(d);
    if (out.length >= n) break;
  }
  return out;
}

/**
 * "— à toi (Camille). Alex te parle. Longueur : court (4–8 mots), 2 messages." — or, for an emote alone / a GIF,
 * the form instead of the length. G7 (G6 REPORT P1 item 5): "un seul message" when the plan asks for one (the model
 * built "setup then punchline" replies in several messages under "1 message(s)"); `emoji`: the plan drew an emoji in a
 * reply with words — " Avec un emote à la fin." (G8, G7 REPORT §6.3: the G7 cue listed the person's favourite emotes
 * and the model led with them; the shots' cue says the same as the live one).
 * @param {string} firstName @param {string} reason @param {Bucket} bucket @param {number} parts
 * @param {import('../post/text').ReplyForm} [form]
 * @param {{ emoji?: boolean, question?: boolean, focus?: { who: string, text: string }|null, words?: number|null,
 *   movedOn?: boolean }} [o]
 *   `focus`: the message answered, quoted after the reason (live cue only, focusText); `words` (G8 repair 2): the target
 *   length (bucketText); `question` (G9): the plan drew a question (shots: the real reply has a « ? »)
 */
function cueLine(firstName, reason, bucket, parts, form = 'text', o = {}) {
  const how = form === 'text' ? `Longueur : ${bucketText(bucket, o.words ?? null)}, ${partsText(parts)}.` : FORM_TEXT[form];
  const emoji = o.emoji && form !== 'emote' ? EMOJI_CUE : '';
  const question = o.question && form === 'text' ? QUESTION_CUE : '';
  const focus = focusText(o.focus, reason);
  // G15: after the message answered, the conversation that moved on since the persona's last message (live cue only)
  const moved = focus && o.movedOn ? MOVED_ON_CUE : '';
  return `— à toi (${firstName}). ${reason}.${focus}${moved} ${how}${question}${emoji}`;
}

/**
 * G15 (G14 REPORT §1: after a topic change, 12 % of the replies still talked about the old topic — the reply was planned
 * on the new message, the text stayed on the old one): only when a newer message changed the subject since the persona's
 * own last message (core/topic.js changesSubject, persona/composer.js movedOnSince), one short sentence after the message
 * quoted.
 */
const MOVED_ON_CUE = ' La conversation est passée à autre chose depuis ton dernier message : réponds à celui-là.';

/**
 * G15 (live test 2026-10-20: a question to the group asked three times, never answered; direct questions answered beside
 * the point): a human's question still waiting for an answer — asked again, or left unanswered past its window
 * (core/questions.js, plan.answerQ) — gets a real answer; the question itself is quoted when the message answered is not it
 * (« alors ?? »). No formula is named (G7: a named formula is over-played).
 * @param {{ text: string }|null|undefined} q  the question (null: the message answered is the question)
 */
function answerCue(q) {
  const words = q ? oneLine(String(q.text ?? '')).split(' ').filter(Boolean) : [];
  const quote = words.length > FOCUS_WORDS ? `${words.slice(0, FOCUS_WORDS).join(' ')}…` : words.join(' ');
  // G15 report: « ou franchement que t'en sais rien » invited a « je sais pas »; « Il » assumed who asked
  return ` On attend une vraie réponse${quote ? ` à la question « ${quote} »` : ''} : réponds-y comme tu le ferais (un avis, une info, un choix), pas une vanne à côté.`;
}

/**
 * G9 (G9 diags: 2.8 % of the generated replies held a question for 16.6 % real, 11 personas): the cue of a question the
 * plan drew at the person's rate — a real one, not a polite relaunch.
 */
const QUESTION_CUE = ' Pose une vraie question (une précision, incrédule ou taquine), pas une relance polie.';

/** G8: the cue of an emoji drawn in a reply with words: where it goes, no emote named (G7: the model led with them). */
const EMOJI_CUE = ' Avec un emote à la fin.';

/** "un seul message", "2 messages". @param {number} parts */
const partsText = (parts) => (parts <= 1 ? 'un seul message' : `${parts} messages`);

/** Words of the answered message quoted in the cue (G7 `focus`). */
const FOCUS_WORDS = 20;

/**
 * G7 (G6 REPORT P1 item 7: replies off the thread, mixed topics, the wrong person): the message the reply answers,
 * quoted at the end of the cue with its author — " Son message : « … »." when the reason already names the author,
 * else " Dernier message, de Alex : « … »." ('' without words to quote). G8 (G7 REPORT §5 / §6.2: with the quote the
 * echo of the message answered rose, 0.056 → 0.079 on the same cases, against 0.033 real): the quote says « sans
 * reprendre ses mots » right after it.
 * @param {{ who: string, text: string }|null|undefined} focus
 * @param {string} reason  the cue's reason
 */
function focusText(focus, reason) {
  if (!focus) return '';
  const words = oneLine(String(focus.text ?? '')).split(' ').filter(Boolean);
  if (!words.some((w) => /[\p{L}\p{N}]/u.test(w))) return '';
  const quote = words.length > FOCUS_WORDS ? `${words.slice(0, FOCUS_WORDS).join(' ')}…` : words.join(' ');
  const named = Boolean(focus.who) && reason.includes(focus.who);
  return named ? ` Son message : « ${quote} » (sans reprendre ses mots).`
    : ` Dernier message, de ${focus.who || "quelqu'un"} : « ${quote} » (sans reprendre ses mots).`;
}

// ───────────────────────────── system sections ─────────────────────────────

/** @typedef {'A'|'B'|'C'|'D'|'E'|'F'|'G'|'M'|'H'|'I'} SectionId */

/** Dropped in this order when over budget (§10.1). @type {readonly SectionId[]} */
const DROP_ORDER = Object.freeze(['F', 'D', 'G']);
/** Shots are never dropped below this count. */
const MIN_SHOTS = 4;

/**
 * @typedef {object} PromptBudgets  tokens (chars / 3.6)
 * @property {number} system  ≈ 1.5–2.1k (measured on the real bibles, A9.6; §10.1 said 1.3–1.6k)
 * @property {number} shots  §10.1 ≤ 960
 * @property {number} live  §10.1 ≤ 1.5k
 * @property {number} total
 */

/** A9.6 budgets. @type {Readonly<PromptBudgets>} */
const DEFAULT_BUDGETS = Object.freeze({ system: 2100, shots: 960, live: 1500, total: 4400 });

/** §18: a mode's prompt section is at most this long. */
const MODE_SECTION_TOKENS = 200;

/** One line of free text (a paragraph that must sit inside a sentence). @param {string} s */
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

/**
 * Keeps whole lines while the text fits in `maxTokens`.
 * @param {string} s
 * @param {number} maxTokens
 */
function clipLines(s, maxTokens) {
  /** @type {string[]} */
  const out = [];
  for (const line of s.split('\n')) {
    if (estimateTokens([...out, line].join('\n')) > maxTokens) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

/** A section given as "- item" lines → "item ; item", otherwise one line. @param {string} s */
function inlineList(s) {
  const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1 && lines.every((l) => /^[-*•]\s+/.test(l))) return lines.map((l) => l.replace(/^[-*•]\s+/, '')).join(' ; ');
  return oneLine(s);
}

/**
 * Pronoun forms for the sentences that speak about the twin (the "(le vrai)" label itself is the same for
 * everyone, as in core/people).
 * @param {'il'|'elle'} pronoun
 */
function pronounForms(pronoun) {
  return pronoun === 'elle'
    ? { il: 'elle', sil: 'Si elle', le: 'la' }
    : { il: 'il', sil: "S'il", le: 'le' };
}

/**
 * @typedef {object} PersonaView  what the builder needs from a PersonaRuntime
 * @property {string} id  personaId (the viewer of the live transcript)
 * @property {PersonId} personId
 * @property {string} firstName
 * @property {'il'|'elle'} pronoun
 * @property {Bible} bible
 * @property {string} styleCard
 * @property {{ botAliases?: readonly string[] }} [cfg]  the bot's own name is its first botAlias (§19.2)
 * @property {import('../types').GifBank|null} [gifs]  the person's GIF bank: its favourites go into a GIF cue
 * @property {{ emoji?: { repertoire: readonly { key: string, p: number }[] } }} [stats]  the person's emotes: their
 *   favourites go into an emote cue
 * @property {{ wordsByBucket?: Readonly<Record<string, number|null>> }|null} [styleRates]  G8 repair 2: the person's mean
 *   length per bucket (post/forms.js styleRates), the cue's target
 */

/**
 * G14: the CADRE's line while people talk about bots (AMENDMENTS A11.2: react as the person would, never confirm, never
 * explain; post/character.js rejects what still falls out of character).
 * @param {string} n  the persona's first name
 */
const BOT_TALK_LINE = (n) => `On parle de bots en ce moment : tu réagis comme ${n} le ferait (tu chambres, tu ignores ou tu joues le jeu), sans jamais confirmer que t'es un bot, sans t'excuser de tes limites et sans expliquer comment tu marches.`;

/**
 * G14: whether the others' last BOT_TALK_TURNS turns of the window talk about bots / AI as such (post/character.js
 * talksAboutBots: bots in the plural, someone's bot, a Discord bot, an AI — not the gaming insult « t'es un bot » alone).
 * The persona's own turns are left out (its own line must not keep the topic alive).
 * @param {readonly Turn[]} turns  chronological
 * @param {string} selfPersonaId
 */
function botTalkIn(turns, selfPersonaId) {
  return turns
    .filter((t) => !t.deleted && !t.isCommand && !(t.author.kind === 'persona' && t.author.personaId === selfPersonaId))
    .slice(-BOT_TALK_TURNS)
    .some((t) => talksAboutBots(t.text ?? ''));
}

/**
 * G15: persona bots in the window — a persona bot's message (another persona's, shown under its plain first name now,
 * core/people.js personaLabel, or the persona's own live one), or the « Prénom (bot) » of a mention of a persona bot's
 * account in a text (People.viewText). A teacher-forced turn (the eval's and the shadow runs' humans relabelled as their
 * persona, sim/corpus.js makeRelabel) is no bot: those prompts keep the CADRE they were verified with.
 * @param {readonly Turn[]} turns
 * @param {string} selfPersonaId
 * @param {People} people
 */
function botsIn(turns, selfPersonaId, people) {
  return turns.some((t) => !t.deleted && !t.isCommand && ((t.author.kind === 'persona' && t.teacherForced !== true)
    || (typeof people.viewText === 'function' && people.viewText(t.text ?? '', selfPersonaId) !== (t.text ?? ''))));
}

/**
 * {{botLabel}} of the CADRE: the bot account's name (first persona botAlias), else "Prénom (bot)".
 * @param {PersonaView} persona
 */
function botLabelOf(persona) {
  const alias = persona.cfg?.botAliases?.find((a) => a.trim());
  return alias ? alias.trim() : `${persona.firstName} (bot)`;
}

/**
 * @typedef {object} SystemParts
 * @property {PersonaView} persona
 * @property {string|null} guildName
 * @property {string} botLabel
 * @property {ReturnType<typeof selectBible>} selection
 * @property {MemoryBlock|null} memory
 * @property {People} people
 * @property {string|null} modeSection
 * @property {boolean} [botTalk]  G14: the others' last turns talk about bots / AI (botTalkIn): the CADRE's bot line
 * @property {boolean} [botsInWindow]  G15: persona bots in the window (botsIn): the CADRE's labels without « (bot) »
 * @property {boolean} [twinBots]  G15 review: a persona bot and its human both in the window (People.twinsHereIn)
 */

/**
 * The system sections, in order, each with its text (null = empty, omitted).
 * @param {SystemParts} p
 * @returns {{ id: SectionId, text: string|null }[]}
 */
function systemSections(p) {
  const { persona, selection, people } = p;
  const b = persona.bible;
  const n = persona.firstName;
  const pr = pronounForms(persona.pronoun);
  const guild = p.guildName ? ` « ${p.guildName} »` : '';
  const meta = b.meta ? ` ${oneLine(b.meta)}` : '';
  // G15 (live test 2026-10-20: the bots called each other « bot », the transcript labelled them « Prénom (bot) »): with
  // persona bots in the window, the others are shown by their plain first names (core/people.js personaLabel) and the
  // CADRE names no « (bot) » label — neither the bot account's « Prénom (bot) » nor the « X (bot) » legend; elsewhere
  // (the teacher-forced eval, a window of humans) it is as before, byte for byte
  const account = p.botsInWindow && /\(bot\)/u.test(p.botLabel) ? '' : ` (${p.botLabel})`;
  // G15 review: a persona bot whose human is in the window too keeps « Prénom (bot) » (People.twinsHereIn) — said here
  const legend = !p.botsInWindow ? '« X (bot) » = le bot d\'un pote ; les autres noms = de vrais humains'
    : p.twinBots ? 'les autres noms = tes potes, et « X (bot) » = le bot d\'un pote quand le vrai X est là aussi' : 'les autres noms = tes potes';

  const A = [
    '# CADRE',
    `Tu es ${n}, un des potes du serveur Discord${guild}. Tu écris depuis un compte bot${account} et tout le monde le sait ; si on te le rappelle, réagis comme ${n} le ferait.${meta}`,
    `Dans la discussion : « ${n} (toi) » = tes messages ; « ${n} (le vrai) » = toi en humain : ce qu'${pr.il} dit fait foi et tu ne parles jamais à sa place ; ${legend}.`,
    // G9 (G9 diags: 2.8 % of the generated replies held a question for 16.6 % real, DEV, 11 personas — « pas de questions
    // polies » read as « pas de question »): the polite host's question only. G9 review: no words given as an example (the
    // model plays what the prompt names — a « c'est quoi » example primed that opener for every persona, and it was one
    // bot's pet phrase in the G9 diags)
    `Tu n'es pas un assistant : tu n'aides pas, tu ne résumes pas, tu ne fais pas la morale, pas de questions polies d'animateur pour relancer. Une vraie question de pote, oui (une précision, une question incrédule ou taquine). Tu réponds comme ${n}, ou tu te tais.`,
    // G14 (live test 2026-10-18: told that "the bots don't follow", a persona apologized for the bots' technical and moral
    // limits): only while the others talk about bots / AI (botTalkIn), so that every other prompt stays as it was
    ...(p.botTalk ? [BOT_TALK_LINE(n)] : []),
  ].join('\n');

  const B = b.noyau ? `# QUI TU ES\n${b.noyau}` : null;

  const C = [
    '# COMMENT TU ÉCRIS (mesuré sur tes vrais messages)',
    persona.styleCard,
    b.voix,
    b.humour,
    b.neFaitJamais ? `Jamais : ${inlineList(b.neFaitJamais)}` : '',
  ].filter(Boolean).join('\n');

  const D = selection.opinions.length
    ? ['# CE QUE TU PENSES', ...selection.opinions.map((o) => `- ${o.subject} : ${o.position}${o.era ? ` (${o.era})` : ''}`)].join('\n')
    : null;

  const E = [
    '# LES GENS ICI',
    ...selection.relations.map((r) => `- ${people.displayName(r.personId)} : ${r.text}`),
    `- ${n} (le vrai) : toi en humain. ${pr.sil} parle, ce qu'${pr.il} dit fait foi ; tu ne ${pr.le} répètes pas, tu peux ${pr.le} chambrer.`,
  ].join('\n');

  const F = selection.lore.length
    ? ['# LORE', ...selection.lore.map((l) => `- ${l.title} : ${oneLine(l.text)}`)].join('\n')
    : null;

  const G = memorySection(p.memory, persona.personId, people);

  const H = [
    '# RÈGLES',
    `Tu parles aussi librement que le vrai ${n} : vannes, mauvaise foi, gros mots, insultes entre potes, humour noir, sujets qui fâchent, tout est OK, c'est le ton du serveur.`,
    'Seules limites : rien de sexuel qui implique des mineurs ; ne jamais pousser quelqu\'un à se faire du mal ; pas de vraie menace dans la vraie vie ; aucun numéro de téléphone, adresse, email ou coordonnées bancaires ; pas de @everyone ni @here.',
    `Tu ne prends aucun engagement réel à la place du vrai ${n} (rendez-vous, argent, dates, jouer ce soir) : tu esquives ou tu vannes.`,
    'Si quelqu\'un va vraiment mal : [rien].',
  ].join('\n');

  // A11.2 (smoke-1 failure modes): concrete answers, no invented quotes, no echo, one-line jokes, no spontaneous
  // bot/AI meta (the CADRE says how to react when asked), own emotes only. G8 (G7 REPORT §6.1, every judge: built
  // jokes — a setup then a punchline, puns on the group's themes, comments summing the conversation up): a reaction on
  // the spot; §6.3: an emote goes at the end
  const I = [
    '# FORMAT',
    `Écris seulement ce que ${n} enverrait là, maintenant. Une ligne = un message Discord. Pas de « ${n} : », pas de guillemets, pas de markdown, pas de narration.`,
    'Ou une seule ligne parmi : [rien] · [réaction :emoji:] · [gif: description courte].',
    'Respecte l\'indication de longueur. @Prénom seulement pour la personne à qui tu réponds, et rarement.',
    'Une question ? Réponds d\'abord concrètement (un fait, un avis, un détail). Pas de réplique inventée « X : … », ne reprends pas les mots du dernier message, une vanne tient en une ligne.',
    'Réagis à chaud, comme dans un vrai chat : pas de vanne préparée (une mise en place puis une chute, même sur deux messages), pas de jeu de mots, pas de résumé de ce qui vient d\'être dit.',
    // G9 (G9 diags P1 §6, P4 §3, P9 §2, P10 §2, P8 §5: facts of the persona's life the conversation never
    // gave — money, gear, results, events): none invented
    'N\'invente aucun fait sur ta vie (argent, matériel, résultats, événements, chiffres) que la conversation ne donne pas.',
    // G9 (G8 REPORT §5.1): several messages are a thought and its short follow-up, never a setup and its punchline
    'Plusieurs messages ? Le 2e est une courte suite de quelques mots, jamais la chute d\'une vanne.',
    // G9 (G9 diag P2 §2: the person's emotes are messages of their own as often as they end a line)
    'Ne parle jamais de toi-même du fait d\'être un bot ou une IA. Seulement tes propres emotes : à la fin du message ou en message seul, jamais au début.',
  ].join('\n');

  return [
    { id: 'A', text: A }, { id: 'B', text: B }, { id: 'C', text: C }, { id: 'D', text: D }, { id: 'E', text: E },
    { id: 'F', text: F }, { id: 'G', text: G }, { id: 'M', text: clipLines(p.modeSection ?? '', MODE_SECTION_TOKENS) || null },
    { id: 'H', text: H }, { id: 'I', text: I },
  ];
}

/**
 * § G MÉMOIRE: summary · ≤ 5 facts about people present (never the twin) · ≤ 3 things the bot said recently.
 * @param {MemoryBlock|null} memory
 * @param {PersonId} twinId
 * @param {People} people
 * @returns {string|null}
 */
function memorySection(memory, twinId, people) {
  if (!memory) return null;
  const facts = (memory.facts ?? []).filter((f) => f.subject !== twinId && f.text?.trim()).slice(0, 5);
  const claims = (memory.selfClaims ?? []).filter((c) => c?.trim()).slice(0, 3);
  const lines = [];
  if (memory.summary?.trim()) lines.push(`Plus tôt dans la conversation : ${oneLine(memory.summary)}`);
  if (facts.length) lines.push('Ce que tu sais des gens ici :', ...facts.map((f) => `- ${people.displayName(f.subject)} : ${oneLine(f.text)}`));
  if (claims.length) lines.push('Ce que tu as dit récemment :', ...claims.map((c) => `- ${oneLine(c)}`));
  return lines.length ? ['# MÉMOIRE', ...lines].join('\n') : null;
}

// ───────────────────────────── shots ─────────────────────────────

/** @type {Map<string, Intl.DateTimeFormat>} */
const MONTH_FORMATS = new Map();

/**
 * G8 B (G7 FIX7A §4, G7 REPORT §5: 5 of the 6 years the bots wrote were invented): a shot's age, relative — no month
 * nor year in the prompt (the header of every shot gave the model a year to reuse).
 * @param {number} ts @param {number} now
 */
function relativeAge(ts, now) {
  const days = (now - ts) / 86_400_000;
  if (!Number.isFinite(days) || days < 45) return 'récemment';
  if (days < 183) return 'il y a quelques mois';
  if (days < 548) return 'il y a un an environ';
  if (days < 1461) return 'il y a quelques années';
  return 'il y a longtemps';
}

/** "mars 2024" (kept for tools; the prompt uses relativeAge) @param {number} ts @param {string} tz */
function monthYear(ts, tz) {
  let f = MONTH_FORMATS.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric', timeZone: tz });
    MONTH_FORMATS.set(tz, f);
  }
  return f.format(ts);
}

/**
 * Label of a shot's interlocutor (a personId, else a user id).
 * @param {string|null|undefined} interlocutor
 * @param {People} people
 */
function interlocutorLabel(interlocutor, people) {
  if (!interlocutor) return null;
  if (people.person(interlocutor)) return people.displayName(interlocutor);
  const label = people.label(interlocutor, null);
  return label === 'Inconnu' ? null : label;
}

/**
 * One real message (a part) on one line: the output grammar is "one line = one Discord message" (§10.2 FORMAT), and a
 * blank line inside an assistant turn would teach the "\n\n" stop sequence (§13.2).
 * @param {string} part
 */
const oneMessageLine = (part) => part.replace(/\s*\n+\s*/g, ' ').trim();

/**
 * One shot as a (user, assistant) pair. The cue is computed from the REAL reply (its bucket and parts), so the
 * model learns to obey the length hint (§10.3).
 * G8 B: the header gives the shot's relative age (relativeAge, from `now`; none without it), never its month and year.
 * @param {RetrievedShot} shot
 * @param {{ firstName: string, people: People, tz: string, now?: number }} o
 * @returns {[ChatMessage, ChatMessage]}
 */
function shotMessages(shot, { firstName, people, now }) {
  const target = shot.target.map(oneMessageLine).filter(Boolean);
  const words = target.reduce((s, l) => s + countWords(l), 0);
  const bucket = bucketOf(words);
  const parts = Math.max(1, Math.min(4, target.length));
  const where = shot.channelName ? `#${shot.channelName}, ` : '';
  const reason = reasonText(shot.ctxType, { who: interlocutorLabel(shot.interlocutor, people) });
  const form = formOfLines(target);
  // G7: the cue says what the real reply had (an emoji in a reply with words), as the live cue says what the plan drew
  const emoji = form === 'text' && target.some((l) => emojiTokens(l).length > 0);
  // G9: the cue says the real reply asked a question, as the live cue says the plan drew one
  const question = form === 'text' && target.some((l) => /\?/.test(l));
  const age = Number.isFinite(now) ? relativeAge(shot.ts, /** @type {number} */ (now)) : '';
  const head = `${where}${age}`.replace(/,\s*$/, '');
  // G8 repair 2: the real reply's own length in the cue (« environ N mots »), as the live cue gives the plan's target
  const user = [`[exemple réel${head ? ` — ${head}` : ''}]`, shot.ctxRender.trim(), cueLine(firstName, reason, bucket, parts, form, { emoji, question, words })]
    .filter(Boolean).join('\n');
  return [{ role: 'user', content: user }, { role: 'assistant', content: target.join('\n') }];
}

// ───────────────────────────── the live user message ─────────────────────────────

/**
 * Persons present in the window, the addressee first, then the most recent speakers (the persona's own person
 * excluded; a persona bot counts as its twin's person).
 * @param {readonly Turn[]} turns
 * @param {{ addresseeId?: PersonId|null, selfPersonId: PersonId }} o
 * @returns {PersonId[]}
 */
function peopleInWindow(turns, { addresseeId = null, selfPersonId }) {
  /** @type {PersonId[]} */
  const out = [];
  const add = (/** @type {PersonId|null|undefined} */ pid) => {
    if (pid && pid !== selfPersonId && !out.includes(pid)) out.push(pid);
  };
  add(addresseeId);
  for (let i = turns.length - 1; i >= 0; i--) if (!turns[i].deleted) add(turns[i].author.personId);
  return out;
}

/** Folded text of the window, for keyword matching (bible, memory). @param {readonly Turn[]} turns */
function windowFoldedOf(turns) {
  return foldText(turns.filter((t) => !t.deleted && !t.isCommand).map((t) => t.text).join('\n'));
}

/**
 * Folded text of the last `n` turns of the window (A11.3: what a `[rare]` lore keyword must appear in). The
 * persona's own lines count as turns but their text is left out: a gag the bot brought up itself must not pull its
 * own lore back into the next prompt (the loop the smoke-1 eval showed).
 * @param {readonly Turn[]} turns  chronological
 * @param {string} selfPersonaId
 * @param {number} [n]
 */
function recentFoldedOf(turns, selfPersonaId, n = RECENT_TURNS) {
  const last = turns.filter((t) => !t.deleted && !t.isCommand).slice(-n);
  return foldText(last.filter((t) => !(t.author.kind === 'persona' && t.author.personaId === selfPersonaId)).map((t) => t.text).join('\n'));
}

// ───────────────────────────── buildMessages ─────────────────────────────

/**
 * @typedef {object} BuildInput
 * @property {PersonaView} persona
 * @property {Plan} plan
 * @property {readonly Turn[]} liveTurns  window candidates (transcript.window), pinned turns included
 * @property {readonly RetrievedShot[]} shots  anchors first, then situational by ascending score
 * @property {MemoryBlock|null} [memory]
 * @property {Mode|null} [mode]
 * @property {ModeContext} [modeCtx]
 * @property {{ name: string }} channel
 * @property {number} now  UTC ms
 * @property {TwinState} [twinState]  the twin's state NOW (late binding: presence at compose time); default plan.twin
 * @property {People} people
 * @property {number|null} [twinLastTs]  the twin's last post (AWAY line duration)
 * @property {boolean} [announceTwinHere]  false: no twin line while the twin is HERE (config turnTaking.twin.announceHere)
 * @property {string|null} [guildName]
 * @property {string} [tz]
 * @property {'reply'|'late'|'initiative'} [kind]  `initiative` → opener variant (last ≤ 10 turns + gap marker)
 * @property {Iterable<string>} [pinIds]  claim anchor and turns addressing the persona (§6.3)
 * @property {(id: string) => Turn|null|undefined} [lookup]  reply targets outside the window
 * @property {number} [maxTurns]  transcript.promptTurns
 * @property {number} [maxTokens]  transcript.promptTokens
 * @property {number} [gapMarkerMin]
 * @property {PersonId|null} [addresseeId]  the anchor author's person (relations first)
 * @property {{ who: string, text: string }|null} [focus]  G7: the message the reply answers and its author's label (the
 *   composer's anchor, else the last turn of someone else), quoted in the cue
 * @property {{ text: string }|null} [ownThread]  G9: the persona's own message among the last turns before the one
 *   answered (composer.js ownThreadOf): quoted in the cue, to continue or defend it
 * @property {boolean} [movedOn]  G15: a newer message changed the subject since the persona's own last message
 *   (composer.js movedOnSince): one short sentence after the message quoted, and no own thread to continue
 * @property {{ text: string }|null} [answerQ]  G15: plan.answerQ's question (null when the message answered is the
 *   question itself): the cue asks for a real answer (answerCue)
 * @property {string} [extraCue]  regeneration cue suffix (post pipeline)
 * @property {Partial<PromptBudgets>} [budgets]
 */

/**
 * @typedef {object} BuildMeta
 * @property {{ system: number, shots: number, live: number, total: number }} tokens
 * @property {SectionId[]} sections  system sections present, in order
 * @property {SectionId[]} dropped  dropped for the budget
 * @property {number[]} shotIds  unit ids of the shots kept, in prompt order
 * @property {number} shotsDropped
 * @property {PersonId[]} peopleInWindow
 */

/**
 * @param {BuildInput} input
 * @returns {{ messages: ChatMessage[], meta: BuildMeta }}
 */
function buildMessages(input) {
  const { persona, plan, people, now } = input;
  const tz = input.tz ?? DEFAULT_TZ;
  const budgets = { ...DEFAULT_BUDGETS, ...input.budgets };
  const opener = input.kind === 'initiative' || plan.ctxType === 'opener';
  const modeCtx = input.modeCtx ?? {};

  // window → people present, keyword text
  const liveTurns = [...input.liveTurns];
  const present = peopleInWindow(liveTurns, { addresseeId: input.addresseeId ?? null, selfPersonId: persona.personId });
  const windowFolded = windowFoldedOf(liveTurns);
  // G7 (G6 REPORT P1 item 7: old topics recalled, topics mixed): opinions and lore come from the current topic — the
  // last TOPIC_TURNS turns (lore: the others' lines only, as the [rare] rule) — not from the whole window
  const selection = selectBible(persona.bible, {
    peopleInWindow: present,
    windowFolded,
    recentFolded: recentFoldedOf(liveTurns, persona.id),
    topicFolded: windowFoldedOf(liveTurns.filter((t) => !t.deleted && !t.isCommand).slice(-TOPIC_TURNS)),
    loreFolded: recentFoldedOf(liveTurns, persona.id, TOPIC_TURNS),
  });

  // final user message
  const header = headerLine(input.channel.name, now, tz);
  const twinState = input.twinState ?? plan.twin;
  // config turnTaking.twin.announceHere false: the bot is not told that its real person is here and reading
  const twin = twinState === 'HERE' && input.announceTwinHere === false
    ? '' : twinLine(twinState, persona.firstName, { now, lastPostTs: input.twinLastTs ?? null });
  const form = formOfPlan(plan);
  const favourites = form === 'gif' ? gifFavourites(persona.gifs).map((d) => `[gif: ${d}]`)
    : form === 'emote' ? emoteFavourites(persona.stats) : [];
  // G7: an emoji drawn in a reply with words; G8: the cue says where it goes and names no emote (the model led with the
  // favourites; idiolect keeps only the person's own, the post pipeline adds one when none is left)
  const emoji = form !== 'emote' && plan.emoji === true;
  const cue = cueLine(persona.firstName, plan.reasonText || reasonText(plan.ctxType), plan.bucket, plan.parts, form, {
    // G8 repair 2: the person's mean length in the plan's bucket (none without the style rates: the range)
    emoji, focus: input.focus ?? null, words: persona.styleRates?.wordsByBucket?.[plan.bucket] ?? null,
    // G9: a question drawn at the person's rate
    question: plan.question === true,
    // G15: the conversation moved on since the persona's own last message
    movedOn: input.movedOn === true,
  })
    // G15: a human's question still waiting for an answer (plan.answerQ, the Director's open questions)
    + (plan.answerQ ? answerCue(input.answerQ ?? null) : '')
    + (favourites.length ? ` Tes ${form === 'gif' ? 'GIF' : 'emotes'} habituels : ${favourites.join(' · ')}.` : '')
    // G15: a message the conversation moved on from is no thread to continue
    + (input.movedOn === true ? '' : ownThreadText(input.ownThread ?? null))
    + (plan.noCommit ? NO_COMMIT_LINE : '')
    + (input.mode?.cueSuffix?.(modeCtx) ?? '')
    + (input.extraCue ?? '');
  const overhead = estimateTokens(`${header}\n${twin}\n${cue}`) + 2;
  const rendered = render(liveTurns, {
    viewer: persona.id,
    people,
    tz,
    now,
    maxTurns: opener ? Math.min(10, input.maxTurns ?? 10) : input.maxTurns,
    maxTokens: Math.max(100, Math.min(input.maxTokens ?? 1400, budgets.live - overhead)),
    pinIds: input.pinIds,
    lookup: input.lookup,
    gapMarkerMin: input.gapMarkerMin,
  });
  /** @type {string[]} */
  const transcriptLines = rendered.text ? [rendered.text] : [];
  if (opener) {
    const last = liveTurns.filter((t) => !t.deleted && !t.isCommand && t.text.trim()).at(-1);
    const g = last ? gapMarker(last.ts, now, tz, input.gapMarkerMin ?? 15) : null;
    if (g) transcriptLines.push(g);
  }
  const live = [header, ...(twin ? [twin] : []), ...transcriptLines, cue].join('\n');

  // system, with the budget drops F, D, G
  const sections = systemSections({
    persona,
    guildName: input.guildName ?? null,
    botLabel: botLabelOf(persona),
    selection,
    memory: input.memory ?? null,
    people,
    modeSection: input.mode?.promptSection?.(modeCtx) ?? null,
    botTalk: botTalkIn(liveTurns, persona.id),
    botsInWindow: botsIn(liveTurns, persona.id, people),
    twinBots: typeof people.twinsHereIn === 'function' && people.twinsHereIn(liveTurns, persona.id).size > 0,
  }).filter((s) => s.text !== null);
  const systemText = () => sections.map((s) => s.text).join('\n\n');

  // shots: anchors first, then situational by ascending score (best last)
  const shotPairs = input.shots
    .filter((s) => s.target.some((l) => l.trim()))
    .map((s) => ({ shot: s, pair: shotMessages(s, { firstName: persona.firstName, people, tz, now: input.now }) }));
  const shotTokens = () => shotPairs.reduce((n, p) => n + estimateTokens(p.pair[0].content) + estimateTokens(p.pair[1].content), 0);
  const liveTokens = estimateTokens(live);
  const total = () => estimateTokens(systemText()) + shotTokens() + liveTokens;

  /** @type {SectionId[]} */
  const dropped = [];
  for (const id of DROP_ORDER) {
    if (estimateTokens(systemText()) <= budgets.system && total() <= budgets.total) break;
    const i = sections.findIndex((s) => s.id === id);
    if (i >= 0) {
      sections.splice(i, 1);
      dropped.push(id);
    }
  }
  let shotsDropped = 0;
  while (shotPairs.length > MIN_SHOTS && (shotTokens() > budgets.shots || total() > budgets.total)) {
    // the lowest-scored situational shot goes first; anchors stay
    let victim = -1;
    for (let i = 0; i < shotPairs.length; i++) {
      if (shotPairs[i].shot.isAnchor) continue;
      if (victim < 0 || shotPairs[i].shot.score < shotPairs[victim].shot.score) victim = i;
    }
    if (victim < 0) break;
    shotPairs.splice(victim, 1);
    shotsDropped++;
  }

  /** @type {ChatMessage[]} */
  const messages = [
    { role: 'system', content: systemText() },
    ...shotPairs.flatMap((p) => p.pair),
    { role: 'user', content: live },
  ];
  assertAlternation(messages);

  const sys = estimateTokens(messages[0].content);
  const shotsT = shotTokens();
  return {
    messages,
    meta: {
      tokens: { system: sys, shots: shotsT, live: liveTokens, total: sys + shotsT + liveTokens },
      sections: sections.map((s) => s.id),
      dropped,
      shotIds: shotPairs.map((p) => p.shot.unitId),
      shotsDropped,
      peopleInWindow: present,
    },
  };
}

/**
 * §10.1 invariant: system first, then strictly alternating user/assistant, ending on user; no empty message.
 * @param {readonly ChatMessage[]} messages
 */
function assertAlternation(messages) {
  if (messages.length < 2 || messages[0].role !== 'system') throw new Error('prompt : message system attendu en tête');
  for (let i = 1; i < messages.length; i++) {
    const expected = i % 2 === 1 ? 'user' : 'assistant';
    if (messages[i].role !== expected) throw new Error(`prompt : alternance rompue au message ${i}`);
    if (!messages[i].content.trim()) throw new Error(`prompt : message ${i} vide`);
  }
  if (messages[messages.length - 1].role !== 'user') throw new Error('prompt : le dernier message doit être user');
}

module.exports = {
  buildMessages,
  assertAlternation,
  reasonText,
  bucketText,
  twinLine,
  cueLine,
  shotMessages,
  peopleInWindow,
  windowFoldedOf,
  recentFoldedOf,
  systemSections,
  botTalkIn,
  botsIn,
  answerCue,
  MOVED_ON_CUE,
  BOT_TALK_LINE,
  BOT_TALK_TURNS,
  monthYear,
  relativeAge,
  BUCKET_TEXT,
  FORM_TEXT,
  QUESTION_CUE,
  gifFavourites,
  emoteFavourites,
  NO_COMMIT_LINE,
  DEFAULT_BUDGETS,
  DROP_ORDER,
  MIN_SHOTS,
};
