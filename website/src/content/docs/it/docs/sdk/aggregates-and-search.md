---
sourceHash: 17c570bd03cfcf85
title: Aggregati e ricerca
sidebar_label: Aggregati e ricerca
description: "Conta, somma e raggruppa con l'SDK, filtra all'interno delle colonne JSON ed esegui ricerche full-text e vettoriali dal client."
---

## Aggregati

`count`, `sum`, `avg`, `min`, `max` e le funzioni indicate di seguito operano sulle righe
selezionate da un filtro, senza doverle recuperare:

```bash
GET /api/data/orders/aggregate?select=count(),sum(total)
```

```json
{ "data": [{ "count": 128, "sum_total": 40522 }] }
```

Raggruppa per ottenere una riga per ciascun valore:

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

I risultati sono indicizzati in base a funzione e campo: `count()` diventa `count`,
`sum(total)` diventa `sum_total`.

### Altre funzioni

| `select` | SDK | Chiave di risultato | Descrizione |
|---|---|---|---|
| `countDistinct(sid)` | `{ fn: "countDistinct", field: "sid" }` | `count_distinct_sid` | Valori univoci non nulli |
| `mode(lang)` | `{ fn: "mode", field: "lang" }` | `mode_lang` | Il valore più frequente |
| `percentile(price,0.95)` | `{ fn: "percentile", field: "price", p: 0.95 }` | `p95_price` | Percentile continuo, `p` compreso tra 0 e 1 (`0.5` è la mediana) |
| `distinct(lang)` | `{ fn: "distinct", field: "lang" }` | `distinct_lang` | I valori univoci non nulli, ordinati, come array |
| `fingerprint()` | `{ fn: "fingerprint" }` | `fingerprint` | Una stringa che cambia ogni volta che una riga considerata viene modificata |

### Aggregati con filtro e alias

Un aggregato può conteggiare solo alcune delle righe: assegnagli una clausola `where`
propria (l'equivalente di `FILTER (WHERE …)` in SQL). Diversi di essi costituiscono una singola query
sulle righe selezionate dal `where` esterno, quindi una dashboard con otto conteggi corrisponde a una
sola scansione. Assegna un nome a ciascuno con `as`, necessario per due aggregati della stessa funzione:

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

Un nome utilizzato due volte, o la chiave di una colonna di `groupBy`, viene rifiutato
(`INVALID_AGGREGATE_SELECT`) anziché sovrascrivere un valore. Tramite HTTP un nome
viene scritto secondo la convenzione di PostgREST, `select=live:count()`; un aggregato con
un proprio `where` viene passato come array JSON: `select=[{"fn":"count","as":"live","where":{"tags":["!=",[]]}}]`.

Il `field` di un aggregato può essere un percorso JSON, `props->>players`: `sum`, `avg` e
`percentile` leggono il valore corrispondente come numero ed escludono quelli non numerici,
mentre gli altri lo leggono come testo. Un percorso JSON può essere anche una voce di `groupBy`,
avente come chiave il percorso esattamente come scritto:

```ts
await client.data.events.aggregate({
    select: [{ fn: "count" }, { fn: "avg", field: "props->>players", as: "players" }],
    groupBy: ["props->>music"]
});
// [{ "props->>music": "80s", count: 412, players: 3.4 }, …]
```

### Raggruppamento per espressione

Una voce di `groupBy` può trasformare la propria colonna. Tramite HTTP viene scritta come
una funzione, nell'SDK come `{ field, transform }`, e viene restituita sotto
`<transform>_<field>` — che è anche il nome utilizzato da `orderBy`:

| Trasformazione | Raggruppa per |
|---|---|
| `lower(name)`, `upper(name)` | La colonna come testo minuscolo o maiuscolo |
| `year(createdAt)`, `month(createdAt)`, `day(createdAt)` | La data, in formato UTC, come `2026`, `2026-11`, `2026-11-08` — oppure in un fuso orario specifico: `day(createdAt,Europe/Madrid)`, `{ field, transform: "day", timeZone: "Europe/Madrid" }` |
| `unnest(tags)` | Ciascun elemento di una colonna array: un gruppo per elemento |

```ts
// Quante canzoni hanno ciascun tag: gli elementi univoci di una colonna array.
const tags = await client.data.songs.aggregate({
    select: [{ fn: "count" }],
    groupBy: [{ field: "tags", transform: "unnest" }],
    orderBy: ["unnest_tags", "asc"]
});
// [{ unnest_tags: "pop", count: 812 }, …]

// La lingua abituale di ogni artista, a prescindere dall'uso di maiuscole/minuscole nel nome.
await client.data.songs.aggregate({
    select: [{ fn: "mode", field: "lang" }],
    groupBy: [{ field: "artist", transform: "lower" }]
});
```

```bash
GET /api/data/events/aggregate?select=count(),countDistinct(sid)&groupBy=day(at)&orderBy=day_at:asc
```

### È cambiato qualcosa? `fingerprint()`

`fingerprint()` risponde alla domanda "questa tabella è cambiata dall'ultima volta che l'ho controllata?"
senza dover leggere le righe: memorizza la stringa, richiedila in seguito e ricalcola
ciò che hai ricavato dalle righe solo quando differisce. Qualsiasi inserimento, aggiornamento o
cancellazione di una riga interessata la modifica; anche una scrittura che non modifica nulla (l'impostazione
di una colonna sul suo stesso valore) può modificarla, e l'eliminazione di una riga appena aggiunta
la ripristina. Copre ciò che il chiamante può visualizzare e ciò che i filtri selezionano,
e può essere raggruppata, quindi `groupBy=lang` fornisce un fingerprint per lingua.

```ts
let lastFingerprint: string | undefined;

async function catalogueChanged(): Promise<boolean> {
    const [{ fingerprint }] = await client.data.songs.aggregate({ select: [{ fn: "fingerprint" }] });
    const changed = fingerprint !== lastFingerprint;
    lastFingerprint = String(fingerprint);
    return changed;
}
```

Viene calcolato dalle versioni delle righe mantenute da Postgres, non dai valori, quindi
richiede una scansione della tabella anziché l'hashing di ogni riga: su 30.000 righe, impiega 4 ms
dove `md5(string_agg(...))` sulle righe ne richiede 56. Non è disponibile su una vista
semplice, che non memorizza righe; una vista materializzata ne possiede uno.

I gruppi supportano la paginazione come le righe di un elenco. `limit` ne limita il numero, `offset` (o `page`)
li salta e `orderBy` li ordina in base a un campo di `groupBy` o a una chiave di risultato. L'ordinamento
termina sempre sulle chiavi di gruppo, quindi ogni limite di pagina ricade nello stesso
punto. Un aggregato raggruppato senza `limit` viene interrotto al valore predefinito dell'elenco (50
gruppi), allo stesso modo di una query di elenco. Con un `limit` — compreso quello predefinito — la
risposta indica se ce ne sono altri, e la funzione `aggregate()` dell'SDK lo restituisce
come `meta` nel risultato:

```bash
GET /api/data/orders/aggregate?select=count()&groupBy=customer&orderBy=count:desc&limit=20&offset=20
```

```json
{ "data": [ … ], "meta": { "limit": 20, "offset": 20, "hasMore": true } }
```

L'uso di `offset`, `page` o `orderBy` senza un `groupBy`, oppure l'uso di un cursore su qualsiasi aggregato,
restituisce un `400 INVALID_AGGREGATE_WINDOW`: un aggregato non raggruppato ha una sola riga, e un
gruppo non è una riga dopo la quale un cursore possa proseguire.

Un aggregato legge i valori memorizzati e non esegue mai `afterRead`. Di conseguenza, su una
tabella riscritta da un hook `afterRead` — globale, della tabella stessa o un `.transform()` di colonna —
vengono serviti solo `count()` e `fingerprint()` senza `groupBy`, sia via HTTP che in-process;
qualsiasi altra richiesta produce un `400 AGGREGATE_MASKED_BY_AFTER_READ`, poiché una somma, un
massimo o un raggruppamento leggerebbero i valori nascosti dall'hook.

Dall'SDK, `aggregate()` accetta lo stesso `orderBy` di un `find()` — una
tupla `[key, "asc" | "desc"]` o un elenco di tuple — dove la chiave è una colonna
di `groupBy` o una chiave di risultato. Entrambe sono tipizzate: su un modello generato, una chiave che
non sia nessuna delle due non compilerà. In-process (`rebase.data`), i gruppi vengono restituiti
nello stesso ordine di HTTP.

```ts
const topCustomers = await client.data.orders.aggregate({
    select: [{ fn: "count" }, { fn: "sum", field: "total" }],
    groupBy: ["customer"],
    orderBy: ["sum_total", "desc"],
    limit: 10
});
```

Accetta gli stessi filtri dell'endpoint di elenco, quindi un aggregato può essere circoscritto
nello stesso modo di un elenco:

```bash
GET /api/data/orders/aggregate?select=sum(total)&status=eq.paid&createdAt=gte.2026-01-01
```

:::note
**La sicurezza a livello di riga (Row-level security) si applica alle righe da aggregare.** Un aggregato è un
modo efficiente per ottenere informazioni su righe che non si possono leggere, pertanto viene eseguito nel rispetto delle
policy del chiamante: chi non può selezionare nulla, non conteggerà nulla.
:::

Gli aggregati richiedono un driver che li implementi. Su un driver che non lo fa, l'endpoint
risponde con `501` anziché con un risultato vuoto: a una dashboard non dovrebbe essere
notificato "nessuna corrispondenza" quando la verità è "non supportato".

## Filtrare all'interno del JSON

Una colonna `json` o `jsonb` può essere filtrata per percorso, utilizzando la sintassi a freccia
nativa di Postgres:

```typescript
// Ordini i cui metadati indicano che il paese è US
const { data } = await client.data.orders
    .where("metadata->>country", "==", "US")
    .find();

// I percorsi annidati si esplorano con -> e si estraggono come foglia con ->>
await client.data.orders.where("metadata->address->>city", "==", "Berlin").find();
```

Via REST:

```bash
GET /api/data/orders?metadata->>country=eq.US
```

I segmenti di percorso vengono sempre passati come parametri associati (bound parameters), mai concatenati nell'SQL.

### Come vengono confrontati i valori

`->>` restituisce **testo**, quindi i confronti sono confronti tra stringhe — a eccezione del caso in cui a un
operatore di ordinamento (`>`, `>=`, `<`, `<=`) venga passato un valore interpretabile come numero decimale
(`100`, `"100"`, `-2.5`), nel qual caso il confronto avviene numericamente rispetto a ogni riga che
contiene un numero a quel percorso:

```typescript
await client.data.orders.where("metadata->>score", ">", 100).find();       // numerico: 9 < 100
await client.data.orders.where("metadata->>version", ">", "1.2.0").find(); // testo
```

```bash
GET /api/data/orders?metadata->>score=gt.100
```

Una stringa di query non include informazioni sui tipi, quindi `gt.100` e il valore `100` dell'SDK arrivano come
lo stesso valore e restituiscono le stesse righe. Una riga il cui valore a quel percorso non sia
un numero (`"2.0.0"`, `"n/a"`) viene confrontata come testo con tale valore anziché
far fallire la query; nel codice server (`context.data`), dove un numero JavaScript
raggiunge il database come numero, tali righe vengono invece omesse. I booleani
vengono confrontati come `"true"` / `"false"`, che è il modo in cui `->>` li restituisce.

:::note
`array-contains` e gli altri operatori che operano sull'intera colonna non sono disponibili su un
percorso: pongono una condizione sull'intero documento, pertanto vanno usati direttamente sulla colonna.
:::

## Ricerca di testo

```typescript
// Tramite parametri find
const { data } = await client.data.products.find({
    searchString: "wireless headphones"
});

// Stile fluent
const { data } = await client.data.products
    .search("wireless headphones")
    .limit(10)
    .find();
```

Per impostazione predefinita, si tratta di una **corrispondenza di sottostringa senza distinzione tra maiuscole e minuscole** su tutte le
colonne di testo di primo livello della tabella. Non si tratta di una ricerca full-text: non
agisce all'interno di colonne JSON o array, non esegue lo stemming né il calcolo del ranking, e non può
utilizzare un indice.

Una tabella può abilitare la vera ricerca full-text dichiarando un
blocco `search`, che rende inoltre i risultati ordinabili per `_score`. Consulta
[Ricerca](/docs/backend/search).

## Ricerca vettoriale

Per le tabelle con una colonna `col.vector()`, ordina le righe in base alla similarità con un embedding
di query. Le righe vengono restituite dalla più vicina alla più distante, ciascuna recante un campo `_distance`. La
distanza determina l'ordine: un `orderBy` sulla stessa query viene ignorato. Senza un
`limit`, una ricerca vettoriale restituisce 10 righe anziché le 50 predefinite di un elenco.

```typescript
const { data } = await client.data.docs
    .vectorSearch("embedding", queryVector, { threshold: 0.35 })
    .where("status", "==", "published")
    .limit(10)
    .find();
```

La clausola `where` sulla stessa query funge da filtro sulle righe candidate: questa
restituisce le righe più vicine che soddisfano anche il filtro, non le righe più vicine filtrate
a posteriori. Sull'indice HNSW questo comportamento è supportato a partire da pgvector 0.8.0 (vedi
[Filtri su un indice approssimato](/docs/backend/vector-search/#filters-on-an-approximate-index));
su una versione precedente di pgvector, un filtro superato da poche delle righe più vicine restituisce una
pagina ridotta. La generazione di `queryVector` è a tuo carico: Corabase memorizza ed esegue ricerche sugli
embedding, non li calcola.

L'SDK invia una
ricerca vettoriale come `POST /api/data/<table>/query`, inserendo l'embedding nel
corpo della richiesta: nell'URL, 768 dimensioni occupano circa 17 KB, oltrepassando ciò che Node (16 KB) e la maggior parte
dei proxy (nginx: 8 KB) accettano. `count()` con una ricerca vettoriale si comporta allo stesso modo,
inviando una `POST /api/data/<table>/count`. Verso un server con versione inferiore alla 0.24, che
non dispone di tale route, entrambe ricorrono a una richiesta `GET` — e in tal caso un embedding lungo
può comunque essere rifiutato con un codice 431 o 414.

Con un parametro `threshold`,
il risultato non include `meta.total` — conteggiare le righe entro una determinata distanza ne richiederebbe il calcolo
per ogni riga della tabella. Esegui la paginazione con `meta.hasMore`, che rimane accurato.

### Cosa devi fornire

- **pgvector.** Una proprietà `vector` compila in una colonna `VECTOR(n)`, e tale
  tipo proviene dall'estensione `vector`. Corabase la installerà al posto tuo, ma
  solo laddove specifichi che può farlo:

  ```ts
  // backend/resources.ts
  export const main = database({ extensions: ["vector"] });
  ```

  Quella riga rappresenta un'autorizzazione piuttosto che una richiesta: Corabase esegue
  `CREATE EXTENSION IF NOT EXISTS vector` solo quando un elemento del tuo schema
  ne ha bisogno. È un meccanismo di consenso esplicito poiché l'installazione di un'estensione dipende da fattori
  che Corabase non può verificare dall'interno della connessione: l'immagine deve includere la
  libreria (quella di scaffolding `pgvector/pgvector:pg18` la include, un `postgres:18` standard
  no), il ruolo deve disporre dei permessi per installarla e un provider gestito
  deve averla inclusa nella propria allow-list.

  Se non specifichi nulla, Corabase non installerà nulla — puoi procedere a installarla manualmente una volta sola.
  In entrambi i casi la colonna viene creata, e Postgres la rifiuta con
  `type "vector" does not exist` su un database sprovvisto di entrambi i requisiti, indicando
  entrambe le soluzioni possibili.

La colonna, il suo indice ANN e il comando `CREATE EXTENSION` vengono generati in
`.rebase/sql/vector.sql`, accanto a `schema.sql` e `policies.sql`, e `corabase db
push` li applica automaticamente. Risiedono in un file a parte perché Atlas — il
motore alla base di `db push` — calcola le differenze materializzando `schema.sql` in un
database temporaneo (scratch database) che viene azzerato all'inizio di ogni esecuzione; di conseguenza, un `VECTOR(n)` ivi contenuto
verrebbe risolto a fronte di un database che non può mai avere pgvector.

`corabase db generate` aggiunge quel file alla migrazione generata, in modo che una
migrazione rieseguita su un database pulito crei anche la colonna. Una modifica alla sola
proprietà vector non produce alcuna migrazione, poiché lo schema confrontato da Atlas
rimane invariato — `db generate` lo segnala quando accade.

### L'indice

Ogni colonna vettoriale riceve un indice HNSW per la distanza del coseno (cosine distance), creato insieme alla
tabella e segnalato all'avvio. La distanza del coseno viene adottata in quanto metrica predefinita con cui
misura `vectorSearch`, a meno che non si passi esplicitamente il parametro `distance` — un indice supporta esattamente un operatore, quindi una
query `l2` eseguita a fronte di un indice per la distanza del coseno torna silenziosamente a eseguire una scansione completa.

È possibile ottimizzarlo, o disabilitarlo, sulla proprietà:

```ts
embedding: {
    type: "vector",
    dimensions: 1536,
    // Valori predefiniti: un indice HNSW, cosine. Ognuno di questi può essere omesso.
    index: {
        method: "hnsw",              // o "ivfflat"
        distance: ["cosine", "l2"],  // un indice per ciascuna metrica
        m: 24,                       // hnsw
        efConstruction: 128          // hnsw
    }
}
```

L'impostazione `index: false` mantiene intenzionalmente la scansione esatta. Al di sopra di 2000 dimensioni pgvector
non è in grado di compilare nessuno dei due tipi di indice, pertanto la colonna viene creata e lasciata priva di indice,
come segnalato all'avvio: `vectorSearch` risponde comunque, operando tramite scansione esatta.

`vectorSearch` è una query, non una sottoscrizione: l'invocazione di `.listen()` su di essa viene rifiutata
anziché gestita come un normale elenco, poiché nessuna operazione ricalcola le distanze in fase di scrittura.

## Passaggi successivi

- [Interrogazione dei dati](/docs/sdk/querying/) — il query builder su cui si basano queste operazioni
- [Ricerca](/docs/backend/search/) — come configurare la ricerca full-text e vettoriale sul backend
- [API REST](/docs/backend/api/) — le medesime query eseguite via HTTP
