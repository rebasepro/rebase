---
sourceHash: 0e49e49e87c62453
title: Schema as Code
sidebar_label: Schema as Code
description: Comment Corabase utilise les tables TypeScript dans backend/schema comme unique source de vérité pour le schéma de votre base de données, l'API, le SDK et le panneau d'administration.
---

## Le principe fondamental

Dans Corabase, les **tables que vous déclarez avec `defineTable` dans `backend/schema/` constituent l'unique source de vérité**. À partir de celles-ci, Corabase génère :

- **Les tables PostgreSQL** via la génération de schéma Drizzle ORM
- **Les politiques RLS** — Row Level Security dans Postgres, à partir du champ obligatoire `rls` de chaque table
- **L'API REST** avec filtrage, tri, pagination, ainsi que le temps réel et MCP
- **Le SDK typé** — opérations de données sécurisées au niveau des types
- **Les valeurs par défaut du panneau d'administration** — formulaires, listes, validation et types de champs, rendus à partir des descripteurs de table servis par le backend sur `GET /api/schema/tables` ; ce que le panneau affiche au-delà réside dans `frontend/src/cms/`

Cela signifie que votre schéma est :
- **Versionné** — chaque modification correspond à un commit git
- **Type-safe** — TypeScript détecte les erreurs au moment de la compilation
- **Vérifiable** — les modifications de schéma passent par des pull requests
- **Portable** — la même définition est lue par le backend, le CLI, le générateur de SDK et, sous forme de types, par le frontend

## Modifier les fichiers via l'API

Les fichiers de table peuvent également être modifiés via HTTP. L'éditeur RLS de Studio enregistre les politiques d'une table de cette manière, et un script ou un agent disposant du scope adéquat peut modifier une table de la même façon. La modification circule sous la forme d'un `TablePatch`, et le serveur utilise [ts-morph](https://ts-morph.com/) pour analyser le fichier de la table dans `backend/schema/` sous la forme d'un AST :

1. Il identifie le code désigné par le patch — une colonne dans le bloc `columns`, une relation, une règle de `rls`
2. Il insère ou réécrit uniquement ce code, tel qu'un builder `col.*` spécifique
3. **L'ensemble du code existant, des hooks et de la logique personnalisée est conservé intact** ; toute modification qui toucherait à du code qu'elle ne réécrit pas est refusée
4. Le fichier est enregistré, déclenchant le rechargement à chaud (hot reload)

`/api/admin/schema-editor/*` écrit le fichier et rien d'autre, sur votre machine en développement. L'édition de schéma en direct ([Live schema editing](/docs/backend/live-schema-editing/)) (`/api/admin/schema/*`) valide la même modification dans votre dépôt, puis applique le DDL ; elle liste les modifications ainsi que ce que le serveur refuse. La façon dont une table *apparaît* dans le panneau ne fait partie d'aucun des deux : les libellés, icônes et vues sont enregistrés en tant que préférences du panneau ou écrits dans `frontend/src/cms/`.

Dans tous les cas, le résultat correspond au code TypeScript qu'un développeur écrirait à la main, dans un fichier que vous relisez et commitez.

## Pipeline de génération de schéma

Vos tables sont lues une seule fois et émises deux fois — sous la forme d'un schéma Drizzle à travers lequel le serveur en cours d'exécution effectue ses requêtes, et sous la forme de SQL décrivant la base de données telle que vous la souhaitiez. C'est sur ce SQL que la base de données est alignée, grâce à [Atlas](https://atlasgo.io), qui calcule le diff entre le schéma souhaité et le schéma actif, et planifie la modification :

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

`db push` correspond à la boucle de développement ; `db generate` + `db migrate` correspond à celle soumise à révision, et celle à utiliser en production. Les deux passent par le même SQL généré, ce qui empêche toute divergence sur l'interprétation de vos tables, et les deux le régénèrent à neuf à partir des tables avant de le lire, évitant ainsi toute copie obsolète dans votre dépôt. Les migrations sont ce que vous commitez. Consultez la section [Génération de schéma](/docs/cli/schema) pour découvrir chaque option.

### Exemple

Soit la table suivante :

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

Corabase génère ce schéma Drizzle — le fichier complet, politiques par défaut comprises :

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

Trois éléments méritent ici une attention particulière. La colonne `id` : la base de données la remplit avec un uuid (`gen_random_uuid()::text`), de sorte qu'une ligne créée depuis le panneau d'administration, l'API REST ou le SDK n'a pas besoin de clé propre, et si vous en fournissez une, elle est utilisée telle quelle. Le bloc `pgPolicy` : `rls: "admin-only"` active la sécurité au niveau des lignes (row-level security) et génère uniquement les politiques de référence, qui permettent au contexte serveur de confiance et au rôle `admin` de la lire — et à personne d'autre ; consultez [Sécurité au niveau des lignes](/docs/collections/security-rules). Et `active`, qui intègre le `.default(true)` que vous avez spécifié en tant que valeur par défaut de **colonne** : une valeur par défaut littérale se compile en un véritable `DEFAULT`, de sorte qu'une ligne insérée par l'API REST, un script de seed ou `psql` en bénéficie également, et pas seulement celle saisie dans le panneau d'administration.

Et ce SQL, qui représente l'état souhaité transmis à Atlas :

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

Les politiques, les colonnes de recherche, les index vectoriels et les déclencheurs (triggers) `updated_at` sont écrits dans des fichiers dédiés et appliqués directement par le CLI — Atlas ne gère aucun de ces quatre éléments.

## Sécurité et objets de base de données non mappés

<span class="since-badge" data-since="0.42">Depuis 0.42</span> Lorsque Corabase met à jour le schéma de la base de données, il fait correspondre les tables que vous déclarez aux tables de la base de données. Pour s'assurer que **les objets de base de données non mappés (par ex. les tables, vues, enums) ne soient jamais supprimés ni modifiés**, Corabase met en place plusieurs couches de sécurité :

1. **Exclusion des tables non mappées** : Avant chaque push, le CLI dresse la liste de chaque table et vue de la base de données et transmet à Atlas un `--exclude` pour chacune de celles à laquelle aucune table déclarée (ou table de jonction d'une table déclarée) ne correspond, afin qu'Atlas ne planifie jamais de modification à son égard. Si la base de données ne peut pas être lue, le push s'interrompt plutôt que de s'exécuter avec une liste partielle.
2. **Schémas non déclarés** : Le schéma `cora` (fonctions utilitaires RLS, et les vues grâce auxquelles `cora.<table>` répond toujours), le schéma `corabase` (tables d'authentification, table de révision d'Atlas) sauf si vous y déclarez une table — il est alors exclu objet par objet, les tables propres au framework par leur nom —, tout schéma `auth`, ainsi que tout autre schéma dans lequel aucune table déclarée ne réside — qu'il s'agisse de celui d'une autre application ou des schémas `storage`, `realtime` et `extensions` d'une base de données Supabase — sont intégralement exclus, de sorte qu'un push ne puisse jamais planifier de `DROP SCHEMA … CASCADE`. Un type enum (ou domaine) utilisé par la colonne d'une table non mappée est exclu avec celle-ci, à moins qu'une table déclarée ne l'utilise également.
3. **Objets qu'Atlas ne peut pas modéliser** : Les colonnes de recherche, les index vectoriels et les déclencheurs sont également exclus d'Atlas et appliqués à partir de leurs propres fichiers générés.
4. **Garde-fou contre les modifications destructives** : `cora db push` exécute d'abord le plan à blanc (dry-run). Toute instruction qui détruit des données — la suppression d'une colonne ou d'une table, un changement de type avec perte — bloque le push : dans un terminal, il vous demande de taper `yes`, et en l'absence de terminal (CI, scripts, agents), il refuse de s'exécuter à moins que vous ne passiez `--allow-destructive`.
5. **Propriété des index par nommage** : Les index sont les seuls objets qui résident *sur* une table mappée ; le filtrage des tables ne peut donc pas les protéger — auparavant, un push planifiait un `DROP INDEX` pour tout index absent de l'état souhaité, ce qui incluait tous ceux écrits manuellement. Corabase nomme désormais les index qu'il génère `<table>_<columns>_ix_<7 hex>` (`_ux_` lorsqu'il est unique), un format qu'aucun autre mécanisme de nommage ne produit ici, et exclut du diff tout le reste par son nom. Un index que vous avez écrit à la main, ou qui provient d'une introspection, n'est jamais modifié ; une déclaration que vous supprimez est bien supprimée, conformément à l'intention recherchée. Consultez **[Index](/docs/backend/indexes)**.

## Étapes suivantes

- **[Tables](/docs/schema/)** — Toutes les options de `defineTable`
- **[Colonnes](/docs/schema/columns/)** — Mappages détaillés des types de colonnes
- **[Index](/docs/backend/indexes)** — Déclarer les index requis par vos requêtes
