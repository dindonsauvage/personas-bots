'use strict';
/** WP12: PersonaRuntime.load through the injected loader (AMENDMENTS A7.2), on the synthetic data dir. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PersonaRuntime } = require('../../src/persona/persona');
const { createLogger } = require('../../src/obs/log');
const { createDataLoader } = require('../../src/main');
const { buildIndex, makePeople, DATA } = require('../fixtures/persona/generate');
const { fixtureLoader, personaConfig, loadPersona } = require('./helpers');

function captureLog() {
  /** @type {string[]} */
  const lines = [];
  return { lines, log: createLogger({ level: 'debug', sink: (l) => lines.push(l) }) };
}

test('load: every file of the persona, validated; shared files read once per loader', async () => {
  const loader = fixtureLoader();
  const people = makePeople();
  const a = await PersonaRuntime.load(personaConfig(), loader, people);
  const b = await PersonaRuntime.load(personaConfig(), loader, people);
  try {
    assert.equal(a.id, 'exemple');
    assert.equal(a.personId, 'camille');
    assert.equal(a.firstName, 'Camille');
    assert.equal(a.pronoun, 'elle');
    assert.equal(a.stats.personId, 'camille');
    assert.equal(a.lexicon?.tics.length, 2);
    assert.equal(a.charLm?.order, 4);
    assert.equal(a.serverLm?.order, 4);
    assert.equal(a.gifs?.personaId, 'exemple');
    assert.ok((a.gifs?.gifs.length ?? 0) > 0);
    assert.equal(a.globalStats?.inlineEmojiMap[':joy:'], '😂');
    assert.deepEqual(a.denylist?.byPerson.camille, ['terme-prive-test']);
    assert.equal(a.retriever?.size, 32);
    assert.equal(a.threshold, null);
    assert.match(a.styleCard, /^- Longueur : /);
    assert.equal(a.bible.front.personaId, 'exemple');
    assert.equal(a.scales.speak, 1);
    // the server LM, global stats and denylist are shared: read once for both personas
    assert.equal(loader.reads.filter((r) => r === 'stats/_server.charlm.json.gz').length, 1);
    assert.equal(loader.reads.filter((r) => r === 'safety/denylist.json').length, 1);
    assert.equal(loader.reads.filter((r) => r === 'stats/camille.json').length, 2);
  } finally {
    a.close();
    b.close();
  }
});

test('load: the loader built by src/main.js works on a real data dir (index file read-only)', async (t) => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-persona-data-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may keep the closed SQLite file a moment
    }
  });
  fs.cpSync(DATA, dir, { recursive: true });
  buildIndex(path.join(dir, 'index', 'exemple.sqlite'));
  const p = await PersonaRuntime.load(personaConfig(), createDataLoader(dir), makePeople());
  assert.equal(p.retriever?.size, 32);
  p.close();
});

test('load: optional files may be missing (warning, no crash); the persona then has no shots, LM or GIFs', async () => {
  const { lines, log } = captureLog();
  const loader = fixtureLoader({
    missing: ['stats/camille.lexicon.json', 'stats/camille.charlm.json.gz', 'gifs/exemple.json', 'stats/_server.charlm.json.gz', 'stats/_global.json', 'safety/denylist.json'],
    index: null,
  });
  const p = await PersonaRuntime.load(personaConfig(), loader, makePeople(), { log });
  assert.equal(p.lexicon, null);
  assert.equal(p.charLm, null);
  assert.equal(p.serverLm, null);
  assert.equal(p.gifs, null);
  assert.equal(p.globalStats, null);
  assert.equal(p.denylist, null);
  assert.equal(p.retriever, null);
  assert.equal(lines.filter((l) => /absent : persona chargée sans|index de récupération illisible/.test(l)).length, 7);
  assert.ok(lines.every((l) => !/jsp|zinzin|Camille joue/.test(l)), 'no data text in the logs');
});

test('load: an index file that opens but is not a valid index is closed (no locked file), the persona has no shots', async () => {
  let closed = 0;
  const loader = fixtureLoader();
  const bad = {
    ...loader,
    openSqlite: () => ({
      all: () => { throw new Error('no such table: units'); },
      get: () => undefined,
      close: () => { closed++; },
    }),
  };
  const p = await PersonaRuntime.load(personaConfig(), bad, makePeople());
  assert.equal(p.retriever, null);
  assert.equal(closed, 1);
});

test("load: extraDeny = the persona's own safety.extraDeny only; the bible's « À éviter » notes are not fed to it (A10.3)", async () => {
  const p = await PersonaRuntime.load(personaConfig({ safety: { extraDeny: ['autre-terme', 'terme-prive-test'] } }), fixtureLoader({ index: null }), makePeople());
  assert.deepEqual([...p.extraDeny], ['autre-terme', 'terme-prive-test']);
  assert.ok(Object.isFrozen(p.extraDeny));
});

test('load: stats and bible are required and must belong to this persona', async () => {
  const people = makePeople();
  await assert.rejects(PersonaRuntime.load(personaConfig(), fixtureLoader({ missing: ['stats/camille.json'] }), people), /ENOENT/);
  await assert.rejects(PersonaRuntime.load(personaConfig(), fixtureLoader({ missing: ['bibles/exemple.md'] }), people), /ENOENT/);
  // a bible of another persona
  const loader = fixtureLoader();
  const wrong = { ...loader, readText: () => loader.readText('bibles/exemple.md').replace('personaId: exemple', 'personaId: autre') };
  await assert.rejects(PersonaRuntime.load(personaConfig(), wrong, people), { name: 'ConfigError', message: /ne correspond pas/ });
  // stats of another person
  const otherStats = { ...loader, readJson: (/** @type {string} */ rel) => (rel === 'stats/camille.json' ? { ...loader.readJson(rel), personId: 'alex' } : loader.readJson(rel)) };
  await assert.rejects(PersonaRuntime.load(personaConfig(), otherStats, people), /stats de alex/);
  // invalid stats are a ConfigError naming the file, not its content
  const badStats = { ...loader, readJson: (/** @type {string} */ rel) => (rel === 'stats/camille.json' ? { personId: 'camille' } : loader.readJson(rel)) };
  await assert.rejects(PersonaRuntime.load(personaConfig(), badStats, people), { name: 'ConfigError', message: /stats\/camille\.json invalide/ });
  // a corrupt char LM is refused
  const badLm = { ...loader, readGzipJson: (/** @type {string} */ rel) => (rel === 'stats/camille.charlm.json.gz' ? { order: 3 } : loader.readGzipJson(rel)) };
  await assert.rejects(PersonaRuntime.load(personaConfig(), badLm, people), /modèle de caractères invalide/);
  await assert.rejects(PersonaRuntime.load(personaConfig({ personId: null, enabled: false }), loader, people), /personId non confirmé/);
});

test('load: first name and pronoun come from people.json (display name), else from the bible', async () => {
  const { persona } = await loadPersona();
  assert.equal(persona.firstName, 'Camille');
  persona.close();
  const { People } = require('../../src/core/people');
  const empty = People.load(null, []);
  const p = await PersonaRuntime.load(personaConfig(), fixtureLoader(), empty);
  assert.equal(p.firstName, 'Camille');
  assert.equal(p.pronoun, 'elle');
  p.close();
});

test('A11.1: the real reply rates are measured on the index units; the emote-only rate reaches stats.rates', async () => {
  const { realRates } = require('../../src/post/repetition');
  const { persona } = await loadPersona();
  try {
    const r = /** @type {NonNullable<typeof persona.retriever>} */ (persona.retriever);
    const expected = realRates(r.units.map((u) => ({ lines: r.target(u), ctxType: u.ctxType, ts: u.ts || null })));
    const { echo, multi, laughAt, emojiAt, assistantese, gifRepeat, openerTop3, insertTics, motif, firstWords, contMax, emojis, qGivenInterrog, comma, endMarks, questionOpeners, bibleShare, openers, joinSep, finalMarks, emoteAlone, ...rest } = /** @type {NonNullable<typeof persona.realRates>} */ (persona.realRates);
    // G11: the final marks and the emote-alone replies (tested in post/g11-generic)
    assert.ok(finalMarks === null || Math.abs(Object.values(/** @type {Record<string, number>} */ (finalMarks?.shares)).reduce((s, x) => s + x, 0) - 1) < 0.01);
    assert.ok(Array.isArray(emoteAlone));
    // G10: the step-05 opener table and join separator (the fixture stats have neither: the G9 rules; tested in post/g10-generic)
    assert.equal(openers ?? null, /** @type {any} */ (persona.stats).openers ?? null);
    assert.ok(joinSep === null || joinSep === undefined || ['.', ',', null].includes(joinSep.mark));
    // G9 repair 2: the share of messages holding a bible word, when the bible has some (tested in post/g9-repair-2)
    assert.ok(bibleShare === undefined || bibleShare === null || (bibleShare >= 0 && bibleShare <= 1));
    // G9 B: how the person's messages end (tested in persona/g9b-persona)
    assert.ok(endMarks === null || Math.abs(Object.values(/** @type {Record<string, number>} */ (endMarks)).reduce((s, x) => s + x, 0) - 1) < 0.01);
    // G9: the motif rate, the first-word shares, the continuation limit (tested in post/g9-generic)
    assert.ok(motif === null || (typeof motif === 'number' && motif >= 0 && motif <= 1));
    assert.ok(firstWords === null || Object.values(/** @type {Record<string, number>} */ (firstWords)).every((x) => x > 0 && x <= 1));
    assert.ok(contMax === null || (typeof contMax === 'number' && contMax >= 1));
    assert.ok(Array.isArray(emojis));
    // G8 B: the GIF reuse rate, the openers' top-3 shares and the tics the pipeline may add (tested in post/g8b)
    assert.ok(gifRepeat === null || gifRepeat === undefined || (gifRepeat >= 0 && gifRepeat <= 1));
    assert.ok(!openerTop3 || Object.values(openerTop3).every((x) => x > 0 && x <= 1));
    assert.ok(Array.isArray(insertTics));
    // G9 repair 1: the opener formulas the person asks a question with (tested in post/g9-repair)
    assert.ok(Array.isArray(questionOpeners));
    assert.deepEqual(rest, expected);
    // G7: the recent style rates (post/forms.js) give the multi-message share and the laugh positions; G8: the emoji ones
    const { styleRates } = require('../../src/post/forms');
    const style = /** @type {NonNullable<ReturnType<typeof styleRates>>} */ (styleRates(r.units.map((u) => ({ lines: r.target(u), ctxType: u.ctxType, ts: u.ts || null }))));
    assert.equal(multi, style.multi);
    assert.deepEqual(laughAt, style.laughAt);
    assert.deepEqual(emojiAt, style.emojiAt);
    // G8: the share of the replies holding an assistant phrase (the pipeline's quota)
    const { assistanteseHits, withNeDropped } = require('../../src/post/score');
    const { LEXICONS } = require('../../src/core/lexicons');
    const withLines = r.units.filter((u) => r.target(u).some((l) => l.trim()));
    // G8 review: the same phrases as the pipeline's quota (the « ne »-dropped forms included)
    assert.equal(assistantese, withLines.filter((u) => assistanteseHits(r.target(u), withNeDropped(LEXICONS.assistantese.terms)) > 0).length / withLines.length);
    // G8: the echo ledger starts empty (in memory, per process)
    assert.deepEqual(persona.echoLedger, { n: 0, sum: 0 });
    assert.deepEqual(persona.styleRates, style);
    // the echo share (REPORT2 P1 item 8) is measured on the reply units and the turn each one answered
    const lasts = r.lastTexts();
    assert.ok(lasts.size > 0, 'the fixture index has ctx_last');
    const { realEchoShare } = require('../../src/post/echo');
    assert.equal(echo, realEchoShare(r.units.filter((u) => u.kind === 'reply').map((u) => ({ lines: r.target(u), last: lasts.get(u.id) }))).share);
    assert.ok(typeof echo === 'number' && echo >= 0 && echo < 1);
    assert.ok(expected.n > 0 && expected.n <= r.size);
    assert.ok(expected.short.size > 0, 'the fixture has short replies');
    assert.ok(Object.keys(expected.byCtx).length > 0, 'per-ctxType rates (the units carry their ctxType)');
    assert.equal(/** @type {any} */ (persona.stats.rates).emoteOnly, expected.emoteOnly);
    // the reply forms the planner draws from (emote alone, GIF; G7: laugh and emoji of text replies; overall and per ctxType)
    const forms = /** @type {any} */ (persona.stats).replyForms;
    assert.deepEqual({ emoteOnly: forms.emoteOnly, gif: forms.gif, laugh: forms.laugh, emoji: forms.emoji }, { emoteOnly: expected.emoteOnly, gif: expected.gif, laugh: style.laugh, emoji: style.emoji });
    for (const [k, c] of Object.entries(expected.byCtx)) {
      assert.deepEqual(forms.byCtx[k], { ...c, laugh: style.byCtx[k].laugh, emoji: style.byCtx[k].emoji, question: style.byCtx[k].question });
    }
    assert.equal(persona.stats.personId, 'camille', 'the other stats are untouched');
    // G7: the plan's distributions moved to the recent replies (planStats), the casing too
    const { planStats } = require('../../src/post/forms');
    const raw = JSON.parse(fs.readFileSync(path.join(DATA, 'stats', 'camille.json'), 'utf8'));
    const moved = planStats(raw, style);
    assert.deepEqual(persona.stats.length.byCtx, moved.length.byCtx);
    assert.deepEqual(persona.stats.partsByBucket, moved.partsByBucket);
    assert.equal(persona.stats.casing.lowerStart, moved.casing.lowerStart);
  } finally {
    persona.close();
  }
  // without an index: no rates, the stats file as is
  const bare = new PersonaRuntime({ cfg: personaConfig(), stats: persona.stats, bible: persona.bible, firstName: 'Camille', pronoun: 'elle' });
  assert.equal(bare.realRates, null);
});

test('REPORT2 P1 item 7: the bible\'s formulas join the tic quota at their real rate, never the style card', async () => {
  const { bibleTicRegex, quotaLexiconOf } = require('../../src/persona/persona');
  const { compileTic } = require('../../src/post/repetition');
  const re = /** @type {RegExp} */ (compileTic(bibleTicRegex(["t'inquiète", 'pas de souci'])));
  for (const s of ["t'inquiète", 'T’INQUIETE', 'tinquiete', 't inquiete mec', 'ok pas de  souci']) {
    re.lastIndex = 0;
    assert.ok(re.test(s), s);
  }
  for (const s of ['inquiète', "t'inquiètes-tu", 'pas de soucis']) {
    re.lastIndex = 0;
    assert.ok(!re.test(s), s);
  }
  // the rate is measured on the index's target lines; a mined tic of the same id is replaced
  const units = [{ t: ['tkt ça va'] }, { t: ['bof', 'genre ouais'] }, { t: ['rien'] }, { t: ['genre'] }];
  const fake = /** @type {any} */ ({ units, target: (/** @type {{ t: string[] }} */ u) => u.t });
  const lex = { personId: 'camille', terms: [], tics: [{ id: 'genre', regex: '(?:genre)', ratePerMsg: 0.9 }, { id: 'wesh', regex: '(?:wesh)', ratePerMsg: 0.1 }] };
  const q = /** @type {NonNullable<ReturnType<typeof quotaLexiconOf>>} */ (quotaLexiconOf(lex, [{ id: 'genre', forms: ['genre'] }, { id: 'tkt', forms: ['tkt'] }], fake, 'camille'));
  assert.deepEqual(q.tics.map((t) => [t.id, t.ratePerMsg]), [['wesh', 0.1], ['genre', 0.4], ['tkt', 0.2]]);
  assert.equal(quotaLexiconOf(lex, [], fake, 'camille'), lex, 'no formula: the mined lexicon as is');
  assert.equal(/** @type {any} */ (quotaLexiconOf(null, [{ id: 'tkt', forms: ['tkt'] }], null, 'camille')).tics[0].ratePerMsg, 0, 'no index: rate 0');
  // the runtime: the quota lexicon carries them, the style card does not
  const { persona } = await loadPersona();
  try {
    const bible = /** @type {any} */ ({ ...persona.bible, tics: [{ id: 'zorglub', forms: ['zorglub'] }] });
    const rt = new PersonaRuntime({ cfg: persona.cfg, stats: persona.stats, bible, firstName: 'Camille', pronoun: 'elle', lexicon: persona.lexicon, retriever: persona.retriever });
    assert.ok(rt.quotaLexicon?.tics.some((t) => t.id === 'zorglub'));
    assert.ok(!rt.lexicon?.tics.some((t) => t.id === 'zorglub'));
    assert.ok(!rt.styleCard.includes('zorglub'));
  } finally {
    persona.close();
  }
});

test('a bible formula\'s rate is recency-weighted (half-life 540 days before the newest unit)', () => {
  const { quotaLexiconOf } = require('../../src/persona/persona');
  const DAY = 86_400_000;
  const units = [{ ts: 1000 * DAY, t: ['tkt'] }, { ts: (1000 - 540) * DAY, t: ['autre'] }];
  const fake = /** @type {any} */ ({ units, target: (/** @type {{ t: string[] }} */ u) => u.t });
  const q = /** @type {any} */ (quotaLexiconOf(null, [{ id: 'tkt', forms: ['tkt'] }], fake, 'camille'));
  assert.ok(Math.abs(q.tics[0].ratePerMsg - 1 / 1.5) < 1e-9, String(q.tics[0].ratePerMsg));
});

test('G8 B: the session casing model (step 15 table, the plan\'s start rate) and the tics the pipeline may add', async () => {
  const { persona } = await loadPersona();
  try {
    assert.equal(persona.casingModel, null, 'no step-15 table in the fixture: no model');
    const seq = { '1/1': 0.9, '0/1': 0.1 };
    const lexicon = /** @type {any} */ ({
      ...(persona.lexicon ?? { personId: 'camille', terms: [] }),
      tics: [...(persona.lexicon?.tics ?? []), {
        id: 'prenom-ouverture', regex: '^\s*@?(?:alex|sam)(?![A-Za-z])', ratePerMsg: 0.05, mode: 'reject', kind: 'opener', insert: '{NAME}',
      }],
      casing: { start: 0.42, seq },
    });
    const rt = new PersonaRuntime({ cfg: persona.cfg, stats: persona.stats, bible: persona.bible, firstName: 'Camille', pronoun: 'elle', lexicon, retriever: persona.retriever });
    assert.deepEqual(rt.casingModel, { start: rt.stats.casing.lowerStart, seq }, 'the session start: the plan\'s lowercase rate');
    assert.deepEqual(rt.realRates?.insertTics?.map((t) => `${t.id}:${t.form}:${t.at}`), ['prenom-ouverture:{NAME}:start']);
  } finally {
    persona.close();
  }
});
