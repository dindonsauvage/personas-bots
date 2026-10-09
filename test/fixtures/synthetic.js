'use strict';
/**
 * Builders of SYNTHETIC data shared by every package's tests (fictional people "camille", "alex", "sam";
 * fake ids starting with 1000…/9000…). No real chat data, names or ids may ever appear here.
 * `node test/fixtures/generate.js` rewrites test/fixtures/data/ from these builders.
 */

/** @typedef {import('../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../src/types').GlobalStats} GlobalStats */
/** @typedef {import('../../src/types').Lexicon} Lexicon */
/** @typedef {import('../../src/types').CharLm} CharLm */
/** @typedef {import('../../src/types').PeopleFile} PeopleFile */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').Bucket} Bucket */
/** @typedef {import('../../src/types').CtxType} CtxType */

const IDS = Object.freeze({
  guild: '900000000000000001',
  channelSpam: '900000000000000101',
  channelGeneral: '900000000000000102',
  camille: '100000000000000001',
  alex: '100000000000000002',
  sam: '100000000000000003',
  botCamille: '100000000000000101',
  extBot: '100000000000000201',
  owner: '100000000000000002',
});

/**
 * 21 geometric quantiles from lo to hi (q0 … q100).
 * @param {number} lo
 * @param {number} hi
 */
function quantiles(lo, hi) {
  return Array.from({ length: 21 }, (_, i) => Math.round(lo * Math.pow(hi / lo, i / 20)));
}

/** 168 hourly weights with mean 1: quiet at night, busy in the evening (Europe/Paris). */
function weeklyActivity() {
  const raw = Array.from({ length: 168 }, (_, how) => {
    const h = how % 24;
    return h < 8 ? 0.1 : h < 17 ? 0.8 : 2.0;
  });
  const mean = raw.reduce((a, b) => a + b, 0) / raw.length;
  return raw.map((v) => Math.round((v / mean) * 1000) / 1000);
}

/** @type {Bucket[]} */
const BUCKETS = ['XS', 'S', 'M', 'L', 'XL'];
/** @type {CtxType[]} */
const CTX_TYPES = ['question_to_me', 'addressed', 'group_q', 'media', 'banter', 'statement', 'opener', 'late'];

/**
 * @param {string} [personId]
 * @returns {PersonStats}
 */
function makePersonStats(personId = 'camille') {
  /** @type {Record<CtxType, number[]>} */
  const byCtx = /** @type {any} */ ({});
  for (const c of CTX_TYPES) byCtx[c] = c === 'banter' ? [0.5, 0.3, 0.15, 0.05, 0] : [0.3, 0.35, 0.25, 0.08, 0.02];
  /** @type {Record<Bucket, number[]>} */
  const partsByBucket = { XS: [0.8, 0.15, 0.04, 0.01], S: [0.7, 0.2, 0.08, 0.02], M: [0.6, 0.3, 0.08, 0.02], L: [0.5, 0.3, 0.15, 0.05], XL: [0.5, 0.3, 0.15, 0.05] };
  const emojis = [{ key: '😂', p: 0.5 }, { key: ':pepe_triste:', p: 0.3 }, { key: '💀', p: 0.2 }];
  return {
    version: 1,
    personId,
    inputHash: 'synthetic',
    window: { from: '2020-01-01', to: '2026-06-30', halfLifeDays: 540 },
    counts: { messages: 5000, turns: 3800, recent540d: 1200 },
    activity: { how: weeklyActivity(), onlineProb: weeklyActivity().map((v) => Math.min(1, v / 3)) },
    bursts: { intraGapMs: quantiles(500, 60000), sizeDist: [0.6, 0.25, 0.1, 0.05] },
    latency: {
      addressed: quantiles(2000, 3_600_000),
      engaged: quantiles(3000, 3_600_000),
      cold: quantiles(10000, 7_200_000),
      late: { rate: 0.1, delayMs: quantiles(300_000, 28_800_000) },
    },
    typing: { cps: 5, overheadMs: 1200 },
    answerWhenAddressedEngaged: 0.6,
    overlapRate: 0.05,
    replyRate: { adjacent: 0.1, nonAdjacent: 0.5 },
    mentionRate: 0.03,
    length: {
      words: quantiles(1, 60),
      chars: quantiles(2, 300),
      p99Tokens: 80,
      medianCharsByBucket: { XS: 8, S: 28, M: 70, L: 160, XL: 320 },
      byCtx,
    },
    partsByBucket,
    casing: { lowerStart: 0.85, allCapsMsg: 0.03 },
    punct: { endPeriod: 0.05, endQuestionGivenQ: 0.6, spaceBeforeQ: 0.3, multiExcl: 0.02, ellipsis: 0.04, curlyApostrophe: 0 },
    accentOmission: 0.2,
    negationNeKeep: 0.1,
    variants: { "je sais pas": { jsp: 0.7, 'je sais pas': 0.3 }, "c'est": { "c'est": 0.6, c: 0.4 } },
    laughs: { rate: 0.12, forms: { mdr: 0.6, ptdr: 0.3, 'MDRRR': 0.1 }, allCapsShare: 0.1 },
    emoji: { rate: 0.08, p95PerMsg: 2, repertoire: emojis },
    rates: { swear: 0.05, english: 0.02, link: 0.03, gif: 0.01, image: 0.02, selfCorrection: 0.01, edit: 0.02 },
    reactions: {
      perSeen: 0.02,
      byClass: {
        laugh: { lift: 3, emojis },
        media: { lift: 1.5, emojis },
        question: { lift: 0.5, emojis: [{ key: '🤔', p: 1 }] },
        announce: { lift: 1.2, emojis: [{ key: '🎉', p: 1 }] },
        sad: { lift: 1, emojis: [{ key: '😢', p: 1 }] },
        other: { lift: 1, emojis },
      },
      pileOnLift: 2,
      pileSame: 0.6,
    },
    affinity: { alex: 1.4, sam: 0.7 },
    initiative: { openerRatePerHour: weeklyActivity().map((v) => Math.round(v * 0.05 * 1000) / 1000), quietGapMinMedian: 90, pingRate: 0.02 },
    aliasesUsedFor: { alex: ['alex', 'AX'], sam: ['sam'] },
  };
}

/** @returns {GlobalStats} */
function makeGlobalStats() {
  const camille = makePersonStats('camille');
  return {
    version: 1,
    settleByUserId: { [IDS.camille]: { q80IntraGapMs: 9000, pBurst2: 0.3 }, [IDS.alex]: { q80IntraGapMs: 4000, pBurst2: 0.2 } },
    convGapMinByChannel: { [IDS.channelSpam]: 30, [IDS.channelGeneral]: 45 },
    serverMeans: { typing: camille.typing, casing: camille.casing, punct: camille.punct },
    inlineEmojiMap: { ':joy:': '😂', ':skull:': '💀' },
  };
}

/** @returns {Lexicon} */
function makeLexicon(personId = 'camille') {
  return {
    personId,
    terms: [{ t: 'jsp', z: 6.2 }, { t: 'grave', z: 4.8 }, { t: 'zinzin', z: 4.4 }, { t: 'mdr', z: 3.1 }],
    tics: [{ id: 'zinzin', regex: '\\bzinzin\\b', ratePerMsg: 0.01 }],
  };
}

/** Tiny order-4 character LM (Witten–Bell counts) over a toy French text. @returns {CharLm} */
function makeCharLm() {
  const text = '  jsp mdr  c grave zinzin  tu viens ou pas  mdr jsp  ';
  /** @type {Record<string, Record<string, number>>} */
  const ctx = {};
  for (let i = 3; i < text.length; i++) {
    const c = text.slice(i - 3, i);
    const next = text[i];
    ctx[c] ??= {};
    ctx[c][next] = (ctx[c][next] ?? 0) + 1;
  }
  /** @type {Record<string, number>} */
  const total = {};
  /** @type {Record<string, number>} */
  const wb = {};
  for (const [c, nexts] of Object.entries(ctx)) {
    total[c] = Object.values(nexts).reduce((a, b) => a + b, 0);
    wb[c] = Object.keys(nexts).length;
  }
  return { order: 4, vocab: [...new Set(text)].sort().join(''), ctx, total, wb, mu: -2.1, sd: 0.4 };
}

/** @returns {PeopleFile} */
function makePeople() {
  return {
    version: 1,
    persons: [
      {
        personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: [IDS.camille],
        aliases: [{ a: 'camille', m: 'word' }, { a: 'cam', m: 'word' }], personaId: 'exemple',
      },
      {
        personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: [IDS.alex],
        aliases: [{ a: 'alex', m: 'word' }, { a: 'AX', m: 'case' }], personaId: null,
      },
      {
        personId: 'sam', firstName: 'Sam', pronoun: 'il', userIds: [IDS.sam],
        aliases: [{ a: 'sam', m: 'vocativeOnly' }], personaId: null, displayFallback: 'Sam',
      },
    ],
    thirdPartyBotIds: [IDS.extBot],
    legacyPersonaBotIds: [],
  };
}

/**
 * @param {Partial<Turn> & { id: string, authorId?: string, text?: string }} o
 * @returns {Turn}
 */
function makeTurn(o) {
  const { authorId = IDS.alex, text = 'salut', ...rest } = o;
  return {
    channelId: IDS.channelSpam,
    parentId: null,
    guildId: IDS.guild,
    seq: 0,
    ts: Date.UTC(2026, 9, 9, 19, 0, 0),
    editedTs: null,
    deleted: false,
    author: { id: authorId, kind: 'human', personId: authorId === IDS.alex ? 'alex' : null, personaId: null },
    textRaw: text,
    text,
    replyTo: null,
    mentions: { userIds: [], roleIds: [], everyone: false },
    media: [],
    reactions: [],
    isCommand: false,
    nonce: null,
    ...rest,
  };
}

module.exports = { IDS, quantiles, makePersonStats, makeGlobalStats, makeLexicon, makeCharLm, makePeople, makeTurn };
