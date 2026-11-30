---
sourceHash: 17c570bd03cfcf85
title: Agregaciones y búsqueda
sidebar_label: Agregaciones y búsqueda
description: "Cuenta, suma y agrupa con el SDK, filtra dentro de columnas JSON y ejecuta búsquedas vectoriales y de texto completo desde el cliente."
---

## Agregaciones

`count`, `sum`, `avg`, `min`, `max` y las siguientes funciones sobre las filas
que selecciona un filtro, sin necesidad de recuperarlas:

```bash
GET /api/data/orders/aggregate?select=count(),sum(total)
```

```json
{ "data": [{ "count": 128, "sum_total": 40522 }] }
```

Agrupa para obtener una fila por valor:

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

Los resultados se indexan por función y campo: `count()` se convierte en `count`,
`sum(total)` se convierte en `sum_total`.

### Más funciones

| `select` | SDK | Clave de resultado | Qué es |
|---|---|---|---|
| `countDistinct(sid)` | `{ fn: "countDistinct", field: "sid" }` | `count_distinct_sid` | Valores distintos no nulos |
| `mode(lang)` | `{ fn: "mode", field: "lang" }` | `mode_lang` | El valor más frecuente |
| `percentile(price,0.95)` | `{ fn: "percentile", field: "price", p: 0.95 }` | `p95_price` | Percentil continuo, `p` de 0 a 1 (`0.5` es la mediana) |
| `distinct(lang)` | `{ fn: "distinct", field: "lang" }` | `distinct_lang` | Los valores distintos no nulos, ordenados, como un array |
| `fingerprint()` | `{ fn: "fingerprint" }` | `fingerprint` | Una cadena que cambia cada vez que lo hace una fila cubierta |

### Agregaciones filtradas y nombres

Una agregación puede contar solo algunas de las filas: asígnale su propio `where`
(el `FILTER (WHERE …)` de SQL). Varias de ellas constituyen una sola consulta
sobre las filas que seleccionó el `where` externo, por lo que un panel de ocho
conteos se resuelve en una sola pasada. Asigna un nombre a cada una con `as`, lo
cual es necesario cuando hay dos agregaciones de la misma función:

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

Si se utiliza un nombre dos veces, o la clave de una columna `groupBy`, la petición
se rechaza (`INVALID_AGGREGATE_SELECT`) en lugar de sobrescribir un valor. A través
de HTTP, un nombre se escribe al estilo de PostgREST, `select=live:count()`; una
agregación con su propio `where` se envía como un array JSON: `select=[{"fn":"count","as":"live","where":{"tags":["!=",[]]}}]`.

El campo (`field`) de una agregación puede ser una ruta JSON, `props->>players`:
`sum`, `avg` y `percentile` leen el valor en dicha ruta como un número y omiten
los que no lo son; las demás funciones lo leen como texto. Una ruta JSON también
puede ser una entrada de `groupBy`, identificada por la ruta tal como se escribió:

```ts
await client.data.events.aggregate({
    select: [{ fn: "count" }, { fn: "avg", field: "props->>players", as: "players" }],
    groupBy: ["props->>music"]
});
// [{ "props->>music": "80s", count: 412, players: 3.4 }, …]
```

### Agrupación por una expresión

Una entrada de `groupBy` puede transformar su columna. A través de HTTP se escribe
como una función, en el SDK como `{ field, transform }`, y se devuelve bajo
`<transform>_<field>`, que también es el nombre que utiliza `orderBy`:

| Transformación | Agrupa por |
|---|---|
| `lower(name)`, `upper(name)` | La columna como texto en minúsculas o mayúsculas |
| `year(createdAt)`, `month(createdAt)`, `day(createdAt)` | La fecha, en UTC, como `2026`, `2026-11`, `2026-11-08` — o en una zona horaria: `day(createdAt,Europe/Madrid)`, `{ field, transform: "day", timeZone: "Europe/Madrid" }` |
| `unnest(tags)` | Cada elemento de una columna de array: un grupo por elemento |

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

### ¿Ha cambiado algo? `fingerprint()`

`fingerprint()` responde a la pregunta "¿ha cambiado esta tabla desde la última
vez que la consulté?" sin leer las filas: conserva la cadena, vuelve a consultar
más tarde y recalcula lo que hayas derivado de las filas solo cuando difiera.
Cualquier inserción, actualización o eliminación de una fila que cubra lo
cambiará; una escritura que no cambie nada (establecer una columna con su mismo
valor) también podría cambiarlo, y eliminar una fila recién agregada lo restaura a
su estado previo. Cubre lo que el emisor de la consulta puede ver y lo que
seleccionan los filtros, y se puede agrupar, de modo que `groupBy=lang`
proporciona una huella digital (fingerprint) por idioma.

```ts
let lastFingerprint: string | undefined;

async function catalogueChanged(): Promise<boolean> {
    const [{ fingerprint }] = await client.data.songs.aggregate({ select: [{ fn: "fingerprint" }] });
    const changed = fingerprint !== lastFingerprint;
    lastFingerprint = String(fingerprint);
    return changed;
}
```

Se calcula a partir de las versiones de fila que mantiene Postgres, no de los
valores, por lo que solo cuesta un escaneo de la tabla y no un hash de cada fila:
en 30 000 filas, tarda 4 ms donde `md5(string_agg(...))` sobre las filas tarda 56 ms.
No está disponible en una vista estándar, ya que no almacena filas; una vista
materializada sí dispone de ella.

Los grupos se paginan como las filas de un listado. `limit` los delimita, `offset`
(o `page`) los omite y `orderBy` los ordena por un campo de `groupBy` o una clave
de resultado. El orden siempre finaliza en las claves de grupo, por lo que los
límites de cada página caen en el mismo lugar. Una agregación agrupada sin `limit`
se corta según el valor predeterminado de listado (50 grupos), igual que en un
listado normal. Con un `limit` —incluido el predeterminado—, la respuesta indica
si hay más, y el método `aggregate()` del SDK lo devuelve como `meta` en el
resultado:

```bash
GET /api/data/orders/aggregate?select=count()&groupBy=customer&orderBy=count:desc&limit=20&offset=20
```

```json
{ "data": [ … ], "meta": { "limit": 20, "offset": 20, "hasMore": true } }
```

`offset`, `page` u `orderBy` sin un `groupBy`, o un cursor en cualquier
agregación, devuelve un `400 INVALID_AGGREGATE_WINDOW`: una agregación no
agrupada tiene una sola fila, y un grupo no es una fila a partir de la cual un
cursor pueda continuar.

Una agregación lee los valores almacenados y nunca ejecuta `afterRead`. Por lo
tanto, en una tabla que un hook `afterRead` reescribe —ya sea global, propio de
la tabla o el `.transform()` de una columna—, solo se sirven `count()` y
`fingerprint()` sin `groupBy`, tanto a través de HTTP como en el proceso;
cualquier otra cosa devuelve un `400 AGGREGATE_MASKED_BY_AFTER_READ`, porque una
suma, un máximo o una agrupación leerían los valores que el hook oculta.

Desde el SDK, `aggregate()` acepta el mismo `orderBy` que `find()` —una tupla
`[key, "asc" | "desc"]` o una lista de ellas— donde la clave es una columna de
`groupBy` o una clave de resultado. Ambas están tipadas: en un modelo generado,
una clave que no sea ninguna de las dos no compilará. En el proceso
(`rebase.data`), los grupos se devuelven en el mismo orden que a través de HTTP.

```ts
const topCustomers = await client.data.orders.aggregate({
    select: [{ fn: "count" }, { fn: "sum", field: "total" }],
    groupBy: ["customer"],
    orderBy: ["sum_total", "desc"],
    limit: 10
});
```

Acepta los mismos filtros que el endpoint de listado, por lo que una agregación
se puede restringir de la misma manera que un listado:

```bash
GET /api/data/orders/aggregate?select=sum(total)&status=eq.paid&createdAt=gte.2026-01-01
```

:::note
**La seguridad a nivel de fila (Row-level security) se aplica a las filas que se agregan.** Una agregación es una
forma eficiente de obtener información sobre filas que no puedes leer, por lo que se ejecuta bajo las políticas del
propio emisor de la consulta: alguien que no puede seleccionar nada, no cuenta nada.
:::

Las agregaciones necesitan un driver que las implemente. En uno que no lo haga,
el endpoint responde con un `501` en lugar de un resultado vacío; a un panel de
control no se le debe indicar "sin coincidencias" cuando la realidad es "no
soportado".

## Filtrar dentro de JSON

Una columna `json` o `jsonb` se puede filtrar por ruta, utilizando la propia
sintaxis de flecha de Postgres:

```typescript
// Orders whose metadata says the country is US
const { data } = await client.data.orders
    .where("metadata->>country", "==", "US")
    .find();

// Nested paths walk with -> and take the leaf with ->>
await client.data.orders.where("metadata->address->>city", "==", "Berlin").find();
```

A través de REST:

```bash
GET /api/data/orders?metadata->>country=eq.US
```

Los segmentos de ruta siempre se envían como parámetros vinculados (bound parameters),
nunca interpolados directamente en el SQL.

### Cómo se comparan los valores

`->>` produce **texto**, por lo que las comparaciones son comparaciones de texto,
excepto cuando a un operador de ordenación (`>`, `>=`, `<`, `<=`) se le
proporciona un valor que se interpreta como un número decimal (`100`, `"100"`,
`-2.5`), en cuyo caso compara numéricamente contra cada fila que contenga un
número en esa ruta:

```typescript
await client.data.orders.where("metadata->>score", ">", 100).find();       // numeric: 9 < 100
await client.data.orders.where("metadata->>version", ">", "1.2.0").find(); // text
```

```bash
GET /api/data/orders?metadata->>score=gt.100
```

Una cadena de consulta no incluye tipos, por lo que `gt.100` y el `100` del SDK
llegan como el mismo valor y devuelven las mismas filas. Una fila cuyo valor en
esa ruta no sea un número (`"2.0.0"`, `"n/a"`) se compara como texto contra
dicho valor en lugar de fallar la consulta; en el código de servidor
(`context.data`), donde un número de JavaScript llega a la base de datos como un
número, tales filas se omiten. Los booleanos se comparan como `"true"` / `"false"`,
que es como `->>` los representa.

:::note
`array-contains` y los demás operadores de columna completa no están disponibles
en una ruta: hacen consultas sobre el documento completo, por lo que deben
utilizarse sobre la columna en sí.
:::

## Búsqueda de texto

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

Por defecto, esto realiza una **coincidencia de subcadena insensible a mayúsculas y minúsculas (case-insensitive)**
en las columnas de texto de nivel superior de la tabla. No es una búsqueda de
texto completo: no accede al interior de columnas JSON o de array, no realiza
derivación léxica (stemming) ni clasificación (ranking), y no puede utilizar un
índice.

Una tabla puede habilitar la búsqueda de texto completo real declarando un
bloque `search`, lo que también permite clasificar los resultados por `_score`.
Consulta [Búsqueda](/docs/backend/search).

## Búsqueda vectorial

Para tablas con una columna `col.vector()`, ordena las filas por similitud con
respecto a un embedding de consulta. Las filas se devuelven de más cercana a más
lejana, cada una incluyendo una `_distance`. La distancia determina el orden: un
`orderBy` en la misma consulta se ignora. Sin un `limit`, una búsqueda vectorial
devuelve 10 filas, en lugar de las 50 de un listado.

```typescript
const { data } = await client.data.docs
    .vectorSearch("embedding", queryVector, { threshold: 0.35 })
    .where("status", "==", "published")
    .limit(10)
    .find();
```

Un `where` en la misma consulta actúa como un filtro sobre qué filas son candidatas:
esto devuelve las filas más cercanas que además coinciden, no las filas más
cercanas filtradas a posteriori. En el índice HNSW esto aplica a partir de
pgvector 0.8.0 (consulta
[Filtros en un índice aproximado](/docs/backend/vector-search/#filters-on-an-approximate-index));
en una versión anterior de pgvector, un filtro que pocas de las filas más
cercanas superen devolverá una página corta. Generar `queryVector` es
responsabilidad tuya: Corabase almacena y busca embeddings, no los calcula.

El SDK envía una búsqueda vectorial como `POST /api/data/<table>/query`, con el
embedding en el cuerpo: en la URL, 768 dimensiones ocupan unos 17 KB, por encima
de lo que admiten Node (16 KB) y la mayoría de los proxies (nginx: 8 KB).
`count()` con una búsqueda vectorial se comporta de la misma manera, como
`POST /api/data/<table>/count`. Frente a un servidor anterior a 0.24, que carece
de dicha ruta, ambos recurren a `GET`, donde un embedding largo aún puede ser
rechazado con un error 431 o 414.

Con un `threshold`, el resultado no incluye `meta.total`: contar las filas dentro
de una distancia lo calcularía para cada fila de la tabla. Pagina con `meta.hasMore`,
que sigue siendo exacto.

### Lo que debes proporcionar

- **pgvector.** Una propiedad `vector` compila a una columna `VECTOR(n)`, y ese
  tipo proviene de la extensión `vector`. Corabase la instalará por ti, pero solo
  donde indiques que está permitido:

  ```ts
  // backend/resources.ts
  export const main = database({ extensions: ["vector"] });
  ```

  Esa línea representa un permiso más que una solicitud: Corabase ejecuta
  `CREATE EXTENSION IF NOT EXISTS vector` solo cuando algo en tu esquema lo
  necesita. Es opcional porque instalar una extensión depende de factores que
  Corabase no puede comprobar desde el interior de la conexión: la imagen debe
  incluir la biblioteca (la plantilla `pgvector/pgvector:pg18` lo hace, un
  `postgres:18` genérico no), el rol debe tener permisos para instalarla y un
  proveedor gestionado debe tenerla en una lista de permitidos.

  Si no especificas nada, Corabase no instalará nada; instálala manualmente una
  vez en su lugar. De cualquier modo la columna se creará, y Postgres la
  rechazará con `type "vector" does not exist` en una base de datos que no cuente
  con ninguna de las opciones, sugiriendo ambas vías de solución.

La columna, su índice ANN y ese `CREATE EXTENSION` se generan en
`.rebase/sql/vector.sql`, junto a `schema.sql` y `policies.sql`, y `corabase db push`
los aplica por ti. Disponen de un archivo propio porque Atlas —el motor detrás
de `db push`— calcula sus diferencias materializando `schema.sql` en una base de
datos temporal que borra al inicio de cada ejecución, por lo que un `VECTOR(n)`
allí se resolvería frente a una base de datos que nunca podría tener pgvector.

`corabase db generate` añade ese archivo a la migración que genera, de modo que una
migración reproducida en una base de datos limpia también construya la columna.
Un cambio únicamente en la propiedad vectorial no produce ninguna migración,
porque el esquema sobre el que Atlas calcula diferencias no ha cambiado; `db generate`
lo notificará cuando ocurra.

### El índice

Cada columna vectorial obtiene un índice HNSW para distancia coseno, creado con la
tabla y reportado al iniciar. Se utiliza coseno porque es con lo que mide
`vectorSearch` a menos que pases `distance`; un índice sirve exactamente a un
operador, por lo que una consulta `l2` contra un índice de coseno volverá
silenciosamente a realizar un escaneo completo.

Ajústalo o desactívalo en la propiedad:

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

`index: false` mantiene deliberadamente el escaneo exacto. Por encima de 2000
dimensiones, pgvector no puede construir ninguno de los dos tipos de índice, por
lo que la columna se crea y se deja sin indexar, y el inicio del sistema lo
notificará; aun así, `vectorSearch` continuará respondiendo como un escaneo
exacto.

`vectorSearch` es una consulta, no una suscripción: `.listen()` en ella se
rechaza en lugar de servirse como un listado normal, debido a que nada recalcula
las distancias durante una escritura.

## Siguientes pasos

- [Consultar datos](/docs/sdk/querying/) — el constructor de consultas sobre el que se ejecutan
- [Búsqueda](/docs/backend/search/) — cómo se configuran la búsqueda vectorial y de texto completo en el backend
- [API REST](/docs/backend/api/) — las mismas consultas a través de HTTP
