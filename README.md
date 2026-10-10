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
- Les secrets se lisent dans l'environnement (voir ci-dessous), jamais dans un fichier commité.
- Pipeline et évaluation : copier [data/config-pipeline.json.example](data/config-pipeline.json.example) en
  `data/config-pipeline.json` (profil `pipeline` : budget LLM de 10 $/jour, cache `rw`, bots jamais lancés).
- Les anciens fichiers v1 (`data/config.json` et `data/personas/*.json` sans `"version": 2`) sont migrés au chargement ;
  les personas migrées restent désactivées jusqu'à confirmation de l'identité, consentement et relecture de la bible.

## Variables d'environnement

| Variable | Rôle |
|---|---|
| `MISTRAL_API_KEY` | clé de l'API Mistral (nom réglable par fournisseur : `llm.providers.<nom>.apiKeyEnv`) |
| `DISCORD_TOKEN_<ID>` | jeton du bot de la persona `<ID>` en majuscules, tout autre caractère que lettre ou chiffre → `_` (ex. `DISCORD_TOKEN_EXEMPLE` pour `data/personas/exemple.json`) ; réglable par `discord.tokenEnv` |
| `PB_DRY_RUN=1` | décide et compose sans jamais envoyer (comme `--dry-run` ou `"dryRun": true`) |
| `PB_DATA_DIR` | dossier de données (défaut `data`) |
| `DATA_DIR` | (docker compose) dossier de l'hôte monté sur `/app/data` ; obligatoire |

En local, exporter ces variables dans le shell. Avec docker compose, les mettre dans un fichier `.env` à côté de
`compose.yaml` (ignoré par git ; chargé par `env_file`, Compose 2.24 ou plus), par exemple :

```
MISTRAL_API_KEY=<clé>
DISCORD_TOKEN_EXEMPLE=<jeton>
PB_DRY_RUN=1
```

L'endpoint de santé (`health.port`, 8080 par défaut, 0 = coupé) écoute sur `127.0.0.1` (`health.host`) : suffisant pour
un HEALTHCHECK Docker dans le conteneur ; `"0.0.0.0"` pour une supervision extérieure.

## Commandes

| Commande | Rôle |
|---|---|
| `npm start` (ou `node . [profil]`) | lance le moteur ; `profil` → `data/config-<profil>.json` |
| `npm run check-config` | valide la config (et la migration v1) en n'affichant que des compteurs |
| `npm run check-types` / `npm test` | vérification des types JSDoc / tests (LLM simulé, sans clé) |
| `npm run schemas` | régénère `docs/schemas/*.json` depuis `src/data/schemas.js` |
| `npm run check-public -- --all` | cherche secrets et données privées dans tout ce qui pourrait être commité |
| `npm run smoke:llm` | test live de la passerelle Mistral (coûte < 0,001 $ ; clé `MISTRAL_API_KEY`) |

## Licence

![Creative Commons License](https://licensebuttons.net/l/by-nc-sa/3.0/88x31.png)

This work is licensed under a [Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](http://creativecommons.org/licenses/by-nc-sa/4.0/).
