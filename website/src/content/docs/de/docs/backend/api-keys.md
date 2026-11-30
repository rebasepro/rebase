---
sourceHash: 2770d83ffa857f4d
title: API-Schlüssel
sidebar_label: API-Schlüssel
description: "Langlebige Schlüssel für Skripte, CI, Agenten und Integrationen: Service-Schlüssel und persönliche Schlüssel, die Scopes, die sie besitzen, wie sie mit Row-Level Security zusammenspielen und die Routen, die sie verwalten."
---

## API-Schlüssel

Ein API-Schlüssel ist ein langlebiges Bearer-Credential, `rk_live_…`, für einen
Aufrufer, der keine Person in einem Browser ist: ein Skript, ein CI-Job, ein Agent,
ein MCP-Client, ein anderer Dienst. Was ein Schlüssel tun darf, ist eine Liste von
[Scopes](/docs/backend/roles-and-scopes/), wie etwa `data:read:orders` oder `cron:write`.

Es gibt zwei Arten:

- Ein **Service-Schlüssel** ist die projekteigene Maschinenidentität. Er agiert als
  `api-key:<id>`, nicht als Person. Jeder mit `keys:write` verwaltet sie unter
  `/api/admin/api-keys`.
- Ein **persönlicher Schlüssel** agiert als das Konto, das ihn erstellt hat. Jedes
  Konto verwaltet seine eigenen Schlüssel unter `/api/auth/keys`, sofern die App diese
  aktiviert.

### Verwendung eines Schlüssels

Senden Sie ihn als Bearer-Token, ähnlich wie ein Access-Token. `$API_URL` ist die
Adresse Ihres Backends: das, was `corabase dev` ausgegeben hat, oder die URL Ihres
Deployments.

```bash
curl "$API_URL/api/data/orders" \
  -H "Authorization: Bearer rk_live_abc123..."
```

Derselbe Schlüssel funktioniert für die REST-API, den Storage, benutzerdefinierte
Funktionen, die Admin-Bereiche, die seine Scopes abdecken, das Realtime-WebSocket
und den [`/mcp`-Endpunkt](/docs/ai/remote-mcp/).

## Service-Schlüssel

### Einen Service-Schlüssel erstellen

Ein Service-Schlüssel benötigt einen Namen und mindestens einen Scope.

```bash
# CLI: talks to the backend with the service key from .env
corabase api-keys create --name "Order sync" --scopes data:read:orders,data:write:orders

# REST: needs keys:write
curl -X POST "$API_URL/api/admin/api-keys" \
  -H "Authorization: Bearer $CORABASE_SERVICE_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Order sync",
    "scopes": ["data:read:orders", "data:write:orders"]
  }'
```

Oder mit dem Client-SDK:

```ts
const { key } = await client.apiKeys.createKey({
    name: "Order sync",
    scopes: ["data:read:orders", "data:write:orders"],
    expires_at: "2027-01-01T00:00:00.000Z"
});
console.log(key.key); // the only time the plaintext is returned
```

Die Antwort enthält den vollständigen Klartext-Schlüssel (`rk_live_...`) **genau einmal**.
Speichern Sie ihn sofort.

| Feld | Typ | Beschreibung |
|---|---|---|
| `name` | `string` | Eine Bezeichnung für Menschen |
| `scopes` | `string[]` | Was der Schlüssel tun darf. Mindestens einer |
| `roles` | `string[]` | RLS-Rollen, unter denen der Schlüssel neben `service` ausgeführt wird. Optional |
| `rate_limit` | `number \| null` | Anfragen pro 15-Minuten-Fenster. `null` oder nicht angegeben verwendet den Standardwert des Servers für API-Schlüssel, 1000. Siehe [Rate limit](#rate-limit) |
| `expires_at` | `string \| null` | ISO-8601-Ablaufdatum. Wenn nicht angegeben, läuft er nie ab |

### Scopes und RLS: zwei unabhängige Kontrollstufen

Eine mit einem Schlüssel getätigte Anfrage durchläuft zwei Prüfungen, und beide müssen
sie erlauben:

1. **Die Scopes des Schlüssels**, geprüft von der Route: `data:write:orders` erlaubt
   dem Schlüssel, `orders` zu schreiben und sonst nichts.
2. **Row-Level Security**, geprüft von der Datenbank. Ein Schlüssel umgeht diese
   niemals. Ein Service-Schlüssel wird als `uid: "api-key:<id>"` mit der Rolle
   `service` ausgeführt, zuzüglich aller `roles`, die ihm zugewiesen wurden.
   Owner-Regeln (`owner_id = rebase.uid()`) treffen niemals auf ihn zu.

Ein Schlüssel mit `data:read` kann daher trotzdem leere Ergebnisse erhalten. Das ist
die Funktionsweise von RLS und kein Fehler. Gewähren Sie der Rolle `service` Zugriff
in den `rls`-Regeln der Tabelle oder weisen Sie dem Schlüssel die Rolle `admin` zu.

#### Ein Service-Schlüssel liest null Zeilen, bis eine Regel `service` gewährt

Dies ist der Schritt, der einen korrekt berechtigten Schlüssel defekt erscheinen lässt.
Die RLS-Policy, die Corabase standardmäßig zu jeder Tabelle hinzufügt, kompiliert zu:

```sql
(SELECT (rebase.uid() IS NULL) OR (string_to_array(rebase.roles(), ',') && ARRAY['admin']))
```

Das ist der Server-Kontext oder ein Administrator. Ein Service-Schlüssel ohne die
Rolle `admin` trifft auf keinen der beiden Zweige zu. Bei einer Tabelle, deren `rls`
auf `"admin-only"` gesetzt ist, ist die Anfrage mit einem leeren Ergebnis erfolgreich,
ohne dass ein Fehler den Grund erklärt. Gewähren Sie die Rolle explizit in den
`rls`-Regeln der Tabelle:

```ts
rls: [
    { operation: "select", roles: ["service"], using: "true" }
]
```

Da `rebase.uid()` die ID des Schlüssels enthält, kann eine Regel Zeilen auch auf
einen bestimmten Schlüssel beschränken:

```ts
rls: [
    {
        operation: "select",
        condition: policy.compare(policy.authUid(), "eq", policy.literal("api-key:<id>"))
    }
]
```

#### Die Rolle `admin`

`roles: ["admin"]` (`--roles admin` im CLI) sorgt dafür, dass der Schlüssel auch
als RLS-Rolle `admin` ausgeführt wird, sodass er die Standard-Admin-Policies jeder
Tabelle erfüllt, die diese beibehält. Diese Policies decken `SELECT`, `INSERT`,
`UPDATE` und `DELETE` ab, sodass Row-Level Security die Lese-, Schreib- oder
Löschvorgänge des Schlüssels nicht einschränkt: Er kann jede Zeile lesen, ändern
und löschen, die seine Scopes erreichen. Die Rolle besteht auch die Admin-Prüfungen
außerhalb der Datenbank: `requireAdmin` in
[benutzerdefinierten Funktionen](/docs/backend/custom-functions/) und die
Schreibvorgänge im Storage, die Admins vorbehalten sind. Sie gewährt keinen Scope:
Der Schlüssel erreicht weiterhin nur das, was in seinen `scopes` aufgeführt ist.

Ein Ersteller kann einem Schlüssel nur Rollen zuweisen, die er selbst besitzt, es
sei denn, er ist ein Administrator.

### Vollzugriff für CI und Migrationen

`--full-access` verleiht dem Schlüssel jeden Scope, den sein Ersteller besitzt,
abzüglich `keys:read` und `keys:write`, die kein Schlüssel besitzen darf. Über
das CLI, welches den Service-Schlüssel verwendet, ist dies jeder Scope der Data-Plane
und der Admin-Plane. Fügen Sie `--roles admin` hinzu, und Row-Level Security schränkt
nicht mehr ein, welche Zeilen gelesen, geändert oder gelöscht werden:

```bash
corabase api-keys create -n "CI" --full-access --roles admin --expires-in 90
```

Das ist die passende Form für CI, Migrationen und vertrauenswürdige First-Party-Tools.
Für einen Agenten ist dies nicht die richtige Wahl.

### Rate limit

Das `rate_limit` eines Schlüssels gibt an, wie viele Anfragen er in einem
15-Minuten-Fenster stellen darf, und jeder Zugangspunkt zählt in denselben Bucket,
`api-key:<id>`:

- seine HTTP-Anfragen an die Daten-, Storage- und Funktions-APIs;
- seine Daten-Frames auf dem Realtime-Socket: Abrufe, Zählungen, Speicher- und
  Löschvorgänge sowie Abonnements und Kanalverlaufsanfragen jenseits des jeweiligen
  Socket-[Kontingents](/docs/backend/realtime/#what-a-write-costs-and-the-limits);
- seine Anfragen an [`/mcp`](/docs/ai/remote-mcp/).

Ohne ein `rate_limit` enthält der Bucket den Standardwert des Servers für API-Schlüssel,
1000. Ein persönlicher Schlüssel hat kein eigenes `rate_limit` und zählt in seinem
eigenen Bucket mit diesem Standardwert. Nach Überschreiten des Limits antwortet eine
HTTP-Anfrage mit `429` und ein Socket-Frame mit `RATE_LIMITED`.

Die Admin-Routen unter `/api/admin` und die Admin-Nachrichten des Sockets, wie etwa
die des SQL-Editors, unterliegen keiner Ratenbegrenzung.

Ein Administrator, der einen Schlüssel simuliert („Zugriff simulieren“,
`x-rebase-simulate-api-key-id`), verbraucht sein eigenes Kontingent, nicht das
des Schlüssels: Die Integration, die mit diesem Schlüssel läuft, behält ihr gesamtes
Budget. Das Simulieren oder Nachahmen eines Benutzers wird dem Administrator auf
dieselbe Weise angerechnet.

## Persönliche Schlüssel

Ein persönlicher Schlüssel agiert **als sein Eigentümer**: mit dessen UID und dessen
Rollen, wie sie zum Zeitpunkt der jeweiligen Anfrage vorliegen. Owner-Regeln greifen
bei ihm, sodass er genau das liest, was auch sein Eigentümer lesen würde – eingeschränkt
durch seine Scopes. Er eignet sich für eigene Skripte einer Person, ein CLI auf ihrem
Laptop oder ein Tool, das sie mit ihrem eigenen Konto verbindet.

Sie sind standardmäßig deaktiviert, da jeder von ihnen ein langlebiges Credential
für ein Konto darstellt. Aktivieren Sie sie im `auth`-Block der
[Benutzertabelle](/docs/schema/auth-table/):

```typescript
// backend/schema/users.ts
import { defineAuthTable, col } from "@corabase/server/schema";

export const users = defineAuthTable("users", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        email: col.text().notNull().unique()
    },
    rls: "admin-only",
    auth: { personalKeys: true }
});
```

Anschließend verwaltet ein angemeldetes Konto seine eigenen Schlüssel:

```ts
const { key } = await client.personalKeys.createKey({
    name: "My laptop",
    scopes: ["data:read", "functions:invoke:export"]
});
console.log(key.key); // shown once

const { keys } = await client.personalKeys.listKeys();
await client.personalKeys.revokeKey(keys[0].id);
```

Dasselbe über REST. `$ACCESS_TOKEN` ist das eigene Access-Token des Kontos aus der
Anmeldung:

```bash
curl -X POST "$API_URL/api/auth/keys" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "My laptop", "scopes": ["data:read"] }'
```

Ein persönlicher Schlüssel akzeptiert `name`, `scopes` und `expires_at`. Er enthält
keine `roles`, da er mit den Rollen seines Eigentümers ausgeführt wird, und kein
`rate_limit`. Das Senden von beidem führt zu einem `400 INVALID_INPUT`.

Was ein persönlicher Schlüssel besitzt, sind seine Scopes, reduziert auf das, was sein
Eigentümer **im Moment** besitzt. Entzieht man dem Eigentümer eine Rolle, wird jeder
von ihm erstellte Schlüssel entsprechend eingeschränkt. Wird das Konto gelöscht,
funktionieren auch seine Schlüssel nicht mehr. Wird `personalKeys` deaktiviert,
funktionieren alle persönlichen Schlüssel ebenfalls nicht mehr. Und bei einem Konto,
dessen E-Mail-Adresse noch nicht verifiziert wurde, widerruft der erste Nachweis der
Adresse (ein Magic Link, ein E-Mail-Code, ein Passwort-Reset, ein Authentifizierungsanbieter,
der dafür bürgt) jeden zuvor erstellten Schlüssel: Jemand anderes könnte die Adresse
registriert haben. Siehe
[Konto-Verknüpfung](/docs/backend/authentication/#account-linking-across-sign-in-methods).

Nur ein Konto kann persönliche Schlüssel besitzen. Ein API-Schlüssel, der
Service-Schlüssel und eine Gastsitzung werden abgelehnt:
`403 API_KEY_SELF_MANAGEMENT_FORBIDDEN` bei einem Schlüssel,
`403 PERSONAL_KEY_NEEDS_ACCOUNT` bei den anderen beiden. Wenn das Feature deaktiviert
ist, antwortet jede Route mit `403 PERSONAL_KEYS_DISABLED`.

## Was die einzelnen Scopes abdecken

### Daten

`data:read`, `data:write` und `data:delete`, allgemein oder auf eine einzelne
Tabelle beschränkt (`data:read:posts`). Die Operation leitet sich aus der
HTTP-Methode ab: `GET`, `HEAD` und `OPTIONS` lesen, `POST`, `PUT` und `PATCH`
schreiben, `DELETE` löscht. `POST /api/data/:slug/bulk/delete` zählt als
Löschvorgang, obwohl es ein `POST` ist.

Bei einem verschachtelten Pfad wird die Operation gegen die Tabelle geprüft, an der
der Pfad endet, und jede Tabelle, die er durchläuft, erfordert `data:read`. Einem
Schlüssel, der nur `data:read:posts` besitzt, wird `/api/data/authors/1/posts`
verweigert, bis er auch `authors` lesen darf.

### Storage

`storage:read` listet auf und lädt herunter. `storage:write` lädt hoch und erstellt
Ordner und deckt jeden Schritt eines fortsetzbaren (TUS-)Uploads ab, einschließlich
der Offset-Prüfung und des Abbruchs. `storage:delete` löscht. Das Ziel ist eine
Storage-Quell-ID. Die ID der Standardquelle lautet `(default)`, sodass
`storage:read:(default)` nur die Standardquelle liest und `storage:write:avatars`
in eine Quelle namens `avatars` schreibt. Nach der Scope-Prüfung wird
[`storageAuthorize`](/docs/backend/storage-authorization/) weiterhin mit der
Identität des Schlüssels ausgeführt.

### Funktionen

`functions:invoke` ruft jede benutzerdefinierte Funktion auf.
`functions:invoke:<name>` ruft eine bestimmte auf. Das Auflisten der Funktionen unter
`GET /api/functions` erfordert den allgemeinen Scope.

Geben Sie `functions:invoke` keinem Schlüssel, der nur lesenden Zugriff haben soll.
Eine Funktion ist Code und kann Schreiboperationen durchführen. Innerhalb einer
Funktion lesen `getScopes(c)` und `hasScope(c, …)` aus, was der Schlüssel besitzt,
und eine App kann eigene Scopes deklarieren, die eine Funktion prüfen kann. Siehe
[Benutzerdefinierte Funktionen](/docs/backend/custom-functions/#scopes-and-app-scopes).

### Admin-Bereiche

Ein Scope der Admin-Plane auf einem Schlüssel ermöglicht den Zugriff auf diesen
Bereich. Ein Scheduler, der Cron-Jobs auslöst, benötigt `cron:write`. Ein Log-Shipper
benötigt `logs:read`. Ein Backup-Job benötigt `backups:read`. Der
[Endpunkt-Index](/docs/backend/endpoints/#admin) listet die Scopes auf, die jede
Route erfordert.

`keys:read` und `keys:write` können niemals einem Schlüssel zugewiesen werden. Ein
Schlüssel, der Schlüssel verwalten könnte, könnte seinen eigenen Nachfolger erzeugen
oder seine eigenen Rechte erweitern. Jede Anfrage an die Schlüssel-Routen, die mit
einem Schlüssel getätigt wird, wird mit `403 API_KEY_SELF_MANAGEMENT_FORBIDDEN`
abgewiesen. Verwalten Sie Schlüssel als Person mit `keys:write` oder mit dem
Service-Schlüssel.

### Realtime

Ein Schlüssel authentifiziert auch das WebSocket: Senden Sie ihn in der
`AUTHENTICATE`-Nachricht. Abrufe und Abonnements erfordern `data:read` für ihre
Tabelle, Speicherungen `data:write`, Löschungen `data:delete`. Ein Abonnement für
einen verschachtelten Pfad erfordert den allgemeinen Scope. Channels (Broadcast und
Presence) sind für Schlüssel unzulässig. Der SQL-Editor und Branch-Nachrichten
erfordern `database:read` oder `database:write`.

## Agenten und MCP-Server

Ein Agent sollte den am *stärksten eingeschränkten* Schlüssel erhalten, der für seine
Aufgabe ausreicht. Beginnen Sie mit spezifischen Scopes und setzen Sie ein
Ablaufdatum:

```bash
corabase api-keys create -n "My Agent" --scopes data:read:articles --expires-in 30
```

Lassen Sie `data:delete` weg, wenn der Agent bearbeiten, aber nicht löschen können
soll. `delete` ist genau aus diesem Grund von `write` getrennt.

## Erstellungsregeln

Jeder Schlüssel wird anhand der Rechte desjenigen geprüft, der ihn erstellt – auf
beiden Routen auf dieselbe Weise:

| Ablehnung | Wann |
|---|---|
| `400 INVALID_SCOPES` | Ein Scope ist fehlerhaft, unbekannt oder enthält ein Ziel, das er nicht unterstützt. `details.validScopes` listet die Scopes auf, die ein Schlüssel besitzen darf. `keys:*` ist ausgenommen, da kein Schlüssel diesen besitzen darf |
| `400 UNKNOWN_SCOPE_TARGET` | Ein Ziel benennt eine Tabelle, eine Storage-Quelle oder eine Funktion, die von diesem Backend nicht bereitgestellt wird |
| `400 KEY_MANAGEMENT_SCOPE` | `keys:read` oder `keys:write` wurde angefordert |
| `403 SCOPE_EXCEEDS_CREATOR` | Ein Scope, den der Ersteller nicht besitzt. Ein Schlüssel besitzt niemals mehr Rechte als das Konto, das ihn erstellt hat |
| `403 ROLE_EXCEEDS_CREATOR` | Eine Service-Schlüssel-Rolle, die der Ersteller nicht besitzt, wenn der Ersteller kein Administrator ist |
| `400 INVALID_ROLE` | Ein Rollenname ist leer oder enthält `,` `{` `}` `"` `\` oder ein Steuerzeichen, was von RLS als andere Rollen interpretiert werden würde |
| `403 KEY_OUTRANKS_CALLER` | Bei einer Änderung (`PUT`) oder einem Widerruf (`DELETE`): Der Schlüssel besitzt bereits eine Rolle oder einen Scope, den der Aufrufer nicht besitzt, und der Aufrufer ist kein Administrator |

Eine Anfrage, für die dem Schlüssel selbst ein Scope fehlt, wird mit `403 SCOPE_MISSING`
beantwortet, wobei der erforderliche Scope in `details.requiredScope` angegeben ist.
Siehe [Fehlercodes](/docs/backend/errors/#authentication-and-accounts).

## Schlüssel verwalten

| Methode | Pfad | Erfordert |
|---|---|---|
| `GET` | `/api/admin/api-keys` | `keys:read` |
| `GET` | `/api/admin/api-keys/:id` | `keys:read` |
| `POST` | `/api/admin/api-keys` | `keys:write` |
| `PUT` | `/api/admin/api-keys/:id` | `keys:write`. Ändert `name`, `scopes`, `roles`, `rate_limit` oder `expires_at` nach denselben Regeln wie bei der Erstellung |
| `DELETE` | `/api/admin/api-keys/:id` | `keys:write`. Widerruft |
| `GET` | `/api/auth/keys` | Ein Konto: seine eigenen persönlichen Schlüssel |
| `POST` | `/api/auth/keys` | Ein Konto bei aktiviertem `personalKeys` |
| `DELETE` | `/api/auth/keys/:id` | Ein Konto: widerruft einen seiner eigenen Schlüssel |

Jede Route gibt Schlüssel maskiert zurück: `key_prefix`, niemals den Hash. Jeder
Schlüssel meldet seine Art (`kind`, `service` oder `personal`), seine `scopes`,
seine `roles` und bei einem persönlichen Schlüssel seine `owner_uid`.

Das CLI unterstützt Service-Schlüssel: `corabase api-keys list`, `get`, `create`,
`revoke` sowie `scopes`, welches jeden dem Backend bekannten Scope auflistet.
Siehe die [CLI-Referenz](/docs/cli/#corabase-api-keys). Es authentifiziert sich mit
`CORABASE_SERVICE_KEY` aus `.env` und sendet diesen nur an den Server, den
`corabase dev` für dieses Projekt ausführt; ist dieser Server gestoppt, wird nichts
gesendet. Für einen Server, der auf andere Weise ausgeführt wird, wie etwa
`corabase start` oder ein Container, setzen Sie `CORABASE_BASE_URL` auf dessen Adresse
([die eigene Umgebung des CLI](/docs/getting-started/configuration/#the-clis-own-environment)).

## Vor der Einführung von Scopes erstellte Schlüssel

Schlüssel, die vor der Einführung von Scopes erstellt wurden, enthalten eine
`permissions`-Liste und ein `admin`-Flag. Beim Start weist der Store jedem
Schlüssel die Scopes zu, die er nun besitzt. Keine Rechte werden erweitert; wo
eine alte Berechtigung keine exakte Entsprechung hat, wird sie eingeschränkt:

| Alte Berechtigung | Heutige Scopes |
|---|---|
| `{ "collection": "posts", "operations": ["read", "write"] }` | `data:read:posts`, `data:write:posts` |
| `"*"` | `data:<op>` und `storage:<op>` für jede Operation, plus `functions:invoke`, falls `write` vorhanden war |
| `"storage"` | `storage:<op>` für jede Operation |
| `"functions"` | `functions:invoke`, nur falls `write` vorhanden war |
| `"functions/<name>"` | `functions:invoke:<name>`, nur falls `write` vorhanden war |
| `admin: true` | die Rolle `admin`, plus `users:read`, `users:write`, `schema:read`, `schema:write`, `backups:read`, `cron:read`, `cron:write`, `logs:read` |

Das Secret ändert sich nicht, sodass bestehende Integrationen weiterhin
funktionieren. Zwei Berechtigungen werden eingeschränkt:

- Eine Funktionsberechtigung ohne `write` verfällt vollständig. Ein `GET` zählte
  früher als Lesevorgang, aber eine Funktion ist Code, und ihr Aufruf ist kein
  reiner Lesevorgang.
- Ein Admin-Schlüssel erhält kein `database:*`, worauf er zuvor nie Zugriff hatte,
  und kein `keys:*`, was kein Schlüssel besitzen darf.

Die alten Spalten `permissions` und `admin` bleiben erhalten, sodass ein Rollback
auf eine ältere Runtime deren Schlüssel weiterhin lesen kann. Eine Anfrage, die
`permissions` oder `admin` anstelle von `scopes` sendet, wird mit `400 INVALID_INPUT`
abgewiesen.

## Nächste Schritte

- [Rollen und Scopes](/docs/backend/roles-and-scopes/): Alle Scopes und wie Rollen sie enthalten
- [Endpunkt-Index](/docs/backend/endpoints/): Die Scopes, die jede Route erfordert
- [Sicherheitsregeln (RLS)](/docs/collections/security-rules/): Was die Datenbank zusätzlich zu den Scopes eines Schlüssels durchsetzt
