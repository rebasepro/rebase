---
sourceHash: 0e49e49e87c62453
title: Schema as Code
sidebar_label: Schema as Code
description: Como o Corabase usa as tabelas TypeScript em backend/schema como a única fonte da verdade para o esquema do seu banco de dados, API, SDK e painel de administração.
---

## A Ideia Central

No Corabase, as **tabelas que você declara com `defineTable` em `backend/schema/` são a única fonte da verdade**. A partir delas, o Corabase gera:

- **Tabelas PostgreSQL** via geração de esquema do Drizzle ORM
- **Políticas RLS** — Row Level Security no Postgres, a partir do `rls` obrigatório de cada tabela
- Endpoints de **API REST** com filtragem, ordenação e paginação, além de realtime e MCP
- **SDK tipado** — operações de dados seguras quanto a tipos (type-safe)
- **Os padrões do painel de administração** — formulários, listas, validação e tipos de campos, renderizados a partir dos descritores de tabela que o backend serve em `GET /api/schema/tables`; o que o painel exibe além deles reside em `frontend/src/cms/`

Isso significa que seu esquema é:
- **Com controle de versão** — cada alteração é um commit do git
- **Seguro quanto a tipos (Type-safe)** — o TypeScript detecta erros em tempo de compilação
- **Revisável** — alterações de esquema passam por pull requests
- **Portátil** — a mesma definição é lida pelo backend, pela CLI, pelo gerador de SDK e, como tipos, pelo frontend

## Editando os Arquivos Através da API

Os arquivos de tabela também podem ser editados via HTTP. O editor de RLS do Studio salva as políticas de uma tabela dessa forma, e um script ou um agente que possua o escopo pode alterar uma tabela da mesma maneira. A edição trafega como um `TablePatch`, e o servidor usa o [ts-morph](https://ts-morph.com/) para analisar o arquivo da tabela em `backend/schema/` como uma AST:

1. Ele encontra o código que o patch especifica — uma coluna no bloco `columns`, uma relação, uma regra de `rls`
2. Ele insere ou reescreve apenas esse código, como um builder `col.*`
3. **Todo o código existente, hooks e lógica personalizada são preservados intactos**; uma edição que afetaria código que ela não reescreve é recusada
4. O arquivo é salvo, acionando o hot reload

`/api/admin/schema-editor/*` grava o arquivo e nada mais, na sua máquina em desenvolvimento. A [Edição de esquema ao vivo](/docs/backend/live-schema-editing/) (`/api/admin/schema/*`) commita a mesma edição no seu repositório e, em seguida, aplica o DDL; ela lista as edições e o que o servidor recusa. Como uma tabela *aparece* no painel não faz parte de nenhum dos dois: rótulos, ícones e visualizações são salvos como preferências do painel ou gravados em `frontend/src/cms/`.

De qualquer forma, o resultado é o TypeScript que um desenvolvedor escreveria manualmente, em um arquivo que você revisa e commita.

## Pipeline de Geração de Esquema

Suas tabelas são lidas uma vez e emitidas duas vezes — como um esquema Drizzle por meio do qual o servidor em execução faz consultas, e como SQL que descreve o banco de dados que você pretendia ter. É a esse SQL que o banco de dados é alinhado pelo [Atlas](https://atlasgo.io), que calcula a diferença (diff) entre o esquema desejado e o ativo e planeja a alteração:

```
                      Tables (backend/schema)
                                  │
            ┌─────────────────────┴─────────────────────┐
            ▼                                           ▼
   cora schema generate                   (db push and db generate write
            │                               the SQL below on every run, into
            ▼                               .corabase/sql/, which is not committed)
  backend/src/schema.generated.ts                       │
  the Drizzle schema the runtime                        ▼
  reads and writes rows through             schema.sql              ← Atlas's desired state
                                            policies.sql            ← RLS, applied separately
                                            search.sql, vector.sql, ← Atlas cannot manage these
                                            triggers.sql
                                                        │
                                          ┌─────────────┴─────────────┐
                                          ▼                           ▼
                                   cora db push              cora db generate
                                   Atlas plans the diff        Atlas writes the diff
                                   and applies it now          to drizzle/migrations/
                                          │                           │
                                          │                           ▼
                                          │                    cora db migrate
                                          │                    applies them in order
                                          └─────────────┬─────────────┘
                                                        ▼
                                                  PostgreSQL
```

`db push` é o ciclo de desenvolvimento; `db generate` + `db migrate` é o ciclo revisável e o recomendado para uso em produção. Ambos passam pelo mesmo SQL gerado, portanto não podem divergir sobre o que suas tabelas significam, e ambos o gravam do zero a partir das tabelas antes de lê-lo, de modo que não há cópia no seu repositório que possa ficar desatualizada. As migrações são o que você commita. Consulte [Geração de Esquema](/docs/cli/schema) para todas as opções de flags.

### Exemplo

Dada esta tabela:

<!-- schema-sample: table -->
```ts
import { defineTable, col, sql } from "@corabase/server/schema";

export const products = defineTable("products", {
    columns: {
        id: col.text().primaryKey().default(sql`gen_random_uuid()::text`),
        name: col.text().notNull(),
        price: col.numeric(),
        active: col.boolean().default(true),
        createdAt: col.timestamp({ withTimezone: true }).onCreateNow()
    },
    rls: "admin-only"
});
```

O Corabase gera este esquema Drizzle — o arquivo completo, políticas padrão e tudo mais:

<!-- schema-sample: drizzle -->
```typescript
// schema.generated.ts
// This file is auto-generated by the Corabase Drizzle generator. Do not edit manually.

import { boolean, numeric, pgPolicy, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { relations as drizzleRelations, sql } from 'drizzle-orm';


export const products = pgTable("products", {
    name: text("name").notNull(),
    price: numeric("price"),
    active: boolean("active").default(sql`TRUE`),
    createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`now()`),
    id: text("id").primaryKey().default(sql`gen_random_uuid()::text`)
}, (table) => ([
    pgPolicy("products_default_admin_read", { as: "permissive", for: "select", to: ["cora_admin"], using: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))` }),
    pgPolicy("products_default_admin_write_insert", { as: "permissive", for: "insert", to: ["cora_admin"], withCheck: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))` }),
    pgPolicy("products_default_admin_write_update", { as: "permissive", for: "update", to: ["cora_admin"], using: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))`, withCheck: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))` }),
    pgPolicy("products_default_admin_write_delete", { as: "permissive", for: "delete", to: ["cora_admin"], using: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))` }),
])).enableRLS();

export const tables = { products };
export const enums = {  };
export const relations = {  };
```

Três coisas aí merecem uma segunda leitura. A coluna `id`: o banco de dados a preenche com um uuid (`gen_random_uuid()::text`), de modo que uma linha criada a partir do painel de administração, da API REST ou do SDK não precisa de uma chave própria, e uma chave que você envie é usada conforme fornecida. O bloco `pgPolicy`: `rls: "admin-only"` habilita a segurança em nível de linha (Row Level Security) e gera apenas as políticas de linha de base, que mantêm o contexto confiável do servidor e a role `admin` capazes de lê-la — e ninguém mais; consulte [Segurança em nível de linha](/docs/collections/security-rules). E `active`, que carrega o `.default(true)` que você escreveu como um valor padrão de **coluna**: um default literal é compilado para um `DEFAULT` real, de modo que uma linha inserida pela API REST, por um script de seed ou pelo `psql` também o receba, e não apenas uma digitada no painel de administração.

E este SQL, que é o que é entregue ao Atlas como o estado desejado:

<!-- schema-sample: sql -->
```sql
-- This file is auto-generated by the Corabase DDL generator. Do not edit manually.

CREATE SCHEMA IF NOT EXISTS "cora";
CREATE SCHEMA IF NOT EXISTS "corabase";

CREATE TABLE "public"."products" (
  "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "name" TEXT NOT NULL,
  "price" NUMERIC,
  "active" BOOLEAN DEFAULT TRUE,
  "created_at" TIMESTAMP WITH TIME ZONE DEFAULT now()
);
```

Políticas, colunas de busca, índices vetoriais e triggers de `updated_at` são gravados em arquivos próprios e aplicados pela CLI de forma independente — o Atlas não gerencia nenhum dos quatro.

## Segurança e Objetos de Banco de Dados Não Mapeados

<span class="since-badge" data-since="0.42">A partir do 0.42</span> Quando o Corabase atualiza o esquema do banco de dados, ele mapeia as tabelas que você declara para tabelas do banco de dados. Para garantir que **objetos de banco de dados não mapeados (por exemplo, tabelas, views, enums) nunca sejam excluídos ou modificados**, o Corabase implementa várias camadas de segurança:

1. **Exclusão de Tabelas Não Mapeadas**: Antes de cada push, a CLI lista todas as tabelas e views no banco de dados e passa para o Atlas um `--exclude` para cada uma que nenhuma tabela declarada (ou tabela de junção de uma tabela declarada) mapeia, para que o Atlas nunca planeje uma alteração nela. Se o banco de dados não puder ser lido, o push é abortado em vez de ser executado com uma lista parcial.
2. **Esquemas que Você Não Declara**: O esquema `cora` (funções auxiliares de RLS e as views que mantêm `cora.<table>` respondendo), o esquema `corabase` (tabelas de autenticação, tabela de revisão do Atlas), a menos que você declare uma tabela nele — então ele é excluído objeto por objeto, as tabelas do próprio framework pelo nome —, qualquer esquema `auth` e todos os outros esquemas em que nenhuma tabela declarada reside — como os de outra aplicação ou os esquemas `storage`, `realtime` e `extensions` de um banco de dados Supabase — são excluídos por inteiro, de modo que um push nunca possa planejar um `DROP SCHEMA … CASCADE`. Um tipo enum (ou domain) usado pela coluna de uma tabela não mapeada é excluído juntamente com ela, a menos que uma tabela declarada também o utilize.
3. **Objetos que o Atlas Não Pode Modelar**: Colunas de busca, índices vetoriais e triggers também são excluídos do Atlas e aplicados a partir de seus próprios arquivos gerados.
4. **Controle de Alterações Destrutivas (Destructive-Change Gate)**: O `cora db push` executa uma simulação (dry-run) do plano primeiro. Uma instrução que destrói dados — uma coluna ou tabela excluída, uma alteração de tipo com perda de dados — interrompe o push: em um terminal, ele solicita que você digite `yes`, e sem um terminal (CI, scripts, agentes), ele recusa a execução a menos que você passe `--allow-destructive`.
5. **Propriedade de Índices por Nome**: Os índices são o único objeto que reside *em* uma tabela mapeada, portanto a filtragem de tabelas não pode protegê-los — e um push costumava planejar `DROP INDEX` para qualquer índice ausente no estado desejado, o que incluía todos os índices escritos manualmente. O Corabase agora nomeia os índices que gera como `<table>_<columns>_ix_<7 hex>` (`_ux_` quando único), um formato que nenhum outro gerador de nomes produz aqui, e exclui todo o restante do diff por nome. Um índice que você escreveu manualmente, ou que veio por introspecção, nunca é tocado; uma declaração que você exclui continua sendo removida, o que é o comportamento pretendido. Consulte **[Índices](/docs/backend/indexes)**.

## Próximos Passos

- **[Tabelas](/docs/schema/)** — Todas as opções de `defineTable`
- **[Colunas](/docs/schema/columns/)** — Mapeamentos detalhados de tipos de colunas
- **[Índices](/docs/backend/indexes)** — Declarando os índices de que suas consultas precisam
