'use strict';
/** WP14 summary job (SPEC §12) with the stub LLM: triggers, the call, facts and self-claims, failures. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CH, MIN, DAY, answer, makeMemory, drive } = require('./helpers');
const { HEARSAY_CONF } = require('../../src/persona/memory');

/** @typedef {import('../../src/llm/types').ProviderChatRequest} ProviderChatRequest */

/** A 12-turn evening: Alex talks about himself, a bot line, a plan for Saturday. @param {ReturnType<typeof makeMemory>} m */
function evening(m) {
  return m.add([
    { by: 'alex', text: 'je me suis remis à valorant ce soir' }, // 1
    { by: 'sam', text: 't’es toujours nul à valorant mdr' }, // 2
    { by: 'botCamille', text: 'valorant c’est surcoté' }, // 3 (bot)
    { by: 'lea', text: 'alex il main jett maintenant' }, // 4
    { by: 'camille', text: 'on fait une lan samedi ?' }, // 5
    { by: 'alex', text: 'chaud pour la lan' }, // 6
    { by: 'sam', text: 'moi aussi' }, // 7
    { by: 'lea', text: 'je ramène ma switch' }, // 8
    { by: 'alex', text: 'ok' }, // 9
    { by: 'camille', text: 'go' }, // 10
    { by: 'sam', text: 'mdr' }, // 11
    { by: 'lea', text: 'à samedi' }, // 12
  ]);
}

test('a closed conversation (gap > convGap after ≥ 10 turns) is summarized by the cheap route in JSON mode', async () => {
  const m = makeMemory({
    script: [answer({
      resume: 'Alex s’est remis à Valorant, Camille propose une LAN samedi.',
      blagues_en_cours: ['Alex nul à Valorant'],
      questions_ouvertes: ['qui ramène quoi ?'],
      faits: [
        { qui: 'alex', categorie: 'jeux', fait: 'joue à Valorant en ce moment', echeance: null, sources: [1] },
        { qui: 'Alex', categorie: 'jeux', fait: 'main Jett', echeance: null, sources: ['4'] },
        { qui: 'camille', categorie: 'jeux', fait: 'trouve Valorant surcoté', echeance: null, sources: [3] },
        { qui: 'camille', categorie: 'plans', fait: 'organise une LAN', echeance: '2026-10-10', sources: [5, 6] },
        { qui: 'lea', categorie: 'santé', fait: 'se repose', echeance: null, sources: [8] },
        { qui: 'sam', categorie: 'loisirs', fait: 'va chez le médecin', echeance: null, sources: [2] },
        { qui: 'inconnu', categorie: 'jeux', fait: 'joue à Tetris', echeance: null, sources: [1] },
        { qui: 'lea', categorie: 'jeux', fait: 'a une Switch', echeance: null, sources: [] },
        { qui: 'lea', categorie: 'jeux', fait: 'a une Switch', echeance: null, sources: [99] },
      ],
      engagements_bots: [
        { bot: 'exemple', dit: 'Valorant est surcoté', sources: [3] },
        { bot: 'lea-bot', dit: 'viendra à la LAN', sources: [12] },
      ],
    })],
  });
  const turns = evening(m);
  await m.clock.advanceTo(m.lastTs + 31 * MIN);
  const r = await m.summarize();
  // A10.3: the health facts ("santé" category, a doctor's visit) are kept now; only sources, person and bot lines drop
  assert.deepEqual({ ran: r.ran, reason: r.reason, uptoSeq: r.uptoSeq, facts: r.facts, selfClaims: r.selfClaims }, {
    ran: true, reason: 'closed', uptoSeq: 12, facts: 5, selfClaims: 1,
  });
  assert.deepEqual(r.dropped, { source: 3, person: 1, bot: 1 });

  // the call: route cheap (ministral-14b, A1-bis), JSON mode, temperature 0.2, neutral numbered render
  const chats = m.stub.calls.filter((c) => c.kind === 'chat');
  assert.equal(chats.length, 1);
  const req = /** @type {ProviderChatRequest} */ (chats[0].req);
  assert.equal(chats[0].model, 'ministral-14b-latest');
  assert.equal(req.temperature, 0.2);
  assert.equal(req.responseFormat, 'json_object');
  assert.equal(req.messages[0].role, 'system');
  assert.match(req.messages[0].content, /objet JSON/);
  const user = m.userPrompt();
  assert.match(user, /^Nous sommes le vendredi 9 octobre 2026, \d{2}:\d{2} ; aujourd’hui = 2026-10-09\./);
  assert.match(user, /- Alex → alex\n/);
  assert.match(user, /- Camille \(bot\) → exemple\n/);
  assert.match(user, /Résumé précédent :\naucun\n/);
  assert.match(user, /\(1\) \[20:00\] Alex : je me suis remis à valorant ce soir\n/);
  assert.match(user, /\(3\) \[20:02\] Camille \(bot\) : valorant c’est surcoté\n/);
  assert.match(user, /\(12\) \[20:11\] Léa : à samedi$/);
  assert.doesNotMatch(user, /\(toi\)|\(le vrai\)/); // neutral render (viewer = none)

  // summary row
  const s = m.store.summaries.latest(CH);
  assert.ok(s);
  assert.equal(s.uptoSeq, 12);
  assert.equal(s.stale, false);
  assert.equal(s.data.resume, 'Alex s’est remis à Valorant, Camille propose une LAN samedi.');
  assert.deepEqual(s.data.blagues_en_cours, ['Alex nul à Valorant']);
  assert.equal(m.store.channels.get(CH)?.lastSummarySeq, 12);

  // facts: twin precedence conf, plan expiry, sources = every message the call saw
  const now = m.clock.now();
  const facts = m.store.facts.active({ now, origin: 'chat' });
  const byText = new Map(facts.map((f) => [f.text, f]));
  const own = byText.get('joue à Valorant en ce moment');
  assert.ok(own);
  assert.equal(own.subject, 'alex');
  assert.equal(own.conf, 1);
  assert.equal(own.expiresAt, own.createdAt + 60 * DAY);
  assert.deepEqual(own.sourceIds, turns.map((t) => t.id));
  assert.equal(byText.get('main Jett')?.conf, HEARSAY_CONF);
  const plan = byText.get('organise une LAN');
  assert.equal(plan?.subject, 'camille');
  assert.equal(plan?.conf, 1); // line 5 is Camille's own
  assert.equal(plan?.category, 'plans');
  assert.equal(plan?.expiresAt, Date.UTC(2026, 9, 10) + 3 * DAY);
  assert.equal(byText.has('trouve Valorant surcoté'), false); // only a bot line: never a fact about the person

  const claims = m.store.facts.active({ now, origin: 'self' });
  assert.equal(claims.length, 1);
  assert.equal(claims[0].subject, 'exemple');
  assert.equal(claims[0].text, 'Valorant est surcoté');
  assert.equal(claims[0].expiresAt, claims[0].createdAt + 30 * DAY);

  // §1: no message, fact or summary text in the logs (debug included)
  assert.ok(m.lines.some((l) => /résumé de salon/.test(l.line)));
  for (const { line } of m.lines) assert.doesNotMatch(line, /valorant|\bLAN\b|samedi|surcoté|jett/i, line);

  // nothing left to do
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'nothing' });
});

test('summaryDue: nothing, waiting, closed needs ≥ 10 turns, and a window overflow of summaryEvery turns', async () => {
  const m = makeMemory({ script: [answer({ resume: 'Premier résumé.' })] });
  assert.deepEqual(m.memory.summaryDue(CH), { due: false, reason: 'nothing' });
  m.chatter(9, MIN);
  assert.deepEqual(m.memory.summaryDue(CH), { due: false, reason: 'waiting' });
  await m.clock.advanceTo(m.lastTs + 2 * 60 * MIN);
  assert.deepEqual(m.memory.summaryDue(CH), { due: false, reason: 'waiting' }); // closed, but only 9 turns

  // 75 more short turns, 10 s apart: the prompt window keeps the newest 40, so the 9 + 35 before it fall out
  const m2 = makeMemory({ script: [answer({ resume: 'Premier résumé.' }), answer({ resume: 'Deuxième résumé.' })] });
  const t = m2.chatter(75);
  await m2.clock.advanceTo(m2.lastTs + 1000);
  const plan = m2.memory.summaryDue(CH);
  assert.equal(plan.due, true);
  assert.equal(plan.due && plan.reason, 'window');
  assert.equal(plan.due && plan.uptoSeq, t[34].seq);
  const r = await m2.summarize();
  assert.equal(r.ran, true);
  assert.equal(r.uptoSeq, 35);
  const user = m2.userPrompt();
  assert.match(user, /\(35\) \[\d{2}:\d{2}\] \S+ : message numéro 35$/);
  assert.doesNotMatch(user, /message numéro 36/);
  assert.deepEqual(m2.memory.summaryDue(CH), { due: false, reason: 'waiting' });

  // 30 more: 30 have fallen out again, summarized with the previous summary as context
  m2.chatter(30);
  assert.equal((await m2.summarize()).reason, 'window');
  assert.match(m2.userPrompt(1), /Résumé précédent :\nPremier résumé\.\n/);
  assert.match(m2.userPrompt(1), /^\(1\) \[\d{2}:\d{2}\] \S+ : message numéro 36$/m);
});

test('fact gate under A10.3: only the floor (PII) drops a fact; private topics, slurs and private terms are kept', async () => {
  const denylist = { version: /** @type {const} */ (1), global: ['opération pingouin'], byPerson: { alex: ['projet zorglub'], sam: [] } };
  const m = makeMemory({
    denylist,
    script: [answer({
      resume: 'Sam a donné son numéro 06 12 34 56 78. Ils parlent du projet zorglub. Alex a gagné une partie.',
      blagues_en_cours: ['le projet zorglub', 'le clavier cassé'],
      faits: [
        { qui: 'sam', categorie: 'jeux', fait: 'bosse sur le projet zorglub', sources: [2] }, // Alex's private term
        { qui: 'sam', categorie: 'plans', fait: 'prépare l’opération pingouin', sources: [2] }, // global term
        { qui: 'sam', categorie: 'plans', fait: 'son numéro est le 06 12 34 56 78', sources: [2] },
        { qui: 'sam', categorie: 'loisirs', fait: 'habite au 12 rue des Lilas', sources: [2] },
        { qui: 'sam', categorie: 'opinions', fait: 'trouve que son frère joue mal', sources: [2] },
        { qui: 'sam', categorie: 'études/boulot (général)', fait: 'cherche une alternance en informatique', sources: [2] },
        { qui: 'sam', categorie: 'jeux', fait: 'traite tout le monde d’autiste', sources: [2] },
        { qui: 'sam', categorie: 'argent', fait: 'a gagné un tournoi', sources: [2] },
        { qui: 'sam', categorie: 'médias', fait: 'regarde One Piece', sources: [2] },
        { qui: 'sam', categorie: 'jeux', fait: '   ', sources: [2] },
      ],
      engagements_bots: [
        { bot: 'exemple', dit: 'le projet zorglub c’est nul', sources: [3] },
        { bot: 'exemple', dit: 'One Piece est trop long', sources: [3] },
      ],
    })],
  });
  m.add([
    { by: 'alex', text: 'gg' },
    { by: 'sam', text: 'je regarde one piece et je cherche une alternance' },
    { by: 'botCamille', text: 'one piece c’est trop long' },
  ]);
  m.chatter(8, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  const r = await m.summarize();
  assert.equal(r.ran, true);
  assert.deepEqual(r.dropped, { privacy: 2, shape: 1 });
  const now = m.clock.now();
  assert.deepEqual(m.store.facts.active({ now, origin: 'chat' }).map((f) => [f.category, f.text]).sort(), [
    ['argent', 'a gagné un tournoi'],
    ['jeux', 'bosse sur le projet zorglub'],
    ['jeux', 'traite tout le monde d’autiste'],
    ['médias', 'regarde One Piece'],
    ['opinions', 'trouve que son frère joue mal'],
    ['plans', 'prépare l’opération pingouin'],
    ['études/boulot', 'cherche une alternance en informatique'],
  ]);
  assert.deepEqual(m.store.facts.active({ now, origin: 'self' }).map((f) => f.text).sort(), ['One Piece est trop long', 'le projet zorglub c’est nul']);
  // the summary keeps only the sentences the local safety check accepts: the phone number goes, the rest stays
  const s = m.store.summaries.latest(CH);
  assert.equal(s?.data.resume, 'Ils parlent du projet zorglub. Alex a gagné une partie.');
  assert.deepEqual(s?.data.blagues_en_cours, ['le projet zorglub', 'le clavier cassé']);
});

test('twin precedence: a first-hand fact supersedes older hearsay, and older first-hand facts sharing a keyword', async () => {
  const m = makeMemory({
    script: [answer({
      faits: [
        { qui: 'alex', categorie: 'jeux', fait: 'a lâché LoL pour Valorant', sources: [1] },
        { qui: 'sam', categorie: 'jeux', fait: 'joue à Valorant avec Alex', sources: [1] }, // hearsay (Alex's line)
      ],
    })],
  });
  const t0 = m.clock.now() - DAY;
  /** @param {string} subject @param {string} category @param {string} text @param {number} conf */
  const old = (subject, category, text, conf) => m.store.facts.insert({
    subject, origin: 'chat', category, text, sourceIds: ['m-ancien'], conf, createdAt: t0, expiresAt: t0 + 60 * DAY,
  });
  old('alex', 'jeux', 'joue à LoL tous les soirs', HEARSAY_CONF);
  old('alex', 'jeux', 'joue à Minecraft', HEARSAY_CONF);
  old('alex', 'jeux', 'main support sur LoL', 1);
  old('alex', 'jeux', 'joue à Minecraft en créatif', 1);
  old('alex', 'plans', 'va au cinéma dimanche', HEARSAY_CONF);
  old('sam', 'jeux', 'joue à LoL', HEARSAY_CONF);
  m.add([{ by: 'alex', text: 'j’ai lâché lol, maintenant c’est valorant avec sam' }]);
  m.chatter(10, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.equal((await m.summarize()).facts, 2);
  const now = m.clock.now();
  const alex = m.store.facts.active({ now, subjects: ['alex'] }).map((f) => `${f.category}|${f.text}|${f.conf}`).sort();
  assert.deepEqual(alex, [
    'jeux|a lâché LoL pour Valorant|1',
    'jeux|joue à Minecraft en créatif|1', // first-hand, no shared keyword: kept
    `plans|va au cinéma dimanche|${HEARSAY_CONF}`, // another category: kept
  ]);
  // a hearsay fact supersedes nothing
  assert.equal(m.store.facts.active({ now, subjects: ['sam'] }).length, 2);
});

test('the same fact said again is stored once and refreshed (new sources and expiry)', async () => {
  const fact = { qui: 'alex', categorie: 'jeux', fait: 'joue à Valorant en ce moment', sources: [1] };
  const m = makeMemory({ script: [answer({ faits: [fact, { ...fact, fait: 'joue à Valorant en ce moment.' }] }), answer({ faits: [fact] })] });
  m.add([{ by: 'alex', text: 'valorant ce soir' }]);
  m.chatter(10, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.equal((await m.summarize()).facts, 1);
  const first = m.store.facts.active({ now: m.clock.now() });
  assert.equal(first.length, 1);

  m.add([{ by: 'alex', text: 'encore valorant', ts: m.clock.now() + DAY }]);
  m.chatter(10, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.equal((await m.summarize()).facts, 1);
  const second = m.store.facts.active({ now: m.clock.now() });
  assert.equal(second.length, 1);
  assert.ok(second[0].expiresAt > first[0].expiresAt);
  assert.ok(second[0].sourceIds.includes(`summary:${CH}:11`)); // the previous summary it read
});

test('LLM failure or unreadable JSON: nothing stored, the channel backs off (5 min, doubling)', async () => {
  const m = makeMemory({ script: [{ error: { status: 400 } }, 'pas du json du tout', answer({ resume: 'Enfin.' })] });
  m.chatter(12, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'llm' });
  assert.equal(m.store.summaries.latest(CH), null);
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'backoff' });
  await m.clock.advanceTo(m.clock.now() + 5 * MIN);
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'parse' });
  assert.equal(m.store.summaries.latest(CH), null);
  await m.clock.advanceTo(m.clock.now() + 5 * MIN);
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'backoff' }); // second failure: 10 min
  await m.clock.advanceTo(m.clock.now() + 5 * MIN);
  assert.equal((await m.summarize()).ran, true);
  assert.equal(m.store.summaries.latest(CH)?.data.resume, 'Enfin.');
  assert.equal(m.lines.filter((l) => l.level === 'warn' && /résumé de salon/.test(l.line)).length, 2);
});

test('a long but valid answer (full resume, many facts) is not cut by the output cap; a cut answer is logged as such', async () => {
  const who = ['alex', 'sam', 'lea', 'camille']; // the authors of chatter lines 1, 2, 3, 4, 5…
  const facts = [
    'joue à Valorant tous les soirs depuis la mise à jour et vise le rang diamant avant la fin de la saison',
    's’est mis à Rocket League avec une nouvelle manette et passe ses week-ends en parties classées',
    'refait Zelda Breath of the Wild en mode difficile pour la troisième fois et collectionne les korogus',
    'découvre Hades et trouve que le combat contre le premier boss est beaucoup trop dur pour un début',
    'a fini Celeste à cent pour cent après des semaines de tentatives sur les chapitres bonus',
    'organise des tournois de Tetris en ligne le mardi soir avec des joueurs d’un autre serveur',
    'construit une énorme base sous-marine dans Minecraft avec des fermes automatiques partout',
    'optimise ses usines sur Factorio jusque tard dans la nuit le vendredi et le samedi',
    'relance Portal en coopération pour montrer les énigmes les plus tordues à ses potes',
    'speedrun le premier niveau de Doom et poste ses meilleurs temps dans le salon',
    'termine enfin Hollow Knight après avoir bloqué des mois sur le dernier boss du jeu',
    'lance une nouvelle partie de Stardew Valley en coopération avec trois potes du serveur',
  ];
  const big = answer({
    resume: Array.from({ length: 8 }, (_, i) => `Le sujet ${i + 1} de la soirée tourne autour des jeux du moment et des parties prévues ensemble.`).join(' '),
    blagues_en_cours: ['le clavier cassé de la dernière LAN', 'la défaite légendaire au tournoi', 'le pseudo ridicule du mois'],
    questions_ouvertes: ['qui ramène les manettes samedi soir ?', 'on joue à quoi après la LAN ?', 'qui organise la prochaine partie ?'],
    faits: facts.map((fait, i) => ({ qui: who[i % 4], categorie: 'jeux', fait, echeance: null, sources: [i + 1] })),
    engagements_bots: [
      'Valorant est mort depuis la dernière saison et plus personne ne devrait y jouer',
      'Rocket League c’est juste du foot pour ceux qui ne savent pas courir',
      'Zelda est surcoté, les donjons sont trop courts et les armes cassent sans arrêt',
      'Hades est le seul roguelike qui mérite vraiment qu’on y passe des heures',
      'Celeste est trop dur pour ce qu’il raconte et la musique ne sauve pas tout',
      'Minecraft était mieux avant les dernières mises à jour, tout le monde le sait',
    ].map((dit) => ({ bot: 'exemple', dit, sources: [13] })),
  });
  // as many facts and claims as the job keeps (12 and 6): more than the old 900-token cap
  assert.ok(big.length / 3.6 > 900, String(big.length));
  assert.ok(big.length / 3.6 < 1500, String(big.length));
  const m = makeMemory({ script: [big, { choices: ['{"resume":"coupé net'], finish: ['length'] }] });
  m.chatter(12, MIN);
  m.add([{ by: 'botCamille', text: 'tout ça c’est surcoté' }]);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  const r = await m.summarize();
  assert.equal(r.reason, 'closed');
  assert.deepEqual(r.dropped, {});
  assert.equal(r.facts, 12);
  assert.equal(r.selfClaims, 6);

  // a truncated answer: no summary, and the warning says why (no text)
  m.chatter(12, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'parse' });
  assert.ok(m.lines.some((l) => l.level === 'warn' && /illisible/.test(l.line) && /finish=length/.test(l.line)));
});

test('one call at a time per channel; summarizeDue runs the channels one after the other', async () => {
  const m = makeMemory({ script: [answer(), answer()] });
  m.chatter(12, MIN);
  const other = 'salon-autre';
  m.add(Array.from({ length: 12 }, (_, i) => ({ by: /** @type {const} */ ('sam'), text: `autre ${i}`, channelId: other })));
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  const a = m.memory.maybeSummarize(CH);
  assert.deepEqual(await m.memory.maybeSummarize(CH), { ran: false, reason: 'busy' });
  assert.equal((await drive(m.clock, a)).ran, true);
  const all = await drive(m.clock, m.memory.summarizeDue([CH, other]));
  assert.equal(all[CH].reason, 'nothing');
  assert.equal(all[other].ran, true);
});
