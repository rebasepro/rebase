---
sourceHash: 5badaf228bcb9e66
title: Dados tipados no lado do servidor
sidebar_label: Dados tipados no lado do servidor
description: "Registre o tipo Database gerado uma vez, e context.data, corabase.dataAsAdmin e o corabase que uma função ou cron recebe serão tipados a partir dele: linhas, filtros, ordenações, includes e entradas de escrita."
---

<span class="since-badge" data-since="0.42">A partir do 0.42</span>

O cliente do navegador é tipado passando o seu `Database` gerado para
`createCorabaseClient<Database>()` (consulte [Typed SDK Generation](/docs/sdk#typed-sdk-generation)).
As superfícies de dados no lado do servidor não possuem tal chamada para recebê-lo:

- `context.data` em um [hook de tabela](/docs/collections/callbacks),
- `corabase.dataAsAdmin` no singleton `corabase`,
- o `corabase` recebido por uma [função customizada](/docs/backend/custom-functions) ou uma
  [tarefa cron](/docs/backend/cron-jobs).

Portanto, você informa ao TypeScript uma vez, para todo o projeto, qual `Database` elas atendem.
Até que você faça isso, elas permanecem não tipadas: qualquer tabela com qualquer nome, linhas como
`Record<string, unknown>`. Nada muda para um projeto que não registra nada.

Existem duas maneiras de registrar: o `Database` gerado, que é exato, ou
o seu próprio módulo `backend/schema`, que não precisa da execução de codegen.

## Registrar o `Database` gerado

```bash
cora generate-sdk --register
```

Além do SDK em `generated/sdk/`, isso grava dois arquivos em
`backend/generated/`: uma cópia de `database.types.ts` e um `register.ts` que
declara o registro:

```ts
import type { Database } from "./database.types";

declare module "@corabase/types" {
    interface Register {
        database: Database;
    }
}
```

Eles ficam em `backend/` porque esse é o programa no qual os hooks, funções e
crons que eles tipam são compilados, e os tipos são copiados ao lado do
registro em vez de serem importados de `generated/sdk/`, que fica fora do
`rootDir` do backend. É apenas uma declaração: o runtime faz exatamente o que
fazia antes. O `--register` recusa-se a sobrescrever um `register.ts` que ele não
tenha criado.

A flag é memorizada em `corabase.json`, como `"registerDatabase": true` no
app de backend, de modo que cada `cora generate-sdk` posterior, e `cora dev` a cada
alteração em `backend/schema/`, mantém ambos os arquivos atualizados. O `.gitignore`
do scaffold ignora os diretórios `generated/`, portanto, um clone novo não tem nenhum dos
arquivos até que algo os gere novamente. O `cora build` (e o
`cora cloud deploy`, que compila o mesmo bundle) grava esses arquivos a partir das
tabelas antes de compilar, portanto, um job de CI que executa `cora build` em um clone
novo compila hooks tipados. Uma etapa de CI que compila o backend de outra forma
(`tsc`, `pnpm build`) ainda precisa do `cora generate-sdk` primeiro, ou hooks que
leem linhas tipadas compilarão contra o `context.data` não tipado e falharão. Um projeto
sem `corabase.json` continua registrando enquanto o
`backend/generated/register.ts` estiver presente. Para voltar aos dados não tipados
no lado do servidor, remova `registerDatabase` e exclua `backend/generated/`.

## Registrar o schema, sem codegen

Um projeto que não gerou nada registra seu módulo de schema em vez disso,
e é tipado diretamente a partir de seus `defineTable`s:

```ts
// backend/corabase-env.d.ts
declare module "@corabase/types" {
    interface Register {
        tables: typeof import("./schema");
    }
}
```

Cada exportação do módulo que seja uma tabela ou uma view é tipada sob seu
acessador (`orderItems` para `order_items`), com o `Row`, `Insert` e `Update`
que o gerador emitiria — exato para cada coluna declarada. É mais flexível em
relações, porque o destino de uma relação está por trás de um thunk não tipado: uma
chave estrangeira derivada é `string | number`, uma linha incluída é `Record<string, unknown>`,
e um `include` aninhado não é verificado. O `Database` gerado é exato para todos
estes casos, e prevalece quando ambos estão registrados. [Tipos
inferidos](/docs/schema/types/) aborda o que o `DatabaseOf` pode ou não saber.

Uma superfície é tipada apenas a partir do `Database` gerado: `context.data` dentro
dos hooks de tabela desse mesmo schema, porque tipar os hooks de um schema a partir do próprio
schema é uma dependência cíclica que o TypeScript rejeita.

## O que ele tipa

```ts
// backend/schema/orders.ts — a hook
import { defineTable, col } from "@corabase/server/schema";

export const orders = defineTable("orders", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        total: col.numeric().notNull(),
    },
    rls: "admin-only",
    hooks: {
        async beforeSave({ context, values }) {
            const { data } = await context.data.customers.find({
                where: { email: ["==", "ada@example.com"] },  // `email` is a column of customers
            });
            data[0]?.email;                      // completes from the customers Row
            return values;
        },
    },
});
```

Com o `Database` gerado registrado, `context.data.customer` (tabela inexistente)
naquele hook é um erro de tipo.

```ts
// backend/functions/stats.ts
import { defineFunction } from "@corabase/server/functions";

export default defineFunction((app, { corabase }) => {
    app.get("/", async (c) => {
        const { data } = await corabase.dataAsAdmin.orders.find({
            where: { status: ["==", "paid"] },   // `status` and its values are checked
        });
        return c.json({ paid: data.length });
    });
});
```

```ts
// backend/crons/cleanup.ts
import { defineCron } from "@corabase/server";

export default defineCron({
    name: "Cleanup",
    schedule: "0 3 * * *",
    async handler({ corabase }) {
        // `create` takes the table's Insert type: required columns are required.
        await corabase.dataAsAdmin.auditLog.create({ action: "cleanup" });
    },
});
```

Cada acessador é tipado da mesma forma que o do cliente de navegador: `find`, `findById`
e `listen` retornam o `Row` da tabela; `where` e `orderBy` são
indexados por suas colunas; `include` nomeia suas relações; `create` recebe seu
`Insert` e `update` seu `Update`. Os acessadores são os nomes em camelCase do
arquivo gerado (`order_items` é `orderItems`).
O servidor resolve esses nomes por meio das tabelas servidas, de modo que uma tabela cujo
slug é `my-notes` (armazenada em uma tabela `notes`) é `context.data.myNotes`.

`table(slug)` com um slug que o `Database` declara é tipado da mesma forma:
`context.data.table("my-notes")` é `context.data.myNotes`. Um slug calculado
em tempo de execução, ou que o schema não declara, obtém o cliente
não tipado.

## Uma única função, sem o registro

`defineFunction` e `defineCron` também aceitam o tipo como argumento, o que prevalece
sobre o registro. Use isso para tipar um único arquivo ou para experimentar dados tipados antes
de registrar:

```ts
import type { Database } from "../../generated/sdk/database.types";

export default defineFunction<Database>((app, { corabase }) => {
    // corabase.dataAsAdmin is typed from Database here
});
```

## Helpers que recebem o objeto de dados

Um helper que recebe `context.data` ou `corabase.dataAsAdmin` referencia o
tipo registrado, mantendo-se tipado e aceitando ambos:

```ts
import type { CorabaseSdkData, RegisteredDatabase } from "@corabase/types";

export async function paidOrders(data: CorabaseSdkData<RegisteredDatabase>) {
    return data.orders.find({ where: { status: ["==", "paid"] } });
}
```

Um helper declarado com um `CorabaseSdkData` simples mantém o tipo não tipado, e um
objeto de dados tipado não é atribuível a ele. Altere o parâmetro como mostrado acima quando
fizer o registro.
