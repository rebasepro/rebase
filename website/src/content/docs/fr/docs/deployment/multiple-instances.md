---
sourceHash: 82c2508b43a8a072
title: Exécuter plusieurs instances
sidebar_label: Plusieurs instances
description: Chaque élément d'état qu'un processus Corabase conserve pour lui-même, et le paramètre qui le partage — ce qu'il faut configurer avant qu'un second réplica, un déploiement progressif ou un déploiement scindé ne reçoive du trafic.
---

## Vue d'ensemble

La majeure partie d'un déploiement Corabase réside déjà dans la base de données : lignes, utilisateurs et sessions, clés d'API, file d'attente des tâches, réservations de cron, clés d'idempotence, historique des enregistrements, jetons du serveur OAuth MCP. Un second processus pointant vers la même base de données a accès à l'ensemble de ces données.

Ce n'est pas le cas de certains éléments. Chacun est propre à un processus par défaut, car un déploiement par défaut ne comporte qu'un seul processus et le partage a un coût — une table, une écriture dans un bucket, une connexion à la base de données. Exécuter deux processus derrière un équilibreur de charge, dépasser une instance via l'autoscaling ou effectuer un déploiement progressif (rolling deploy) qui exécute brièvement l'ancienne et la nouvelle version côte à côte vous amènent tous sur cette page. Il en va de même pour un [déploiement scindé](/docs/deployment/split-processes/), qui implique plusieurs processus par définition.

Passez en revue la liste ci-dessous avant que la deuxième instance ne commence à recevoir du trafic. Aucun de ces points n'échoue de manière évidente : chaque élément se manifeste par une limite appliquée trois fois de suite, un événement que certains clients ne voient jamais, ou une page qui affiche des journaux différents à chaque actualisation.

## La liste de contrôle

| Élément | Par processus par défaut | Ce qui permet de le partager |
| --- | --- | --- |
| Secrets de signature | Générés par processus en développement | `JWT_SECRET` et `CORABASE_SERVICE_KEY`, définis explicitement et **identiques** partout |
| Compteurs de limitation de débit (rate limit) | En mémoire | `CORABASE_RATE_LIMIT_STORE=sql` |
| Adresse client derrière un proxy | `TRUSTED_PROXY_HOPS=0` | Le nombre de proxys en amont, identique partout |
| Abonnements aux tables | Partagés via la base de données lorsque le CDC est activé | `REALTIME_CDC=auto` (par défaut) |
| Canaux de diffusion (broadcast) et présence | En mémoire | `REALTIME_CHANNEL_BUS=postgres` |
| Fichiers téléversés, `STORAGE_TYPE=local` | Le disque propre de l'instance | S3 ou GCS, ou un volume partagé sur le parent de `STORAGE_PATH` |
| Téléversements reprenables (TUS) en cours | Le disque de l'instance, sous `STORAGE_PATH/.tus-uploads` | Un volume partagé sur `STORAGE_PATH`, ou sessions persistantes (sticky sessions) |
| Transformations d'images | Un cache en mémoire du processus | `STORAGE_RENDITION_CACHE=true` |
| Vue des journaux de Studio | Un tampon circulaire des 10 000 dernières lignes | Rien — envoyez stdout vers un agrégateur de journaux |
| Minuteurs Cron | Chaque processus qui exécute le planificateur | Réservé dans la base de données : une exécution par créneau. `CORABASE_CRON_SCHEDULER` choisit où résident les minuteurs |
| Audit RLS planifié | Chaque processus qui le prend en charge | `CORABASE_RLS_AUDIT=false` sur tous sauf un |
| `index.html` d'une application statique | Lu une fois par processus | Redémarrer chaque instance lorsque le build change |
| `/metrics` | Chaque processus compte ses propres métriques | Scraper chaque instance |

Les sections ci-dessous expliquent le comportement de chaque élément lorsqu'il reste configuré par processus.

## Secrets de signature

`JWT_SECRET` signe chaque session et `CORABASE_SERVICE_KEY` authentifie les appels de serveur à serveur. En développement, chaque processus génère le sien s'ils ne sont pas définis, de sorte qu'un jeton émis par un processus est refusé par le suivant. La production refuse déjà de démarrer sans `JWT_SECRET` (sans `CORABASE_SERVICE_KEY`, elle démarre sans aucune clé de service) ; ce qui importe avec plusieurs processus, c'est que chacun reçoive les **mêmes** valeurs — à partir d'un seul secret, et non un par réplica.

## Limites de débit et adresse client

Les limiteurs de débit — le quota par appelant sur les API de données, de stockage et de fonctions, ainsi que les limiteurs d'authentification pour la connexion, la réinitialisation de mot de passe, les codes à usage unique et les tentatives MFA — comptabilisent en mémoire par défaut. Un processus ne peut pas voir combien de pairs il a, de sorte que trois réplicas avec la configuration par défaut appliquent trois fois chaque limite. Définissez `CORABASE_RATE_LIMIT_STORE=sql` pour que les compteurs résident plutôt dans la base de données. Tant que sa table n'existe pas (un backend avec `CORABASE_PROVISION=false` avant une exécution de provisionnement, ou un rôle de base de données ne pouvant pas la créer), ou lorsqu'un décompte ne peut pas être lu, chaque processus compte dans sa propre mémoire, comme par défaut, et consigne cette action dans les journaux.

Derrière un équilibreur de charge, le limiteur a également besoin de la véritable adresse client, transmise dans l'en-tête `X-Forwarded-For`. `TRUSTED_PROXY_HOPS` indique le nombre de proxys à ignorer ; avec la valeur par défaut `0`, chaque requête semble provenir de l'équilibreur de charge et tous les clients partagent le même quota. Consultez [Configuration](/docs/getting-started/configuration/#runtime-behaviour).

## Temps réel

Les **abonnements aux tables** fonctionnent sur plusieurs instances lorsque la capture des modifications au niveau de la base de données (CDC) est activée, ce qui est le cas par défaut (`REALTIME_CDC=auto`) : le journal de réécriture WAL (lorsque la base de données autorise le décodage logique) ou un déclencheur (trigger) annonce chaque écriture validée, et l'écouteur de chaque instance récupère à nouveau les données pour ses propres abonnés. Les instances utilisant la capture WAL laissent les déclencheurs en place tant qu'une instance les écoute encore, de sorte qu'un réplica qui s'est rabattu sur les déclencheurs ne se retrouve jamais sourd. Si le CDC est désactivé, ou si `auto` n'a pas pu le provisionner (le journal de démarrage indique lequel), un abonnement ne voit que les écritures effectuées via l'instance à laquelle son socket est connecté. Consultez [Realtime](/docs/backend/realtime-cdc/).

Les **canaux de diffusion (broadcast) et la présence** sont gérés en mémoire dans le processus sauf si un bus les achemine : deux clients sur des instances différentes dans le même canal ne s'entendent pas, et chaque instance répond à la question « qui est là ? » avec sa propre moitié des utilisateurs. Définissez `REALTIME_CHANNEL_BUS=postgres`. Le bus écoute la base de données, ce qui nécessite une connexion directe plutôt qu'un pooler de transactions — définissez `DATABASE_DIRECT_URL` lorsque `DATABASE_URL` passe par pgBouncer. Consultez [Channels and presence across instances](/docs/backend/realtime-transports/#channels-and-presence-across-instances).

## Fichiers

Avec `STORAGE_TYPE=local`, les téléversements sont des fichiers stockés sur le disque de l'instance qui les a reçus, et une autre instance renverra une erreur 404 pour ceux-ci. Utilisez S3 ou GCS, ou montez un volume partagé sur chaque instance, sur le répertoire parent de `STORAGE_PATH` afin qu'il contienne également le répertoire `<STORAGE_PATH>__<key>` de chaque bucket local nommé. Consultez [Self-hosting: file storage](/docs/deployment/self-hosting/#file-storage).

Les **téléversements reprenables** (le point de terminaison TUS) conservent le fichier partiel de chaque téléversement, ainsi qu'un enregistrement associé, sur le disque de l'instance qui l'a créé, sous `STORAGE_PATH/.tus-uploads` — même lorsque les fichiers terminés vont sur S3 ou GCS. Montez un volume sur `STORAGE_PATH` sur chaque instance et n'importe quelle instance pourra traiter n'importe quel téléversement ; un redémarrage ou un déploiement progressif reprendra alors un téléversement là où il s'est arrêté. Sans volume partagé, un fragment (chunk) qui arrive sur une autre instance reçoit une réponse 404 : routez les requêtes de téléversement d'un client vers une seule instance (sessions persistantes / sticky sessions sur l'équilibreur de charge). Le SDK et le panneau d'administration, qui utilisent ce point de terminaison pour les fichiers de plus de 8 Mio, envoient alors le fichier via `POST /upload` à la place, et continuent ainsi pour le reste de la session. Les téléversements ordinaires via `POST /upload` ne comportent qu'une seule requête et ne sont pas affectés.

Les **transformations d'images** (`?width=400&format=webp`) sont mises en cache en mémoire, de sorte que chaque instance calcule chaque variante une fois, et qu'une nouvelle instance démarre à froid. Définissez `STORAGE_RENDITION_CACHE=true` pour réécrire chaque rendu dans le bucket d'origine, où chaque instance peut le retrouver. Cela amène une requête `GET` à effectuer une écriture dans votre bucket, c'est pourquoi cette option est désactivée par défaut. Consultez [Storage](/docs/backend/storage/).

## Vue des journaux de Studio

La vue des journaux (Logs) de Studio lit un tampon circulaire des 10 000 dernières lignes de journal conservées par le processus qui traite la requête. Derrière un équilibreur de charge, chaque actualisation peut afficher les lignes d'une instance différente, et aucune d'elles ne montre l'ensemble du déploiement. L'explorateur indique le nom de l'instance qu'il affiche. Aucun paramètre ne permet de partager ce tampon circulaire : en production, le moteur d'exécution écrit une ligne JSON par événement sur stdout, et c'est ce qu'il convient de collecter — via le service de journaux de votre plateforme, Loki, ou tout outil lisant la sortie des conteneurs.

## Cron et la file d'attente des tâches

Chaque processus exécutant le planificateur cron arme ses propres minuteurs, et l'exécution est d'abord réservée dans la base de données, de sorte qu'un créneau ne s'exécute qu'**une seule fois**, quel que soit le nombre de processus qui se déclenchent pour lui. La mise en pause d'une tâche ainsi que le bail qui empêche un déclenchement manuel lors d'une exécution en cours sont partagés de la même manière. Il n'y a rien à configurer, tant que la base de données est Postgres. `CORABASE_CRON_SCHEDULER` et `CORABASE_JOB_WORKERS` déterminent quels processus exécutent les minuteurs et les workers — consultez [Split processes](/docs/deployment/split-processes/).

L'audit RLS planifié fait exception : il n'est pas réservé, chaque processus qui le gère effectue donc une analyse selon son propre minuteur. C'est redondant plutôt que dangereux ; définissez `CORABASE_RLS_AUDIT=false` sur toutes les instances sauf une.

## Applications statiques

Un processus qui sert le frontend ou le CMS (`CORABASE_SERVE_STATIC`, activé par défaut) lit le fichier `index.html` de chaque application une fois et le conserve en mémoire. Remplacer le build sur un volume partagé n'affecte pas un processus en cours d'exécution : il continue de servir l'ancien document, qui fait référence à des fragments (chunks) qui n'existent peut-être plus. Déployez un nouveau build en redémarrant chaque instance ou via un déploiement progressif — ce qu'une nouvelle image ou un nouveau bundle fait de toute façon. Avec un CDN en amont et `CORABASE_SERVE_STATIC=false`, cela ne s'applique pas.

## Métriques

`/metrics` renvoie les informations du processus qui répond à la requête. Scrapez chaque instance — une tâche de découverte de services Prometheus par pod, plutôt qu'une cible unique derrière l'équilibreur de charge — et agrégez dans la requête.

## Provisionnement au démarrage

Chaque instance exécute la passe additive de schéma au démarrage (`CORABASE_MIGRATE_ON_BOOT=ensure`). Les instances ayant le même rôle peuvent l'exécuter en même temps : elle est conçue pour tolérer qu'un pair crée la même table un instant auparavant. Dans un déploiement scindé, exactement un seul rôle effectue le provisionnement et tous les autres sont définis sur `none` — consultez [Split processes](/docs/deployment/split-processes/).
