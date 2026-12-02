---
sourceHash: 92684f3beeb9b1b2
title: Découpage en plusieurs processus
sidebar_label: Processus découpés
description: Exécutez un même bundle sous la forme de plusieurs processus coopérants — une API, une couche de fonctions, un worker — à partir de la même image de runtime publiée, afin qu'une fonction personnalisée lourde ne concurrence plus l'API de données.
---

## Vue d'ensemble

Un déploiement Corabase est normalement constitué d'un seul processus qui sert tout : l'API de données,
l'authentification, le stockage, vos fonctions personnalisées, le cron et la file de jobs. C'est la configuration
idéale pour presque tous les déploiements et elle reste celle par défaut.

Lorsque cette configuration n'est plus adaptée — une fonction personnalisée qui bloque la boucle d'événements,
une couche de fonctions qui doit évoluer ou redémarrer indépendamment de l'API — vous pouvez
démarrer **la même image et le même bundle** plusieurs fois et faire en sorte que chaque
processus prenne en charge une partie différente du projet. Il n'y a rien de nouveau à compiler et
rien que le client doive savoir : les URL ne changent pas.

Une seule variable d'environnement détermine le rôle d'un processus :

```bash
CORABASE_ROLE=api        # data, auth, admin, storage, meta — everything but functions
CORABASE_ROLE=functions  # custom functions only
CORABASE_ROLE=worker     # no HTTP surface: cron and the job queue
CORABASE_ROLE=all        # the default: everything, one process
```

## Ce que chaque rôle prend en charge

| | `all` | `api` | `functions` | `worker` |
| --- | :---: | :---: | :---: | :---: |
| `/api/auth`, `/api/data`, `/api/storage`, `/api/meta` | ✅ | ✅ | — | — |
| `/api/admin` (dont les logs et l'éditeur de schéma) | ✅ | ✅ | — | — |
| `/api/functions/*` | ✅ | transfère (voir ci-dessous) | ✅ | — |
| `/api/admin/cron` (la surface d'administration) | ✅ | ✅ | — | — |
| `/health`, `/livez`, `/metrics` | ✅ | ✅ | ✅ | ✅ |
| Gère les websockets, consomme les événements de changement | ✅ | ✅ | — | — |
| Crée le schéma au démarrage | ✅ | ✅ | — | — |
| Exécute le planificateur cron | ✅ | ✅ | — | ✅ |
| Exécute les workers de la file de jobs | ✅ | ✅ | — | ✅ |

La santé et les métriques sont présentes sur chaque rôle sans exception ; `/metrics` ne répond qu'avec `CORABASE_METRICS=true`. Un processus qu'un
orchestrateur ne peut pas sonder est un processus qu'il ne peut pas mettre à jour progressivement.

`GET /api/auth/config`,
que lit l'écran de connexion, suit le reste de `/api/auth` : seuls `api` et
`all` le prennent en charge.

Le temps réel figure sur la liste car il a un coût, que quelqu'un l'utilise
ou non : un processus qui consomme les événements de changement maintient une connexion `LISTEN` hors
du pool tant qu'il tourne, et installe les déclencheurs de capture au démarrage. Seul
un processus servant des websockets a des destinataires à qui livrer des événements, donc les deux rôles qui
n'en servent aucun ne font ni l'un ni l'autre. **Les écritures effectuées par ces processus restent détectées.** Avec
la capture de changements activée, la capture s'effectue via des déclencheurs de base de données, ainsi une modification est publiée par
la base de données plutôt que par le processus qui l'a effectuée. Avec la capture désactivée
(`REALTIME_CDC=off`, ou repli vers `auto` car le rôle de base de données ne peut pas
créer de déclencheurs), un processus `worker` ou `functions` annonce plutôt chacune de ses propres
écritures sur le canal inter-instances, sans maintenir de connexion `LISTEN`.
Dans les deux cas, une fonction qui écrit une ligne réveille tout de même chaque
abonné sur l'`api`.

Attribuez le même `REALTIME_CDC` à chaque processus. Un processus propriétaire
du schéma avec `REALTIME_CDC=off` supprime les déclencheurs de capture au démarrage, et une `api`
toujours configurée sur `auto` écouterait alors des changements que personne n'annonce.

## Docker Compose

Deux services à partir d'une seule image, d'un seul bundle et d'une seule base de données :

```yaml
services:
  api:
    image: rebasepro/server:latest
    environment:
      CORABASE_ROLE: api
      CORABASE_FUNCTIONS_UPSTREAM: http://functions:8080
      DATABASE_URL: postgres://rebase:${POSTGRES_PASSWORD}@db:5432/rebase
      JWT_SECRET: ${JWT_SECRET}
      CORABASE_SERVICE_KEY: ${CORABASE_SERVICE_KEY}
      CORS_ORIGINS: ${CORS_ORIGINS}
    volumes:
      - ./dist-bundle:/bundle
    ports:
      - "8080:8080"

  functions:
    image: rebasepro/server:latest
    environment:
      CORABASE_ROLE: functions
      CORABASE_MIGRATE_ON_BOOT: none
      TRUSTED_PROXY_HOPS: 1
      DATABASE_URL: postgres://rebase:${POSTGRES_PASSWORD}@db:5432/rebase
      JWT_SECRET: ${JWT_SECRET}
      CORABASE_SERVICE_KEY: ${CORABASE_SERVICE_KEY}
      CORS_ORIGINS: ${CORS_ORIGINS}
    volumes:
      - ./dist-bundle:/bundle
```

```bash
docker compose up --scale functions=3
```

Les deux processus ont besoin de la même `DATABASE_URL`, du même `JWT_SECRET` et de la même
`CORABASE_SERVICE_KEY` — ils forment un seul déploiement, et un jeton généré par l'un doit
être accepté par l'autre. Un processus avec `CORABASE_FUNCTIONS_UPSTREAM` et sans
`CORABASE_SERVICE_KEY` refuse de démarrer : ses propres appels à `corabase.functions.invoke(...)`,
provenant d'un hook ou d'un job cron, joignent le processus de fonctions avec cette clé.

## Conserver les mêmes URL

`CORABASE_FUNCTIONS_UPSTREAM` indique au processus `api` de transférer `/api/functions/*`
vers le processus de fonctions plutôt que de le traiter lui-même. Il doit s'agir d'une URL en `http://` ou
`https://` ; toute autre valeur empêche le démarrage. Seuls `api` et `worker` la lisent
(voir [Cron et jobs en arrière-plan](#cron-et-jobs-en-arrière-plan) pour le worker). Les clients, les SDK générés et les
clés d'API voient exactement la même surface qu'avant le découpage, donc aucun code applicatif ne
change et vous n'avez pas besoin de mettre en place un reverse proxy pour faire un essai.

Un déploiement de production peut préférer router le chemin au niveau de son ingress, auquel
cas laissez `CORABASE_FUNCTIONS_UPSTREAM` non défini — le processus `api` répond
alors par un code 404 pour ces chemins et le proxy situé en amont décide de leur destination.

### Sauts de proxy (Proxy hops)

Lorsque l'API effectue un transfert, elle ajoute l'adresse de l'appelant à `X-Forwarded-For`. Par
conséquent, le processus de fonctions se trouve derrière **un saut de proxy supplémentaire** par rapport à l'API,
et il doit en être informé :

```bash
# api behind one ingress            → TRUSTED_PROXY_HOPS=1
# functions behind that ingress AND the api → TRUSTED_PROXY_HOPS=2
```

`TRUSTED_PROXY_HOPS` est le nombre de reverse proxies que vous exécutez réellement devant
un processus. Chacun d'eux ajoute l'adresse qu'il a vue à `X-Forwarded-For`, de sorte que le
vrai client est la Nième entrée en partant de la droite ; tout ce qui se trouve plus à gauche est
fourni par le client et ignoré, ce qui empêche un appelant d'usurper l'en-tête pour
contourner les clés de limitation de débit. La valeur par défaut est `0` — aucun proxy de confiance.

Si vous vous trompez ici, rien ne semblera cassé au premier abord : les limiteurs de débit sur le processus de fonctions
indexeront chaque requête sur l'adresse du conteneur API, de sorte que tous vos appelants partageront le même
quota, et l'adresse IP enregistrée pour chaque événement d'authentification sera la même.

## Un seul processus est propriétaire du schéma

Exactement un seul processus dans un déploiement découpé crée les tables et applique les politiques
RLS au démarrage, et il s'agit du processus `api` (ou `all`). Tout autre processus doit
définir :

```bash
CORABASE_MIGRATE_ON_BOOT=none
```

Ceci est **obligatoire**, et non consultatif : un processus `functions` ou `worker` laissé avec la
valeur par défaut refuse de démarrer et l'indique clairement. `CREATE … IF NOT EXISTS` lit le catalogue
puis y écrit en deux étapes distinctes, ce qui fait que des processus qui démarrent ensemble entrent en
collision — et un déploiement où plusieurs d'entre eux entrent en concurrence pour provisionner le même
schéma n'a jamais été prévu pour fonctionner ainsi.

Dans un
[serveur personnalisé](/docs/backend/custom-server/), la même décision correspond à l'option
`provision` de `createCorabaseBackend` : `true` dans le processus propriétaire du
schéma, et `{ tables: false, realtime: false }` dans tous les autres, ce qui
conserve tout de même les tables internes du framework. `CORABASE_MIGRATE_ON_BOOT=none` y désactive
également le schéma des tables. Les tâches en arrière-plan sont déterminées de la même manière :
un processus qui n'appelle jamais `start()` n'exécute aucun planificateur cron ni worker de jobs,
et celui qui l'appelle exécute ceux que son option `ownership` lui attribue.

## Servir une seule fonction par processus

Un processus peut servir un sous-ensemble nommé, ce qui permet à une fonction
gourmande d'avoir son propre nombre de réplicas sans que son code ne change d'emplacement :

```bash
CORABASE_FUNCTIONS_ONLY=send-invoice
CORABASE_FUNCTIONS_EXCLUDE=debug-tools
```

Les noms correspondent aux noms de fichiers sans l'extension — le même nom sous lequel la fonction est montée.
Un nom que le bundle ne contient pas **provoque l'échec du démarrage**, et l'erreur liste
les noms qu'il contient. Un processus configuré pour une seule fonction existe pour cette
fonction, donc une faute de frappe qui ne servirait silencieusement rien serait le pire scénario
possible.

## Cron et jobs en arrière-plan

Tous deux peuvent déjà s'exécuter en toute sécurité sur plusieurs processus : le planificateur cron réserve
chaque paire `(job, slot)` dans la base de données, et la file de jobs réserve les lignes avec
`FOR UPDATE SKIP LOCKED`. Ainsi, `api` continue d'exécuter les deux par défaut et un découpage
en deux services est complet sans nécessiter de troisième conteneur.

Ajoutez un processus `worker` lorsque vous souhaitez retirer le travail planifié du cycle de traitement des requêtes, et
désactivez-le sur l'API :

```yaml
  api:
    environment:
      CORABASE_CRON_SCHEDULER: "false"
      CORABASE_JOB_WORKERS: "false"

  worker:
    environment:
      CORABASE_ROLE: worker
      CORABASE_MIGRATE_ON_BOOT: none
      CORABASE_SERVICE_KEY: ${CORABASE_SERVICE_KEY}
      # Only if a job calls corabase.functions:
      CORABASE_FUNCTIONS_UPSTREAM: http://functions:8080
```

Un job déplacé vers un worker conserve `corabase.dataAsAdmin`, `corabase.sql`,
`corabase.storage` et `corabase.email`, qui communiquent directement avec la base de données, les buckets et
le serveur de messagerie. Il conserve également :

- **`corabase.admin`** (utilisateurs, rôles, réinitialisations de mot de passe) **et `corabase.cron`.** Un
  worker n'expose aucune surface d'administration sur son port, mais intègre ces deux éléments en interne,
  uniquement pour ses propres jobs.
- **`corabase.functions`, avec `CORABASE_FUNCTIONS_UPSTREAM`.** Un worker ne sert aucune
  fonction. Lorsque l'amont est défini, ses propres appels à `corabase.functions.invoke(...)`
  sont transférés au processus de fonctions, où la fonction voit l'appel
  comme provenant du service. Le worker ne répond toujours à rien sous `/api/functions`
  sur son port. Le worker a besoin de la `CORABASE_SERVICE_KEY` du déploiement pour cela,
  tout comme l'`api`.

Il perd `corabase.auth` : il s'agit des flux de connexion des utilisateurs, et un worker
n'en gère aucun. Pour les opérations liées aux comptes depuis un job, utilisez `corabase.admin`. Il perd également le
reste de l'API d'administration (sauvegardes, logs, éditeur de schéma, etc.), et
`corabase.functions` lorsqu'aucun upstream n'est configuré. Un appel à l'un de ces éléments renvoie
`404 NOT_FOUND` en précisant la surface désactivée et la démarche alternative.

Un processus `functions` n'exécute aucun des deux non plus. Il est mis à l'échelle selon la charge des requêtes et
remplacé à volonté ; lui confier du travail planifié fausserait la signification de son nombre
de réplicas.

Notez que la mise en file d'attente — `jobQueue.enqueue`, le `enqueue` d'une file déclarée, le
`publish` d'un topic — continue de fonctionner partout, y compris sur un processus qui n'exécute
aucun worker — l'enfilage est une écriture, l'exécution est une boucle de scrutation, et
seul le second aspect est désactivé par un rôle.

## Ce que le découpage ne vous apporte pas

**Des limites de débit partagées, sauf si vous le demandez.** Le stockage par défaut se fait par processus, de sorte que N
processus multiplient le quota de chaque appelant par N sans qu'aucun log ne l'indique.
Définissez `CORABASE_RATE_LIMIT_STORE=sql` sur chaque processus servant du HTTP — le
décompte est effectué dans Postgres, de sorte que la limite s'applique quel que soit le nombre de réplicas.
(Le chart Helm le configure pour vous et refuse de générer une topologie multi-processus
qui le laisse sur `memory`.)

**Des canaux inter-instances.** La diffusion (broadcast) et la présence utilisent par défaut un bus en mémoire,
qui ne traverse pas les processus. C'est une question de *nombre de réplicas*
plutôt qu'une question de découpage — cela vaut également pour un déploiement à rôle unique
mis à l'échelle à trois réplicas — définissez donc `REALTIME_CHANNEL_BUS=postgres` (ou `realtime.bus` dans
la configuration) dès que plusieurs processus servent des websockets.

**Le passage à zéro (Scale to zero).** Rien ici ne réduit un processus à zéro ni n'en démarre un
à la demande. Il s'agit d'une fonctionnalité de la plateforme, non du runtime.

Tout ce qu'un processus garde par ailleurs pour lui-même est répertorié dans :
[Exécuter plusieurs instances](/docs/deployment/multiple-instances/).

## Déployer une unité de manière autonome

Tout ce qui précède découpe *l'endroit où s'exécute le travail*. L'ensemble est toujours livré sous la forme d'un seul
build : une image, un bundle, déployés ensemble. C'est la valeur par défaut recommandée, et
la plupart des déploiements devraient s'y tenir.

Une unité peut également être maintenue sur un build qui lui est propre — par exemple un correctif de fonction qui ne
redémarre pas l'API :

```yaml
# values.yaml
split: true
functions:
  enabled: true
  image:
    tag: "0.41.0"     # this unit only; the rest stay on the release-wide tag
```

Seul le tag vaut généralement la peine d'être figé : le dépôt est hérité, il s'agit donc d'un
seul projet et d'une seule image avec une seule unité modifiée. `bundleUrl` remplit la même fonction
lorsque `bundle.mode: url`.

### La règle

Deux unités sur des builds différents représentent deux ensembles de tables pour **une seule**
base de données, et une seule unité la provisionne. Ainsi :

> **L'unité propriétaire du schéma est mise à jour en premier. Une unité peut être en retard ; elle ne doit jamais
> être en avance.**

Il s'agit du Job de migration, ou de l'`api` lorsque le Job est désactivé. Une unité fonctionnant
*en avance* sur le schéma interroge des colonnes qui n'existent pas encore et s'appuie sur des politiques RLS
que personne n'a appliquées — le premier cas entraîne une erreur SQL sur une route, le second un
résultat vide avec un code 200. Une unité fonctionnant *en retard* correspond à l'état ordinaire de tout
déploiement progressif en cours.

### Comment c'est vérifié

Le processus qui provisionne enregistre dans la base de données la version de schéma qu'il a appliquée.
Tous les autres processus calculent la leur à partir des tables qu'ils ont chargées et
comparent. En cas de désaccord, il le signale en indiquant les deux :

```
⚠️ [schema] The database was last provisioned from a different set of tables
   than this process was built from (database v2:6f2a…, this process v2:91cd…).
```

Il émet un avertissement et continue de servir, car lors d'un déploiement progressif, ce désaccord est *normal* —
les unités qui n'ont pas encore été mises à jour sont censées être en retard. Définissez
`CORABASE_REQUIRE_SCHEMA_MATCH=true` (ou `sharedState.requireSchemaMatch` dans le
chart) pour refuser le démarrage, dans le cas d'un déploiement qui préfère ne rien
servir du tout plutôt que de servir des données incorrectes.

Les deux côtés de cette comparaison sont **calculés**, jamais lus depuis un manifeste. La
version qu'un build déclare pour lui-même ne prouve pas que la base de données est en accord
avec lui.

Rien ne vérifie la *direction* — une version de schéma est un hash, il permet donc d'indiquer que
les deux divergent, mais jamais lequel est en avance. C'est ce qui fait de l'ordre de déploiement une
règle que vous devez respecter plutôt qu'une règle que le runtime peut appliquer de force.

## Mise à niveau

Inchangé : chaque processus exécute la même image publiée, donc une mise à niveau consiste en un même
changement de tag sur chacun d'eux. Mettez d'abord à jour le processus propriétaire du schéma — l'`api`,
ou le Job de migration — afin que le schéma de la nouvelle version soit en place avant
que les autres processus ne s'exécutent dessus : une unité peut être en retard, jamais en avance (voir
[La règle](#la-règle)).

## Voir aussi

- [Guide de déploiement](/docs/getting-started/deployment/) — le déploiement mono-processus que ce guide découpe
- [Environnement et configuration](/docs/getting-started/configuration/) — `CORABASE_ROLE`, `CORABASE_CRON_SCHEDULER` et `CORABASE_MIGRATE_ON_BOOT`
- [Kubernetes](/docs/deployment/kubernetes/) — un déploiement par rôle
