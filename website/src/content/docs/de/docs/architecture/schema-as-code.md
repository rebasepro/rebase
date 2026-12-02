---
sourceHash: 0e49e49e87c62453
title: Schema as Code
sidebar_label: Schema as Code
description: Wie Corabase die TypeScript-Tabellen in backend/schema als Single Source of Truth für Ihr Datenbankschema, Ihre API, Ihr SDK und das Admin-Panel verwendet.
---

## Die Kernidee

In Corabase sind die **Tabellen, die Sie mit `defineTable` in `backend/schema/` deklarieren, die Single Source of Truth**. Daraus generiert Corabase:

- **PostgreSQL-Tabellen** über die Drizzle-ORM-Schemagenerierung
- **RLS-Policies** – Row Level Security in Postgres, basierend auf dem erforderlichen `rls` jeder Tabelle
- **REST-API**-Endpunkte mit Filterung, Sortierung und Paginierung sowie Realtime und MCP
- **Typisiertes SDK** – typsichere Datenoperationen
- **Die Standardeinstellungen des Admin-Panels** – Formulare, Listen, Validierung und Feldtypen, gerendert aus den Tabellen-Deskriptoren, die das Backend unter `GET /api/schema/tables` bereitstellt; was das Panel darüber hinaus anzeigt, liegt in `frontend/src/cms/`

Das bedeutet, Ihr Schema ist:
- **Versionskontrolliert** – jede Änderung ist ein Git-Commit
- **Typsicher** – TypeScript erkennt Fehler zur Kompilierzeit
- **Überprüfbar** – Schemaänderungen durchlaufen Pull-Requests
- **Portabel** – dieselbe Definition wird vom Backend, der CLI, dem SDK-Generator und als Typen vom Frontend gelesen

## Bearbeiten der Dateien über die API

Die Tabellendateien können auch über HTTP bearbeitet werden. Der RLS-Editor von Studio speichert die Policies einer Tabelle auf diese Weise, und ein Skript oder ein Agent mit entsprechendem Scope kann eine Tabelle genauso ändern. Die Bearbeitung wird als `TablePatch` übertragen, und der Server verwendet [ts-morph](https://ts-morph.com/), um die Tabellendatei in `backend/schema/` als AST zu parsen:

1. Er findet den im Patch benannten Code – eine Spalte im `columns`-Block, eine Relation, eine `rls`-Regel
2. Er fügt nur diesen Code ein oder schreibt ihn um, beispielsweise einen `col.*`-Builder
3. **Der gesamte bestehende Code, alle Hooks und die benutzerdefinierte Logik bleiben unberührt erhalten**; eine Bearbeitung, die in Code eingreifen würde, den sie nicht umschreibt, wird abgelehnt
4. Die Datei wird gespeichert, was einen Hot-Reload auslöst

`/api/admin/schema-editor/*` schreibt die Datei und nichts weiter, lokal auf Ihrem Rechner in der Entwicklungsumgebung. [Live schema editing](/docs/backend/live-schema-editing/) (`/api/admin/schema/*`) committet dieselbe Bearbeitung in Ihr Repository und wendet dann das DDL an; es listet die Bearbeitungen auf und zeigt, was der Server ablehnt. Wie eine Tabelle im Panel *aussieht*, ist Teil keines von beiden: Labels, Icons und Ansichten werden als Einstellungen des Panels gespeichert oder in `frontend/src/cms/` geschrieben.

In jedem Fall ist das Ergebnis das TypeScript, das ein Entwickler von Hand schreiben würde, in einer Datei, die Sie überprüfen und committen.

## Schemagenerierungs-Pipeline

Ihre Tabellen werden einmal eingelesen und zweimal ausgegeben – als ein Drizzle-Schema, über das der laufende Server Abfragen durchführt, und als SQL, das die von Ihnen beabsichtigte Datenbank beschreibt. Anhand dieses SQL wird die Datenbank von [Atlas](https://atlasgo.io) abgeglichen, welches die Differenz zwischen Ihrem gewünschten Schema und dem Live-Schema ermittelt und die Änderung plant:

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

`db push` ist der Entwicklungs-Workflow; `db generate` + `db migrate` ist der überprüfbare Workflow und derjenige, der in der Produktion verwendet werden sollte. Beide nutzen dasselbe generierte SQL, sodass keine Unstimmigkeiten darüber entstehen können, was Ihre Tabellen bedeuten, und beide schreiben es vor dem Lesen frisch aus den Tabellen, sodass keine Kopie in Ihrem Repository veraltet. Die Migrationen sind das, was Sie committen. Siehe [Schema Generation](/docs/cli/schema) für alle Flags.

### Beispiel

Gegeben sei diese Tabelle:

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

Corabase generiert dieses Drizzle-Schema – die gesamte Datei, inklusive Standard-Policies und allem:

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

Drei Dinge darin sind einen zweiten Blick wert. Die `id`-Spalte: Die Datenbank füllt sie mit einer UUID (`gen_random_uuid()::text`), sodass eine über das Admin-Panel, die REST-API oder das SDK erstellte Zeile keinen eigenen Schlüssel benötigt, und ein dennoch übergebener Schlüssel wie angegeben verwendet wird. Der `pgPolicy`-Block: `rls: "admin-only"` aktiviert Row-Level-Security und generiert nur die Basis-Policies, die sicherstellen, dass der vertrauenswürdige Server-Kontext und die `admin`-Rolle lesend darauf zugreifen können – und sonst niemand; siehe [Row-level security](/docs/collections/security-rules). Und `active`, das den von Ihnen geschriebenen Wert `.default(true)` als **Spalten**-Standardwert übernimmt: Ein literaler Standardwert kompiliert zu einem echten `DEFAULT`, sodass auch eine über die REST-API, ein Seed-Skript oder `psql` eingefügte Zeile diesen erhält, nicht nur eine im Admin-Panel eingegebene.

Und dieses SQL, das Atlas als Soll-Zustand übergeben wird:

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

Policies, Suchspalten, Vektorindizes und `updated_at`-Trigger werden in eigene Dateien geschrieben und von der CLI eigenständig angewendet – Atlas verwaltet keines dieser vier Elemente.

## Sicherheit & nicht gemappte Datenbankobjekte

<span class="since-badge" data-since="0.42">Seit 0.42</span> Wenn Corabase das Datenbankschema aktualisiert, ordnet es die von Ihnen deklarierten Tabellen den Datenbanktabellen zu. Um sicherzustellen, dass **nicht zugeordnete Datenbankobjekte (z. B. Tabellen, Views, Enums) niemals gelöscht oder geändert werden**, implementiert Corabase mehrere Sicherheitsebenen:

1. **Ausschluss nicht zugeordneter Tabellen**: Vor jedem Push listet die CLI jede Tabelle und View in der Datenbank auf und übergibt Atlas ein `--exclude` für jede, auf die keine deklarierte Tabelle (oder die Verbindungstabelle/Junction einer deklarierten Tabelle) verweist, sodass Atlas niemals eine Änderung daran plant. Wenn die Datenbank nicht gelesen werden kann, bricht der Push ab, anstatt mit einer unvollständigen Liste fortzufahren.
2. **Nicht deklarierte Schemas**: Das `cora`-Schema (RLS-Hilfsfunktionen und die Views, durch die `cora.<table>` weiter antwortet), das `corabase`-Schema (Auth-Tabellen, Revisions-Tabelle von Atlas), sofern Sie dort keine Tabelle deklarieren – dann wird es Objekt für Objekt ausgeschlossen, die eigenen Tabellen des Frameworks per Name –, jedes `auth`-Schema und jedes andere Schema, in dem sich keine deklarierte Tabelle befindet – etwa das einer anderen Anwendung oder `storage`, `realtime` und `extensions` einer Supabase-Datenbank –, werden vollständig ausgeschlossen, sodass ein Push niemals ein `DROP SCHEMA … CASCADE` planen kann. Ein Enum- (oder Domain-)Typ, der von der Spalte einer nicht zugeordneten Tabelle verwendet wird, wird ebenfalls ausgeschlossen, es sei denn, eine deklarierte Tabelle verwendet ihn auch.
3. **Objekte, die Atlas nicht modellieren kann**: Suchspalten, Vektorindizes und Trigger werden ebenfalls von Atlas ausgeschlossen und aus ihren eigenen generierten Dateien angewendet.
4. **Schutz vor destruktiven Änderungen**: `cora db push` führt den Plan zunächst als Testlauf (Dry-Run) aus. Eine Anweisung, die Daten zerstört – eine gelöschte Spalte oder Tabelle, eine verlustbehaftete Typänderung –, stoppt den Push: Im Terminal werden Sie aufgefordert, `yes` einzugeben, und ohne interaktives Terminal (CI, Skripte, Agenten) verweigert der Befehl die Ausführung, es sei denn, Sie übergeben `--allow-destructive`.
5. **Index-Besitz nach Namen**: Indizes sind das einzige Objekt, das *auf* einer zugeordneten Tabelle liegt, sodass die Tabellenfilterung sie nicht schützen kann – und früher plante ein Push `DROP INDEX` für jeden Index, der im Soll-Zustand fehlte, was jeden handgeschriebenen Index betraf. Corabase benennt die generierten Indizes nun nach dem Schema `<table>_<columns>_ix_<7 hex>` (`_ux_` bei Eindeutigkeit), ein Format, das kein anderer Namensgenerator hier erzeugt, und schließt alles andere namentlich aus dem Diff aus. Ein manuell erstellter Index oder ein über Introspektion hinzugefügter Index wird niemals angetastet; eine gelöschte Deklaration wird weiterhin entfernt, was dem beabsichtigten Verhalten entspricht. Siehe **[Indexes](/docs/backend/indexes)**.

## Nächste Schritte

- **[Tables](/docs/schema/)** – Alle `defineTable`-Optionen
- **[Columns](/docs/schema/columns/)** – Detaillierte Spaltentyps-Zuordnungen
- **[Indexes](/docs/backend/indexes)** – Deklarieren der für Ihre Abfragen benötigten Indizes
