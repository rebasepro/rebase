---
sourceHash: 0e49e49e87c62453
title: Schema as Code
sidebar_label: Schema as Code
description: Cómo Corabase utiliza las tablas de TypeScript en backend/schema como la única fuente de verdad para el esquema de su base de datos, API, SDK y panel de administración.
---

## La idea principal

En Corabase, las **tablas que declaras con `defineTable` en `backend/schema/` son la única fuente de verdad**. A partir de ellas, Corabase genera:

- **Tablas de PostgreSQL** mediante la generación de esquemas de Drizzle ORM
- **Políticas RLS** — Row Level Security en Postgres, a partir del `rls` requerido de cada tabla
- **Endpoints de la API REST** con filtrado, ordenación y paginación, además de tiempo real y MCP
- **SDK tipado** — operaciones de datos con seguridad de tipos
- **Valores predeterminados del panel de administración** — formularios, listas, validaciones y tipos de campos, renderizados a partir de los descriptores de tabla que el backend sirve en `GET /api/schema/tables`; lo que el panel muestra más allá de estos se encuentra en `frontend/src/cms/`

Esto significa que tu esquema es:
- **Controlado por versiones** — cada cambio es un commit de git
- **Seguro en tipos (type-safe)** — TypeScript detecta errores en tiempo de compilación
- **Revisable** — los cambios de esquema pasan por pull requests
- **Portátil** — la misma definición es leída por el backend, la CLI, el generador del SDK y, en forma de tipos, por el frontend

## Edición de los archivos a través de la API

Los archivos de tablas también se pueden editar mediante HTTP. El editor de RLS de Studio guarda las políticas de una tabla de esta manera, y un script o un agente que disponga de los permisos adecuados puede modificar una tabla del mismo modo. La edición viaja como un `TablePatch`, y el servidor utiliza [ts-morph](https://ts-morph.com/) para analizar el archivo de la tabla en `backend/schema/` como un AST:

1. Encuentra el código que el parche especifica: una columna en el bloque `columns`, una relación, una regla de `rls`
2. Inserta o reescribe únicamente ese código, como por ejemplo un builder `col.*`
3. **Todo el código existente, hooks y lógica personalizada se conservan intactos**; cualquier edición que intente alterar código que no debe reescribir es rechazada
4. El archivo se guarda, activando la recarga en caliente (hot reload)

`/api/admin/schema-editor/*` escribe el archivo y nada más, en tu máquina en entorno de desarrollo. La [edición de esquemas en vivo](/docs/backend/live-schema-editing/) (`/api/admin/schema/*`) hace commit de la misma edición en tu repositorio y luego aplica el DDL; lista las modificaciones y lo que el servidor rechaza. La *apariencia* de una tabla en el panel no forma parte de ninguno de los dos: las etiquetas, iconos y vistas se guardan como preferencias del panel o se escriben en `frontend/src/cms/`.

De cualquier manera, el resultado es el TypeScript que un desarrollador escribiría manualmente, en un archivo que puedes revisar y confirmar en un commit.

## Flujo de generación del esquema

Tus tablas se leen una vez y se emiten de dos formas: como un esquema de Drizzle mediante el cual el servidor en ejecución realiza consultas, y como el SQL que describe la base de datos que pretendías tener. Es a este SQL al que la base de datos se alinea mediante [Atlas](https://atlasgo.io), que compara las diferencias entre tu esquema deseado y el esquema activo, planificando el cambio:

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

`db push` es el ciclo para desarrollo; `db generate` + `db migrate` es el flujo revisable y el que debe usarse en producción. Ambos pasan por el mismo SQL generado, por lo que no pueden discrepar sobre el significado de tus tablas, y ambos lo vuelven a escribir desde cero a partir de las tablas antes de leerlo, evitando que quede una copia desactualizada en tu repositorio. Las migraciones son lo que guardas en git. Consulta [Generación de esquemas](/docs/cli/schema) para conocer cada flag.

### Ejemplo

Dada esta tabla:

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

Corabase genera este esquema de Drizzle — el archivo completo, con políticas predeterminadas y todo:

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

Hay tres cosas allí que merece la pena destacar. La columna `id`: la base de datos la rellena con un uuid (`gen_random_uuid()::text`), por lo que una fila creada desde el panel de administración, la API REST o el SDK no necesita una clave propia, y si envías una clave, se utiliza tal cual. El bloque `pgPolicy`: `rls: "admin-only"` habilita la seguridad a nivel de fila y genera únicamente las políticas base, que permiten que el contexto de servidor de confianza y el rol `admin` puedan leerla — y nadie más; consulta [Seguridad a nivel de fila](/docs/collections/security-rules). Y `active`, que traslada el `.default(true)` que escribiste como valor predeterminado de **columna**: un valor predeterminado literal se compila en un `DEFAULT` real, por lo que una fila insertada por la API REST, un script de seed o `psql` también lo recibe, no solo una introducida manualmente en el panel de administración.

Y este SQL, que es lo que se proporciona a Atlas como el estado deseado:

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

Las políticas, columnas de búsqueda, índices vectoriales y triggers de `updated_at` se escriben en sus propios archivos y son aplicados por la CLI por separado — Atlas no gestiona ninguno de los cuatro.

## Seguridad y objetos de base de datos no mapeados

<span class="since-badge" data-since="0.42">Desde 0.42</span> Cuando Corabase actualiza el esquema de la base de datos, mapea las tablas que declaras a tablas de la base de datos. Para garantizar que los **objetos de base de datos no mapeados (por ejemplo, tablas, vistas, enums) nunca se eliminen ni se modifiquen**, Corabase implementa varias capas de seguridad:

1. **Exclusión de tablas no mapeadas**: Antes de cada push, la CLI lista todas las tablas y vistas en la base de datos y le pasa a Atlas un `--exclude` para cada una a la que ninguna tabla declarada (o tabla de unión/junction de una tabla declarada) esté mapeada, de modo que Atlas nunca planifique un cambio sobre ella. Si no se puede leer la base de datos, el push se interrumpe en lugar de ejecutarse con una lista parcial.
2. **Esquemas que no declaras**: El esquema `cora` (funciones auxiliares de RLS y las vistas que mantienen `cora.<table>` respondiendo), el esquema `corabase` (tablas de autenticación, la tabla de revisiones de Atlas) salvo que declares una tabla en él —entonces se excluye objeto por objeto, las tablas propias del framework por su nombre—, cualquier esquema `auth` y cualquier otro esquema en el que no resida ninguna tabla declarada —el de otra aplicación, o los esquemas `storage`, `realtime` y `extensions` de una base de datos Supabase— se excluyen por completo, de modo que un push nunca pueda planificar un `DROP SCHEMA … CASCADE`. Cualquier tipo enum (o dominio) que utilice la columna de una tabla no mapeada se excluye junto con ella, a menos que una tabla declarada también lo utilice.
3. **Objetos que Atlas no puede modelar**: Las columnas de búsqueda, los índices vectoriales y los triggers también se excluyen de Atlas y se aplican desde sus propios archivos generados.
4. **Control de cambios destructivos (Destructive-Change Gate)**: `cora db push` ejecuta primero el plan en seco (dry-run). Cualquier sentencia que destruya datos —una columna o tabla eliminada, un cambio de tipo con pérdida de datos— detiene el push: en una terminal te pedirá que escribas `yes`, y en entornos sin terminal (CI, scripts, agentes) se rechazará a menos que pases `--allow-destructive`.
5. **Propiedad de índices por nombre**: Los índices son el único objeto que reside *en* una tabla mapeada, por lo que el filtrado de tablas no puede protegerlos — y anteriormente un push planificaba un `DROP INDEX` para cualquier índice ausente en el estado deseado, lo que afectaba a todos los creados manualmente. Corabase ahora nombra los índices que genera como `<table>_<columns>_ix_<7 hex>` (`_ux_` cuando es único), un formato que ningún otro generador de nombres produce aquí, y excluye todo lo demás de la comparación por nombre. Un índice que hayas escrito a mano, o que provenga de una introspección, nunca se toca; una declaración que elimines sí se descarta, lo cual es el comportamiento esperado. Consulta **[Índices](/docs/backend/indexes)**.

## Próximos pasos

- **[Tablas](/docs/schema/)** — Todas las opciones de `defineTable`
- **[Columnas](/docs/schema/columns/)** — Mapeos detallados de tipos de columnas
- **[Índices](/docs/backend/indexes)** — Declaración de los índices que tus consultas necesitan
