---
sourceHash: 17c570bd03cfcf85
title: Aggregate und Suche
sidebar_label: Aggregate & Suche
description: "Zählen, summieren und gruppieren mit dem SDK, in JSON-Spalten filtern und Volltext- sowie Vektorsuche über den Client ausführen."
---

## Aggregate

`count`, `sum`, `avg`, `min`, `max` und die folgenden Funktionen über die Zeilen, die ein Filter auswählt, ohne sie abzurufen:

```bash
GET /api/data/orders/aggregate?select=count(),sum(total)
```

```json
{ "data": [{ "count": 128, "sum_total": 40522 }] }
```

Gruppieren, um eine Zeile pro Wert zu erhalten:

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

Die Ergebnisse sind nach Funktion und Feld benannt – aus `count()` wird `count`, aus `sum(total)` wird `sum_total`.

### Weitere Funktionen

| `select` | SDK | Ergebnisschlüssel | Beschreibung |
|---|---|---|---|
| `countDistinct(sid)` | `{ fn: "countDistinct", field: "sid" }` | `count_distinct_sid` | Eindeutige Nicht-Null-Werte |
| `mode(lang)` | `{ fn: "mode", field: "lang" }` | `mode_lang` | Der häufigste Wert |
| `percentile(price,0.95)` | `{ fn: "percentile", field: "price", p: 0.95 }` | `p95_price` | Kontinuierliches Perzentil, `p` von 0 bis 1 (`0.5` ist der Median) |
| `distinct(lang)` | `{ fn: "distinct", field: "lang" }` | `distinct_lang` | Die eindeutigen Nicht-Null-Werte, sortiert, als Array |
| `fingerprint()` | `{ fn: "fingerprint" }` | `fingerprint` | Ein String, der sich ändert, sobald sich eine erfasste Zeile ändert |

### Gefilterte Aggregate und Namen

Ein Aggregat kann auch nur einen Teil der Zeilen zählen: Geben Sie ihm ein eigenes `where` (entspricht SQLs `FILTER (WHERE …)`). Mehrere davon bilden eine einzige Abfrage über die Zeilen, die das äußere `where` ausgewählt hat – ein Dashboard mit acht Zählern ist somit ein einziger Scan. Benennen Sie jedes davon mit `as`, was erforderlich ist, wenn zwei Aggregate dieselbe Funktion verwenden:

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

Ein Name, der doppelt verwendet wird, oder der Schlüssel einer `groupBy`-Spalte wird abgelehnt (`INVALID_AGGREGATE_SELECT`), anstatt einen Wert zu überschreiben. Über HTTP wird ein Name nach PostgREST-Art angegeben: `select=live:count()`; ein Aggregat mit eigenem `where` wird als JSON-Array übergeben – `select=[{"fn":"count","as":"live","where":{"tags":["!=",[]]}}]`.

Das `field` eines Aggregats kann ein JSON-Pfad sein, z. B. `props->>players`: `sum`, `avg` und `percentile` lesen den dortigen Wert als Zahl und ignorieren Werte, die keine sind; die anderen Funktionen lesen ihn als Text. Ein JSON-Pfad kann auch ein `groupBy`-Eintrag sein, der über den Pfad wie angegeben referenziert wird:

```ts
await client.data.events.aggregate({
    select: [{ fn: "count" }, { fn: "avg", field: "props->>players", as: "players" }],
    groupBy: ["props->>music"]
});
// [{ "props->>music": "80s", count: 412, players: 3.4 }, …]
```

### Gruppieren nach einem Ausdruck

Ein `groupBy`-Eintrag kann seine Spalte transformieren. Über HTTP wird er wie eine Funktion geschrieben, im SDK als `{ field, transform }`, und das Ergebnis wird unter `<transform>_<field>` zurückgegeben – was auch der Bezeichner ist, den `orderBy` verwendet:

| Transformation | Gruppiert nach |
|---|---|
| `lower(name)`, `upper(name)` | Der Spalte als Text in Klein- oder Großbuchstaben |
| `year(createdAt)`, `month(createdAt)`, `day(createdAt)` | Dem Datum in UTC als `2026`, `2026-11`, `2026-11-08` – oder in einer Zeitzone: `day(createdAt,Europe/Madrid)`, `{ field, transform: "day", timeZone: "Europe/Madrid" }` |
| `unnest(tags)` | Jedem Element einer Array-Spalte: eine Gruppe pro Element |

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

### Hat sich etwas geändert? `fingerprint()`

`fingerprint()` beantwortet die Frage „Hat sich diese Tabelle seit meinem letzten Blick geändert?“, ohne die Zeilen zu lesen: Behalten Sie den String, fragen Sie später erneut ab und berechnen Sie aus den Zeilen abgeleitete Werte nur dann neu, wenn er sich unterscheidet. Jedes Einfügen, Aktualisieren oder Löschen einer abgedeckten Zeile verändert ihn; ein Schreibvorgang, der nichts ändert (das Setzen einer Spalte auf ihren aktuellen Wert), kann ihn ebenfalls ändern, und das Löschen einer gerade hinzugefügten Zeile stellt den vorherigen Zustand wieder her. Er deckt ab, was der Aufrufer sehen kann und was die Filter auswählen. Er kann auch gruppiert werden, sodass `groupBy=lang` einen Fingerabdruck pro Sprache liefert.

```ts
let lastFingerprint: string | undefined;

async function catalogueChanged(): Promise<boolean> {
    const [{ fingerprint }] = await client.data.songs.aggregate({ select: [{ fn: "fingerprint" }] });
    const changed = fingerprint !== lastFingerprint;
    lastFingerprint = String(fingerprint);
    return changed;
}
```

Er wird aus den von Postgres verwalteten Zeilenversionen berechnet und nicht aus den Werten. Daher erfordert er lediglich einen Scan der Tabelle und keinen Hash jeder einzelnen Zeile: Bei 30.000 Zeilen dauert dies 4 ms, während `md5(string_agg(...))` über die Zeilen 56 ms benötigt. Für eine einfache View, die keine Zeilen speichert, steht er nicht zur Verfügung; eine materialisierte View (Materialized View) besitzt einen.

Gruppen werden wie die Zeilen einer Listenansicht paginiert. `limit` begrenzt sie, `offset` (oder `page`) überspringt sie und `orderBy` sortiert sie nach einem `groupBy`-Feld oder einem Ergebnisschlüssel. Die Sortierreihenfolge endet immer auf den Gruppenschlüsseln, sodass jede Seitengrenze an derselben Stelle liegt. Ein gruppiertes Aggregat ohne `limit` wird beim Standardwert für Listen (50 Gruppen) abgeschnitten, genau wie eine normale Liste. Bei Angabe eines `limit` – einschließlich des Standardwerts – gibt die Antwort an, ob weitere Einträge vorhanden sind, und `aggregate()` des SDKs gibt dies als `meta` im Ergebnis zurück:

```bash
GET /api/data/orders/aggregate?select=count()&groupBy=customer&orderBy=count:desc&limit=20&offset=20
```

```json
{ "data": [ … ], "meta": { "limit": 20, "offset": 20, "hasMore": true } }
```

`offset`, `page` oder `orderBy` ohne ein `groupBy` oder ein Cursor auf einem beliebigen Aggregat führt zu einem `400 INVALID_AGGREGATE_WINDOW`: Ein ungruppiertes Aggregat hat nur eine Zeile, und eine Gruppe ist keine Zeile, an der ein Cursor fortgesetzt werden kann.

Ein Aggregat liest die gespeicherten Werte und führt niemals `afterRead` aus. Bei einer Tabelle, die durch einen `afterRead`-Hook umgeschrieben wird – sei es global, auf Tabellenebene oder über das `.transform()` einer Spalte –, werden sowohl über HTTP als auch in-process ausschließlich `count()` und `fingerprint()` ohne `groupBy` bereitgestellt; alles andere führt zu einem `400 AGGREGATE_MASKED_BY_AFTER_READ`, da eine Summe, ein Maximum oder eine Gruppe Werte lesen würde, die der Hook verbirgt.

Im SDK akzeptiert `aggregate()` dasselbe `orderBy` wie `find()` – ein `[key, "asc" | "desc"]`-Tupel oder eine Liste davon –, wobei der Schlüssel eine `groupBy`-Spalte oder ein Ergebnisschlüssel ist. Beide sind typisiert: Bei einem generierten Modell führt ein Schlüssel, der keines von beidem ist, zu einem Kompilierungsfehler. In-Process (`rebase.data`) werden die Gruppen in derselben Reihenfolge wie über HTTP zurückgegeben.

```ts
const topCustomers = await client.data.orders.aggregate({
    select: [{ fn: "count" }, { fn: "sum", field: "total" }],
    groupBy: ["customer"],
    orderBy: ["sum_total", "desc"],
    limit: 10
});
```

Es werden dieselben Filter wie beim Listen-Endpunkt akzeptiert, sodass ein Aggregat auf die gleiche Weise wie eine Liste eingegrenzt werden kann:

```bash
GET /api/data/orders/aggregate?select=sum(total)&status=eq.paid&createdAt=gte.2026-01-01
```

:::note
**Row-Level-Security gilt auch für die aggregierten Zeilen.** Ein Aggregat ist ein effizienter Weg, um Informationen über Zeilen zu erhalten, die man nicht direkt lesen darf. Daher läuft es unter den Richtlinien (Policies) des Aufrufers: Wer nichts per `SELECT` abfragen darf, zählt auch nichts.
:::

Aggregate erfordern einen Treiber, der sie implementiert. Wenn ein Treiber dies nicht tut, antwortet der Endpunkt mit `501` statt mit einem leeren Ergebnis – einem Dashboard sollte nicht „keine Treffer“ gemeldet werden, wenn die eigentliche Ursache „nicht unterstützt“ ist.

## Filtern in JSON

Eine `json`- oder `jsonb`-Spalte kann mithilfe der PostgreSQL-eigenen Pfeil-Syntax nach Pfaden gefiltert werden:

```typescript
// Orders whose metadata says the country is US
const { data } = await client.data.orders
    .where("metadata->>country", "==", "US")
    .find();

// Nested paths walk with -> and take the leaf with ->>
await client.data.orders.where("metadata->address->>city", "==", "Berlin").find();
```

Über REST:

```bash
GET /api/data/orders?metadata->>country=eq.US
```

Pfadsegmente werden immer als gebundene Parameter übergeben, niemals direkt in SQL eingefügt.

### Wie Werte verglichen werden

`->>` liefert **Text**, daher handelt es sich bei Vergleichen um Textvergleiche – außer wenn ein Vergleichsoperator (`>`, `>=`, `<`, `<=`) mit einem Wert verwendet wird, der als Dezimalzahl interpretiert werden kann (`100`, `"100"`, `-2.5`). In diesem Fall erfolgt ein numerischer Vergleich mit jeder Zeile, die an diesem Pfad eine Zahl enthält:

```typescript
await client.data.orders.where("metadata->>score", ">", 100).find();       // numeric: 9 < 100
await client.data.orders.where("metadata->>version", ">", "1.2.0").find(); // text
```

```bash
GET /api/data/orders?metadata->>score=gt.100
```

Ein Query-String enthält keine Typinformationen, daher kommen `gt.100` und das `100` des SDKs als derselbe Wert an und liefern dieselben Zeilen zurück. Eine Zeile, deren Wert an diesem Pfad keine Zahl ist (`"2.0.0"`, `"n/a"`), wird als Text mit diesem Wert verglichen, anstatt dass die Abfrage fehlschlägt; in Servercode (`context.data`), bei dem eine JavaScript-Zahl als Zahl in der Datenbank ankommt, werden solche Zeilen stattdessen ausgelassen. Booleans werden als `"true"` / `"false"` verglichen, da `->>` sie so darstellt.

:::note
`array-contains` und die anderen spaltenweiten Operatoren sind für Pfade nicht verfügbar – sie beziehen sich auf das gesamte Dokument; verwenden Sie sie daher auf der Spalte selbst.
:::

## Textsuche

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

Standardmäßig handelt es sich hierbei um einen **Teilstring-Abgleich ohne Berücksichtigung der Groß-/Kleinschreibung** (case-insensitive substring match) über die Textspalten auf oberster Ebene der Tabelle. Es handelt sich nicht um eine Volltextsuche: JSON- oder Array-Spalten werden nicht durchsucht, es findet kein Stemming oder Ranking statt und Indizes können nicht genutzt werden.

Eine Tabelle kann echte Volltextsuche aktivieren, indem ein `search`-Block deklariert wird, wodurch Ergebnisse auch nach `_score` gerankt werden können. Siehe [Suche](/docs/backend/search).

## Vektorsuche

Bei Tabellen mit einer `col.vector()`-Spalte können Zeilen nach ihrer Ähnlichkeit zu einem Abfrage-Embedding sortiert werden. Zeilen werden nach größter Ähnlichkeit (closest-first) zurückgegeben und enthalten jeweils eine `_distance`. Die Distanz bestimmt die Reihenfolge: Ein `orderBy` in derselben Abfrage wird ignoriert. Ohne `limit` gibt eine Vektorsuche 10 Zeilen zurück, nicht die 50 einer Standardliste.

```typescript
const { data } = await client.data.docs
    .vectorSearch("embedding", queryVector, { threshold: 0.35 })
    .where("status", "==", "published")
    .limit(10)
    .find();
```

`where` in derselben Abfrage fungiert als Filter für infrage kommende Zeilen – es werden die ähnlichsten Zeilen zurückgegeben, die auch den Filterkriterien entsprechen, nicht die ähnlichsten Zeilen, die nachträglich gefiltert wurden. Beim HNSW-Index gilt dies ab pgvector 0.8.0 (siehe [Filters on an approximate index](/docs/backend/vector-search/#filters-on-an-approximate-index)); bei einer älteren pgvector-Version liefert ein Filter, den nur wenige der ähnlichsten Zeilen erfüllen, eine unvollständige Seite zurück. Das Erzeugen des `queryVector` liegt in Ihrer Verantwortung: Corabase speichert und durchsucht Embeddings, berechnet sie jedoch nicht.

Das SDK sendet eine Vektorsuche als `POST /api/data/<table>/query` mit dem Embedding im Body: In der URL entsprechen 768 Dimensionen etwa 17 KB, was über dem liegt, was Node (16 KB) und die meisten Proxies (nginx: 8 KB) akzeptieren. `count()` mit einer Vektorsuche funktioniert genauso als `POST /api/data/<table>/count`. Bei einem Server, der älter als Version 0.24 ist und diese Routen nicht bereitstellt, fällt beides auf `GET` zurück – und dort kann ein langes Embedding immer noch mit einem Statuscode 431 oder 414 abgelehnt werden.

Mit einem `threshold` enthält das Ergebnis kein `meta.total` – das Zählen der Zeilen innerhalb einer Distanz würde eine Berechnung für jede einzelne Zeile der Tabelle erfordern. Paginieren Sie mit `meta.hasMore`, welches exakt bleibt.

### Was Sie bereitstellen müssen

- **pgvector.** Eine `vector`-Eigenschaft kompiliert zu einer `VECTOR(n)`-Spalte, und dieser Typ stammt aus der `vector`-Extension. Corabase installiert sie für Sie, jedoch nur dort, wo Sie es explizit erlauben:

  ```ts
  // backend/resources.ts
  export const main = database({ extensions: ["vector"] });
  ```

  Diese Zeile stellt eher eine Berechtigung als eine Anforderung dar – Corabase führt `CREATE EXTENSION IF NOT EXISTS vector` nur dann aus, wenn ein Element in Ihrem Schema dies benötigt. Es ist als Opt-in ausgelegt, da die Installation einer Extension von Faktoren abhängt, die Corabase aus der Verbindung heraus nicht einsehen kann: Das Image muss die Bibliothek mitliefern (das `pgvector/pgvector:pg18` des Scaffolds tut dies, ein Standard-`postgres:18` nicht), die Rolle muss die Berechtigung zur Installation haben und ein Managed Provider muss sie auf einer Allowlist führen.

  Wenn Sie nichts angeben, installiert Corabase nichts – installieren Sie sie stattdessen einmalig manuell. In beiden Fällen wird die Spalte erstellt, und Postgres lehnt sie auf einer Datenbank, die über keines von beidem verfügt, mit `type "vector" does not exist` ab und weist auf beide Lösungswege hin.

Die Spalte, ihr ANN-Index und dieser `CREATE EXTENSION`-Befehl werden in `.rebase/sql/vector.sql` neben `schema.sql` und `policies.sql` generiert, und `corabase db push` wendet sie für Sie an. Sie befinden sich in einer eigenen Datei, da Atlas – die Engine hinter `db push` – sein Diff berechnet, indem es `schema.sql` in einer temporären Scratch-Datenbank materialisiert, die zu Beginn jedes Laufs geleert wird. Ein `VECTOR(n)` darin würde sonst gegen eine Datenbank aufgelöst, die niemals über pgvector verfügen kann.

`corabase db generate` hängt diese Datei an die geschriebene Migration an, sodass eine Migration, die auf einer frischen Datenbank ausgeführt wird, die Spalte ebenfalls erstellt. Eine Änderung ausschließlich an der Vector-Eigenschaft erzeugt keine Migration, da das von Atlas verglichene Schema unverändert ist – `db generate` weist darauf hin, wenn dies geschieht.

### Der Index

Jede Vektorspalte erhält einen HNSW-Index für Kosinus-Distanz (Cosine Distance), der zusammen mit der Tabelle erstellt und beim Start gemeldet wird. Kosinus deshalb, weil `vectorSearch` standardmäßig damit misst, sofern Sie kein `distance` übergeben – ein Index bedient genau einen Operator, weshalb eine `l2`-Abfrage auf einem Kosinus-Index stillschweigend auf einen sequenziellen Scan zurückfällt.

Passen Sie ihn über die Eigenschaft an oder deaktivieren Sie ihn:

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

`index: false` behält den exakten Scan bewusst bei. Bei mehr als 2000 Dimensionen kann pgvector keinen der beiden Indextypen erstellen; die Spalte wird daher ohne Index angelegt, worauf beim Booten hingewiesen wird – `vectorSearch` liefert weiterhin Ergebnisse über einen exakten Scan.

`vectorSearch` ist eine Abfrage, kein Abonnement: Ein `.listen()` darauf wird abgewiesen, anstatt wie eine gewöhnliche Liste bedient zu werden, da bei Schreibvorgängen keine automatische Neuberechnung der Distanzen erfolgt.

## Nächste Schritte

- [Daten abfragen](/docs/sdk/querying/) — der Query-Builder, auf dem diese aufbauen
- [Suche](/docs/backend/search/) — wie Volltext- und Vektorsuche im Backend konfiguriert werden
- [REST-API](/docs/backend/api/) — dieselben Abfragen über HTTP
