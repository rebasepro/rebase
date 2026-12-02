---
sourceHash: cb87c680c18842a2
title: Endpunkt-Index
sidebar_label: Endpunkt-Index
description: Jede HTTP-Route, die ein Corabase-Backend bereitstellt – Daten, Auth, Speicher, Admin, Meta – mit dem jeweiligen Gate und der Seite, die sie erklärt.
---

Jede Route, die der Server bereitstellt, in einer Tabelle – zusammen mit den Voraussetzungen, um sie zu erreichen.

Die Pfade setzen den Standard-`basePath` von `/api` voraus; `CORABASE_BASE_PATH` verschiebt alle
gemeinsam. `/health`, `/livez` und `/metrics` liegen bewusst außerhalb,
da ein Orchestrator `/health` abfragt und den Basispfad nicht kennen
muss. `/health` ist *auch* darunter gemountet, sodass `/api/health` auf dieselbe
Weise antwortet, anstatt genau in dem Moment einen 404-Fehler zu liefern, in dem jemand prüft, ob der Server
erreichbar ist.

Ein Gate – `tooling/scripts/docs-verify/check-endpoint-index.mjs` – gleicht diese
Tabelle mit den vom Quellcode registrierten Routen ab, sodass keine neue Oberfläche hinzugefügt
werden kann, ohne hier aufgeführt zu werden.

## Gates

| Gate | Bedeutung |
|---|---|
| **none** | Nicht authentifiziert. Jeder, der den Host erreichen kann, kann diesen Endpunkt aufrufen |
| **session** | Ein angemeldeter Aufrufer: ein Zugriffstoken oder ein für die Operation autorisierter API-Schlüssel |
| **`resource:action`** | Ein Aufrufer, der über diesen [Scope](/docs/backend/roles-and-scopes/) verfügt: ein Admin, eine Person, deren Rolle ihn deklariert, ein damit erstellter API-Schlüssel oder der Service-Schlüssel |
| **RLS** | Authentifiziert, und die Datenbank entscheidet dann Zeile für Zeile – siehe [Security Rules](/docs/collections/security-rules/) |
| **dev** | Nur außerhalb der Produktionsumgebung bereitgestellt |

## Daten

Wird pro Tabelle generiert, sodass die Pfade Ihre Slugs anstelle einer festen
Liste enthalten. `:slug` ist der Slug einer Tabelle (ihr Name, es sei denn, `defineTable` legt `slug` fest).

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `GET` | `/api/data/:slug` | RLS | [Abfragen](/docs/backend/filtering/) |
| `POST` | `/api/data/:slug` | RLS | [REST-API](/docs/backend/api/) |
| `POST` | `/api/data/:slug/query` | RLS | Die Auflistung, Abfrageparameter im Body – [Abfragen, die zu lang für eine URL sind](/docs/backend/vector-search/#queries-too-long-for-a-url) |
| `GET` | `/api/data/:slug/count` | RLS | [Abfragen](/docs/backend/filtering/) |
| `POST` | `/api/data/:slug/count` | RLS | Die Anzahl, Abfrageparameter im Body – [Abfragen, die zu lang für eine URL sind](/docs/backend/vector-search/#queries-too-long-for-a-url) |
| `GET` | `/api/data/:slug/aggregate` | RLS | [REST-API](/docs/backend/api/#rest-endpoints) |
| `POST` | `/api/data/:slug/refresh` | `view.roles` | Eine materialisierte View neu berechnen, bei Views, die materialisiert sind – [Views](/docs/collections/views/#materialized-views) |
| `GET` | `/api/data/:slug/:id` | RLS | [REST-API](/docs/backend/api/) |
| `PATCH` | `/api/data/:slug/:id` | RLS | [REST-API](/docs/backend/api/) |
| `PUT` | `/api/data/:slug/:id` | RLS | Veralteter Alias für `PATCH` – derselbe partielle Schreibvorgang, antwortet mit `Deprecation: true` |
| `DELETE` | `/api/data/:slug/:id` | RLS | [REST-API](/docs/backend/api/) |
| `POST` | `/api/data/:slug/bulk` | RLS | Mehrere Zeilen einfügen, optionales Upsert – [REST-API](/docs/backend/api/) |
| `PATCH` | `/api/data/:slug/bulk` | RLS | Mehrere Zeilen anhand der ID aktualisieren – [REST-API](/docs/backend/api/) |
| `POST` | `/api/data/:slug/bulk/delete` | RLS | Mehrere Zeilen anhand der ID löschen – [REST-API](/docs/backend/api/) |
| `POST` | `/api/data/_batch` | RLS | Tabellenübergreifendes Schreiben in einer einzigen Transaktion – [Schreiben über REST](/docs/backend/writes/#cross-table-batches) |
| `GET` | `/api/data/:slug/:id/history` | RLS | [Entitätshistorie](/docs/backend/history/) |
| `POST` | `/api/data/:slug/:id/history/:historyId/revert` | RLS | [Entitätshistorie](/docs/backend/history/) |

`:id` ist der Schlüssel der Zeile. Bei einer Tabelle mit zusammengesetztem Schlüssel entspricht dies
dem Wert jeder Schlüsselspalte in der Reihenfolge des Schlüssels, verbunden durch `:::` (jeder Teil URL-kodiert):
Eine Tabelle mit dem Primärschlüssel `(agency_id, id)` adressiert eine Zeile als
`/api/data/proposals/<agency_id>:::<id>`. Eine Adresse mit der falschen Anzahl von
Teilen wird mit `400 COMPOSITE_KEY_ADDRESS` unter Nennung der Schlüsselspalten abgelehnt.

Zählen und Aggregation sind eigene Routen, die vor `/:id` registriert sind,
damit `aggregate` nicht als Entitäts-ID interpretiert wird. `?select=` und `?groupBy=` sind
deren Parameter, wobei `select` bei `/aggregate` erforderlich ist.

Textsuche, Vektorsuche, das Einbinden von Relationen und die Feldauswahl *sind* Abfrageparameter
bei `GET /api/data/:slug` anstelle von Routen – `searchString`,
`vector_search`, `include`, `fields`. Siehe [REST-API](/docs/backend/api/).

Ein Projekt, das keine Tabellen deklariert und keine introspektiert, liefert unter diesem
Präfix ein einziges `404 NO_TABLES` aus. Siehe [Nur Backend](/docs/getting-started/headless/).

## Auth

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `GET` | `/api/auth/config` | none | Was der Anmeldebildschirm anbieten kann: Registrierung, Passwort-Reset, Magic-Link, E-Mail-Codes, Gast-Anmeldung, OAuth-Provider und ob die Ersteinrichtung des Admins noch aussteht |
| `POST` | `/api/auth/register` | none | [Authentifizierung](/docs/backend/authentication/) |
| `POST` | `/api/auth/login` | none | [Auth-Endpunkte](/docs/backend/auth-endpoints/) |
| `POST` | `/api/auth/refresh` | none (ein Refresh-Token) | [Auth-Endpunkte](/docs/backend/auth-endpoints/) |
| `POST` | `/api/auth/logout` | session | [Auth-Endpunkte](/docs/backend/auth-endpoints/) |
| `GET` | `/api/auth/me` | session | [Auth-Endpunkte](/docs/backend/auth-endpoints/) |
| `PATCH` | `/api/auth/me` | session | [Auth-Endpunkte](/docs/backend/auth-endpoints/) |
| `GET` | `/api/auth/sessions` | session | [Auth-Endpunkte](/docs/backend/auth-endpoints/) |
| `DELETE` | `/api/auth/sessions` | session | Widerruft jede andere Sitzung |
| `DELETE` | `/api/auth/sessions/:id` | session | Widerruft eine Sitzung |
| `POST` | `/api/auth/forgot-password` | none | [Authentifizierung](/docs/backend/authentication/) |
| `POST` | `/api/auth/reset-password` | none (ein Reset-Token) | [Authentifizierung](/docs/backend/authentication/) |
| `POST` | `/api/auth/change-password` | session | [Authentifizierung](/docs/backend/authentication/) |
| `POST` | `/api/auth/change-email` | session | Sendet einen Bestätigungslink an die neue Adresse – [Ändern einer E-Mail-Adresse](/docs/backend/auth-endpoints/#changing-an-email-address) |
| `POST` | `/api/auth/confirm-email-change` | none (ein Link-Token) | Überträgt das Konto auf die neue Adresse – [Ändern einer E-Mail-Adresse](/docs/backend/auth-endpoints/#changing-an-email-address) |
| `POST` | `/api/auth/send-verification` | session | [Authentifizierung](/docs/backend/authentication/) |
| `GET` | `/api/auth/verify-email` | none (ein Verifizierungstoken) | [Authentifizierung](/docs/backend/authentication/) |
| `POST` | `/api/auth/verify-email` | none (ein Verifizierungstoken und eine Sitzung oder das Passwort, um sie beizubehalten) | [E-Mail-Verifizierung](/docs/backend/email-verification/) |
| `POST` | `/api/auth/magic-link` | none | [Authentifizierung](/docs/backend/authentication/) |
| `POST` | `/api/auth/magic-link/verify` | none (ein Link-Token) | [Authentifizierung](/docs/backend/authentication/) |
| `POST` | `/api/auth/otp` | none | Einmal-Codes per E-Mail |
| `POST` | `/api/auth/otp/verify` | none (ein Code) | Einmal-Codes per E-Mail |
| `POST` | `/api/auth/device` | none | [Geräte-Anmeldung](/docs/backend/device-sign-in/). Deaktiviert, es sei denn, das Backend aktiviert sie |
| `POST` | `/api/auth/device/token` | none (ein Device-Code) | [Geräte-Anmeldung](/docs/backend/device-sign-in/): Polling des Geräts |
| `GET` | `/api/auth/device/:userCode` | session | [Geräte-Anmeldung](/docs/backend/device-sign-in/): Was die Freigabeseite anzeigt |
| `POST` | `/api/auth/device/approve` | session (`aal2` mit zweitem Faktor) | [Geräte-Anmeldung](/docs/backend/device-sign-in/) |
| `POST` | `/api/auth/device/deny` | session | [Geräte-Anmeldung](/docs/backend/device-sign-in/) |
| `POST` | `/api/auth/anonymous` | none | Gastsitzungen. Deaktiviert, außer bei `ALLOW_ANONYMOUS` |
| `POST` | `/api/auth/anonymous/link` | session (ein Gast) | Wandelt einen Gast in ein reguläres Konto um |
| `POST` | `/api/auth/find-user` | session | Deaktiviert, außer bei `AUTH_ALLOW_USER_LOOKUP` – stellt eine Angriffsfläche für Aufzählung (Enumeration) dar |
| `POST` | `/api/auth/:provider` | none | Einer pro konfiguriertem OAuth/OIDC-Provider |
| `POST` | `/api/auth/link/:provider` | session | Verknüpft einen Provider mit dem angemeldeten Konto |
| `POST` | `/api/auth/mfa/enroll` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/verify` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `GET` | `/api/auth/mfa/factors` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `DELETE` | `/api/auth/mfa/unenroll` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/recovery-codes` | session (`aal2`) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/challenge` | none (eine laufende Anmeldung) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/challenge/verify` | none (eine Challenge-ID) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `GET` | `/api/auth/scopes` | session | Jeder Scope, den dieses Backend kennt, und diejenigen, über die der Aufrufer verfügt – [Rollen und Scopes](/docs/backend/roles-and-scopes/) |
| `GET` | `/api/auth/keys` | session (ein Konto) | Die eigenen [persönlichen Schlüssel](/docs/backend/api-keys/#personal-keys) des Aufrufers |
| `POST` | `/api/auth/keys` | session (ein Konto) | Der Klartextschlüssel wird nur einmal zurückgegeben. `403 PERSONAL_KEYS_DISABLED`, es sei denn, die Auth-Tabelle setzt `auth.personalKeys` |
| `DELETE` | `/api/auth/keys/:id` | session (ein Konto) | Widerruft einen der eigenen Schlüssel des Aufrufers |
| `GET` | `/.well-known/jwks.json` | none | Das öffentliche JWKS, wenn [asymmetrisches Signieren](/docs/backend/auth-endpoints/#asymmetric-tokens-and-jwks) konfiguriert ist |

## Admin

Alles unter `/api/admin` erfordert einen Scope aus der Admin-Ebene, und jede
Oberfläche benennt ihren eigenen: `users:read` listet Konten auf, `cron:write` löst einen Job aus.
Ein Admin verfügt über alle, ebenso wie der Service-Schlüssel. Eine Person verfügt über diejenigen,
die ihre Rollen vorgeben, und ein API-Schlüssel über diejenigen, mit denen er erstellt wurde. Ein auf
eine Tabelle beschränkter Schlüssel erreicht hiervon nichts. Siehe [Rollen und Scopes](/docs/backend/roles-and-scopes/).

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `POST` | `/api/admin/bootstrap` | none, und nur solange kein Admin existiert | In der Produktionsumgebung abgelehnt – siehe [First User Bootstrap](/docs/backend/authentication/#first-user-bootstrap) |
| `GET` | `/api/admin/users` | `users:read` | Benutzerverwaltung |
| `POST` | `/api/admin/users` | `users:write` | Benutzerverwaltung. Rollen, die über die eigenen des Aufrufers hinausgehen, werden abgelehnt |
| `POST` | `/api/admin/users/import` | `users:write` | [Importiert Konten](/docs/backend/auth-endpoints/#importing-accounts) unter Beibehaltung ihrer IDs: keine E-Mail, kein Passwort, es sei denn, dessen bcrypt-Hash wird mitgeliefert, bereits vergebene IDs oder E-Mails werden übersprungen. Maximal 100 pro Anfrage. Rollen, die über die eigenen des Aufrufers hinausgehen, werden abgelehnt |
| `GET` | `/api/admin/users/pick` | `users:read`, oder Schreibzugriff auf eine Tabelle mit einer `.userId()`-Spalte | Das [Lesen der Benutzerauswahl](/docs/backend/auth-endpoints/): nur ID, Name, E-Mail und Avatar. Eine Tabelle, deren Schreibregeln reines SQL sind, zählt nicht |
| `GET` | `/api/admin/users/:uid` | `users:read` | Benutzerverwaltung |
| `PUT` | `/api/admin/users/:uid` | `users:write` | Wird für ein Konto abgelehnt, das über mehr Berechtigungen verfügt als der Aufrufer |
| `DELETE` | `/api/admin/users/:uid` | `users:write` | Wird für ein Konto abgelehnt, das über mehr Berechtigungen verfügt als der Aufrufer |
| `POST` | `/api/admin/users/:uid/reset-password` | `users:write` | Stellt ein temporäres Passwort aus |
| `DELETE` | `/api/admin/users/:uid/mfa` | `users:write` | Entfernt die zweiten Faktoren und Wiederherstellungscodes des Kontos, beendet seine Sitzungen |
| `GET` | `/api/admin/guests` | `users:read` | Gäste, am längsten nicht gesehen zuerst. `?lastSeenBefore=` grenzt sie auf das ein, was das nachfolgende Löschen erfassen würde, und `total` zählt sie |
| `DELETE` | `/api/admin/guests` | `users:write` | Löscht einen Batch der Gäste, die zuletzt vor `?lastSeenBefore=` (erforderlich) gesehen wurden. Antwortet mit `{ deleted, skipped, remaining }`. Wiederholen, solange `remaining` ungleich 0 ist, wobei `?offset=` auf die Anzahl der übersprungenen Gäste gesetzt wird. Reguläre Konten können nicht erreicht werden |
| `DELETE` | `/api/admin/guests/:uid` | `users:write` | Löscht einen Gast. Ein reguläres Konto wird mit `NOT_ANONYMOUS` abgewiesen |
| `GET` | `/api/admin/roles` | `users:read` | `admin` und die vom Projekt deklarierten Rollen mit ihren Scopes |
| `GET` | `/api/admin/api-keys` | `keys:read` | [API-Schlüssel](/docs/backend/api-keys/). Niemals ein API-Schlüssel |
| `POST` | `/api/admin/api-keys` | `keys:write` | Der Klartextschlüssel wird nur einmal bei der Erstellung zurückgegeben |
| `GET` | `/api/admin/api-keys/:id` | `keys:read` | [API-Schlüssel](/docs/backend/api-keys/) |
| `PUT` | `/api/admin/api-keys/:id` | `keys:write` | [API-Schlüssel](/docs/backend/api-keys/) |
| `DELETE` | `/api/admin/api-keys/:id` | `keys:write` | [API-Schlüssel](/docs/backend/api-keys/) |
| `GET` | `/api/admin/cron` | `cron:read` | [Cron-Jobs](/docs/backend/cron-jobs/) |
| `GET` | `/api/admin/cron/:id` | `cron:read` | [Cron-Jobs](/docs/backend/cron-jobs/) |
| `PUT` | `/api/admin/cron/:id` | `cron:write` | Einen Job aktivieren oder deaktivieren |
| `GET` | `/api/admin/cron/:id/logs` | `cron:read` | [Cron-Jobs](/docs/backend/cron-jobs/) |
| `POST` | `/api/admin/cron/:id/trigger` | `cron:write` | Einen Job jetzt ausführen. `?async=1` antwortet mit `202`, sobald er gestartet wurde – [Cron Jobs API](/docs/backend/cron-jobs-api/#example-trigger-a-job-manually) |
| `GET` | `/api/admin/backups` | `backups:read` | Backup-Übersicht |
| `GET` | `/api/admin/backups/download` | `backups:read` | Streamt ein Backup. Mit `?token=` aus einem Download-Link ist kein Header erforderlich, gilt nur für dieses Backup |
| `POST` | `/api/admin/backups/download-url` | `backups:read` | Ein Link zu einem Backup, `{ key }` → `{ url, token, expiresIn }`, 60 Sekunden gültig – [Backups](/docs/deployment/backups/#download-a-backup) |
| `POST` | `/api/admin/storage/orphans/scans` | `database:write` | Startet einen Suchlauf nach gespeicherten Dateien ohne Zeilennamen, `?storageId=&olderThanHours=`, im Hintergrund. Antwortet mit `202` und dem Datensatz des Scans: `id`, `status` (`queued`) und `runner` (`worker`, wenn es sich um einen `storage.orphans`-Job in der Job-Warteschlange handelt, `in-process`, wenn der Server ihn selbst ausführt). Der Datensatz wird in die Quelle unter dem reservierten Pfad `_rebase/maintenance/` geschrieben |
| `GET` | `/api/admin/storage/orphans/scans/:id` | `database:read` | Der Datensatz des Scans, `?storageId=`. Während er läuft: `progress` (`filesScanned`, `rowsScanned`, `collectionsScanned` von `collectionsTotal`, `unscanned`). Sobald er `completed` ist: `result`, der Bericht, den das alte `GET /orphans` lieferte. Ein Lauf, der 10 Minuten lang keine Rückmeldung gegeben hat, wird als `failed` gemeldet. `404 STORAGE_SCAN_NOT_FOUND`, wenn die Quelle keinen solchen Scan enthält |
| `DELETE` | `/api/admin/storage/orphans?scan=:id` | `database:write` | Löscht die verwaisten Dateien eines abgeschlossenen Scans im Hintergrund, `202`. Jede Datei wird erneut gegen jede Zeile und jeden Historien-Eintrag geprüft und unmittelbar vor dem Löschen nochmals abgefragt. Das Ergebnis ist das Feld `deletion` des Scan-Datensatzes. `409` mit `STORAGE_SCAN_NOT_COMPLETE`, `STORAGE_SCAN_INCOMPLETE`, `STORAGE_SCAN_EXPIRED` oder `STORAGE_SCAN_DELETION_STARTED` |
| `GET` | `/api/admin/storage/orphans` | `database:read` | Veraltet: der Scan innerhalb der Anfrage, `?storageId=&olderThanHours=`. Antwortet mit `Deprecation: true`. Verwenden Sie `POST /orphans/scans` |
| `DELETE` | `/api/admin/storage/orphans` | `database:write` | Veraltet, ohne `?scan=`: scannt erneut und löscht innerhalb der Anfrage. `409 STORAGE_SCAN_INCOMPLETE`, wenn eine Tabelle nicht gelesen werden konnte |
| `POST` | `/api/admin/storage/move` | `database:write` | Kopiert einen Ordner unter denselben Schlüsseln in eine andere Quelle, eine Seite pro Aufruf – was `cora storage move` sendet; `400 STORAGE_SAME_LOCATION` bei `deleteSource` zwischen zwei Quellen, die am selben Ort speichern |
| `POST` | `/api/admin/storage/move/verify` | `database:write` | Listet die Quelle nach einem Verschiebevorgang erneut auf, mit demselben Body, eine Seite pro Aufruf: `{ checked, notMoved: [{ key, reason }], cursor? }` – jede Datei, die sich bei `deleteSource` noch in der Quelle befindet; jede Datei, von der das Ziel ohne `deleteSource` keine Kopie hat. `cora storage move` fragt dies ab, wenn das Verschieben abgeschlossen ist |
| `GET` | `/api/admin/logs` | `logs:read` | Der Puffer der letzten Protokolle |
| `GET` | `/api/admin/logs/latest` | `logs:read` | Die neuesten Einträge |
| `GET` | `/api/admin/logs/stream` | `logs:read` | Server-Sent Events |
| `GET` | `/api/admin/rls-audit` | `schema:read` | Das neueste Ergebnis des geplanten Audits |
| `GET` | `/api/admin/rls-simulator/options` | `schema:read` | Rollen, Regel-Rollen von Benutzern und aktive Service-Schlüssel, die ein Administrator simulieren kann |
| `POST` | `/api/admin/rls-simulator/preview` | `schema:read` | Jede Tabelle, wie `{ role?, userId?, apiKeyId? }` sie erreicht: sichtbare Zeilen im Vergleich zu denen des Aufrufers, durch Scope oder RLS ausgeblendet, maskierte Felder. Nur Adminsitzung |
| `POST` | `/api/admin/sql/csv` | `database:write` | Streamt das gesamte Ergebnis einer schreibgeschützten Abfrage als CSV – Studio-Funktion "Download full result as CSV" |
| `GET` | `/api/admin/sql/snippets` | `database:read` | Die gespeicherten Snippets der SQL-Konsole, die der Aufrufer sieht: seine eigenen und die des Teams |
| `POST` | `/api/admin/sql/snippets` | `database:write` | Speichert ein Snippet (`name`, `sql`, `visibility`: `personal` oder `team`, `favorite`) |
| `PATCH` | `/api/admin/sql/snippets/:id` | `database:write` | Ändert die Felder eines Snippets; nur der Eigentümer oder ein Admin |
| `DELETE` | `/api/admin/sql/snippets/:id` | `database:write` | Löscht ein Snippet; nur der Eigentümer oder ein Admin |
| `GET` | `/api/admin/branches/:name/diff` | `database:write` | Was ein [Branch](/docs/backend/branching/#reviewing-and-merging-a-branch) geändert hat: Schema, Policies und Zeilen, `?sampleLimit=&schemas=&maxRowsPerTable=` |
| `POST` | `/api/admin/branches/:name/merge` | `database:write` | Schreibt die Zeilen des Branches in sein übergeordnetes Element, `{ expectedFingerprint, onConflict?, skipBlocked? }`; `409`, wenn sich eine der beiden Seiten seit dem Diff geändert hat oder Zeilen in Konflikt stehen |
| `GET` | `/api/admin/schema/status` | `schema:read` | [Live-Schema-Bearbeitung](/docs/backend/live-schema-editing/) |
| `POST` | `/api/admin/schema/plan` | `schema:read` | Plant eine Änderung; wendet niemals eine an |
| `POST` | `/api/admin/schema/apply` | `schema:write` | Nur eine Person, es sei denn, `CORABASE_LIVE_SCHEMA_ALLOW_MACHINE_APPLY` ist gesetzt |
| `POST` | `/api/admin/schema/reconcile/plan` | `schema:read` | Plant die Lockerung von `NOT NULL` und das Löschen der in `drop` genannten, nicht deklarierten Spalten für [schema reconcile](/docs/cli/schema/#cora-schema-reconcile); wendet niemals Änderungen an |
| `POST` | `/api/admin/schema/reconcile/apply` | `schema:write` | Wendet einen Reconcile-Plan nur an, wenn dessen `digest` mit dem gesendeten `confirm` übereinstimmt |
| `POST` | `/api/admin/schema/reload` | `schema:write` | Introspektiert PostgreSQL erneut und lädt REST, Realtime, OpenAPI, Speicherrichtlinien, Webhooks, Rollen und geplante Jobs direkt ohne Neustart neu |
| `GET` | `/api/admin/db/tables` | `database:read` | Listet Benutzer-PostgreSQL-Tabellen mit Spalten, Indizes, RLS-Policies und `corabase.table_meta`-Overlays auf |
| `POST` | `/api/admin/db/tables` | `database:write` | Erstellt eine PostgreSQL-Tabelle mit optionalen anfänglichen RLS-Policies und Metadaten (`dryRun: true` liefert eine SQL-Vorschau), lädt anschließend live neu |
| `PATCH` | `/api/admin/db/tables/:table` | `database:write` | Benennt eine Tabelle um, schaltet Row Level Security um (`rlsEnabled`) oder aktualisiert `corabase.table_meta` API-Overlay-Einstellungen (`meta`: nur die gesendeten Schlüssel ändern sich; `null`, `[]` oder `{}` leert einen Wert), lädt anschließend live neu |
| `DELETE` | `/api/admin/db/tables/:table` | `database:write` | Löscht eine PostgreSQL-Tabelle (erfordert `{ confirm: "<table>" }`, es sei denn, `dryRun: true` ist gesetzt) |
| `POST` | `/api/admin/db/tables/:table/columns` | `database:write` | Fügt einer PostgreSQL-Tabelle eine Spalte hinzu und lädt live neu |
| `PATCH` | `/api/admin/db/tables/:table/columns/:column` | `database:write` | Ändert eine Spalte (Umbenennung, Typ, Nullable-Status, Standardwert) und lädt live neu |
| `DELETE` | `/api/admin/db/tables/:table/columns/:column` | `database:write` | Löscht eine Spalte (erfordert `{ confirm: "<column>" }`, es sei denn, `dryRun: true` ist gesetzt) |
| `POST` | `/api/admin/db/tables/:table/indexes` | `database:write` | Erstellt einen Index auf einer PostgreSQL-Tabelle |
| `DELETE` | `/api/admin/db/tables/:table/indexes/:index` | `database:write` | Löscht einen Index auf einer PostgreSQL-Tabelle |
| `POST` | `/api/admin/db/tables/:table/policies` | `database:write` | Erstellt eine PostgreSQL-RLS-Policy auf einer Tabelle und lädt live neu |
| `DELETE` | `/api/admin/db/tables/:table/policies/:policy` | `database:write` | Löscht eine PostgreSQL-RLS-Policy auf einer Tabelle und lädt live neu |
| `GET` | `/api/admin/db/tables/:table/details` | `database:read` | Constraints einer Tabelle, Fremdschlüssel in beide Richtungen, Trigger, Berechtigungen (Grants), Policies, Indexnutzung, Speicherstatistiken und Definition als SQL |
| `POST` | `/api/admin/db/tables/:table/constraints` | `database:write` | Fügt einen Foreign-Key-, Unique- oder Check-Constraint hinzu (`dryRun: true` liefert eine SQL-Vorschau) |
| `DELETE` | `/api/admin/db/tables/:table/constraints/:constraint` | `database:write` | Löscht einen Constraint |
| `PATCH` | `/api/admin/db/tables/:table/triggers/:trigger` | `database:write` | Aktiviert oder deaktiviert einen Trigger (`{ enabled }`) |
| `DELETE` | `/api/admin/db/tables/:table/triggers/:trigger` | `database:write` | Löscht einen Trigger |
| `POST` | `/api/admin/db/tables/:table/maintenance` | `database:write` | Führt `ANALYZE` oder `VACUUM (ANALYZE)` auf der Tabelle aus (`{ action }`) |
| `POST` | `/api/admin/db/tables/:table/refresh` | `database:write` | Aktualisiert eine materialisierte View |
| `GET` | `/api/admin/db/tables/:table/rows` | `database:read` | Zeilen als Datenbankbesitzer: `limit`, `offset`, `orderBy`, `direction` und `filters` (JSON); `format=csv` streamt alle Treffer |
| `POST` | `/api/admin/db/tables/:table/rows` | `database:write` | Fügt Zeilen ein (`{ rows }`), alle oder keine |
| `PATCH` | `/api/admin/db/tables/:table/rows` | `database:write` | Aktualisiert eine Zeile anhand ihres Primärschlüssels (`{ key, values }`) |
| `DELETE` | `/api/admin/db/tables/:table/rows` | `database:write` | Löscht Zeilen anhand des Primärschlüssels (`{ keys }`) |
| `GET` | `/api/admin/db/insights/sources` | `database:read` | Die Datenbanken, die die Datenbankansicht untersuchen kann (`?source=` bei den unten stehenden Routen) |
| `GET` | `/api/admin/db/insights/overview` | `database:read` | Serverversion, Datenbankgröße und verwendete Verbindungen |
| `GET` | `/api/admin/db/insights/advisors` | `database:read` | Sicherheitsbefunde aus `rls-check` und Performance-Befunde (ungenutzte oder doppelte Indizes, nicht indizierte Fremdschlüssel, fehlende Primärschlüssel, Dead Rows) |
| `GET` | `/api/admin/db/insights/queries` | `database:read` | Die ressourcenintensivsten Anweisungen aus `pg_stat_statements` (`sort`, `limit`) oder der Grund, warum sie nicht gelesen werden können |
| `POST` | `/api/admin/db/insights/queries/reset` | `database:write` | Setzt `pg_stat_statements` zurück |
| `GET` | `/api/admin/db/insights/activity` | `database:read` | Aktive Sitzungen mit ihren Wartezeiten, Laufzeiten und Blockern |
| `POST` | `/api/admin/db/insights/activity/:pid/cancel` | `database:write` | Bricht die laufende Anweisung einer Sitzung ab (`pg_cancel_backend`) |
| `POST` | `/api/admin/db/insights/activity/:pid/terminate` | `database:write` | Beendet eine Sitzung (`pg_terminate_backend`) |
| `GET` | `/api/admin/db/catalog/functions` | `database:read` | Funktionen außerhalb der geschützten Schemas mit ihren Definitionen |
| `DELETE` | `/api/admin/db/catalog/functions/:schema/:name` | `database:write` | Löscht eine Funktion (Signatur im Body) |
| `GET` | `/api/admin/db/catalog/triggers` | `database:read` | Jeder Trigger mit zugehöriger Tabelle und Funktion |
| `GET` | `/api/admin/db/catalog/types` | `database:read` | Enums mit ihren Werten, Domains und zusammengesetzte Typen |
| `POST` | `/api/admin/db/catalog/types/:schema/:name/values` | `database:write` | Fügt einem Enum einen Wert hinzu (`ALTER TYPE … ADD VALUE`) |
| `GET` | `/api/admin/db/catalog/extensions` | `database:read` | Erweiterungen, die der Server anbietet, und welche installiert sind |
| `POST` | `/api/admin/db/catalog/extensions/:name` | `database:write` | Installiert eine Erweiterung (`CREATE EXTENSION`) |
| `DELETE` | `/api/admin/db/catalog/extensions/:name` | `database:write` | Entfernt eine Erweiterung (`DROP EXTENSION`) |
| `GET` | `/api/admin/storage/policies` | `database:read` | Listet deklarative Zero-Code-Speicherrichtlinien aus `corabase.storage_policies` auf |
| `POST` | `/api/admin/storage/policies` | `database:write` | Erstellt eine deklarative Speicherzugriffsrichtlinie |
| `PATCH` | `/api/admin/storage/policies/:id` | `database:write` | Aktualisiert eine deklarative Speicherzugriffsrichtlinie |
| `DELETE` | `/api/admin/storage/policies/:id` | `database:write` | Löscht eine deklarative Speicherzugriffsrichtlinie |
| `GET` | `/api/admin/webhooks` | `database:read` | Listet Zero-Code-Datenbank-Webhooks aus `corabase.webhooks` auf |
| `POST` | `/api/admin/webhooks` | `database:write` | Erstellt einen Datenbank-Webhook |
| `PATCH` | `/api/admin/webhooks/:id` | `database:write` | Aktualisiert einen Datenbank-Webhook |
| `DELETE` | `/api/admin/webhooks/:id` | `database:write` | Löscht einen Datenbank-Webhook |
| `POST` | `/api/admin/webhooks/:id/test` | `database:write` | Sendet eine Live-Testzustellung an einen konfigurierten Webhook-Endpunkt |
| `GET` | `/api/admin/roles` | `users:read` | Listet `admin`, die im Code deklarierten Rollen und die zur Laufzeit in `corabase.roles` erstellten Rollen auf, mit ihren Scopes und ihrer jeweiligen Herkunft |
| `POST` | `/api/admin/roles` | `users:write` | Erstellt oder aktualisiert eine zur Laufzeit erstellte Rolle. Abgelehnt für eine im Code deklarierte Rolle, einen Datenebenen- oder unbekannten Scope oder einen Scope, über den der Aufrufer nicht verfügt |
| `PUT` | `/api/admin/roles/:name` | `users:write` | Aktualisiert eine zur Laufzeit erstellte Rolle unter denselben Regeln |
| `DELETE` | `/api/admin/roles/:name` | `users:write` | Löscht eine zur Laufzeit erstellte Rolle, bei der der Aufrufer über jeden ihrer Scopes verfügt |
| `GET` | `/api/admin/cron/jobs` | `cron:read` | Listet geplante Zero-Code-SQL/HTTP-Jobs aus `corabase.cron_jobs` auf |
| `POST` | `/api/admin/cron/jobs` | `cron:write` | Erstellt einen geplanten Zero-Code-SQL- oder HTTP-Cron-Job. Ein SQL-Job führt seine Anweisung über die servereigene Verbindung aus und erfordert daher auch `database:write` |
| `PATCH` | `/api/admin/cron/jobs/:id` | `cron:write` | Aktualisiert einen geplanten Zero-Code-Cron-Job; ein SQL-Job (oder ein Job, der zu einem wird) erfordert ebenfalls `database:write` |
| `DELETE` | `/api/admin/cron/jobs/:id` | `cron:write` | Löscht einen geplanten Zero-Code-Cron-Job |
| `GET` | `/api/admin/schema-editor/status` | `schema:read` | Ob der Editor verfügbar ist und der Grund, falls nicht |
| `GET` | `/api/admin/schema-editor/tables` | `schema:read` | Jede von `backend/schema/index.ts` exportierte Tabelle, so wie der Editor sie liest, mit Angabe, was im Code bearbeitet wird (schreibgeschützt) und warum – [Live-Schema-Bearbeitung](/docs/backend/live-schema-editing/#the-edits-tablepatch) |
| `POST` | `/api/admin/schema-editor/preview` | `schema:write` | `{ patches: TablePatch[] }`: die Dateien, die die Bearbeitung schreiben würde, kompiliert; schreibt nichts |
| `POST` | `/api/admin/schema-editor/apply` | `schema:write` | Dieselbe Bearbeitung, geschrieben nach `backend/schema`; die Datenbank wird nicht verändert |
| `GET` | `/api/admin/schema-editor/unmapped-tables` | `schema:read` | Tabellen, die in der Datenbank vorhanden sind, aber in `backend/schema` nicht deklariert wurden: `{ tables: [{ schema, table, rlsEnabled, policies, unimportable? }] }` |
| `GET` | `/api/admin/schema-editor/unmapped-tables/:schema/:table` | `schema:read` | Eine davon beschrieben: `{ table: { …, descriptor, rlsRaised?, notes } }`, für "Import an existing table". `404` bei unbekannt oder bereits deklariert, `400 SCHEMA_EDIT_REFUSED` ohne Primärschlüssel |
| `GET` | `/api/admin/ui-config` | session | Die UI-Einstellungen des Workspaces pro Tabelle, die eigenen des Aufrufers und ob der Aufrufer die des Workspaces schreiben darf – siehe [Tabelle anpassen](/docs/frontend/customize-table/#customizations-ui-configjson-and-preferences) |
| `PUT` | `/api/admin/ui-config/workspace/:slug` | `schema:write` | Führt ein `UiTablePreferences`-Delta in die Workspace-Einstellungen einer Tabelle zusammen (`replace` ersetzt). Geschrieben nach `frontend/src/cms/ui-config.json`, sofern der Server den Quellcode des Projekts beschreiben darf, andernfalls nach `corabase.ui_preferences` |
| `DELETE` | `/api/admin/ui-config/workspace/:slug` | `schema:write` | Workspace-Einstellungen einer Tabelle entfernen |
| `PUT` | `/api/admin/ui-config/user/:slug` | session (eine Person) | Die eigenen Einstellungen des Aufrufers für eine Tabelle. Ein API-Schlüssel hat keine: `403 UI_PREFERENCES_NEED_A_PERSON` |
| `DELETE` | `/api/admin/ui-config/user/:slug` | session (eine Person) | Die eigenen Einstellungen des Aufrufers für eine Tabelle entfernen |
| `GET` | `/api/admin/dev/emails` | dev + `users:write` | E-Mails, die der Development-Transport abgefangen hat, anstatt sie zu senden |
| `DELETE` | `/api/admin/dev/emails` | dev + `users:write` | Leert das Postfach für abgefangene E-Mails |

`/api/admin/cron`, `/api/admin/logs` und `/api/admin/schema-editor` werden auch
unter ihren Pfaden von vor Version 0.17 ohne das `/admin`-Segment bereitgestellt. Diese
Aliase sind für Projekte gedacht, die noch nicht migriert wurden; schreiben Sie neuen Code für den kanonischen Pfad.

## Schema

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `GET` | `/api/schema/tables` | session, oder ein Credential mit `schema:read` oder einem `data:*`-Scope | Jede Tabelle, die dieses Backend bereitstellt, als JSON-Array von Deskriptoren, bereinigt für den Aufrufer |
| `GET` | `/api/schema/tables/:slug` | wie oben | Ein Deskriptor. `404 TABLE_NOT_FOUND`, wenn diese Tabelle für den Aufrufer nicht bereitgestellt wird |

Die Deskriptoren sind die Grundlage, aus der das CMS seine Standardwerte rendert, das Studio
die Schema-Visualisierung und den RLS-Editor erstellt und MCP-Apps
Tabellen und Formulare rendern. Sie enthalten Spalten mit ihren Postgres-Typen,
Nullable-Eigenschaften, Validierungs- und Speicherregeln, Relationen nach Slug und den
Status der Row-Level-Security. Hook-Code verlässt niemals den Server: Ein Deskriptor
gibt nur an, welche Hooks eine Tabelle besitzt.

Was für einen Aufrufer bereitgestellt wird, hängt davon ab, wer er ist:

| Aufrufer | Tabellen | Bereinigt/Ausgeblendet |
|---|---|---|
| Ein Administrator, ein Inhaber von `schema:read` oder der Service-Schlüssel | Jede Tabelle, einschließlich einfacher Views | `.private()`-Spalten, für jeden |
| Jede andere angemeldete Person, einschließlich Gäste | Nur die Tabellen, die eine erlaubende Regel für ihre Rollen erreicht (plus die Auth-Tabelle und materialisierte Views, deren `roles` sie besitzen) | Spalten und Relationen, für die ihre Rollen `access.read` nicht erfüllen; `.private()`-Spalten; nur die Regeln, die für ihre Rollen gelten können; Relationen zu Tabellen, die für sie nicht bereitgestellt werden; Hook-Flags; rohes SQL in Regeln, kompilierte Policies, View-Abfragen und Indizes |
| Ein Credential (API-Schlüssel, MCP- oder Plattform-Token) | Die Tabellen, die seine `data:*`-Scopes benennen, oder alle mit `schema:read` | Wie oben, bewertet anhand der enthaltenen Scopes |
| Niemand angemeldet | Keine – `401` – es sei denn, das Backend setzt `schemaTables: { public: true }` | Dann die Tabellen mit einer öffentlichen `select`-Regel, bereinigt wie für den Aufrufer mit den geringsten Rechten: keine Spalte mit einer `access.read`-Liste, kein rohes SQL, keine Policies |

Eine Person behält `metadata`, `softDelete`, `tenant`, `history` und `search` auf
den Tabellen, die für sie bereitgestellt werden. `schemaTables: { persons: "all" }` in den Backend-Optionen
beschreibt jedem angemeldeten Aufrufer jede Tabelle und Regel; der
Standardwert ist `"granted"`. MCP-Verbindungen werden vom selben Serialisierer als
Credential bewertet.

Wer der Aufrufer ist, wird vom Auth-Adapter des Backends bestimmt – demselben, den auch die Datenrouten
abfragen. Ein Backend mit einem [benutzerdefinierten Adapter](/docs/backend/auth-adapters/#the-adapter-decides-the-caller-everywhere)
wird hier (sowie unter `/api/docs` und jeder Admin-Oberfläche) mit den Rollen bedient, die sein
Adapter zurückgibt; ein Credential, das er nicht erkennt, führt zu einem `401`.

Ein Credential, das weder `schema:read` noch einen `data:*`-Scope besitzt, erhält
`403 SCOPE_MISSING`. Ein Backend ohne konfigurierte Authentifizierung beantwortet
jede Anfrage mit `404 SCHEMA_UNAVAILABLE`: Es gibt keinen Aufrufer, für den gefiltert werden könnte, und
`auth.requireAuth: false` ändert daran nichts.

Antworten enthalten `ETag: W/"<schema version>-<view>"`, `Cache-Control: private,
no-cache` und den Header `x-corabase-schema`; eine Anfrage, deren `If-None-Match`
das aktuelle Tag nennt, erhält `304`. Das Tag ändert sich, sobald sich das Schema ändert,
einschließlich nach einer Live-Schema-Bearbeitung.

`schemaTables` ist eine Option von `initializeCorabaseBackend` ohne Umgebungsvariable:
Ein per Scaffolding erstelltes Projekt erreicht sie durch Ejecten.

## Speicher

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `POST` | `/api/storage/upload` | session + `storageAuthorize` | [Speicher](/docs/backend/storage/) |
| `GET` | `/api/storage/file/*` | session + `storageAuthorize` | [Speicher](/docs/backend/storage/) |
| `DELETE` | `/api/storage/file/*` | session + `storageAuthorize` | [Speicher](/docs/backend/storage/) |
| `GET` | `/api/storage/metadata/*` | session + `storageAuthorize` | [Speicher](/docs/backend/storage/) |
| `POST` | `/api/storage/metadata` | session + `storageAuthorize`, pro Schlüssel | [Speicher](/docs/backend/storage/#storage-endpoints): Metadaten für bis zu 100 Objekte |
| `GET` | `/api/storage/list` | session + `storageAuthorize` | [Speicher](/docs/backend/storage/) |
| `POST` | `/api/storage/folder` | session + `storageAuthorize` | [Speicher](/docs/backend/storage/) |
| `GET` | `/api/storage/sources` | session | Die benannten Speicherquellen (Storage Sources), die dieses Backend bereitstellt |
| `OPTIONS` | `/api/storage/tus` | none | Fortsetzbare Uploads: die TUS-Versionen und -Erweiterungen, die dieser Server unterstützt |
| `POST` | `/api/storage/tus` | session + `storageAuthorize` | Fortsetzbare Uploads: Erstellung |
| `GET` | `/api/storage/tus/:id` | der Besitzer des Uploads | Fortsetzbare Uploads: Offset |
| `PATCH` | `/api/storage/tus/:id` | der Besitzer des Uploads | Fortsetzbare Uploads: Anhängen |
| `DELETE` | `/api/storage/tus/:id` | der Besitzer des Uploads | Fortsetzbare Uploads: Abbrechen |

Ein Deployment ohne konfigurierten Speicher bedient dieses Präfix mit einem `501`, der die
benötigte Variable benennt, anstatt mit 404 zu antworten, als ob das Feature nicht existierte –
mit Ausnahme von `GET /api/storage/sources`, das mit `200` und einer leeren Liste antwortet.

## Push

Nur mit `push: true` (`CORABASE_PUSH=true`) bereitgestellt. Wenn Push aktiviert ist, aber keine Schlüssel vorhanden sind,
antwortet jede Route mit `503 PUSH_NOT_CONFIGURED`. API-Schlüssel und der Service-Schlüssel werden
abgelehnt: Ein Abonnement ist an den Browser einer Person gebunden.

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `GET` | `/api/push/key` | session | Der öffentliche VAPID-Schlüssel – [Push-Benachrichtigungen](/docs/backend/push-notifications/) |
| `POST` | `/api/push/subscriptions` | session | Dieser Browser empfängt Benachrichtigungen für den Aufrufer – [Push-Benachrichtigungen](/docs/backend/push-notifications/#routes) |
| `DELETE` | `/api/push/subscriptions` | session | Benachrichtigungen im Browser des Aufrufers stoppen – [Push-Benachrichtigungen](/docs/backend/push-notifications/#routes) |

## Funktionen

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `GET` | `/api/functions` | session | Die Namen der bereitgestellten Funktionen und wie viele Dateien nicht geladen werden konnten |
| beliebige | `/api/functions/<name>` | was immer die Funktion deklariert. Ein API-Schlüssel benötigt außerdem `functions:invoke` | [Benutzerdefinierte Funktionen](/docs/backend/custom-functions/) |

Eine Route pro Datei unter `backend/functions/`, sodass die Pfade aus Ihrem
Projekt stammen. `GET /api/functions` listet sie nur für angemeldete Aufrufer auf – eine
Sitzung, einen API-Schlüssel oder den Service-Schlüssel – und antwortet allen anderen mit `401`: Eine
Übersicht der benutzerdefinierten Endpunkte eines Deployments ist nicht öffentlich.

## RPC

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `POST` | `/api/rpc/<name>` | der `access`-Wert des RPC: none für `"public"` (ratelimitiert), session für `"authenticated"`; anschließend RLS innerhalb der Funktion. Ein API-Schlüssel benötigt außerdem `data:read` (`data:write` für einen RPC mit `write: true`) | [SQL-Funktionen als RPC](/docs/backend/rpc/) |

Eine Route pro `defineRpc`, das aus `backend/schema/index.ts` exportiert wird, sodass die
Pfade aus Ihrem Projekt stammen. Ein Name, der von niemandem deklariert wurde, antwortet mit `404
RPC_NOT_FOUND`, selbst wenn die Datenbank eine Funktion dieses Namens besitzt.

## Meta und Betrieb

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `GET` | `/livez` | none | Reine Liveness: Läuft dieser Prozess? Berührt die Datenbank nicht, weshalb dies der Probe-Pfad ist, den ein Container verwenden sollte – `RUNTIME_LIVENESS_PATH` |
| `GET` | `/health`, `/api/health` | none | Liveness und Readiness. Meldet jede konfigurierte Datenquelle, nicht nur die Standardquelle |
| `GET` | `/api/docs` | standardmäßig dieselbe Zielgruppe wie der Schema-Endpunkt (401 für Anonyme, außer bei `schemaTables.public`, 403 für ein Credential ohne Schema- oder Daten-Scope); none, wenn `enableSwagger` `true` ist; das Admin-Gate, wenn `false` | Das OpenAPI 3.0-Dokument der Tabellen, die `GET /api/schema/tables` für den Aufrufer beschreibt (alle Tabellen bei `enableSwagger: true`). `404 DOCS_UNAVAILABLE`, wenn keine Authentifizierung konfiguriert ist |
| `GET` | `/api/swagger` | none | Swagger UI. Nur wenn `enableSwagger` `true` ist und niemals in der Produktionsumgebung |
| `GET` | `/api/meta/schema-version` | none | Der Schema-Hash, aus dem dieses Backend erstellt wurde, und die Runtime-Version, sonst nichts |
| `GET` | `/api/meta/contract` | `schema:read` | `{ schemaVersion, runtime: { version, contract }, tables }` – jede Tabelle, wie ein Administrator sie sieht, die Eingabe für `cora generate-sdk --from`. `404`, wenn keine Authentifizierung konfiguriert ist |
| `GET` | `/metrics` | `CORABASE_METRICS_TOKEN`, wenn gesetzt | Prometheus-Metriken, wenn `CORABASE_METRICS=true` |
| `GET` | `/metrics/history` | `CORABASE_METRICS_TOKEN`, wenn gesetzt | Die aufgezeichneten Zeitreihen hinter den Studio-Diagrammen. `501` auf einer Runtime ohne Backend |
| `GET` | `/metrics/history/batch` | `CORABASE_METRICS_TOKEN`, wenn gesetzt | Bis zu 16 aufgezeichnete Zeitreihen gleichzeitig, `?series=<a>,<b>&minutes=<n>&bucket=<1\|5\|30\|180>`, gebündelt. Beinhaltet Anfragen pro Minute und Fehler pro Oberfläche. `501` auf einer Runtime ohne Backend |

WebSocket-Verbindungen erfolgen als HTTP-Upgrade auf demselben Server und nicht über
einen eigenen Pfad – siehe [Realtime](/docs/backend/realtime/).

## MCP-Oberfläche

Nur bereitgestellt, wenn `CORABASE_MCP_ENABLED=true` gesetzt ist, was auch
`CORABASE_PUBLIC_URL` erfordert – siehe
[Konfiguration](/docs/getting-started/configuration/#mcp-surface). Standardmäßig deaktiviert:
Keine `CORABASE_ROLE` aktiviert dies automatisch, da dadurch Software von Drittanbietern
Zugriff auf das Projekt erhält – eine Entscheidung, die von einer Person getroffen werden muss.

Die `.well-known`-Dokumente liegen am **Origin**, nicht unter `basePath`: RFC 8414
und RFC 9728 definieren diese Pfade relativ zum Origin, und ein Client ruft sie ab,
bevor er ein Token besitzt.

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `GET` | `/.well-known/oauth-protected-resource` | none | RFC 9728-Metadaten, die diese Ressource und ihren Autorisierungsserver benennen. Wird auch in der pfad-suffigierten Form bereitgestellt |
| `GET` | `/.well-known/oauth-authorization-server` | none | RFC 8414-Metadaten: die Endpunkte, Grant-Typen und PKCE-Methoden, die dieses Deployment unterstützt |
| `POST` | `/mcp` | OAuth-Bearer oder ein API-Schlüssel | Der MCP-Protokoll-Endpunkt. Agiert **als der angemeldete Benutzer** (oder als die Identität des Schlüssels), sodass jeder Lese- und Schreibvorgang demselben RLS unterliegt. Die `data:*`-Scopes bestimmen, welche Tools angeboten werden |
| `GET` | `/mcp` | OAuth-Bearer oder ein API-Schlüssel | Antwortet mit `405` und `Allow: POST, DELETE`: Dieser Server öffnet keinen serverinitiierten Stream. Das Token wird zuerst geprüft, sodass ein fehlendes oder abgelaufenes Token stattdessen die `401`-Challenge erhält |
| `DELETE` | `/mcp` | none | Antwortet mit `204`. Der Endpunkt hält keine Sitzung aufrecht, daher gibt es nichts zu beenden |
| `POST` | `/api/oauth/register` | ratelimitiert | Dynamische Client-Registrierung nach RFC 7591. Abgelehnt, wenn `CORABASE_MCP_OPEN_REGISTRATION=false` |
| `GET` | `/api/oauth/authorize` | session | Der Zustimmungsbildschirm (Consent Screen), zu dem ein Client weitergeleitet wird |
| `POST` | `/api/oauth/authorize/decision` | session | Die Antwort der Person darauf – zustimmen oder ablehnen |
| `POST` | `/api/oauth/token` | Client Credentials + PKCE | Tauscht einen Autorisierungscode aus oder aktualisiert (refresh) |
| `POST` | `/api/oauth/revoke` | Client Credentials | Token-Widerruf nach RFC 7009 |
| `GET` | `/api/oauth/grants` | session | Welche Clients dieser Benutzer genehmigt hat |
| `DELETE` | `/api/oauth/grants/:clientId` | session | Widerruft eine Genehmigung, sodass eine Person eine Zustimmung ohne Admin rückgängig machen kann |

Der eigene MCP-Endpunkt des Admin-Panels ist nicht Teil dieser Oberfläche: Er verwendet
die Sitzung des Admin-Panels, niemals ein OAuth-Token, und wird zusammen mit den Admin-Routen
bereitgestellt – unabhängig davon, ob `CORABASE_MCP_ENABLED` gesetzt ist –, auf einem Treiber, der
jeden Aufruf auf RLS beschränkt.

| Methode | Pfad | Gate | Mehr |
|---|---|---|---|
| `POST` | `/api/admin/apps/mcp` | session, niemals anonym | **Experimentell.** Dieselben Tools wie `/mcp` für die angemeldete Person, mit `data:read`, `data:write` und `data:delete` unter deren RLS. Die `savedAppsView` des Admin-Panels öffnet [gespeicherte Apps](/docs/ai/remote-mcp/) darüber |

## Verwandte Themen

- [REST-API](/docs/backend/api/) – die Datenrouten im Detail: Filter, Sortierung, Paginierung, Fehler
- [Auth-Endpunkte](/docs/backend/auth-endpoints/) – Anfrage- und Antwortstrukturen für die obige Auth-Tabelle
- [Umgebung & Konfiguration](/docs/getting-started/configuration/) – die Variablen, die bestimmen, welche davon bereitgestellt werden
