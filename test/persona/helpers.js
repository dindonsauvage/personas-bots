'use strict';
/**
 * Shared helpers of the WP12 tests: the SYNTHETIC data dir (test/fixtures/persona), a temp retrieval index, a live
 * scene in a fictional channel, and an LlmClient over the stub provider (no network).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { GlobalConfigSchema, PersonaConfigSchema } = require('../../src/data/schemas');
const { openDatabase } = require('../../src/store/db');
const { ChannelTranscript } = require('../../src/core/transcript');
const { makeRng } = require('../../src/core/rng');
const { RealClock } = require('../../src/core/clock');
const { LlmClient } = require('../../src/llm/client');
const { createStubProvider } = require('../../src/llm/providers/stub');
const { PersonaRuntime } = require('../../src/persona/persona');
const { IDS, DATA, makePeople, buildIndex } = require('../fixtures/persona/generate');
const { CHANNELS } = require('../fixtures/persona/units');

/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').Plan} Plan */
/** @typedef {import('../../src/types').Claim} Claim */
/** @typedef {import('../../src/types').PersonaConfig} PersonaConfig */
/** @typedef {import('../../src/persona/persona').DataLoader} DataLoader */
/** @typedef {import('../../src/persona/persona').PersonaRuntime} PersonaRuntimeT */
/** @typedef {import('../../src/llm/providers/stub').StubReply} StubReply */
/** @typedef {import('../../src/llm/types').ProviderChatRequest} ProviderChatRequest */

/** UTC ms of a Paris wall-clock time on 2026-10-09 (CEST, UTC+2). @param {number} h @param {number} m */
const paris = (h, m) => Date.UTC(2026, 9, 9, h - 2, m);
/** "now" of every live scene: Friday 9 October 2026, 21:42 in Paris. */
const NOW = paris(21, 42);
const SPAM = CHANNELS.spam;

/** Builds the index once per test file, in a temp dir removed at exit. */
let indexFile = /** @type {string|null} */ (null);
function sharedIndex() {
  if (!indexFile) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-persona-'));
    process.on('exit', () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows: a still-open SQLite handle keeps the file; the OS temp cleanup takes it
      }
    });
    indexFile = path.join(dir, 'exemple.sqlite');
    buildIndex(indexFile);
  }
  return indexFile;
}

/**
 * The injected loader of src/main.js, on the fixture data dir; `index/exemple.sqlite` is the temp index.
 * @param {{ missing?: string[], index?: string|null }} [o]  missing: relative paths that read as ENOENT
 * @returns {DataLoader & { reads: string[] }}
 */
function fixtureLoader(o = {}) {
  /** @type {string[]} */
  const reads = [];
  /** @param {string} rel */
  const abs = (rel) => {
    reads.push(rel);
    if (o.missing?.includes(rel)) {
      const err = /** @type {NodeJS.ErrnoException} */ (new Error(`ENOENT: ${rel}`));
      err.code = 'ENOENT';
      throw err;
    }
    return path.join(DATA, rel);
  };
  return {
    reads,
    readJson: (rel) => JSON.parse(fs.readFileSync(abs(rel), 'utf8')),
    readText: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    readGzipJson: (rel) => JSON.parse(zlib.gunzipSync(fs.readFileSync(abs(rel))).toString('utf8')),
    openSqlite: (rel) => {
      abs(rel);
      const file = o.index === undefined ? sharedIndex() : o.index;
      if (!file) throw new Error('index absent');
      return openDatabase(file, { readOnly: true });
    },
  };
}

/**
 * The persona config of "exemple", files resolved as loadConfig does.
 * @param {Record<string, unknown>} [o]
 * @returns {PersonaConfig}
 */
function personaConfig(o = {}) {
  const cfg = PersonaConfigSchema.parse({
    version: 2, id: 'exemple', enabled: true, personId: 'camille',
    discord: { botUserId: IDS.botCamille }, botAliases: ['camille-bot'], ...o,
  });
  cfg.files = {
    bible: cfg.files.bible ?? 'bibles/exemple.md',
    stats: cfg.files.stats ?? 'stats/camille.json',
    lexicon: cfg.files.lexicon ?? 'stats/camille.lexicon.json',
    charlm: cfg.files.charlm ?? 'stats/camille.charlm.json.gz',
    index: cfg.files.index ?? 'index/exemple.sqlite',
    gifs: cfg.files.gifs ?? 'gifs/exemple.json',
  };
  return cfg;
}

/** @param {Record<string, unknown>} [llm] */
function globalConfig(llm = {}) {
  /** @param {string} model */
  const route = (model) => ({ provider: 'mistral', model, rps: null });
  return GlobalConfigSchema.parse({
    version: 2,
    guildName: 'Serveur de test',
    llm: {
      rps: 1000,
      modelRps: {},
      routes: {
        reply: route('mistral-large-2512'), cheap: route('ministral-14b-latest'), embed: route('mistral-embed'),
        moderation: route('mistral-moderation-2603'), judge: route('ministral-14b-latest'),
      },
      ...llm,
    },
    retrieval: { lowDataUnits: 10 },
  });
}

/**
 * @param {{ retrieval?: Record<string, number>, loader?: DataLoader, people?: ReturnType<typeof makePeople>,
 *   cfg?: Record<string, unknown> }} [o]
 */
async function loadPersona(o = {}) {
  const people = o.people ?? makePeople();
  const persona = await PersonaRuntime.load(personaConfig(o.cfg), o.loader ?? fixtureLoader(), people, {
    retrieval: { lowDataUnits: 10, ...o.retrieval },
  });
  return { persona, people };
}

/**
 * A live turn in #spam-test.
 * @param {{ id: string, by: 'camille'|'alex'|'sam'|'lea'|'botCamille'|'botLea', text: string, at: number,
 *   replyTo?: string|null, mentions?: string[] }} o
 * @param {ReturnType<typeof makePeople>} people
 * @returns {Turn}
 */
function liveTurn(o, people) {
  const userId = IDS[o.by];
  const c = people.classify(userId);
  return {
    id: o.id,
    channelId: SPAM.id,
    parentId: null,
    guildId: IDS.guild,
    seq: 0,
    ts: o.at,
    editedTs: null,
    deleted: false,
    author: { id: userId, kind: c.kind === 'unknown' ? 'human' : c.kind, personId: c.personId, personaId: c.personaId },
    textRaw: o.text,
    text: o.text,
    replyTo: o.replyTo ? { id: o.replyTo, authorId: IDS.alex, excerpt: '' } : null,
    mentions: { userIds: o.mentions ?? [], roleIds: [], everyone: false },
    media: [],
    reactions: [],
    isCommand: false,
    nonce: null,
  };
}

/**
 * The live scene of the snapshot: Alex asks Camille about the new osu mode.
 * @param {ReturnType<typeof makePeople>} people
 */
function liveScene(people) {
  const turns = [
    liveTurn({ id: '700000000000000001', by: 'alex', text: 'qqn a fait le nouveau osu', at: paris(21, 30) }, people),
    liveTurn({ id: '700000000000000002', by: 'botLea', text: "moi j'ai fini le mode taiko", at: paris(21, 31) }, people),
    liveTurn({ id: '700000000000000003', by: 'sam', text: "pas encore c'est trop dur", at: paris(21, 33), replyTo: '700000000000000001' }, people),
    liveTurn({ id: '700000000000000004', by: 'botCamille', text: 'ptdr', at: paris(21, 38) }, people),
    liveTurn({ id: '700000000000000005', by: 'alex', text: "camille t'en penses quoi du nouveau osu ?", at: paris(21, 41) }, people),
  ];
  const transcript = new ChannelTranscript({ channelId: SPAM.id });
  for (const t of turns) transcript.upsert(t);
  return { turns, transcript, anchorId: '700000000000000005' };
}

/**
 * @param {Partial<Plan>} [o]
 * @returns {Plan}
 */
function makePlan(o = {}) {
  return {
    ctxType: 'question_to_me', bucket: 'S', parts: 2, laugh: false, gifOk: false, reasonText: 'Alex te pose une question',
    twin: 'AWAY', noCommit: false, estChars: 28, ...o,
  };
}

/**
 * @param {Partial<Claim>} [o]
 * @returns {Claim}
 */
function makeClaim(o = {}) {
  return {
    id: 'c_test_1', personaId: 'exemple', channelId: SPAM.id, kind: 'reply', anchorId: '700000000000000005',
    createdSeq: 5, composeSeq: null, createdAt: NOW - 1000, cond: 'addressed', L: 8000, sendAt: NOW + 8000,
    genStartAt: NOW, plan: makePlan(), state: 'composing', regen: 0, forceReply: false, reason: null, parts: [],
    sentIds: [], traceId: 't_test_1', ...o,
  };
}

/**
 * LlmClient over the stub provider "mistral" (all routes), real clock, rps high enough to never wait.
 * @param {{ responder?: (req: ProviderChatRequest, i: number) => StubReply|undefined, script?: StubReply[],
 *   moderationRules?: { pattern: RegExp, category: string, score: number }[], capabilities?: Record<string, boolean>,
 *   cache?: import('../../src/llm/cache').LlmCache|null, llm?: Record<string, unknown>, failAll?: boolean }} [o]
 */
function makeLlm(o = {}) {
  const config = globalConfig(o.llm);
  const stub = createStubProvider({
    name: 'mistral',
    responder: o.responder,
    script: o.script,
    moderationRules: o.moderationRules,
    capabilities: o.capabilities,
  });
  if (o.failAll) {
    const fail = () => Promise.reject(new Error('aucun appel réseau attendu'));
    stub.chat = fail;
    stub.embed = fail;
    stub.moderate = fail;
  }
  /** @type {import('../../src/llm/types').UsageRecord[]} */
  const usage = [];
  const client = new LlmClient({
    cfg: config.llm, clock: new RealClock(), rng: makeRng('test-llm'), providers: { mistral: stub },
    cache: o.cache ?? null, onUsage: (r) => usage.push(r),
  });
  return { client, stub, usage, config };
}

/**
 * Deps of compose() for the live scene.
 * @param {{ persona: PersonaRuntimeT, people: ReturnType<typeof makePeople>, client: LlmClient,
 *   config: ReturnType<typeof globalConfig>, transcript: ChannelTranscript }} o
 * @param {Partial<import('../../src/persona/composer').ComposeDeps>} [extra]
 * @returns {import('../../src/persona/composer').ComposeDeps}
 */
function composeDeps(o, extra = {}) {
  return {
    persona: o.persona,
    llm: o.client,
    people: o.people,
    config: o.config,
    transcript: o.transcript,
    channel: { id: SPAM.id, name: SPAM.name, kind: SPAM.kind },
    rng: makeRng('test-compose'),
    clock: { now: () => NOW },
    twin: { lastPostTs: NOW - 3 * 86_400_000 },
    reactClass: 'question',
    ...extra,
  };
}

module.exports = {
  IDS, NOW, SPAM, paris, sharedIndex, fixtureLoader, personaConfig, globalConfig, loadPersona, liveTurn, liveScene,
  makePlan, makeClaim, makeLlm, composeDeps,
};
