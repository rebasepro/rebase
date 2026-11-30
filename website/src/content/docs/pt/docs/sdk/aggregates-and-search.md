---
sourceHash: 17c570bd03cfcf85
title: Agregações e busca
sidebar_label: Agregações e busca
description: "Conte, some e agrupe com o SDK, filtre dentro de colunas JSON e execute busca textual e vetorial a partir do cliente."
---

## Agregações

`count`, `sum`, `avg`, `min`, `max` e as funções abaixo sobre as linhas que um
filtro seleciona, sem buscá-las:

```bash
GET /api/data/orders/aggregate?select=count(),sum(total)
```

```json
{ "data": [{ "count": 128, "sum_total": 40522 }] }
```

Agrupe para obter uma linha por valor:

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

Os resultados são indexados por função e campo — `count()` torna-se `count`,
`sum(total)` torna-se `sum_total`.

### Mais funções

| `select` | SDK | Chave do resultado | O que é |
|---|---|---|---|
| `countDistinct(sid)` | `{ fn: "countDistinct", field: "sid" }` | `count_distinct_sid` | Valores distintos e não nulos |
| `mode(lang)` | `{ fn: "mode", field: "lang" }` | `mode_lang` | O valor mais frequente |
| `percentile(price,0.95)` | `{ fn: "percentile", field: "price", p: 0.95 }` | `p95_price` | Percentil contínuo, `p` de 0 a 1 (`0.5` é a mediana) |
| `distinct(lang)` | `{ fn: "distinct", field: "lang" }` | `distinct_lang` | Os valores distintos e não nulos, ordenados, como um array |
| `fingerprint()` | `{ fn: "fingerprint" }` | `fingerprint` | Uma string que muda sempre que uma linha coberta for alterada |

### Agregações filtradas e nomes

Uma agregação pode contar apenas algumas das linhas: forneça a ela um `where`
próprio (o `FILTER (WHERE …)` do SQL). Várias delas compõem uma única consulta
sobre as linhas que o `where` externo selecionou, portanto, um dashboard com
oito contagens é uma única varredura. Nomeie cada uma com `as`, o que é
necessário para duas agregações da mesma função:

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

Um nome usado duas vezes, ou a chave de uma coluna do `groupBy`, é recusado
(`INVALID_AGGREGATE_SELECT`) em vez de sobrescrever um valor. Via HTTP, um nome
é escrito no formato do PostgREST, `select=live:count()`; uma agregação com um
`where` próprio é enviada como um array JSON — `select=[{"fn":"count","as":"live","where":{"tags":["!=",[]]}}]`.

O `field` de uma agregação pode ser um caminho JSON, `props->>players`: `sum`,
`avg` e `percentile` leem o valor correspondente como um número e ignoram o que
não for, enquanto as outras funções o leem como texto. Um caminho JSON também
pode ser uma entrada de `groupBy`, indexada pelo caminho exatamente como foi
escrito:

```ts
await client.data.events.aggregate({
    select: [{ fn: "count" }, { fn: "avg", field: "props->>players", as: "players" }],
    groupBy: ["props->>music"]
});
// [{ "props->>music": "80s", count: 412, players: 3.4 }, …]
```

### Agrupando por uma expressão

Uma entrada de `groupBy` pode transformar sua coluna. Via HTTP, ela é escrita
como uma função; no SDK, como `{ field, transform }`, e é retornada sob
`<transform>_<field>` — que também é o nome que o `orderBy` utiliza:

| Transformação | Agrupa por |
|---|---|
| `lower(name)`, `upper(name)` | A coluna como texto em minúsculas ou maiúsculas |
| `year(createdAt)`, `month(createdAt)`, `day(createdAt)` | A data, em UTC, como `2026`, `2026-11`, `2026-11-08` — ou em um fuso horário: `day(createdAt,Europe/Madrid)`, `{ field, transform: "day", timeZone: "Europe/Madrid" }` |
| `unnest(tags)` | Cada elemento de uma coluna de array: um grupo por elemento |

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

### Algo mudou? `fingerprint()`

O `fingerprint()` responde à pergunta "esta tabela mudou desde a última vez que
consultei?" sem ler as linhas: guarde a string, consulte novamente mais tarde e
recalcule o que você derivou das linhas apenas quando ela for diferente. Qualquer
inserção, atualização ou exclusão de uma linha coberta por ele o altera; uma
escrita que não altera nada (definir uma coluna com seu próprio valor) também
pode alterá-lo, e excluir uma linha recém-adicionada o restaura ao estado anterior.
Ele cobre o que o chamador pode ver e o que os filtros selecionam, e pode ser
agrupado, de modo que `groupBy=lang` fornece um fingerprint por idioma.

```ts
let lastFingerprint: string | undefined;

async function catalogueChanged(): Promise<boolean> {
    const [{ fingerprint }] = await client.data.songs.aggregate({ select: [{ fn: "fingerprint" }] });
    const changed = fingerprint !== lastFingerprint;
    lastFingerprint = String(fingerprint);
    return changed;
}
```

Ele é calculado a partir das versões de linha que o Postgres mantém, e não a
partir dos valores, portanto custa uma varredura da tabela e não o hash de cada
linha: em 30.000 linhas, leva 4 ms onde `md5(string_agg(...))` sobre as linhas
levaria 56 ms. Não está disponível em uma view comum, que não armazena linhas;
uma view materializada possui um.

Os grupos são paginados como as linhas de uma listagem. `limit` os delimita,
`offset` (ou `page`) os pula, e `orderBy` os ordena por um campo de `groupBy` ou
por uma chave de resultado. A ordenação sempre termina nas chaves de grupo,
garantindo que o limite de cada página recaia sempre no mesmo lugar. Uma
agregação agrupada sem `limit` é truncada no padrão de listagem (50 grupos), da
mesma forma que uma listagem comum. Com um `limit` — incluindo o padrão —, a
resposta informa se há mais itens, e o `aggregate()` do SDK a retorna como `meta`
no resultado:

```bash
GET /api/data/orders/aggregate?select=count()&groupBy=customer&orderBy=count:desc&limit=20&offset=20
```

```json
{ "data": [ … ], "meta": { "limit": 20, "offset": 20, "hasMore": true } }
```

`offset`, `page` ou `orderBy` sem um `groupBy`, ou um cursor em qualquer
agregação, resulta em um `400 INVALID_AGGREGATE_WINDOW`: uma agregação não
agrupada possui apenas uma linha, e um grupo não é uma linha após a qual um
cursor possa continuar.

Uma agregação lê os valores armazenados e nunca executa `afterRead`. Portanto, em
uma tabela onde um hook `afterRead` faz reescrita — seja global, da própria tabela
ou no `.transform()` de uma coluna —, apenas `count()` e `fingerprint()` sem
`groupBy` são atendidos, tanto via HTTP quanto no processo; qualquer outra
operação resulta em `400 AGGREGATE_MASKED_BY_AFTER_READ`, pois uma soma, um
máximo ou um agrupamento leria os valores que o hook oculta.

No SDK, `aggregate()` aceita o mesmo `orderBy` que um `find()` — uma tupla
`[key, "asc" | "desc"]` ou uma lista delas —, onde a chave é uma coluna do
`groupBy` ou uma chave de resultado. Ambos são tipados: em um modelo gerado, uma
chave que não seja nenhuma das duas opções não compila. No processo
(`rebase.data`), os grupos retornam na mesma ordem que via HTTP.

```ts
const topCustomers = await client.data.orders.aggregate({
    select: [{ fn: "count" }, { fn: "sum", field: "total" }],
    groupBy: ["customer"],
    orderBy: ["sum_total", "desc"],
    limit: 10
});
```

Ele aceita os mesmos filtros que o endpoint de listagem, portanto, uma agregação
pode ser restringida da mesma forma que uma listagem:

```bash
GET /api/data/orders/aggregate?select=sum(total)&status=eq.paid&createdAt=gte.2026-01-01
```

:::note
**A segurança em nível de linha (Row-level security) se aplica às linhas que estão sendo agregadas.** Uma agregação é uma maneira eficiente de obter informações sobre linhas que você não pode ler, portanto, ela é executada sob as próprias políticas do chamador: quem não pode selecionar nada, não conta nada.
:::

As agregações precisam de um driver que as implemente. Em um driver que não
oferece suporte, o endpoint responde com `501` em vez de um resultado vazio — um
dashboard não deve ser informado com "nenhum resultado encontrado" quando a
verdade é "não suportado".

## Filtrando dentro de JSON

Uma coluna `json` ou `jsonb` pode ser filtrada por caminho, usando a própria
sintaxe de seta do Postgres:

```typescript
// Orders whose metadata says the country is US
const { data } = await client.data.orders
    .where("metadata->>country", "==", "US")
    .find();

// Nested paths walk with -> and take the leaf with ->>
await client.data.orders.where("metadata->address->>city", "==", "Berlin").find();
```

Via REST:

```bash
GET /api/data/orders?metadata->>country=eq.US
```

Os segmentos do caminho são sempre enviados como parâmetros vinculados (bound
parameters), nunca interpolados diretamente no SQL.

### Como os valores são comparados

`->>` produz **texto**, portanto as comparações são de texto — exceto quando um
operador de ordenação (`>`, `>=`, `<`, `<=`) recebe um valor legível como número
decimal (`100`, `"100"`, `-2.5`), comparando-o numericamente contra cada linha
que possua um número naquele caminho:

```typescript
await client.data.orders.where("metadata->>score", ">", 100).find();       // numeric: 9 < 100
await client.data.orders.where("metadata->>version", ">", "1.2.0").find(); // text
```

```bash
GET /api/data/orders?metadata->>score=gt.100
```

Uma query string não transporta tipos, portanto `gt.100` e o `100` do SDK
chegam como o mesmo valor e retornam as mesmas linhas. Uma linha cujo valor
naquele caminho não seja um número (`"2.0.0"`, `"n/a"`) é comparada como texto em
relação àquele valor, em vez de falhar a consulta; no código do servidor
(`context.data`), onde um número JavaScript chega ao banco de dados como um
número, essas linhas são simplesmente excluídas. Booleanos são comparados como
`"true"` / `"false"`, que é a forma como `->>` os renderiza.

:::note
`array-contains` e os outros operadores de coluna inteira não estão disponíveis em
um caminho — eles fazem uma verificação sobre o documento inteiro, portanto,
utilize-os na própria coluna.
:::

## Busca textual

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

Por padrão, trata-se de uma **correspondência de substring que não diferencia
maiúsculas de minúsculas** (case-insensitive) nas colunas de texto de nível
superior da tabela. Não é uma busca textual completa (full-text search): ela não
acessa o interior de colunas JSON ou de array, não faz lematização/stemming nem
ranqueamento, e não pode usar um índice.

Uma tabela pode optar por busca full-text real declarando um bloco `search`, o
que também torna os resultados classificáveis por `_score`. Consulte
[Busca](/docs/backend/search).

## Busca vetorial

Para tabelas com uma coluna `col.vector()`, ordene as linhas por similaridade com
um embedding de consulta. As linhas retornam da mais próxima para a mais distante,
cada uma contendo um `_distance`. A distância define a ordem: um `orderBy` na
mesma consulta é ignorado. Sem um `limit`, uma busca vetorial retorna 10 linhas,
em vez das 50 de uma listagem.

```typescript
const { data } = await client.data.docs
    .vectorSearch("embedding", queryVector, { threshold: 0.35 })
    .where("status", "==", "published")
    .limit(10)
    .find();
```

O `where` na mesma consulta atua como um filtro sobre quais linhas são candidatas
— isso retorna as linhas mais próximas que também atendem ao filtro, e não as
linhas mais próximas filtradas posteriormente. No índice HNSW, isso é válido a
partir do pgvector 0.8.0 (consulte
[Filtros em um índice aproximado](/docs/backend/vector-search/#filters-on-an-approximate-index));
em uma versão mais antiga do pgvector, um filtro que poucas das linhas mais
próximas passem retorna uma página curta. Gerar o `queryVector` é sua
responsabilidade: o Corabase armazena e pesquisa embeddings, mas não os calcula.

O SDK envia uma busca vetorial como `POST /api/data/<table>/query`, com o
embedding no corpo: na URL, 768 dimensões ocupam cerca de 17 KB, ultrapassando o
que o Node (16 KB) e a maioria dos proxies (nginx: 8 KB) aceitam. O `count()` com
uma busca vetorial segue o mesmo caminho, como `POST /api/data/<table>/count`. Em
servidores anteriores à versão 0.24, que não possuem essa rota, ambos fazem
fallback para `GET` — e um embedding longo nesse caso ainda pode ser recusado com
erro 431 ou 414.

Com um `threshold`, o resultado não possui `meta.total` — contar as linhas dentro
de uma distância exige calculá-la para cada linha da tabela. Realize a paginação
com `meta.hasMore`, que permanece exato.

### O que você precisa fornecer

- **pgvector.** Uma propriedade `vector` compila para uma coluna `VECTOR(n)`, e
  esse tipo vem da extensão `vector`. O Corabase irá instalá-la para você, mas
  apenas onde você permitir expressamente:

  ```ts
  // backend/resources.ts
  export const main = database({ extensions: ["vector"] });
  ```

  Essa linha é uma permissão e não uma solicitação — o Corabase executa
  `CREATE EXTENSION IF NOT EXISTS vector` somente quando algo no seu schema precisa
  disso. É opt-in porque a instalação de uma extensão depende de fatores que o
  Corabase não pode verificar a partir de dentro da conexão: a imagem precisa incluir
  a biblioteca (o scaffold `pgvector/pgvector:pg18` inclui, um `postgres:18`
  padrão não), a role deve ter permissão para instalá-la e um provedor
  gerenciado precisa tê-la em sua lista de permissões (allow-list).

  Se nada for configurado, o Corabase não instala nada — instale-a manualmente uma
  vez, se preferir. De qualquer forma, a coluna é criada, e o Postgres a recusará
  com `type "vector" does not exist` em um banco de dados que não possua a
  extensão, indicando ambas as saídas.

A coluna, seu índice ANN e esse `CREATE EXTENSION` são gerados em
`.rebase/sql/vector.sql`, ao lado de `schema.sql` e `policies.sql`, e o comando
`corabase db push` os aplica para você. Eles têm um arquivo próprio porque o
Atlas — o mecanismo por trás do `db push` — calcula suas diferenças materializando
o `schema.sql` em um banco de dados temporário descartado no início de cada
execução, de modo que um `VECTOR(n)` contido nele seria resolvido contra um banco
de dados que nunca possui o pgvector.

O `corabase db generate` anexa esse arquivo à migration que ele escreve, para que
uma migration executada em um banco de dados novo também crie a coluna. Uma
alteração apenas na propriedade vector não gera nenhuma migration, pois o schema
comparado pelo Atlas permanece inalterado — o `db generate` avisa quando isso
acontece.

### O índice

Toda coluna vetorial recebe um índice HNSW para distância de cosseno, criado junto
com a tabela e informado na inicialização. Cosseno porque é essa a métrica que o
`vectorSearch` usa, a menos que você informe `distance` — um índice atende a
exatamente um operador, de modo que uma consulta `l2` contra um índice de cosseno
silenciosamente volta a realizar uma varredura completa.

Ajuste-o ou desative-o na propriedade:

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

`index: false` mantém intencionalmente a varredura exata. Acima de 2000
dimensões, o pgvector não consegue criar nenhum dos tipos de índice; portanto, a
coluna é criada sem indexação, e o log de boot alerta sobre isso — o
`vectorSearch` continua respondendo, por meio de uma varredura exata.

`vectorSearch` é uma consulta, não uma assinatura (subscription): usar `.listen()`
nele é recusado em vez de ser atendido como uma listagem comum, pois nada
recalcula as distâncias durante uma escrita.

## Próximos passos

- [Consultando dados](/docs/sdk/querying/) — o query builder sobre o qual tudo isso é executado
- [Busca](/docs/backend/search/) — como a busca textual e vetorial são configuradas no backend
- [API REST](/docs/backend/api/) — as mesmas consultas via HTTP
