---
sourceHash: 0e49e49e87c62453
title: Schema as Code
sidebar_label: Schema as Code
description: Come Corabase utilizza le tabelle TypeScript in backend/schema come unica fonte di verità per lo schema del database, le API, l'SDK e il pannello di amministrazione.
---

## L'idea centrale

In Corabase, le **tabelle dichiarate con `defineTable` in `backend/schema/` sono l'unica fonte di verità**. Da esse, Corabase genera:

- **Tabelle PostgreSQL** tramite la generazione dello schema Drizzle ORM
- **Criteri RLS** — Row Level Security in Postgres, a partire dal parametro obbligatorio `rls` di ciascuna tabella
- Endpoint **REST API** con filtri, ordinamento, paginazione, funzionalità realtime e MCP
- **SDK tipizzato** — operazioni sui dati type-safe
- **I valori predefiniti del pannello di amministrazione** — moduli, elenchi, convalida e tipi di campo, renderizzati a partire dai descrittori di tabella forniti dal backend su `GET /api/schema/tables`; ciò che il pannello mostra oltre a questi risiede in `frontend/src/cms/`

Ciò significa che il tuo schema è:
- **Sotto controllo di versione** — ogni modifica è un commit git
- **Type-safe** — TypeScript rileva gli errori in fase di compilazione
- **Revisionabile** — le modifiche allo schema passano attraverso pull request
- **Portabile** — la stessa definizione viene letta dal backend, dalla CLI, dal generatore dell'SDK e, sotto forma di tipi, dal frontend

## Modificare i file tramite l'API

I file delle tabelle possono anche essere modificati via HTTP. L'editor RLS di Studio salva i criteri di una tabella in questo modo, e uno script o un agente con l'apposito scope può modificare una tabella allo stesso modo. La modifica viaggia come un `TablePatch`, e il server utilizza [ts-morph](https://ts-morph.com/) per analizzare il file della tabella in `backend/schema/` come un AST:

1. Individua il codice specificato dalla patch — una colonna nel blocco `columns`, una relazione, una regola di `rls`
2. Inserisce o riscrive solo quel frammento di codice, come ad esempio un builder `col.*`
3. **Tutto il codice esistente, gli hook e la logica personalizzata vengono preservati intatti**; una modifica che andrebbe a intaccare codice che non dovrebbe riscrivere viene rifiutata
4. Il file viene salvato, attivando l'hot reload

`/api/admin/schema-editor/*` scrive il file e nient'altro, sulla tua macchina locale in fase di sviluppo. Il [Live schema editing](/docs/backend/live-schema-editing/) (`/api/admin/schema/*`) esegue il commit della stessa modifica nel tuo repository, quindi applica il DDL; elenca le modifiche e ciò che il server rifiuta. L'*aspetto* di una tabella nel pannello non fa parte di nessuno dei due: etichette, icone e viste vengono salvate come preferenze del pannello o scritte in `frontend/src/cms/`.

In entrambi i casi, il risultato è il codice TypeScript che uno sviluppatore scriverebbe a mano, in un file che puoi revisionare e sottoporre a commit.

## Pipeline di generazione dello schema

Le tue tabelle vengono lette una volta ed emesse due volte: come schema Drizzle attraverso cui il server in esecuzione esegue le query, e come SQL che descrive il database desiderato. È proprio su questo SQL che il database viene allineato da [Atlas](https://atlasgo.io), che confronta lo schema desiderato con quello attivo (live) e pianifica la modifica:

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

`db push` rappresenta il ciclo di sviluppo rapido; `db generate` + `db migrate` è il flusso revisionabile, nonché quello da usare in produzione. Entrambi passano attraverso lo stesso SQL generato, quindi non possono differire sul significato delle tue tabelle, ed entrambi lo riscrivono ex novo a partire dalle tabelle prima di leggerlo, evitando che rimanga una copia non aggiornata nel repository. Le migrazioni sono ciò che sottoponi a commit. Consulta [Generazione dello schema](/docs/cli/schema) per l'elenco completo dei flag.

### Esempio

Data questa tabella:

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

Corabase genera questo schema Drizzle — l'intero file, criteri predefiniti inclusi:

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

Tre aspetti meritano particolare attenzione. La colonna `id`: il database la popola con un uuid (`gen_random_uuid()::text`), pertanto una riga creata dal pannello di amministrazione, dalla REST API o dall'SDK non richiede una chiave propria, e qualsiasi chiave fornita viene utilizzata così com'è. Il blocco `pgPolicy`: `rls: "admin-only"` abilita la Row-Level Security e genera solo i criteri di base, consentendo la lettura solo al contesto del server attendibile (trusted server) e al ruolo `admin` — e a nessun altro; consulta [Row-level security](/docs/collections/security-rules). E `active`, che eredita il valore `.default(true)` specificato come default di **colonna**: un valore letterale di default si compila in un vero e proprio `DEFAULT`, quindi anche una riga inserita tramite REST API, script di seed o `psql` lo riceve, e non solo quelle inserite dal pannello di amministrazione.

E questo SQL, che è ciò che viene fornito ad Atlas come stato desiderato:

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

I criteri, le colonne di ricerca, gli indici vettoriali e i trigger `updated_at` vengono scritti in file dedicati e applicati direttamente dalla CLI — Atlas non gestisce nessuno di questi quattro elementi.

## Sicurezza e oggetti del database non mappati

<span class="since-badge" data-since="0.42">Dalla 0.42</span> Quando Corabase aggiorna lo schema del database, mappa le tabelle dichiarate sulle tabelle del database. Per garantire che **gli oggetti del database non mappati (ad es. tabelle, viste, enum) non vengano mai eliminati o modificati**, Corabase implementa diversi livelli di sicurezza:

1. **Esclusione delle tabelle non mappate**: prima di ogni push, la CLI elenca ogni tabella e vista nel database e passa ad Atlas un flag `--exclude` per ciascuna di quelle a cui nessuna tabella dichiarata (o tabella di giunzione di una tabella dichiarata) fa riferimento, in modo che Atlas non pianifichi mai modifiche su di esse. Se il database non può essere letto, il push viene interrotto anziché proseguire con un elenco parziale.
2. **Schemi non dichiarati**: lo schema `cora` (funzioni helper RLS, e le viste che fanno ancora rispondere `cora.<table>`), lo schema `corabase` (tabelle di autenticazione, tabella delle revisioni di Atlas) a meno che non vi dichiari una tabella — allora viene escluso oggetto per oggetto, le tabelle proprie del framework per nome —, qualsiasi schema `auth` e qualsiasi altro schema in cui non risieda alcuna tabella dichiarata — quelli di un'altra applicazione, o `storage`, `realtime` ed `extensions` di un database Supabase — vengono esclusi interamente, in modo che un push non possa mai pianificare un `DROP SCHEMA … CASCADE`. I tipi enum (o domain) utilizzati dalla colonna di una tabella non mappata vengono esclusi insieme ad essa, a meno che non siano utilizzati anche da una tabella dichiarata.
3. **Oggetti non modellabili da Atlas**: anche le colonne di ricerca, gli indici vettoriali e i trigger sono esclusi da Atlas e vengono applicati a partire dai rispettivi file generati.
4. **Controllo delle modifiche distruttive**: `cora db push` esegue prima una simulazione (dry-run) del piano. Un'istruzione che distrugge dati — una colonna o una tabella eliminata, una modifica di tipo con perdita di dati — arresta il push: in un terminale richiede di digitare `yes`, mentre in ambienti non interattivi (CI, script, agenti) si rifiuta di procedere a meno che non venga passato `--allow-destructive`.
5. **Proprietà degli indici basata sul nome**: gli indici sono l'unico oggetto che risiede *su* una tabella mappata, quindi il filtraggio delle tabelle non può proteggerli — e in precedenza un push pianificava un `DROP INDEX` per qualsiasi indice mancante dallo stato desiderato, colpendo ogni indice creato a mano. Corabase ora assegna agli indici generati il formato `<table>_<columns>_ix_<7 hex>` (`_ux_` se univoco), una convenzione che nessun altro meccanismo di denominazione qui produce, ed esclude tutto il resto dal diff in base al nome. Gli indici creati a mano o importati tramite introspezione non vengono mai toccati; una dichiarazione eliminata viene comunque rimossa, come desiderato. Consulta **[Indici](/docs/backend/indexes)**.

## Passaggi successivi

- **[Tabelle](/docs/schema/)** — Tutte le opzioni di `defineTable`
- **[Colonne](/docs/schema/columns/)** — Mappature dettagliate dei tipi di colonna
- **[Indici](/docs/backend/indexes)** — Dichiarare gli indici necessari per le tue query
