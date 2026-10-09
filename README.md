# Persona bots : Discord bots

![NodeJS](https://img.shields.io/badge/-NodeJS-05122A?style=flat&logo=nodedotjs)
![Discord](https://img.shields.io/badge/-Discord-05122A?style=flat&logo=discord)

## C'est quoi ?

Un programme qui gère plusieurs bots Discord, chacun imitant la façon d'écrire d'un ami (moteur v2 « realistic » :
tour de parole appris sur les vraies conversations, exemples réels en few-shot, garde-fous de sécurité).

## Installation

- Node.js 24 ou plus ; `npm install` ; `npm run hooks` (installe le garde-fou `check-public` en pre-commit).
- Créer un ou plusieurs bots sur https://discord.com/developers.
- Copier [data/config.json.example](data/config.json.example) en `data/config.json` et
  [data/personas/exemple.json.example](data/personas/exemple.json.example) en `data/personas/<id>.json`, puis adapter.
  Tout ce qui est sous `data/` (hors `*.example`) est ignoré par git : ne jamais le committer.
- Les secrets se lisent dans l'environnement : `MISTRAL_API_KEY` et `DISCORD_TOKEN_<ID>` (ex. `DISCORD_TOKEN_EXEMPLE`).
- Les anciens fichiers v1 (`data/config.json` et `data/personas/*.json` sans `"version": 2`) sont migrés au chargement ;
  les personas migrées restent désactivées jusqu'à confirmation de l'identité, consentement et relecture de la bible.

## Commandes

| Commande | Rôle |
|---|---|
| `npm start` (ou `node . [profil]`) | lance le moteur ; `profil` → `data/config-<profil>.json` |
| `npm run check-config` | valide la config (et la migration v1) en n'affichant que des compteurs |
| `npm run check-types` / `npm test` | vérification des types JSDoc / tests (LLM simulé, sans clé) |
| `npm run schemas` | régénère `docs/schemas/*.json` depuis `src/data/schemas.js` |
| `npm run check-public -- --all` | cherche secrets et données privées dans tout ce qui pourrait être commité |

`PB_DRY_RUN=1` (ou `--dry-run`) : décide et compose sans jamais envoyer. `PB_DATA_DIR` change le dossier de données.

## Licence

![Creative Commons License](https://licensebuttons.net/l/by-nc-sa/3.0/88x31.png)

This work is licensed under a [Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](http://creativecommons.org/licenses/by-nc-sa/4.0/).
