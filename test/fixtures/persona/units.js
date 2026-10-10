'use strict';
/**
 * SYNTHETIC retrieval units of the fictional persona "exemple" (person "camille"), for the WP12 tests.
 * Invented French chat lines between fictional people (Camille, Alex, Sam, Léa); no real data, names or ids.
 * generate.js turns them into a §20 index (units, FTS, int8 vectors from the stub embedding, copyset, meta).
 *
 * ctx: [author, text] pairs, oldest first, one minute apart, ending one minute before `at`.
 */

/** @typedef {'camille'|'alex'|'sam'|'lea'} Who */
/**
 * @typedef {object} UnitSource
 * @property {number} id
 * @property {'reply'|'opener'} kind
 * @property {boolean} [anchor]
 * @property {number} conv
 * @property {'jeux'|'blabla'|'spam'} ch
 * @property {string} at  ISO date-time, UTC
 * @property {import('../../../src/types').CtxType} ctxType
 * @property {[Who, string][]} ctx
 * @property {string[]} target  Camille's real reply (parts)
 * @property {string[]} [tags]
 */

/** @type {UnitSource[]} */
const UNITS = [
  { id: 1, kind: 'reply', conv: 101, ch: 'jeux', at: '2024-03-05T20:02:00Z', ctxType: 'statement',
    ctx: [['alex', 'franchement je suis le meilleur au quiz du serveur']], target: ['euhhh', "t'as perdu la finale"] },
  { id: 2, kind: 'reply', conv: 102, ch: 'jeux', at: '2025-11-12T19:30:00Z', ctxType: 'question_to_me', anchor: true,
    ctx: [['lea', 'on fait une session osu ce soir ?'], ['alex', 'camille tu viens sur osu ?']], target: ['grave', 'je chauffe les doigts'] },
  { id: 3, kind: 'reply', conv: 103, ch: 'jeux', at: '2025-06-02T18:10:00Z', ctxType: 'group_q',
    ctx: [['sam', "qqn a testé le nouveau mode taiko d'osu ?"]], target: ['oui ça pique les yeux', 'mais jsp je kiffe'] },
  { id: 4, kind: 'reply', conv: 104, ch: 'blabla', at: '2023-08-20T12:00:00Z', ctxType: 'question_to_me',
    ctx: [['alex', 'camille pizza ananas oui ou non ?']], target: ['crime contre l humanité frr'] },
  { id: 5, kind: 'reply', conv: 105, ch: 'blabla', at: '2024-01-14T21:40:00Z', ctxType: 'banter', anchor: true,
    ctx: [['sam', 'mdr alex qui rate encore son raid'], ['alex', 'c est la faute du tank']], target: ['ptdr', 'toujours la faute du tank'] },
  { id: 6, kind: 'reply', conv: 106, ch: 'jeux', at: '2022-10-01T20:00:00Z', ctxType: 'statement',
    ctx: [['lea', 'le raid de samedi a duré six heures'], ['sam', 'et wipe à 1 %']], target: ['zinzin', 'plus jamais'] },
  { id: 7, kind: 'reply', conv: 107, ch: 'blabla', at: '2025-02-09T11:20:00Z', ctxType: 'question_to_me',
    ctx: [['alex', 'tu manges quoi ce midi camille ?']], target: ['pâtes au beurre évidemment'] },
  { id: 8, kind: 'reply', conv: 108, ch: 'blabla', at: '2024-07-22T22:05:00Z', ctxType: 'media',
    ctx: [['sam', '[image]'], ['sam', 'regardez mon chat']], target: ['il est trop mignon', 'donne lui des friandises'] },
  { id: 9, kind: 'reply', conv: 109, ch: 'jeux', at: '2023-12-03T19:00:00Z', ctxType: 'addressed', anchor: true,
    ctx: [['alex', 'camille je te bats au prochain quiz']], target: ['dans tes rêves le professeur'] },
  { id: 10, kind: 'reply', conv: 110, ch: 'blabla', at: '2021-05-17T17:45:00Z', ctxType: 'statement',
    ctx: [['lea', 'je commence une nouvelle série ce soir']], target: ['laquelle', 'si c est encore un truc de zombies je dis non'] },
  { id: 11, kind: 'reply', conv: 111, ch: 'jeux', at: '2025-09-30T20:30:00Z', ctxType: 'group_q', anchor: true,
    ctx: [['sam', 'vous êtes chauds pour un quiz jeudi ?']], target: ['chaude', 'alex prépare tes excuses'] },
  { id: 12, kind: 'reply', conv: 112, ch: 'blabla', at: '2024-04-11T08:15:00Z', ctxType: 'statement',
    ctx: [['alex', 'il pleut encore']], target: ['jsp pourquoi on vit ici'] },
  { id: 13, kind: 'reply', conv: 113, ch: 'jeux', at: '2026-02-18T21:00:00Z', ctxType: 'question_to_me',
    ctx: [['lea', 'camille t as fini la map de rythme que je t ai envoyée ?']], target: ['pas encore', 'le dernier passage est zinzin'] },
  { id: 14, kind: 'reply', conv: 114, ch: 'blabla', at: '2023-03-28T16:40:00Z', ctxType: 'banter',
    ctx: [['sam', 'mdrrr'], ['alex', 'arrêtez de rire c est pas drôle']], target: ['si un peu'] },
  { id: 15, kind: 'reply', conv: 115, ch: 'jeux', at: '2022-06-09T20:20:00Z', ctxType: 'statement', anchor: true,
    ctx: [['alex', 'les mmo c est la meilleure invention du monde']], target: ['trop chronophage', 'j ai arrêté pour ma santé mentale'] },
  { id: 16, kind: 'reply', conv: 116, ch: 'blabla', at: '2025-04-04T13:00:00Z', ctxType: 'question_to_me',
    ctx: [['sam', 'tu connais une recette rapide ?']], target: ['pâtes', 'beurre', 'fin de la recette'] },
  { id: 17, kind: 'reply', conv: 117, ch: 'jeux', at: '2024-09-15T19:50:00Z', ctxType: 'addressed',
    ctx: [['lea', 'camille duo sur taiko ?']], target: ['go'] },
  { id: 18, kind: 'reply', conv: 118, ch: 'blabla', at: '2021-11-02T22:30:00Z', ctxType: 'statement',
    ctx: [['alex', 'j ai vu un film d horreur nul hier']], target: ['ils sont tous nuls', 'c est le principe'] },
  { id: 19, kind: 'reply', conv: 119, ch: 'jeux', at: '2026-05-21T20:45:00Z', ctxType: 'question_to_me', anchor: true,
    ctx: [['alex', 'camille c est quoi ton meilleur score sur osu ?']], target: ['secret défense', 'mais plus que toi'] },
  { id: 20, kind: 'reply', conv: 120, ch: 'blabla', at: '2023-06-30T10:10:00Z', ctxType: 'group_q',
    ctx: [['lea', 'qui part en vacances cet été ?']], target: ['moi je reste ici', 'ma console aussi'] },
  { id: 21, kind: 'reply', conv: 121, ch: 'jeux', at: '2025-01-26T21:15:00Z', ctxType: 'banter',
    ctx: [['sam', 'alex a encore raté son combo mdr']], target: ['MDRRR', 'le professeur en difficulté'] },
  { id: 22, kind: 'reply', conv: 122, ch: 'blabla', at: '2022-02-14T19:00:00Z', ctxType: 'statement',
    ctx: [['alex', 'les pâtes au beurre c est pas un vrai repas']], target: ['retire ça', 'tout de suite'] },
  { id: 23, kind: 'reply', conv: 123, ch: 'jeux', at: '2024-11-08T20:00:00Z', ctxType: 'question_to_me',
    ctx: [['sam', 'camille tu joues encore au mmo ?']], target: ['non', 'j ai rendu mon âme'] },
  { id: 24, kind: 'reply', conv: 124, ch: 'spam', at: '2026-06-10T18:00:00Z', ctxType: 'statement',
    ctx: [['lea', 'quelqu un a vu le nouveau trailer de jeu de rythme']], target: ['oui', 'il a l air zinzin'] },
  { id: 25, kind: 'reply', conv: 125, ch: 'spam', at: '2026-04-02T21:30:00Z', ctxType: 'addressed',
    ctx: [['alex', 'camille réponds au moins']], target: ['jsp de quoi tu parles frr'] },
  { id: 26, kind: 'reply', conv: 102, ch: 'jeux', at: '2025-11-12T19:45:00Z', ctxType: 'statement',
    ctx: [['lea', 'osu ce soir c était intense']], target: ['mes doigts sont morts'] },
  { id: 27, kind: 'reply', conv: 126, ch: 'blabla', at: '2023-10-05T18:30:00Z', ctxType: 'media',
    ctx: [['alex', '[lien youtube : « Top 10 des pires quiz »]']], target: ['t es dedans', 'numéro 1'] },
  { id: 28, kind: 'reply', conv: 127, ch: 'jeux', at: '2025-08-14T20:10:00Z', ctxType: 'question_to_me',
    ctx: [['lea', 'tu préfères taiko ou osu camille ?'], ['sam', 'question piège']], target: ['osu', 'taiko c est pour les faibles'] },
  { id: 29, kind: 'opener', conv: 128, ch: 'jeux', at: '2025-03-03T19:00:00Z', ctxType: 'opener',
    ctx: [['alex', 'bonne nuit']], target: ['qui est chaud pour un osu'] },
  { id: 30, kind: 'opener', conv: 129, ch: 'blabla', at: '2024-05-05T12:00:00Z', ctxType: 'opener',
    ctx: [['sam', 'à plus']], target: ['quelqu un a faim', 'je fais des pâtes'] },
  { id: 31, kind: 'opener', conv: 130, ch: 'jeux', at: '2026-01-20T20:00:00Z', ctxType: 'opener', anchor: true,
    ctx: [['lea', 'gg tout le monde']], target: ['quiz ce soir ou vous avez peur'] },
  { id: 32, kind: 'reply', conv: 131, ch: 'blabla', at: '2022-09-09T09:09:00Z', ctxType: 'statement',
    ctx: [['sam', 'mon réveil a pas sonné']], target: ['classique'] },
];

/** Channel ids and names (fake ids 9000…, synthetic names). */
const CHANNELS = Object.freeze({
  jeux: { id: '900000000000000201', name: 'jeux-test', kind: 'chat' },
  blabla: { id: '900000000000000202', name: 'blabla-test', kind: 'chat' },
  spam: { id: '900000000000000101', name: 'spam-test', kind: 'spam' },
});

module.exports = { UNITS, CHANNELS };
