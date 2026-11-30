---
sourceHash: 17c570bd03cfcf85
title: Agrégats et recherche
sidebar_label: Agrégats & recherche
description: "Comptez, additionnez et regroupez avec le SDK, filtrez dans les colonnes JSON, et exécutez des recherches plein texte et vectorielles depuis le client."
---

## Agrégats

`count`, `sum`, `avg`, `min`, `max` et les fonctions ci-dessous sur les lignes sélectionnées par un filtre, sans les récupérer :

```bash
GET /api/data/orders/aggregate?select=count(),sum(total)
```

```json
{ "data": [{ "count": 128, "sum_total": 40522 }] }
```

Regroupez pour obtenir une ligne par valeur :

```bash
GET /api/data/orders/aggregate?select=count(),sum(total)&groupBy=status
```

```json
{
  "data": [
    { "status": "paid",    "count": 96, "sum_total": 31200 },
    { "status": "pending", "count": 32, "sum_total": 9322 }
  ]
}
```

Les résultats sont indexés par fonction et par champ — `count()` devient `count`, `sum(total)` devient `sum_total`.

### Fonctions supplémentaires

| `select` | SDK | Clé de résultat | Description |
|---|---|---|---|
| `countDistinct(sid)` | `{ fn: "countDistinct", field: "sid" }` | `count_distinct_sid` | Valeurs non nulles distinctes |
| `mode(lang)` | `{ fn: "mode", field: "lang" }` | `mode_lang` | La valeur la plus fréquente |
| `percentile(price,0.95)` | `{ fn: "percentile", field: "price", p: 0.95 }` | `p95_price` | Centile continu, `p` de 0 à 1 (`0.5` étant la médiane) |
| `distinct(lang)` | `{ fn: "distinct", field: "lang" }` | `distinct_lang` | Les valeurs non nulles distinctes, triées, sous forme de tableau |
| `fingerprint()` | `{ fn: "fingerprint" }` | `fingerprint` | Une chaîne qui change dès qu'une ligne couverte change |

### Agrégats filtrés et alias

Un agrégat peut ne compter qu'une partie des lignes : donnez-lui son propre `where` (l'équivalent du `FILTER (WHERE …)` en SQL). Plusieurs agrégats forment une seule requête sur les lignes sélectionnées par le `where` externe, ainsi un tableau de bord de huit décomptes ne nécessite qu'un seul scan. Nommez chacun d'eux avec `as`, ce qui est nécessaire pour deux agrégats utilisant la même fonction :

```ts
const [stats] = await client.data.songs.aggregate({
    select: [
        { fn: "count", as: "rows" },
        { fn: "count", as: "live", where: { tags: ["!=", []] } },
        { fn: "count", as: "unplayable", where: { playable: ["==", false] } },
        { fn: "sum", field: "plays", as: "plays" }
    ]
});
// { rows: 30000, live: 21480, unplayable: 312, plays: 918211 }
```

Un nom utilisé deux fois, ou la clé d'une colonne `groupBy`, est refusé (`INVALID_AGGREGATE_SELECT`) plutôt que d'écraser une valeur. En HTTP, un nom s'écrit à la manière de PostgREST, `select=live:count()` ; un agrégat avec son propre `where` se transmet sous forme de tableau JSON — `select=[{"fn":"count","as":"live","where":{"tags":["!=",[]]}}]`.

Le `field` d'un agrégat peut être un chemin JSON, `props->>players` : `sum`, `avg` et `percentile` lisent la valeur correspondante comme un nombre et ignorent celles qui ne le sont pas, les autres la lisent comme du texte. Un chemin JSON peut également être une entrée `groupBy`, indexée par le chemin tel qu'écrit :

```ts
await client.data.events.aggregate({
    select: [{ fn: "count" }, { fn: "avg", field: "props->>players", as: "players" }],
    groupBy: ["props->>music"]
});
// [{ "props->>music": "80s", count: 412, players: 3.4 }, …]
```

### Regroupement par expression

Une entrée `groupBy` peut transformer sa colonne. En HTTP, elle s'écrit comme une fonction, dans le SDK sous la forme `{ field, transform }`, et elle est renvoyée sous `<transform>_<field>` — qui est également le nom utilisé par `orderBy` :

| Transformation | Regroupe par |
|---|---|
| `lower(name)`, `upper(name)` | La colonne sous forme de texte en minuscules ou en majuscules |
| `year(createdAt)`, `month(createdAt)`, `day(createdAt)` | La date, en UTC, sous la forme `2026`, `2026-11`, `2026-11-08` — ou dans un fuseau horaire : `day(createdAt,Europe/Madrid)`, `{ field, transform: "day", timeZone: "Europe/Madrid" }` |
| `unnest(tags)` | Chaque élément d'une colonne tableau : un groupe par élément |

```ts
// How many songs carry each tag — the distinct elements of an array column.
const tags = await client.data.songs.aggregate({
    select: [{ fn: "count" }],
    groupBy: [{ field: "tags", transform: "unnest" }],
    orderBy: ["unnest_tags", "asc"]
});
// [{ unnest_tags: "pop", count: 812 }, …]

// Each artist's usual language, however the name is capitalised.
await client.data.songs.aggregate({
    select: [{ fn: "mode", field: "lang" }],
    groupBy: [{ field: "artist", transform: "lower" }]
});
```

```bash
GET /api/data/events/aggregate?select=count(),countDistinct(sid)&groupBy=day(at)&orderBy=day_at:asc
```

### Quelque chose a-t-il changé ? `fingerprint()`

`fingerprint()` répond à la question « cette table a-t-elle changé depuis la dernière fois ? » sans lire les lignes : conservez la chaîne, redemandez plus tard, et ne recalculez ce que vous avez dérivé des lignes que lorsqu'elle diffère. Toute insertion, mise à jour ou suppression d'une ligne qu'elle couvre la modifie ; une écriture qui ne change rien (définir une colonne sur sa propre valeur) peut également la modifier, et supprimer une ligne que vous venez d'ajouter la rétablit. Elle couvre ce que l'appelant peut voir et ce que les filtres sélectionnent, et elle peut être groupée, de sorte que `groupBy=lang` donne une empreinte par langue.

```ts
let lastFingerprint: string | undefined;

async function catalogueChanged(): Promise<boolean> {
    const [{ fingerprint }] = await client.data.songs.aggregate({ select: [{ fn: "fingerprint" }] });
    const changed = fingerprint !== lastFingerprint;
    lastFingerprint = String(fingerprint);
    return changed;
}
```

Elle est calculée à partir des versions de lignes que Postgres conserve, et non à partir des valeurs, ce qui coûte un scan de la table et non un hachage de chaque ligne : sur 30 000 lignes, cela prend 4 ms là où `md5(string_agg(...))` sur les lignes en prend 56. Elle n'est pas disponible sur une vue standard, qui ne stocke aucune ligne ; une vue matérialisée en possède une.

Les groupes se paginent comme les lignes d'un listing. `limit` les délimite, `offset` (ou `page`) en saute, et `orderBy` les trie selon un champ de `groupBy` ou une clé de résultat. L'ordre se termine toujours par les clés de groupe, de sorte que chaque limite de page tombe au même endroit. Un agrégat groupé sans `limit` est tronqué selon la valeur par défaut des listes (50 groupes), tout comme un listing. Avec une `limit` — y compris celle par défaut — la réponse indique s'il y en a d'autres, et la méthode `aggregate()` du SDK la renvoie sous `meta` dans le résultat :

```bash
GET /api/data/orders/aggregate?select=count()&groupBy=customer&orderBy=count:desc&limit=20&offset=20
```

```json
{ "data": [ … ], "meta": { "limit": 20, "offset": 20, "hasMore": true } }
```

`offset`, `page` ou `orderBy` sans `groupBy`, ou un curseur sur n'importe quel agrégat, renvoie une erreur `400 INVALID_AGGREGATE_WINDOW` : un agrégat non groupé ne compte qu'une seule ligne, et un groupe n'est pas une ligne qu'un curseur peut poursuivre.

Un agrégat lit les valeurs stockées et n'exécute jamais `afterRead`. Ainsi, sur une table réécrite par un hook `afterRead` — qu'il soit global, propre à la table ou issu du `.transform()` d'une colonne —, seuls `count()` et `fingerprint()` sans `groupBy` sont pris en charge, aussi bien via HTTP qu'en processus local ; toute autre requête renvoie une erreur `400 AGGREGATE_MASKED_BY_AFTER_READ`, car une somme, un maximum ou un groupe lirait les valeurs masquées par le hook.

Depuis le SDK, `aggregate()` accepte le même `orderBy` que `find()` — un tuple `[clé, "asc" | "desc"]` ou une liste de tuples — où la clé est une colonne `groupBy` ou une clé de résultat. Les deux sont typées : sur un modèle généré, une clé qui n'est ni l'une ni l'autre ne compile pas. Dans le processus (`rebase.data`), les groupes reviennent dans le même ordre que via HTTP.

```ts
const topCustomers = await client.data.orders.aggregate({
    select: [{ fn: "count" }, { fn: "sum", field: "total" }],
    groupBy: ["customer"],
    orderBy: ["sum_total", "desc"],
    limit: 10
});
```

Il accepte les mêmes filtres que le point de terminaison de liste, de sorte qu'un agrégat peut être restreint de la même façon qu'un listing :

```bash
GET /api/data/orders/aggregate?select=sum(total)&status=eq.paid&createdAt=gte.2026-01-01
```

:::note
**La sécurité au niveau des lignes (RLS) s'applique aux lignes agrégées.** Un agrégat est un moyen efficace d'obtenir des informations sur des lignes que vous ne pouvez pas lire ; il s'exécute donc selon les stratégies de l'appelant : quiconque ne peut rien sélectionner ne compte rien.
:::

Les agrégats nécessitent un pilote qui les implémente. Sur un pilote qui ne le fait pas, le point de terminaison renvoie un code `501` plutôt qu'un résultat vide — un tableau de bord ne doit pas afficher « aucune correspondance » alors que la réalité est « non pris en charge ».

## Filtrer dans du JSON

Une colonne `json` ou `jsonb` peut être filtrée par chemin, en utilisant la syntaxe de flèches propre à Postgres :

```typescript
// Orders whose metadata says the country is US
const { data } = await client.data.orders
    .where("metadata->>country", "==", "US")
    .find();

// Nested paths walk with -> and take the leaf with ->>
await client.data.orders.where("metadata->address->>city", "==", "Berlin").find();
```

Via REST :

```bash
GET /api/data/orders?metadata->>country=eq.US
```

Les segments de chemin sont toujours transmis sous forme de paramètres liés, jamais concaténés directement dans le SQL.

### Comparaison des valeurs

`->>` renvoie du **texte**, les comparaisons sont donc des comparaisons textuelles — sauf si un opérateur d'ordre (`>`, `>=`, `<`, `<=`) reçoit une valeur interprétable comme un nombre décimal (`100`, `"100"`, `-2.5`), auquel cas il effectue une comparaison numérique pour chaque ligne contenant un nombre à ce chemin :

```typescript
await client.data.orders.where("metadata->>score", ">", 100).find();       // numeric: 9 < 100
await client.data.orders.where("metadata->>version", ">", "1.2.0").find(); // text
```

```bash
GET /api/data/orders?metadata->>score=gt.100
```

Une chaîne de requête ne transporte aucun type, donc `gt.100` et le `100` du SDK arrivent comme la même valeur et renvoient les mêmes lignes. Une ligne dont la valeur à ce chemin n'est pas un nombre (`"2.0.0"`, `"n/a"`) est comparée sous forme de texte avec cette valeur au lieu de faire échouer la requête ; dans le code serveur (`context.data`), où un nombre JavaScript parvient à la base de données sous forme de nombre, ces lignes sont simplement ignorées. Les booléens sont comparés sous forme de `"true"` / `"false"`, ce qui correspond au rendu produit par `->>`.

:::note
`array-contains` et les autres opérateurs s'appliquant à une colonne entière ne sont pas disponibles sur un chemin — ils portent sur l'ensemble du document, utilisez-les donc directement sur la colonne.
:::

## Recherche de texte

```typescript
// Via find params
const { data } = await client.data.products.find({
    searchString: "wireless headphones"
});

// Fluent style
const { data } = await client.data.products
    .search("wireless headphones")
    .limit(10)
    .find();
```

Par défaut, il s'agit d'une **recherche de sous-chaîne insensible à la casse** sur les colonnes de texte de premier niveau de la table. Ce n'est pas une recherche plein texte : elle n'accède pas aux colonnes JSON ou tableaux, n'effectue ni racinisation (stemming) ni classement (ranking), et ne peut pas utiliser d'index.

Une table peut activer une véritable recherche plein texte en déclarant un bloc `search`, ce qui permet également de classer les résultats par `_score`. Voir [Search](/docs/backend/search).

## Recherche vectorielle

Pour les tables possédant une colonne `col.vector()`, triez les lignes par similarité avec un embedding de requête. Les lignes sont renvoyées de la plus proche à la plus éloignée, chacune portant une propriété `_distance`. La distance définit l'ordre : un `orderBy` sur la même requête est ignoré. Sans `limit`, une recherche vectorielle renvoie 10 lignes, et non les 50 d'un listing.

```typescript
const { data } = await client.data.docs
    .vectorSearch("embedding", queryVector, { threshold: 0.35 })
    .where("status", "==", "published")
    .limit(10)
    .find();
```

Le `where` sur la même requête filtre les lignes candidates — cela renvoie les lignes les plus proches qui correspondent également, et non les lignes les plus proches filtrées après coup. Sur l'index HNSW, cela s'applique à partir de pgvector 0.8.0 (voir [Filters on an approximate index](/docs/backend/vector-search/#filters-on-an-approximate-index)) ; sur une version plus ancienne de pgvector, un filtre auquel peu des lignes les plus proches répondent renvoie une page incomplète. La génération de `queryVector` est de votre ressort : Corabase stocke et recherche les embeddings, il ne les calcule pas.

Le SDK envoie une recherche vectorielle sous forme de `POST /api/data/<table>/query`, avec l'embedding dans le corps de la requête : dans l'URL, 768 dimensions représentent environ 17 Ko, ce qui dépasse ce que Node (16 Ko) et la plupart des proxys (nginx : 8 Ko) acceptent. `count()` avec une recherche vectorielle fonctionne de la même manière, via `POST /api/data/<table>/count`. Face à un serveur antérieur à la version 0.24, qui ne dispose pas de cette route, les deux se rabattent sur le `GET` — et un embedding volumineux peut alors être rejeté avec une erreur 431 ou 414.

Avec un `threshold`, le résultat ne comporte pas de `meta.total` — compter les lignes situées dans une distance donnée nécessiterait de le calculer pour chaque ligne de la table. Paginez avec `meta.hasMore`, qui reste exact.

### Ce que vous devez fournir

- **pgvector.** Une propriété `vector` se compile en une colonne `VECTOR(n)`, et ce type provient de l'extension `vector`. Corabase l'installera pour vous, mais seulement si vous l'y autorisez :

  ```ts
  // backend/resources.ts
  export const main = database({ extensions: ["vector"] });
  ```

  Cette ligne constitue une permission plutôt qu'une demande — Corabase n'exécute `CREATE EXTENSION IF NOT EXISTS vector` que lorsque quelque chose dans votre schéma en a besoin. L'activation est explicite car l'installation d'une extension dépend d'éléments que Corabase ne peut pas inspecter depuis la connexion : l'image doit inclure la bibliothèque (c'est le cas de `pgvector/pgvector:pg18` dans le scaffold, mais pas d'une image `postgres:18` standard), le rôle doit être autorisé à l'installer, et un fournisseur géré doit l'avoir inscrite sur liste blanche.

  Si vous ne spécifiez rien, Corabase n'installe rien — installez-la manuellement une fois à la place. Dans les deux cas, la colonne est créée, et Postgres la refuse avec l'erreur `type "vector" does not exist` sur une base de données qui ne dispose d'aucun des deux, en indiquant les deux solutions possibles.

La colonne, son index ANN et ce `CREATE EXTENSION` sont générés dans `.rebase/sql/vector.sql`, aux côtés de `schema.sql` et `policies.sql`, et `corabase db push` les applique pour vous. Ils disposent de leur propre fichier car Atlas — le moteur derrière `db push` — calcule son diff en matérialisant `schema.sql` dans une base de données temporaire qu'il réinitialise au début de chaque exécution ; ainsi, un `VECTOR(n)` s'y trouverait résolu sur une base qui ne peut jamais disposer de pgvector.

`corabase db generate` ajoute ce fichier à la migration qu'il écrit, de sorte qu'une migration réexécutée sur une nouvelle base de données crée également la colonne. Une modification apportée uniquement à la propriété vectorielle ne produit aucune migration, car le schéma comparé par Atlas est inchangé — `db generate` le signale lorsque cela se produit.

### L'index

Chaque colonne vectorielle reçoit un index HNSW pour la distance cosinus, créé avec la table et signalé au démarrage. Le cosinus est retenu car c'est la mesure utilisée par `vectorSearch`, à moins que vous ne transmettiez `distance` — un index ne servant qu'un seul opérateur, une requête `l2` exécutée contre un index cosinus bascule silencieusement sur un scan complet.

Ajustez-le ou désactivez-le sur la propriété :

```ts
embedding: {
    type: "vector",
    dimensions: 1536,
    // Defaults: one HNSW index, cosine. Any of these may be omitted.
    index: {
        method: "hnsw",              // or "ivfflat"
        distance: ["cosine", "l2"],  // one index each
        m: 24,                       // hnsw
        efConstruction: 128          // hnsw
    }
}
```

`index: false` conserve délibérément le scan exact. Au-delà de 2000 dimensions, pgvector ne peut construire aucun des deux types d'index : la colonne est donc créée sans index, ce que le démarrage indique — `vectorSearch` répond toujours, sous la forme d'un scan exact.

`vectorSearch` est une requête, pas un abonnement : l'appel à `.listen()` sur celle-ci est refusé plutôt que traité comme un simple listing, car rien ne recalcule les distances lors d'une écriture.

## Prochaines étapes

- [Interroger les données](/docs/sdk/querying/) — le constructeur de requêtes sur lequel reposent ces fonctionnalités
- [Search](/docs/backend/search/) — comment la recherche plein texte et la recherche vectorielle sont configurées sur le backend
- [API REST](/docs/backend/api/) — les mêmes requêtes via HTTP
