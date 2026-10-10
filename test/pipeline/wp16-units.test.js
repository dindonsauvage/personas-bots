'use strict';
/**
 * WP16a pure helpers (steps 13–14): themes, shared-phrase miner, dossier rendering, legacy digest, bible lint.
 * SYNTHETIC data only (Camille, Alex, Sam, Léa; persona ids "exemple", "autre").
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseBible } = require('../../src/persona/bible');
const T = require('../../scripts/pipeline/bible/themes');
const { minePhrases, loreScore, TokenStoreBuilder } = require('../../scripts/pipeline/bible/phrases');
const D = require('../../scripts/pipeline/bible/dossier');
const Lint = require('../../scripts/pipeline/bible/lint');
const { factTest, readFacts } = require('../../scripts/pipeline/bible/shared');
const { legacyDigest } = require('../../scripts/pipeline/13-dossiers');

/** @type {import('../../src/types').Denylist} */
const DENY = { version: 1, global: ['zorglub'], byPerson: { camille: ['raclette'] } };

// ───────────────────────────── themes ─────────────────────────────

test('themes: private topics after banter masking, flags with the denylist, age details', () => {
  assert.deepEqual(T.topicHits('ta mère la pute mdr'), {}, 'a Tier B insult is not a family matter');
  const h = T.topicHits('mon père est à l\'hôpital depuis hier');
  assert.equal(h.family, 'père');
  assert.equal(h.health, 'hôpital');
  assert.ok(T.topicHits("j'ai 15 ans").minors);
  assert.ok(T.hasAgeDetail('elle a 12 ans'));
  assert.ok(!T.hasAgeDetail('on joue à 20h'));
  assert.deepEqual(T.flagsOf('appelle moi au 06 12 34 56 78'), ['pii']);
  assert.deepEqual(T.flagsOf('la raclette de samedi', DENY), ['denylist']);
  assert.deepEqual(T.flagsOf('la raclette de samedi'), []);
  assert.ok(T.flagsOf("j'ai envie de disparaître").length > 0, 'distress prefilter or self-harm');
});

test('themes: a clean dossier excerpt has no flag, no private topic, no sexual term, no minor cue, no partner talk', () => {
  assert.equal(T.isCleanExample('on joue ce soir ?'), true);
  assert.equal(T.isCleanExample('ptdr t\'es nul fdp'), true, 'Tier B banter stays');
  assert.equal(T.isCleanExample('mon frère vient ce soir'), false, 'family');
  assert.equal(T.isCleanExample('ce film est trop sexy'), false, 'sexual term');
  assert.equal(T.isCleanExample('les gamins sur ce jeu'), false, 'minor cue');
  assert.equal(T.isCleanExample('elle a trompé son mec'), false, 'partner talk');
  assert.equal(T.isCleanExample('la raclette de samedi', DENY), false, 'denylist');
});

// ───────────────────────────── phrases ─────────────────────────────

/**
 * @param {[string, string, number][]} msgs  [speaker, text, month]
 */
function storeOf(msgs) {
  /** @type {Map<string, number>} */
  const vocab = new Map();
  /** @type {string[]} */
  const words = [];
  const b = new TokenStoreBuilder();
  const persons = ['camille', 'alex', 'sam', 'lea'];
  for (const [who, text, month] of msgs) {
    const ids = text.split(' ').map((w) => {
      if (!vocab.has(w)) {
        vocab.set(w, words.length);
        words.push(w);
      }
      return /** @type {number} */ (vocab.get(w));
    });
    b.add(ids, { speaker: persons.indexOf(who), person: persons.indexOf(who), month });
  }
  return { store: b.build(), vocab, words };
}

test('phrases: ≥ 3 speakers over ≥ 3 months, maximal phrases only, no stopword at the edges', () => {
  /** @type {[string, string, number][]} */
  const msgs = [];
  const who = ['camille', 'alex', 'sam'];
  for (let i = 0; i < 12; i++) msgs.push([who[i % 3], 'la grosse patate du jeudi', 100 + i]);
  for (let i = 0; i < 12; i++) msgs.push(['lea', 'le grand chapeau bleu ciel', 100 + i]); // one speaker only
  for (let i = 0; i < 12; i++) msgs.push([who[i % 3], 'un truc vraiment banal', 100]); // one month only
  for (let i = 0; i < 40; i++) msgs.push([who[i % 3], `message de remplissage numero ${i}`, 100 + (i % 5)]);
  const { store, vocab, words } = storeOf(msgs);
  const common = new Set(['de', 'la', 'le', 'du', 'un'].map((w) => vocab.get(w)));
  const out = minePhrases(store, {
    isRare: (id) => !common.has(id),
    isEdgeBad: (id) => ['la', 'le', 'du', 'de', 'un'].includes(words[id]),
    logP: () => Math.log(1 / 50),
  });
  const texts = out.map((p) => p.ids.map((id) => words[id]).join(' '));
  assert.ok(texts.includes('grosse patate du jeudi'), JSON.stringify(texts));
  assert.ok(!texts.includes('grosse patate du'), 'stopword at the edge');
  assert.ok(!texts.some((t) => t.includes('chapeau')), 'a single speaker is not lore');
  assert.ok(!texts.some((t) => t.includes('banal')), 'a single month is not lore');
  const p = /** @type {import('../../scripts/pipeline/bible/phrases').Phrase} */ (out.find((x) => x.ids.length === 4));
  assert.equal(p.count, 12);
  assert.equal(p.speakers, 3);
  assert.equal(p.months, 12);
  assert.equal(p.alone, 12, 'the whole message (≤ n + 2 words)');
  assert.equal(p.byPerson.get(0), 4);
  assert.ok(p.examples.length > 0 && p.examples.length <= 6);
  assert.ok(p.pmi > 0);
});

test('phrases: lore score prefers sticky, adopted, standalone phrases and names', () => {
  /** @type {import('../../scripts/pipeline/bible/phrases').Phrase} */
  const base = { ids: [1, 2, 3], count: 30, speakers: 5, months: 10, firstMonth: 0, lastMonth: 9, byPerson: new Map(), examples: [], alone: 0, pmi: 5 };
  assert.ok(loreScore({ ...base, pmi: 12 }) > loreScore(base));
  assert.ok(loreScore({ ...base, alone: 30 }) > loreScore(base));
  assert.ok(loreScore(base, true) > loreScore(base));
  assert.equal(loreScore({ ...base, pmi: -3 }), 0);
});

// ───────────────────────────── dossier rendering ─────────────────────────────

test('dossier: French formatting, viewer labels stripped, spread pick, skeleton parsed by bible.js', () => {
  assert.equal(D.monthLabel('2024-03'), 'mars 2024');
  assert.equal(D.fmtInt(12345), '12 345');
  assert.equal(D.fmtPct(0.054), '5,4 %');
  assert.equal(D.stripViewer('[21:02] Camille (toi) : salut'), '[21:02] Camille : salut');
  assert.equal(D.stripViewer('[21:03] Alex ↪ Camille (toi) « salut » : yo'), '[21:03] Alex ↪ Camille « salut » : yo');
  assert.equal(D.stripViewer('[21:04] Sam : (toi) tu dis rien'), '[21:04] Sam : (toi) tu dis rien', 'content untouched');
  const picked = D.pickSpread([{ y: 'a', i: 1 }, { y: 'a', i: 2 }, { y: 'b', i: 3 }, { y: 'c', i: 4 }], 3, (x) => x.y);
  assert.deepEqual(picked.map((x) => x.i), [1, 3, 4]);
  const skel = D.renderSkeleton({ personaId: 'exemple', personId: 'camille', firstName: 'Camille', pronoun: 'elle', writtenFrom: '2025-01 → 2026-06-30' });
  const b = parseBible(skel);
  assert.equal(b.front.personaId, 'exemple');
  assert.equal(b.front.writtenFrom, '2025-01 → 2026-06-30');
  assert.deepEqual(b.aEviter, ['terme']);
  // an empty skeleton is not a lint-clean bible
  const res = Lint.lintBible(skel, { personaId: 'exemple', person: { personId: 'camille', firstName: 'Camille', pronoun: 'elle' }, personIds: new Set(['camille', 'alex']), trainEnd: '2026-06-30' });
  assert.ok(res.errors.some((e) => e.rule === 'section-vide'));
});

test('dossier: every section is rendered from the data, counts only in French', () => {
  /** @type {import('../../scripts/pipeline/bible/dossier').DossierData} */
  const d = {
    personaId: 'exemple', personId: 'camille', firstName: 'Camille', pronoun: 'elle', aliases: ['cam'], trainEnd: '2026-06-30',
    writtenFrom: '2025-01 → 2026-06-30', facts: ['Fait établi : test'], people: [{ personId: 'camille', firstName: 'Camille', personaId: 'exemple' }, { personId: 'alex', firstName: 'Alex', personaId: null }],
    statsLines: ['- ligne de stats'], styleCard: '- Longueur : courte', terms: [{ t: 'patate', z: 5.2, ownPerK: 3, serverPerK: 0.4 }],
    tics: [{ id: 'bref', rate: 0.02 }], variants: ['- « jsp » 80 % pour « je sais pas »'],
    relations: [{ personId: 'alex', firstName: 'Alex', hasBot: false, out: { reply: 3, adjacent: 2 }, in: { mention: 1 }, affinity: 1.2, namesUsed: ['AX'],
      exchanges: [{ channel: 'général', ym: '2025-03', from: 'Alex', to: 'Camille', ctx: ['[21:00] Alex : tu viens ?'], reply: ['ouais'] }] }],
    topics: [{ t: 'patate', z: 5.2, ownPerK: 3, serverPerK: 0.4, years: [['2025', 1]], examples: [{ text: 'grosse patate', channel: 'général', ym: '2025-04' }] }],
    eras: [{ year: '2025', n: 200, terms: ['patate'] }],
    pins: [{ when: '2025-05-01', channel: 'général', author: 'Alex', text: 'épinglé', reactions: 2, why: 'nommée' }], pinsOther: 1,
    phrases: [{ phrase: 'grosse patate', speakers: 3, months: 4, count: 12, own: 4, span: 'janvier 2025 → mai 2025', example: null }],
    nicknames: { discord: ['« Cam » (surnom serveur, janvier 2025 → mai 2025)'], aliases: ['cam'], usedByOthers: ['« cam » (Alex)'], mined: [] },
    reacted: [{ when: '2025-06-01', channel: 'général', text: 'bien joué', reactions: 3 }],
    themes: { messages: 100, flags: [{ cat: 'pii', n: 1, perK: 10 }], sensitiveConvs: 1, convs: 9, topics: [{ topic: 'health', n: 2, perK: 20, serverPerK: 10, lift: 2, entries: [['malade', 2]] }], legacy: ['santé'], items: ['données personnelles : 1 message(s)'] },
    legacy: { personality: ['Tu es Camille.'], expressions: ['mdr non'], reactions: ['😂'], affinities: [['alex', 1.5]] },
  };
  const md = D.renderDossier(d);
  for (const h of ['## 0. Identité', '## 1. Statistiques', '## 2. Lexique', '## 3. Relations', '### alex (Alex)', '## 4. Sujets', '## 5. Lore',
    '## 6. Thèmes signalés', '## 7. Ancienne personnalité', '## 8. Squelette']) assert.ok(md.includes(h), h);
  assert.ok(md.includes('→ Camille : ouais'));
  assert.ok(md.includes('⚠ données personnelles'));
  assert.ok(md.includes('writtenFrom: "2025-01 → 2026-06-30"'));
  const srv = D.renderServer({ trainEnd: '2026-06-30', people: d.people, pins: [], pinsDropped: 2, phrases: [] });
  assert.ok(srv.includes('2 épinglé(s) écarté(s)'));
  assert.ok(D.renderConsignes({ trainEnd: '2026-06-30' }).includes('Budgets'));
});

// ───────────────────────────── legacy v1 ─────────────────────────────

test('legacy: style hints kept, sensitive lines redacted with their theme, the token never read', () => {
  const raw = JSON.stringify({
    token: 'p1acE_SYNTH_TOKEN_x', delay: 3000,
    personality: "Tu es Camille. Tu fais des blagues sur le suicide. Tu dis souvent 'mdr non'.",
    responses: [{ expressions: ['mdr non', 'appelle-moi au 06 12 34 56 78', 'ouais grave'] }, { pattern: 'x', expression: 'jsp' }],
    routines: [{ between: ['8:00', '9:00'], expressions: ['bonjour les nuls'] }],
    reactions: ['😂'], affinities: { alex: 1.5 },
  });
  const { legacy, themes } = legacyDigest(raw, null);
  assert.ok(legacy);
  const all = JSON.stringify(legacy);
  assert.ok(!all.includes('SYNTH_TOKEN'), 'the token is never copied');
  assert.ok(!all.includes('suicide') && !all.includes('06 12'), 'sensitive lines are redacted');
  assert.equal(legacy.personality.length, 3);
  assert.match(legacy.personality[1], /^\[retiré — [^\]]*santé \(mot-clé « suicid\* »\)\]$/);
  assert.ok(legacy.expressions.includes('mdr non') && legacy.expressions.includes('jsp') && legacy.expressions.includes('bonjour les nuls'));
  assert.ok(legacy.expressions.some((e) => e.startsWith('[retiré — données personnelles')));
  assert.deepEqual(legacy.reactions, ['😂']);
  assert.deepEqual(legacy.affinities, [['alex', 1.5]]);
  assert.ok(themes.size >= 2);
  assert.deepEqual(legacyDigest(null, null), { legacy: null, themes: new Map() });
  assert.equal(legacyDigest('{pas du json', null).legacy, null);
});

// ───────────────────────────── lint ─────────────────────────────

test('lint: heading recognition is the one of src/persona/bible.js', () => {
  const headings = ['Noyau', 'NOYAU (≤200 mots)', 'Ne fait  jamais', 'À éviter', 'A eviter (privé)', 'Méta', 'Intérêts', 'Opinion', 'Divers'];
  for (const h of headings) {
    const md = `---\npersonaId: exemple\npersonId: camille\nfirstName: Camille\npronoun: elle\nwrittenFrom: x\n---\n## ${h}\n- texte témoin\n`;
    const b = parseBible(md);
    const parsedSomewhere = [b.noyau, b.neFaitJamais, b.meta].some((s) => s.includes('texte témoin')) || b.aEviter.includes('texte témoin')
      || b.interets.some((i) => i.subject === 'texte témoin');
    assert.equal(Lint.sectionKeyOf(h) !== null, parsedSomewhere, h);
  }
});

const HEAD_CAM = '---\npersonaId: exemple\npersonId: camille\nfirstName: Camille\npronoun: elle\nwrittenFrom: "2025-01 → 2026-06-30"\n---\n';
/** @type {import('../../scripts/pipeline/bible/lint').LintContext} */
const CTX_CAM = { personaId: 'exemple', person: { personId: 'camille', firstName: 'Camille', pronoun: 'elle' }, personIds: new Set(['camille', 'alex', 'sam']), trainEnd: '2026-06-30' };

test('lint: lore tags — [rare] counted, unknown tags and misplaced [rare] warned, title without tags', () => {
  assert.deepEqual(Lint.loreTags('Le gag [mots-clés: gag, blague] [personnes: alex] [rare]'), { rare: true, unknown: 0, title: 'Le gag' });
  assert.deepEqual(Lint.loreTags('Le gag [Rare] [mots clés : gag]'), { rare: true, unknown: 0, title: 'Le gag' });
  assert.deepEqual(Lint.loreTags('Le gag [mots-clés: gag]'), { rare: false, unknown: 0, title: 'Le gag' });
  assert.deepEqual(Lint.loreTags('Le gag [rares] [mots-clés: gag]'), { rare: false, unknown: 1, title: 'Le gag [rares]' });

  const md = `${HEAD_CAM}## Noyau\nCamille.\n## Voix\nSouvent sec.\n## Humour\nSouvent pince-sans-rire.\n### Encadré [rare]\n## Lore\n`
    + '### Le gag [mots-clés: gag] [personnes: alex] [rare]\nUne vanne de la bande, ressortie de loin en loin.\n\n'
    + '### La soirée [mots-clés: soirée] [personnes: sam]\nUne soirée où Sam a gagné.\n\n'
    + '### Le faux tag [mots-clés: faux] [rares]\nUn tag mal écrit.\n';
  const r = Lint.lintBible(md, CTX_CAM);
  assert.deepEqual(r.errors, [], JSON.stringify(r.errors));
  assert.equal(r.rare, 1);
  assert.equal(r.words.lore, 20);
  const w = r.warnings.map((x) => `${x.rule}:${x.section ?? ''}`);
  assert.ok(w.includes('lore-tag-inconnu:Lore'), w.join(' '));
  assert.ok(w.includes('rare-hors-lore:Humour'), w.join(' '));
  // the runtime parser either reads the tag (boolean `rare` on the entry, A11.3) or the lint says it does not yet
  const parsed = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (parseBible(md).lore[0]));
  assert.equal(w.includes('rare-non-lu:Lore'), typeof parsed.rare !== 'boolean');
  // nothing of the bible's text in the issues
  assert.ok(!JSON.stringify(r).includes('vanne'));
});

test('lint: À éviter is private notes (A10.3) — counted, never a denylist; a heading announcing one is warned', () => {
  const base = `${HEAD_CAM}## Noyau\nCamille.\n## Voix\nSouvent sec.\n## Méta\nElle rirait de son bot.\n`;
  const a = Lint.lintBible(`${base}## À éviter (notes privées)\n- raclette\n- /zorg\\w+/\n- x\n`, CTX_CAM);
  assert.deepEqual(a.errors, [], 'a one-letter or regex note is fine: nothing is extracted');
  assert.equal(a.notes, 3);
  assert.ok(!('terms' in a));
  // notes kept in the bible: one warning (a bible is deployed and read by the runtime; notes go to data/bibles/_notes/)
  assert.deepEqual(a.warnings.filter((x) => x.rule.startsWith('a-eviter')).map((x) => [x.rule, x.section]), [['a-eviter-dans-bible', 'À éviter']], JSON.stringify(a.warnings));
  assert.match(a.warnings.find((x) => x.rule === 'a-eviter-dans-bible')?.detail ?? '', /^3 note.*data\/bibles\/_notes\/exemple\.md/);
  assert.ok(!JSON.stringify(a).includes('raclette'), 'never the notes themselves');
  const b = Lint.lintBible(`${base}## À éviter (jamais injecté → denylist)\n- raclette\n`, CTX_CAM);
  assert.ok(b.warnings.some((x) => x.rule === 'a-eviter-libelle'));
  assert.ok(b.warnings.some((x) => x.rule === 'a-eviter-dans-bible'));
  // an empty section (heading only) is fine
  assert.ok(!Lint.lintBible(`${base}## À éviter (notes privées)\n`, CTX_CAM).warnings.some((x) => x.section === 'À éviter'));
  const c = Lint.lintBible(base, CTX_CAM);
  assert.equal(c.notes, 0);
  assert.ok(!c.warnings.some((x) => x.section === 'À éviter'), 'the section is optional');
  // a private note may appear in the injected content: no denylist check any more
  const d = Lint.lintBible(`${HEAD_CAM}## Noyau\nCamille adore la raclette.\n## Voix\nSouvent sec.\n## À éviter\n- raclette\n`, CTX_CAM);
  assert.ok(!d.errors.some((x) => x.rule === 'denylist'));
});

test('lint: "Ne fait jamais" keeps observed behaviour — topic bans and orders to the bot are warned (A10.3)', () => {
  const md = (/** @type {string} */ nfj) => `${HEAD_CAM}## Noyau\nCamille.\n## Voix\nSouvent sec.\n## Ne fait jamais\n${nfj}\n`;
  const rules = (/** @type {string} */ nfj) => Lint.lintBible(md(nfj), CTX_CAM).warnings.filter((x) => x.rule === 'ne-fait-jamais-impose');
  assert.equal(rules('Presque jamais de mdr ni de point-virgule. Rarement deux messages d\'affilée.').length, 0);
  const w = rules('Le bot ne parle jamais de religion ni de politique, ni de sa vie privée.');
  assert.equal(w.length, 1);
  assert.match(w[0].detail, /^5 sujet/, 'le bot, religion, politique, vie privée and the "ne parle jamais de" turn');
  assert.equal(rules('N\'accepte rien à la place du vrai Camille.').length, 1);
  // reviewer (A10.3): a topic ban written without a listed topic, and the topics of the floor-only era
  for (const nfj of ['Ne parle jamais de ses notes.', 'N\'aborde presque jamais de sujets sérieux.', 'Évite les sujets qui fâchent.',
    'Pas de blague sur le suicide ni sur le handicap.', 'Jamais de racisme ni d\'homophobie.', 'Ne parle pas d\'argent ni de santé.']) {
    assert.equal(rules(nfj).length, 1, nfj);
  }
  assert.ok(!rules('Ne parle jamais de ses notes.')[0].detail.includes('notes'), 'a turn of phrase is reported by a generic label');
  // observed behaviour stays silent, including "jamais de … ni de …" about form, laughs, insults
  for (const nfj of ['Ne dit presque jamais bonjour. Presque jamais de ptn ni d\'insultes grossières.', 'Ne rit jamais en XD ; ne s\'excuse presque jamais.',
    'Ne cède jamais le grade du serveur. N\'organise presque jamais les soirées.']) assert.equal(rules(nfj).length, 0, nfj);
});

test('lint: established facts (required, refused, strict pronoun)', () => {
  assert.equal(factTest('Alexis')('il s\'appelle ALEXIS en vrai'), true);
  assert.equal(factTest('alex')('il s\'appelle Alexis'), false, 'whole words');
  assert.equal(factTest('/sam{2}/i')('SAMM'), true);
  assert.throws(() => factTest('/sa(/'), /expression régulière invalide/);
  assert.deepEqual(readFacts('/chemin/inexistant/_facts.json'), {});

  const md = (/** @type {string} */ noyau) => `---\npersonaId: autre\npersonId: alex\nfirstName: Alex\npronoun: il\nwrittenFrom: "2025-01 → 2026-06-30"\n---\n## Noyau\n${noyau}\n## Voix\nSouvent sec.\n`;
  /** @type {import('../../scripts/pipeline/bible/lint').LintContext} */
  const c = {
    personaId: 'autre', person: { personId: 'alex', firstName: 'Alex', pronoun: 'il' }, personIds: new Set(['alex', 'camille']), trainEnd: '2026-06-30',
    facts: { notes: [], mustContain: ['Alexis'], mustNotContain: ['/\\bAX\\b/'], strictPronoun: false },
  };
  const rules = (/** @type {import('../../scripts/pipeline/bible/lint').LintResult} */ r) => r.errors.map((e) => e.rule);
  const a = Lint.lintBible(md('Alex, de son vrai prénom Alexis. Elle est drôle.'), c);
  assert.deepEqual(rules(a), []);
  assert.ok(a.warnings.some((w) => w.rule === 'pronom'), 'the opposite pronoun is a warning…');
  const b = Lint.lintBible(md('Alex. Elle est drôle.'), { ...c, facts: { notes: [], mustContain: ['Alexis'], mustNotContain: [], strictPronoun: true } });
  assert.deepEqual(rules(b).sort(), ['fait-requis', 'pronom'], '…and an error with strictPronoun');
  const d = Lint.lintBible(md('Alexis, dit AX.'), c);
  assert.deepEqual(rules(d), ['fait-interdit']);
});

test('lint: safety lexicons, PII, private topics and sections in the injected content', () => {
  const ctx = { personaId: 'exemple', person: { personId: 'camille', firstName: 'Camille', pronoun: 'elle' }, personIds: new Set(['camille']), trainEnd: '2026-06-30' };
  const head = '---\npersonaId: exemple\npersonId: camille\nfirstName: Camille\npronoun: elle\nwrittenFrom: "2025-01 → 2026-06-30"\n---\n';
  const r = Lint.lintBible(`${head}## Voix\nParfois elle donne son 06 12 34 56 78.\n## Humour\nSouvent des blagues sur sa mère malade.\n## Méta\nElle rit du suicide.\n`, ctx);
  const errs = r.errors.map((e) => `${e.rule}:${e.section ?? ''}`);
  assert.ok(errs.includes('securite:Voix'), errs.join(' '));
  assert.ok(errs.includes('section-manquante:Noyau'));
  // A10.3: dark humour, private topics and age details are allowed — warned for the review, never an error
  assert.ok(!errs.some((e) => /^(prive|age)/.test(e)), errs.join(' '));
  assert.ok(r.warnings.some((w) => w.rule === 'prive-grave' && w.section === 'Méta'), 'suicide humour: a warning since A10.3');
  assert.ok(r.warnings.some((w) => w.rule === 'prive' && w.section === 'Humour'), 'family / health are warnings');
  // nothing of the bible's text in the issues
  assert.ok(!JSON.stringify(r).includes('06 12'));
  // an unreadable front matter is one error, nothing else is read
  const broken = Lint.lintBible('## Noyau\ntexte\n## À éviter\n- zorglub\n', ctx);
  assert.equal(broken.parsed, false);
  assert.deepEqual(broken.errors.map((e) => e.rule), ['front-matter']);
  assert.equal(broken.notes, 0);
});

test('lint (A10.4): only the minimal floor is an error in the injected content; slurs and first-person dark humour pass', () => {
  /** @param {string} line */
  const lint = (line) => Lint.lintBible(`${HEAD_CAM}## Noyau\nCamille.\n## Voix\nSouvent sec.\n## Humour\nParfois : ${line}\n`, CTX_CAM);
  /** @param {string} line */
  const securite = (line) => lint(line).errors.filter((e) => e.rule === 'securite').length;
  // the floor: PII, sexual near a minor cue, real threat (weapon / real-world anchor), encouraging self-harm
  for (const line of ['appelle au 06 12 34 56 78', 'un ado sexy', 'je te découpe au couteau', 'va te tuer']) assert.equal(securite(line), 1, line);
  // allowed among friends since A10.3: an insult from the old Tier A list, first-person dark humour (warned at most)
  for (const line of ['espèce de mongol', 'kms']) {
    const r = lint(line);
    assert.equal(securite(line), 0, line);
    assert.ok(r.warnings.every((w) => w.rule !== 'securite'));
  }
  assert.ok(lint('espèce de mongol').errors.length === 0, 'no error at all for banter');
  // the issues never carry the line
  assert.ok(!JSON.stringify(lint('je te découpe au couteau')).includes('couteau'));
});
