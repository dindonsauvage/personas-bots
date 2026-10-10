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
  `data/config-pipeline.json` (profil `pipeline` : budget LLM de 10 $/jour, cache `rw`, base d'état à part
  `state/pipeline.sqlite` pour que ses dépenses ne comptent pas dans le budget du bot, bots jamais lancés).
- Les anciens fichiers v1 (`data/config.json` et `data/personas/*.json` sans `"version": 2`) sont migrés au chargement ;
  les personas migrées restent désactivées jusqu'à confirmation de l'identité, consentement et relecture de la bible.

## Variables d'environnement

| Variable | Rôle |
|---|---|
| `MISTRAL_API_KEY` | clé de l'API Mistral (nom réglable par fournisseur : `llm.providers.<nom>.apiKeyEnv`) |
| `DISCORD_TOKEN_<ID>` | jeton du bot de la persona `<ID>` en majuscules, tout autre caractère que lettre ou chiffre → `_` (ex. `DISCORD_TOKEN_EXEMPLE` pour `data/personas/exemple.json`) ; réglable par `discord.tokenEnv` |
| `PB_DRY_RUN=1` | décide et compose sans jamais envoyer (comme `--dry-run` ou `"dryRun": true`) |
| `PB_DATA_DIR` | dossier de données (défaut `data`) ; avec `--dry-boot`, l'essai à blanc tourne sur ce dossier au lieu des données de test |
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

## Réglages à connaître

- `llm.modelRps` : appels par seconde au plus **par modèle** (les quotas Mistral sont par modèle et plusieurs routes
  partagent le même), en plus de `rps` de chaque route et de `llm.rps`. Un identifiant vaut aussi pour ses alias
  (`-latest`, version datée). La liste remplace celle par défaut : y garder tous les modèles à limiter. Un modèle absent
  prend le `rps` de la route qui l'appelle.
- `channelKinds` : liste ordonnée `{ "pattern", "kind" }` (expression régulière sur le nom du salon, la première qui
  correspond gagne) qui classe les salons en `spam|gaming|media|study|general|voice|thread` ; sans correspondance : `thread`
  pour un fil, sinon `general`. La même règle sert à l'index (pipeline) et en direct (choix des exemples) : réindexer
  après un changement.
- Modes : un `pb mode` (propriétaires) l'emporte sur `modes.byChannel`, qui l'emporte sur le `mode` de la persona, puis
  `modes.default`.
- Tour de parole (A9) : `turnTaking.settle.maxMs` 6000 (prolongé en direct par l'indicateur de frappe),
  `turnTaking.attention.factor` 1. Le modèle `models/turntaking.json` (étape 10) est pondéré par récence (demi-vie
  choisie sur le dernier trimestre du split train) et porte une recalibration par personne (8 dernières semaines du
  train, pénalité choisie sur ce même trimestre) que le moteur applique. Le split est fixe (train ≤ 2026-06-30) :
  relancer l'étape 10 sur un export plus récent n'y fait entrer aucune donnée nouvelle ; corriger une dérive récente
  passe par `scales.speak` ou par un modèle de production réajusté sur toutes les données (décision à prendre).

## Commandes

| Commande | Rôle |
|---|---|
| `npm start` (ou `node . [profil]`) | lance le moteur ; `profil` → `data/config-<profil>.json` |
| `npm run check-config` | valide la config (et la migration v1) en n'affichant que des compteurs |
| `npm run dry-boot` (ou `node . --dry-boot [--dry-run]`) | monte tout le moteur sur `test/fixtures/data` (transport et LLM simulés, base en mémoire, horloge virtuelle) : un message, un tick, arrêt (code 0) ; ni Discord, ni réseau, ni secret lu |
| `PB_DATA_DIR=data npm run dry-boot` | le même essai à blanc sur les vraies données : charge toutes les personas dont l'identité est confirmée (une bible absente est remplacée en mémoire par une bible minimale, signalée dans le log) ; LLM simulé, rien n'est envoyé ni écrit |
| `node . --sim` | moteur avec le transport simulé (sim/transport.js : enregistre et renvoie les envois comme des événements) |
| `npm run sim:scenarios` | les 18 scénarios CI de §22.1 (LLM stub, sans clé) |
| `npm run sim -- --mode shadow\|closed …` puis `npm run eval:turns -- --run <dossier>` | simulation sur le corpus et métriques de tour de parole (§22.1–22.2, portes redéfinies par A9.5 ; les portes d'origine restent affichées pour information) |
| `npm run eval:turns -- --addressing --split dev` | précision de l'adressage (A8.2 / A9.5 : signaux déduits vs locuteur précédent + 5 pts, signaux explicites rapportés) |
| `npm run pipeline -- --export "<dossier json>" [--from NN] [--only NN]` | pipeline hors ligne (§21) ; l'étape 08 (embeddings) reprend où elle s'est arrêtée et ne repaie jamais un texte (data/cache/embed) |
| `node --disable-warning=ExperimentalWarning scripts/pipeline/09-assistantese.js --limit 300` | étape optionnelle : marqueurs « voix d'assistant » appris → data/lexicons/assistantese.local.json |
| `npm run data:pack` | écrit data/deploy.tar (config, personas, identité, stats des personnes qui ont un bot + fichiers _* partagés, index de prod, modèles, GIF, bibles, sécurité) à copier dans le DATA_DIR du serveur ; les `channelKinds` se règlent dans data/config.json (l'étape 07 les lit là, comme le bot) |
| `npm run check-types` / `npm test` | vérification des types JSDoc / tests (LLM simulé, sans clé) |
| `npm run schemas` | régénère `docs/schemas/*.json` depuis `src/data/schemas.js` |
| `npm run check-public -- --all` | cherche secrets et données privées dans tout ce qui pourrait être commité |
| `npm run smoke:llm` | test live de la passerelle Mistral (coûte < 0,001 $ ; clé `MISTRAL_API_KEY`) |

## Licence

![Creative Commons License](https://licensebuttons.net/l/by-nc-sa/3.0/88x31.png)

This work is licensed under a [Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](http://creativecommons.org/licenses/by-nc-sa/4.0/).
