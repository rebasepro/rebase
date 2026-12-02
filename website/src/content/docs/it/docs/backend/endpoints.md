---
sourceHash: cb87c680c18842a2
title: Indice degli endpoint
sidebar_label: Indice degli endpoint
description: Tutte le route HTTP montate da un backend Corabase — data, auth, storage, admin, meta — con il gate di ciascuna e la pagina di spiegazione.
---

Tutte le route montate dal server, in un'unica tabella, con i requisiti per raggiungerle.

I percorsi presuppongono il `basePath` predefinito di `/api`; `CORABASE_BASE_PATH` li sposta tutti insieme. `/health`, `/livez` e `/metrics` risiedono volutamente al di fuori di esso, poiché un orchestratore esegue probe su `/health` e non dovrebbe dover conoscere il percorso di base. `/health` è *anche* montato al suo interno, in modo che `/api/health` risponda allo stesso modo anziché restituire un errore 404 proprio nel momento in cui qualcuno sta verificando se il server è attivo.

Un gate — `tooling/scripts/docs-verify/check-endpoint-index.mjs` — confronta questa tabella con le route registrate dal sorgente, impedendo che una nuova superficie venga aggiunta senza comparire qui.

## Gate

| Gate | Descrizione |
|---|---|
| **none** | Non autenticato. Chiunque possa raggiungere l'host può chiamarlo |
| **session** | Un chiamante autenticato: un token di accesso o una chiave API con ambito limitato all'operazione |
| **`resource:action`** | Un chiamante in possesso di tale [scope](/docs/backend/roles-and-scopes/): un amministratore, un utente il cui ruolo lo dichiara, una chiave API creata con esso o la chiave di servizio |
| **RLS** | Autenticato, dopodiché il database decide riga per riga — vedi [Regole di sicurezza](/docs/collections/security-rules/) |
| **dev** | Montato solo al di fuori dell'ambiente di produzione |

## Dati

Generati per ciascuna tabella, quindi i percorsi contengono i tuoi slug anziché un elenco fisso. `:slug` è lo slug di una tabella (il suo nome, a meno che `defineTable` non imposti `slug`).

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `GET` | `/api/data/:slug` | RLS | [Interrogazione](/docs/backend/filtering/) |
| `POST` | `/api/data/:slug` | RLS | [API REST](/docs/backend/api/) |
| `POST` | `/api/data/:slug/query` | RLS | L'elenco, parametri di query nel corpo — [Query troppo lunghe per un URL](/docs/backend/vector-search/#queries-too-long-for-a-url) |
| `GET` | `/api/data/:slug/count` | RLS | [Interrogazione](/docs/backend/filtering/) |
| `POST` | `/api/data/:slug/count` | RLS | Il conteggio, parametri di query nel corpo — [Query troppo lunghe per un URL](/docs/backend/vector-search/#queries-too-long-for-a-url) |
| `GET` | `/api/data/:slug/aggregate` | RLS | [API REST](/docs/backend/api/#rest-endpoints) |
| `POST` | `/api/data/:slug/refresh` | `view.roles` | Ricalcola una vista materializzata, sulle viste che sono materializzate — [Viste](/docs/collections/views/#materialized-views) |
| `GET` | `/api/data/:slug/:id` | RLS | [API REST](/docs/backend/api/) |
| `PATCH` | `/api/data/:slug/:id` | RLS | [API REST](/docs/backend/api/) |
| `PUT` | `/api/data/:slug/:id` | RLS | Alias deprecato di `PATCH` — stessa scrittura parziale, risponde con `Deprecation: true` |
| `DELETE` | `/api/data/:slug/:id` | RLS | [API REST](/docs/backend/api/) |
| `POST` | `/api/data/:slug/bulk` | RLS | Inserisce molte righe, facoltativamente tramite upsert — [API REST](/docs/backend/api/) |
| `PATCH` | `/api/data/:slug/bulk` | RLS | Aggiorna molte righe per ID — [API REST](/docs/backend/api/) |
| `POST` | `/api/data/:slug/bulk/delete` | RLS | Elimina molte righe per ID — [API REST](/docs/backend/api/) |
| `POST` | `/api/data/_batch` | RLS | Scrittura su più tabelle in un'unica transazione — [Scrittura via REST](/docs/backend/writes/#cross-table-batches) |
| `GET` | `/api/data/:slug/:id/history` | RLS | [Cronologia entità](/docs/backend/history/) |
| `POST` | `/api/data/:slug/:id/history/:historyId/revert` | RLS | [Cronologia entità](/docs/backend/history/) |

`:id` è la chiave della riga. In una tabella con chiave composita, corrisponde al valore di ogni colonna chiave, nell'ordine della chiave, unito da `:::` (con ogni parte codificata per URL): una tabella con chiave `(agency_id, id)` indirizza una riga come `/api/data/proposals/<agency_id>:::<id>`. Un indirizzo con un numero errato di parti viene rifiutato con `400 COMPOSITE_KEY_ADDRESS`, specificando i nomi delle colonne chiave.

Il conteggio e l'aggregazione sono route a sé stanti, registrate prima di `/:id` in modo che `aggregate` non venga interpretato come l'ID di un'entità. `?select=` e `?groupBy=` sono i loro parametri, e `select` è obbligatorio su `/aggregate`.

La ricerca testuale, la ricerca vettoriale, l'inclusione di relazioni e la selezione dei campi *sono* parametri di query su `GET /api/data/:slug` anziché route separate — `searchString`, `vector_search`, `include`, `fields`. Vedi [API REST](/docs/backend/api/).

Un progetto che non dichiara tabelle e non ne esegue l'introspezione gestisce questo prefisso restituendo un unico `404 NO_TABLES`. Vedi [Solo backend](/docs/getting-started/headless/).

## Autenticazione

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `GET` | `/api/auth/config` | none | Cosa può offrire la schermata di login: registrazione, reimpostazione della password, magic link, codici email, accesso ospite, provider OAuth e se la configurazione del primo amministratore è in sospeso |
| `POST` | `/api/auth/register` | none | [Autenticazione](/docs/backend/authentication/) |
| `POST` | `/api/auth/login` | none | [Endpoint di autenticazione](/docs/backend/auth-endpoints/) |
| `POST` | `/api/auth/refresh` | none (un token di refresh) | [Endpoint di autenticazione](/docs/backend/auth-endpoints/) |
| `POST` | `/api/auth/logout` | session | [Endpoint di autenticazione](/docs/backend/auth-endpoints/) |
| `GET` | `/api/auth/me` | session | [Endpoint di autenticazione](/docs/backend/auth-endpoints/) |
| `PATCH` | `/api/auth/me` | session | [Endpoint di autenticazione](/docs/backend/auth-endpoints/) |
| `GET` | `/api/auth/sessions` | session | [Endpoint di autenticazione](/docs/backend/auth-endpoints/) |
| `DELETE` | `/api/auth/sessions` | session | Revoca tutte le altre sessioni |
| `DELETE` | `/api/auth/sessions/:id` | session | Ne revoca una |
| `POST` | `/api/auth/forgot-password` | none | [Autenticazione](/docs/backend/authentication/) |
| `POST` | `/api/auth/reset-password` | none (un token di reset) | [Autenticazione](/docs/backend/authentication/) |
| `POST` | `/api/auth/change-password` | session | [Autenticazione](/docs/backend/authentication/) |
| `POST` | `/api/auth/change-email` | session | Invia un link di conferma al nuovo indirizzo — [Modifica dell'indirizzo email](/docs/backend/auth-endpoints/#changing-an-email-address) |
| `POST` | `/api/auth/confirm-email-change` | none (un token link) | Trasferisce l'account sul nuovo indirizzo — [Modifica dell'indirizzo email](/docs/backend/auth-endpoints/#changing-an-email-address) |
| `POST` | `/api/auth/send-verification` | session | [Autenticazione](/docs/backend/authentication/) |
| `GET` | `/api/auth/verify-email` | none (un token di verifica) | [Autenticazione](/docs/backend/authentication/) |
| `POST` | `/api/auth/verify-email` | none (un token di verifica e una sessione o la password per mantenerla) | [Verifica dell'email](/docs/backend/email-verification/) |
| `POST` | `/api/auth/magic-link` | none | [Autenticazione](/docs/backend/authentication/) |
| `POST` | `/api/auth/magic-link/verify` | none (un token link) | [Autenticazione](/docs/backend/authentication/) |
| `POST` | `/api/auth/otp` | none | Codici monouso via email |
| `POST` | `/api/auth/otp/verify` | none (un codice) | Codici monouso via email |
| `POST` | `/api/auth/device` | none | [Accesso da dispositivo](/docs/backend/device-sign-in/). Disattivato a meno che il backend non lo abiliti |
| `POST` | `/api/auth/device/token` | none (un codice dispositivo) | [Accesso da dispositivo](/docs/backend/device-sign-in/): il polling del dispositivo |
| `GET` | `/api/auth/device/:userCode` | session | [Accesso da dispositivo](/docs/backend/device-sign-in/): cosa mostra la pagina di approvazione |
| `POST` | `/api/auth/device/approve` | session (`aal2` con un secondo fattore) | [Accesso da dispositivo](/docs/backend/device-sign-in/) |
| `POST` | `/api/auth/device/deny` | session | [Accesso da dispositivo](/docs/backend/device-sign-in/) |
| `POST` | `/api/auth/anonymous` | none | Sessioni ospite. Disattivato a meno che non sia impostato `ALLOW_ANONYMOUS` |
| `POST` | `/api/auth/anonymous/link` | session (un ospite) | Trasforma un ospite in un account |
| `POST` | `/api/auth/find-user` | session | Disattivato a meno che non sia impostato `AUTH_ALLOW_USER_LOOKUP` — costituisce una superficie di enumerazione |
| `POST` | `/api/auth/:provider` | none | Uno per ogni provider OAuth/OIDC configurato |
| `POST` | `/api/auth/link/:provider` | session | Collega un provider all'account autenticato |
| `POST` | `/api/auth/mfa/enroll` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/verify` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `GET` | `/api/auth/mfa/factors` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `DELETE` | `/api/auth/mfa/unenroll` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/recovery-codes` | session (`aal2`) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/challenge` | none (un login in corso) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/challenge/verify` | none (un ID challenge) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `GET` | `/api/auth/scopes` | session | Tutti gli scope noti a questo backend e quelli detenuti dal chiamante — [Ruoli e ambiti](/docs/backend/roles-and-scopes/) |
| `GET` | `/api/auth/keys` | session (un account) | Le [chiavi personali](/docs/backend/api-keys/#personal-keys) del chiamante |
| `POST` | `/api/auth/keys` | session (un account) | La chiave in chiaro viene restituita una sola volta. `403 PERSONAL_KEYS_DISABLED` a meno che la tabella di autenticazione non imposti `auth.personalKeys` |
| `DELETE` | `/api/auth/keys/:id` | session (un account) | Revoca una delle chiavi personali del chiamante |
| `GET` | `/.well-known/jwks.json` | none | Il JWKS pubblico, quando è configurata la [firma asimmetrica](/docs/backend/auth-endpoints/#asymmetric-tokens-and-jwks) |

## Admin

Tutto ciò che si trova sotto `/api/admin` richiede uno scope del piano amministrativo, e ogni superficie specifica il proprio: `users:read` elenca gli account, `cron:write` attiva un job. Un amministratore li detiene tutti, così come la chiave di servizio. Un utente possiede quelli dichiarati dai propri ruoli, e una chiave API quelli con cui è stata creata. Una chiave limitata a una tabella non ha accesso a nulla di tutto questo. Vedi [Ruoli e ambiti](/docs/backend/roles-and-scopes/).

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `POST` | `/api/admin/bootstrap` | none, e solo finché non esiste alcun amministratore | Rifiutato in produzione — vedi [Bootstrap del primo utente](/docs/backend/authentication/#first-user-bootstrap) |
| `GET` | `/api/admin/users` | `users:read` | Gestione utenti |
| `POST` | `/api/admin/users` | `users:write` | Gestione utenti. Ruoli superiori a quelli del chiamante vengono rifiutati |
| `POST` | `/api/admin/users/import` | `users:write` | [Importa account](/docs/backend/auth-endpoints/#importing-accounts) conservando i loro ID: nessuna email, nessuna password a meno che non sia accompagnata dal relativo hash bcrypt, ID o email già occupati saltati. Al massimo 100 per richiesta. Ruoli superiori a quelli del chiamante vengono rifiutati |
| `GET` | `/api/admin/users/pick` | `users:read`, oppure accesso in scrittura a una tabella con colonna `.userId()` | La [lettura per il selettore utenti](/docs/backend/auth-endpoints/): solo ID, nome, email e avatar. Una tabella le cui regole di scrittura sono in SQL grezzo non è considerata valida |
| `GET` | `/api/admin/users/:uid` | `users:read` | Gestione utenti |
| `PUT` | `/api/admin/users/:uid` | `users:write` | Rifiutato per un account che detiene più permessi del chiamante |
| `DELETE` | `/api/admin/users/:uid` | `users:write` | Rifiutato per un account che detiene più permessi del chiamante |
| `POST` | `/api/admin/users/:uid/reset-password` | `users:write` | Emette una password temporanea |
| `DELETE` | `/api/admin/users/:uid/mfa` | `users:write` | Rimuove i secondi fattori e i codici di recupero dell'account, terminandone le sessioni |
| `GET` | `/api/admin/guests` | `users:read` | Ospiti, ordinati per ultimo accesso dal meno recente. `?lastSeenBefore=` limita i risultati a quelli che la successiva eliminazione rimuoverebbe, e `total` ne restituisce il conteggio |
| `DELETE` | `/api/admin/guests` | `users:write` | Elimina un batch di ospiti il cui ultimo accesso è precedente a `?lastSeenBefore=`, che è obbligatorio. Risponde con `{ deleted, skipped, remaining }`. Ripetere finché `remaining` non è 0, con `?offset=` impostato sul numero di elementi saltati. Gli account non possono essere modificati |
| `DELETE` | `/api/admin/guests/:uid` | `users:write` | Elimina un ospite. Un account registrato viene rifiutato con `NOT_ANONYMOUS` |
| `GET` | `/api/admin/roles` | `users:read` | `admin` e i ruoli dichiarati dal progetto, con i relativi scope |
| `GET` | `/api/admin/api-keys` | `keys:read` | [Chiavi API](/docs/backend/api-keys/). Mai tramite una chiave API |
| `POST` | `/api/admin/api-keys` | `keys:write` | La chiave in chiaro viene restituita una sola volta, al momento della creazione |
| `GET` | `/api/admin/api-keys/:id` | `keys:read` | [Chiavi API](/docs/backend/api-keys/) |
| `PUT` | `/api/admin/api-keys/:id` | `keys:write` | [Chiavi API](/docs/backend/api-keys/) |
| `DELETE` | `/api/admin/api-keys/:id` | `keys:write` | [Chiavi API](/docs/backend/api-keys/) |
| `GET` | `/api/admin/cron` | `cron:read` | [Cron Job](/docs/backend/cron-jobs/) |
| `GET` | `/api/admin/cron/:id` | `cron:read` | [Cron Job](/docs/backend/cron-jobs/) |
| `PUT` | `/api/admin/cron/:id` | `cron:write` | Abilita o disabilita un job |
| `GET` | `/api/admin/cron/:id/logs` | `cron:read` | [Cron Job](/docs/backend/cron-jobs/) |
| `POST` | `/api/admin/cron/:id/trigger` | `cron:write` | Esegue un job adesso. `?async=1` risponde con `202` una volta avviato — [API dei Cron Job](/docs/backend/cron-jobs-api/#example-trigger-a-job-manually) |
| `GET` | `/api/admin/backups` | `backups:read` | Inventario dei backup |
| `GET` | `/api/admin/backups/download` | `backups:read` | Trasmette in streaming un backup. Con il `?token=` ottenuto da un link di download, nessun header è necessario, solo per quel backup |
| `POST` | `/api/admin/backups/download-url` | `backups:read` | Un link a un backup, `{ key }` → `{ url, token, expiresIn }`, valido per 60 secondi — [Backup](/docs/deployment/backups/#download-a-backup) |
| `POST` | `/api/admin/storage/orphans/scans` | `database:write` | Avvia in background una scansione per i file archiviati a cui non fa riferimento alcuna riga, `?storageId=&olderThanHours=`. Risponde con `202` insieme al record della scansione: `id`, `status` (`queued`) e `runner` (`worker` quando è un job `storage.orphans` nella coda dei job, `in-process` quando il server lo esegue direttamente). Il suo record viene scritto nell'origine dati, sotto il percorso riservato `_rebase/maintenance/` |
| `GET` | `/api/admin/storage/orphans/scans/:id` | `database:read` | Il record della scansione, `?storageId=`. Durante l'esecuzione: `progress` (`filesScanned`, `rowsScanned`, `collectionsScanned` su `collectionsTotal`, `unscanned`). Una volta completata (`completed`): `result`, il report che veniva restituito dalla precedente `GET /orphans`. Un'esecuzione che smette di inviare segnalazioni per 10 minuti viene considerata `failed`. `404 STORAGE_SCAN_NOT_FOUND` quando la sorgente non contiene tale scansione |
| `DELETE` | `/api/admin/storage/orphans?scan=:id` | `database:write` | Elimina in background gli orfani di una scansione completata, `202`. Ciascun file viene ricontrollato rispetto a ogni riga e voce cronologica, e richiesto nuovamente subito prima di essere eliminato. L'esito corrisponde a `deletion` nel record della scansione. `409` con `STORAGE_SCAN_NOT_COMPLETE`, `STORAGE_SCAN_INCOMPLETE`, `STORAGE_SCAN_EXPIRED` o `STORAGE_SCAN_DELETION_STARTED` |
| `GET` | `/api/admin/storage/orphans` | `database:read` | Deprecato: la scansione avviene all'interno della richiesta, `?storageId=&olderThanHours=`. Risponde con `Deprecation: true`. Usa `POST /orphans/scans` |
| `DELETE` | `/api/admin/storage/orphans` | `database:write` | Deprecato, senza `?scan=`: esegue nuovamente la scansione ed elimina all'interno della richiesta. `409 STORAGE_SCAN_INCOMPLETE` quando non è stato possibile leggere una tabella |
| `POST` | `/api/admin/storage/move` | `database:write` | Copia una cartella in un'altra sorgente con le stesse chiavi, una pagina per chiamata — ciò che invia `cora storage move`; `400 STORAGE_SAME_LOCATION` per `deleteSource` tra due sorgenti archiviate nella stessa posizione |
| `POST` | `/api/admin/storage/move/verify` | `database:write` | Elenca nuovamente la sorgente dopo uno spostamento, con lo stesso corpo della richiesta, una pagina per chiamata: `{ checked, notMoved: [{ key, reason }], cursor? }` — ogni file ancora presente nella sorgente con `deleteSource`, ogni file di cui la destinazione non ha una copia senza di esso. `cora storage move` lo interroga al completamento dello spostamento |
| `GET` | `/api/admin/logs` | `logs:read` | Il buffer dei log recenti |
| `GET` | `/api/admin/logs/latest` | `logs:read` | Le voci di log più recenti |
| `GET` | `/api/admin/logs/stream` | `logs:read` | Server-sent events |
| `GET` | `/api/admin/rls-audit` | `schema:read` | L'ultimo risultato dell'audit pianificato |
| `GET` | `/api/admin/rls-simulator/options` | `schema:read` | Ruoli, ruoli di regola degli utenti e chiavi di servizio attive che un amministratore può simulare |
| `POST` | `/api/admin/rls-simulator/preview` | `schema:read` | Ogni tabella accessibile tramite `{ role?, userId?, apiKeyId? }`: righe visibili rispetto a quelle del chiamante, nascoste per scope o RLS, campi mascherati. Solo per sessioni di amministratori |
| `POST` | `/api/admin/sql/csv` | `database:write` | Trasmette in streaming l'intero risultato di una query di sola lettura come CSV — opzione "Download full result as CSV" di [Studio](/docs/studio/) |
| `GET` | `/api/admin/sql/snippets` | `database:read` | Gli snippet salvati della console SQL visibili al chiamante: i propri e quelli del team |
| `POST` | `/api/admin/sql/snippets` | `database:write` | Salva uno snippet (`name`, `sql`, `visibility`: `personal` o `team`, `favorite`) |
| `PATCH` | `/api/admin/sql/snippets/:id` | `database:write` | Modifica i campi di uno snippet; solo il proprietario o un amministratore |
| `DELETE` | `/api/admin/sql/snippets/:id` | `database:write` | Elimina uno snippet; solo il proprietario o un amministratore |
| `GET` | `/api/admin/branches/:name/diff` | `database:write` | Le modifiche apportate da un [branch](/docs/backend/branching/#reviewing-and-merging-a-branch): schema, criteri e righe, `?sampleLimit=&schemas=&maxRowsPerTable=` |
| `POST` | `/api/admin/branches/:name/merge` | `database:write` | Scrive le righe del branch nel genitore, `{ expectedFingerprint, onConflict?, skipBlocked? }`; `409` se uno dei due lati è cambiato rispetto al diff o se le righe sono in conflitto |
| `GET` | `/api/admin/schema/status` | `schema:read` | [Modifica dello schema in tempo reale](/docs/backend/live-schema-editing/) |
| `POST` | `/api/admin/schema/plan` | `schema:read` | Pianifica una modifica; non ne applica alcuna |
| `POST` | `/api/admin/schema/apply` | `schema:write` | Solo un utente umano, a meno che non sia abilitato `CORABASE_LIVE_SCHEMA_ALLOW_MACHINE_APPLY` |
| `POST` | `/api/admin/schema/reconcile/plan` | `schema:read` | Pianifica l'allentamento di `NOT NULL` e l'eliminazione delle colonne non dichiarate indicate in `drop`, per [schema reconcile](/docs/cli/schema/#cora-schema-reconcile); non ne applica alcuna |
| `POST` | `/api/admin/schema/reconcile/apply` | `schema:write` | Applica un piano di riconciliazione, solo se il relativo `digest` corrisponde al valore `confirm` inviato |
| `POST` | `/api/admin/schema/reload` | `schema:write` | Esegue nuovamente l'introspezione di PostgreSQL e ricarica REST, Realtime, OpenAPI, policy di storage, webhook, ruoli e job pianificati sul posto, senza riavvio |
| `GET` | `/api/admin/db/tables` | `database:read` | Elenca le tabelle PostgreSQL dell'utente con colonne, indici, policy RLS e overlay `corabase.table_meta` |
| `POST` | `/api/admin/db/tables` | `database:write` | Crea una tabella PostgreSQL con policy RLS e metadati iniziali opzionali (`dryRun: true` visualizza l'anteprima dell'SQL), quindi ricarica a caldo |
| `PATCH` | `/api/admin/db/tables/:table` | `database:write` | Rinomina una tabella, attiva/disattiva Row Level Security (`rlsEnabled`) o aggiorna le impostazioni di overlay dell'API `corabase.table_meta` (`meta`: cambiano solo le chiavi inviate; `null`, `[]` o `{}` ne cancella una), quindi ricarica a caldo |
| `DELETE` | `/api/admin/db/tables/:table` | `database:write` | Elimina (drop) una tabella PostgreSQL (richiede `{ confirm: "<table>" }` a meno che non sia `dryRun: true`) |
| `POST` | `/api/admin/db/tables/:table/columns` | `database:write` | Aggiunge una colonna a una tabella PostgreSQL e ricarica a caldo |
| `PATCH` | `/api/admin/db/tables/:table/columns/:column` | `database:write` | Modifica una colonna (rinomina, tipo, ammissibilità di null, valore predefinito) e ricarica a caldo |
| `DELETE` | `/api/admin/db/tables/:table/columns/:column` | `database:write` | Elimina (drop) una colonna (richiede `{ confirm: "<column>" }` a meno che non sia `dryRun: true`) |
| `POST` | `/api/admin/db/tables/:table/indexes` | `database:write` | Crea un indice su una tabella PostgreSQL |
| `DELETE` | `/api/admin/db/tables/:table/indexes/:index` | `database:write` | Elimina un indice su una tabella PostgreSQL |
| `POST` | `/api/admin/db/tables/:table/policies` | `database:write` | Crea una policy RLS PostgreSQL su una tabella e ricarica a caldo |
| `DELETE` | `/api/admin/db/tables/:table/policies/:policy` | `database:write` | Elimina una policy RLS PostgreSQL su una tabella e ricarica a caldo |
| `GET` | `/api/admin/db/tables/:table/details` | `database:read` | Vincoli di una tabella, chiavi esterne in entrambe le direzioni, trigger, permessi (grant), policy, utilizzo degli indici, statistiche di archiviazione e definizione sotto forma di SQL |
| `POST` | `/api/admin/db/tables/:table/constraints` | `database:write` | Aggiunge una chiave esterna, un vincolo univoco (unique) o di controllo (check) (`dryRun: true` visualizza l'anteprima dell'SQL) |
| `DELETE` | `/api/admin/db/tables/:table/constraints/:constraint` | `database:write` | Elimina un vincolo |
| `PATCH` | `/api/admin/db/tables/:table/triggers/:trigger` | `database:write` | Abilita o disabilita un trigger (`{ enabled }`) |
| `DELETE` | `/api/admin/db/tables/:table/triggers/:trigger` | `database:write` | Elimina un trigger |
| `POST` | `/api/admin/db/tables/:table/maintenance` | `database:write` | Esegue `ANALYZE` o `VACUUM (ANALYZE)` sulla tabella (`{ action }`) |
| `POST` | `/api/admin/db/tables/:table/refresh` | `database:write` | Aggiorna una vista materializzata |
| `GET` | `/api/admin/db/tables/:table/rows` | `database:read` | Righe lette come proprietario del database: `limit`, `offset`, `orderBy`, `direction` e `filters` (JSON); `format=csv` trasmette in streaming tutte le corrispondenze |
| `POST` | `/api/admin/db/tables/:table/rows` | `database:write` | Inserisce righe (`{ rows }`), tutte o nessuna |
| `PATCH` | `/api/admin/db/tables/:table/rows` | `database:write` | Aggiorna una riga in base alla chiave primaria (`{ key, values }`) |
| `DELETE` | `/api/admin/db/tables/:table/rows` | `database:write` | Elimina righe in base alla chiave primaria (`{ keys }`) |
| `GET` | `/api/admin/db/insights/sources` | `database:read` | I database che la vista Database può esaminare (`?source=` sulle route sottostanti) |
| `GET` | `/api/admin/db/insights/overview` | `database:read` | Versione del server, dimensione del database e connessioni in uso |
| `GET` | `/api/admin/db/insights/advisors` | `database:read` | Rilevamenti di sicurezza da `rls-check` e rilevamenti di prestazioni (indici inutilizzati o duplicati, chiavi esterne non indicizzate, chiavi primarie mancanti, righe morte) |
| `GET` | `/api/admin/db/insights/queries` | `database:read` | Le istruzioni più pesanti ricavate da `pg_stat_statements` (`sort`, `limit`), o il motivo per cui non possono essere lette |
| `POST` | `/api/admin/db/insights/queries/reset` | `database:write` | Reimposta `pg_stat_statements` |
| `GET` | `/api/admin/db/insights/activity` | `database:read` | Sessioni attive con le relative attese, durate e blocchi |
| `POST` | `/api/admin/db/insights/activity/:pid/cancel` | `database:write` | Annulla l'istruzione in esecuzione di una sessione (`pg_cancel_backend`) |
| `POST` | `/api/admin/db/insights/activity/:pid/terminate` | `database:write` | Termina una sessione (`pg_terminate_backend`) |
| `GET` | `/api/admin/db/catalog/functions` | `database:read` | Funzioni al di fuori degli schemi protetti, con le relative definizioni |
| `DELETE` | `/api/admin/db/catalog/functions/:schema/:name` | `database:write` | Elimina una funzione (con la relativa firma nel corpo) |
| `GET` | `/api/admin/db/catalog/triggers` | `database:read` | Tutti i trigger, con la relativa tabella e funzione |
| `GET` | `/api/admin/db/catalog/types` | `database:read` | Enum con i relativi valori, domini e tipi compositi |
| `POST` | `/api/admin/db/catalog/types/:schema/:name/values` | `database:write` | Aggiunge un valore a un enum (`ALTER TYPE … ADD VALUE`) |
| `GET` | `/api/admin/db/catalog/extensions` | `database:read` | Estensioni offerte dal server e quali sono installate |
| `POST` | `/api/admin/db/catalog/extensions/:name` | `database:write` | Installa un'estensione (`CREATE EXTENSION`) |
| `DELETE` | `/api/admin/db/catalog/extensions/:name` | `database:write` | Rimuove un'estensione (`DROP EXTENSION`) |
| `GET` | `/api/admin/storage/policies` | `database:read` | Elenca le policy di archiviazione dichiarative zero-code da `corabase.storage_policies` |
| `POST` | `/api/admin/storage/policies` | `database:write` | Crea una policy di accesso allo storage dichiarativa |
| `PATCH` | `/api/admin/storage/policies/:id` | `database:write` | Aggiorna una policy di accesso allo storage dichiarativa |
| `DELETE` | `/api/admin/storage/policies/:id` | `database:write` | Elimina una policy di accesso allo storage dichiarativa |
| `GET` | `/api/admin/webhooks` | `database:read` | Elenca i webhook di database zero-code da `corabase.webhooks` |
| `POST` | `/api/admin/webhooks` | `database:write` | Crea un webhook di database |
| `PATCH` | `/api/admin/webhooks/:id` | `database:write` | Aggiorna un webhook di database |
| `DELETE` | `/api/admin/webhooks/:id` | `database:write` | Elimina un webhook di database |
| `POST` | `/api/admin/webhooks/:id/test` | `database:write` | Invia una consegna di prova a un endpoint webhook configurato |
| `GET` | `/api/admin/roles` | `users:read` | Elenca `admin`, i ruoli dichiarati nel codice e i ruoli creati a runtime in `corabase.roles`, con i relativi scope e la loro provenienza |
| `POST` | `/api/admin/roles` | `users:write` | Crea o aggiorna un ruolo generato a runtime. Rifiutato per un ruolo dichiarato nel codice, uno scope del piano dati o sconosciuto, o uno scope non posseduto dal chiamante |
| `PUT` | `/api/admin/roles/:name` | `users:write` | Aggiorna un ruolo generato a runtime, secondo le stesse regole |
| `DELETE` | `/api/admin/roles/:name` | `users:write` | Elimina un ruolo generato a runtime di cui il chiamante possiede tutti gli scope |
| `GET` | `/api/admin/cron/jobs` | `cron:read` | Elenca i job pianificati SQL/HTTP zero-code da `corabase.cron_jobs` |
| `POST` | `/api/admin/cron/jobs` | `cron:write` | Crea un cron job pianificato SQL o HTTP zero-code. Un job SQL esegue la sua istruzione come connessione propria del server, quindi richiede anche `database:write` |
| `PATCH` | `/api/admin/cron/jobs/:id` | `cron:write` | Aggiorna un cron job pianificato zero-code; un job SQL, o uno che diventa tale, richiede anche `database:write` |
| `DELETE` | `/api/admin/cron/jobs/:id` | `cron:write` | Elimina un cron job pianificato zero-code |
| `GET` | `/api/admin/schema-editor/status` | `schema:read` | Indica se l'editor è disponibile e, in caso contrario, il motivo |
| `GET` | `/api/admin/schema-editor/tables` | `schema:read` | Tutte le tabelle esportate da `backend/schema/index.ts` così come lette dall'editor, specificando ciò che è modificato nel codice (in sola lettura) e perché — [Modifica dello schema in tempo reale](/docs/backend/live-schema-editing/#the-edits-tablepatch) |
| `POST` | `/api/admin/schema-editor/preview` | `schema:write` | `{ patches: TablePatch[] }`: i file che la modifica scriverebbe, compilati; non scrive nulla |
| `POST` | `/api/admin/schema-editor/apply` | `schema:write` | La stessa modifica, scritta in `backend/schema`; il database non viene toccato |
| `GET` | `/api/admin/schema-editor/unmapped-tables` | `schema:read` | Tabelle presenti nel database ma non dichiarate in `backend/schema`: `{ tables: [{ schema, table, rlsEnabled, policies, unimportable? }] }` |
| `GET` | `/api/admin/schema-editor/unmapped-tables/:schema/:table` | `schema:read` | Descrizione di una di esse: `{ table: { …, descriptor, rlsRaised?, notes } }`, per "Importa una tabella esistente". `404` se sconosciuta o già dichiarata, `400 SCHEMA_EDIT_REFUSED` se priva di chiave primaria |
| `GET` | `/api/admin/ui-config` | session | Le preferenze UI dello spazio di lavoro per tabella, quelle del chiamante, e se il chiamante può scrivere quelle dello spazio di lavoro — vedi [Personalizzazione di una tabella](/docs/frontend/customize-table/#customizations-ui-configjson-and-preferences) |
| `PUT` | `/api/admin/ui-config/workspace/:slug` | `schema:write` | Unisce un delta `UiTablePreferences` nelle preferenze dello spazio di lavoro di una tabella (`replace` le sostituisce). Scritto in `frontend/src/cms/ui-config.json` dove il server ha i permessi di scrittura sul sorgente del progetto, altrimenti in `corabase.ui_preferences` |
| `DELETE` | `/api/admin/ui-config/workspace/:slug` | `schema:write` | Rimuove le preferenze dello spazio di lavoro per una tabella |
| `PUT` | `/api/admin/ui-config/user/:slug` | session (un utente) | Le preferenze dell'utente chiamante per una tabella. Una chiave API non ne ha alcuna: `403 UI_PREFERENCES_NEED_A_PERSON` |
| `DELETE` | `/api/admin/ui-config/user/:slug` | session (un utente) | Rimuove le preferenze dell'utente chiamante per una tabella |
| `GET` | `/api/admin/dev/emails` | dev + `users:write` | Email intercettate dal transport di sviluppo invece di essere inviate |
| `DELETE` | `/api/admin/dev/emails` | dev + `users:write` | Svuota la casella di posta intercettata |

Anche `/api/admin/cron`, `/api/admin/logs` e `/api/admin/schema-editor` sono serviti sui loro percorsi antecedenti alla versione 0.17 senza il segmento `/admin`. Questi alias sono dedicati ai progetti non ancora aggiornati; scrivi il nuovo codice facendo riferimento al percorso canonico.

## Schema

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `GET` | `/api/schema/tables` | session, o una credenziale con `schema:read` o uno scope `data:*` | Tutte le tabelle servite da questo backend, come array JSON di descrittori redatti per il chiamante |
| `GET` | `/api/schema/tables/:slug` | come sopra | Un singolo descrittore. `404 TABLE_NOT_FOUND` se questa tabella non è servita al chiamante |

I descrittori costituiscono la base su cui il CMS esegue il rendering dei suoi valori predefiniti, con cui Studio disegna il visualizzatore dello schema e l'editor RLS, e tramite cui le app MCP renderizzano tabelle e moduli. Contengono le colonne con i relativi tipi Postgres, ammissibilità di null, regole di convalida e archiviazione, relazioni per slug e la postura di sicurezza a livello di riga. Il codice degli hook non lascia mai il server: un descrittore indica unicamente quali hook possiede una tabella.

Ciò che viene restituito al chiamante dipende dalla sua identità:

| Chiamante | Tabelle | Contenuti oscurati |
|---|---|---|
| Un amministratore, un possessore di `schema:read` o la chiave di servizio | ogni tabella, incluse le viste semplici | Colonne `.private()`, per chiunque |
| Qualsiasi altro utente autenticato, inclusi gli ospiti | solo le tabelle accessibili tramite una regola permissiva per i propri ruoli (più la tabella auth e le viste materializzate di cui possiede i `roles`) | colonne e relazioni per cui i propri ruoli non superano `access.read`; colonne `.private()`; solo le regole applicabili ai propri ruoli; relazioni con tabelle a cui non ha accesso; flag degli hook; SQL grezzo nelle regole, policy compilate, query delle viste e indici |
| Una credenziale (chiave API, token MCP o di piattaforma) | le tabelle specificate dai suoi scope `data:*`, o tutte quante con `schema:read` | come sopra, valutato in base agli scope posseduti |
| Nessun utente autenticato | nessuna — `401` — a meno che il backend non imposti `schemaTables: { public: true }` | in tal caso le tabelle con una regola `select` pubblica, oscurate come per il chiamante con i minori privilegi: nessuna colonna con un elenco `access.read`, nessun SQL grezzo, nessuna policy |

Un utente mantiene `metadata`, `softDelete`, `tenant`, `history` e `search` sulle tabelle a cui ha accesso. L'opzione `schemaTables: { persons: "all" }` nelle impostazioni del backend descrive ogni tabella e regola a qualsiasi chiamante autenticato; il valore predefinito è `"granted"`. Le connessioni MCP vengono valutate come credenziali dallo stesso serializzatore.

L'identità del chiamante proviene dall'adapter di autenticazione del backend, lo stesso interrogato dalle route dei dati; pertanto un backend dotato di un [adapter personalizzato](/docs/backend/auth-adapters/#the-adapter-decides-the-caller-everywhere) viene servito qui (e su `/api/docs` e su ogni superficie amministrativa) con i ruoli restituiti dal proprio adapter; una credenziale non riconosciuta restituisce un `401`.

Una credenziale che non possiede né `schema:read` né uno scope `data:*` riceve `403 SCOPE_MISSING`. Un backend privo di autenticazione configurata risponde a ogni richiesta con `404 SCHEMA_UNAVAILABLE`: non c'è alcun chiamante per cui oscurare i dati, e l'impostazione `auth.requireAuth: false` non modifica tale comportamento.

Le risposte contengono gli header `ETag: W/"<schema version>-<view>"`, `Cache-Control: private, no-cache` e `x-corabase-schema`; una richiesta il cui `If-None-Match` coincide con il tag corrente riceve `304`. Il tag cambia ogni volta che cambia lo schema, anche in seguito a una modifica dello schema in tempo reale.

`schemaTables` è un'opzione di `initializeCorabaseBackend` priva di variabile d'ambiente: un progetto generato vi accede tramite eject.

## Storage

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `POST` | `/api/storage/upload` | session + `storageAuthorize` | [Storage](/docs/backend/storage/) |
| `GET` | `/api/storage/file/*` | session + `storageAuthorize` | [Storage](/docs/backend/storage/) |
| `DELETE` | `/api/storage/file/*` | session + `storageAuthorize` | [Storage](/docs/backend/storage/) |
| `GET` | `/api/storage/metadata/*` | session + `storageAuthorize` | [Storage](/docs/backend/storage/) |
| `POST` | `/api/storage/metadata` | session + `storageAuthorize`, per chiave | [Storage](/docs/backend/storage/#storage-endpoints): metadati per un massimo di 100 oggetti |
| `GET` | `/api/storage/list` | session + `storageAuthorize` | [Storage](/docs/backend/storage/) |
| `POST` | `/api/storage/folder` | session + `storageAuthorize` | [Storage](/docs/backend/storage/) |
| `GET` | `/api/storage/sources` | session | Le origini di archiviazione denominate gestite da questo backend |
| `OPTIONS` | `/api/storage/tus` | none | Caricamenti ripristinabili: le versioni e le estensioni TUS supportate da questo server |
| `POST` | `/api/storage/tus` | session + `storageAuthorize` | Caricamenti ripristinabili: creazione |
| `GET` | `/api/storage/tus/:id` | proprietario del caricamento | Caricamenti ripristinabili: offset |
| `PATCH` | `/api/storage/tus/:id` | proprietario del caricamento | Caricamenti ripristinabili: append |
| `DELETE` | `/api/storage/tus/:id` | proprietario del caricamento | Caricamenti ripristinabili: annullamento |

Un deployment senza archiviazione configurata risponde su questo prefisso con un `501` specificando la variabile necessaria, anziché restituire un 404 come se la funzionalità non esistesse — a eccezione di `GET /api/storage/sources`, che risponde con `200` e un elenco vuoto.

## Push

Montato solo con `push: true` (`CORABASE_PUSH=true`). Con il push attivo ma senza chiavi configurate, ogni route risponde con `503 PUSH_NOT_CONFIGURED`. Le chiavi API e la chiave di servizio vengono rifiutate: una sottoscrizione appartiene al browser di una persona.

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `GET` | `/api/push/key` | session | La chiave pubblica VAPID — [Notifiche push](/docs/backend/push-notifications/) |
| `POST` | `/api/push/subscriptions` | session | Questo browser accetta notifiche, per il chiamante — [Notifiche push](/docs/backend/push-notifications/#routes) |
| `DELETE` | `/api/push/subscriptions` | session | Le interrompe, sul browser del chiamante stesso — [Notifiche push](/docs/backend/push-notifications/#routes) |

## Funzioni

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `GET` | `/api/functions` | session | I nomi delle funzioni esposte e il numero di file che non è stato possibile caricare |
| any | `/api/functions/<name>` | qualsiasi cosa dichiarata dalla funzione. Una chiave API necessita inoltre di `functions:invoke` | [Funzioni personalizzate](/docs/backend/custom-functions/) |

Una route per ciascun file in `backend/functions/`, quindi i percorsi provengono dal tuo progetto. `GET /api/functions` li elenca solo a un chiamante autenticato — una sessione, una chiave API o la chiave di servizio — e restituisce `401` a chiunque altro: l'inventario degli endpoint personalizzati di un deployment non è pubblico.

## RPC

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `POST` | `/api/rpc/<name>` | il valore `access` dell'RPC: none per `"public"` (soggetto a rate limiting), session per `"authenticated"`; poi RLS all'interno della funzione. Una chiave API necessita inoltre di `data:read` (`data:write` per un'RPC con `write: true`) | [Funzioni SQL come RPC](/docs/backend/rpc/) |

Una route per ciascun `defineRpc` esportato da `backend/schema/index.ts`, quindi i percorsi provengono dal tuo progetto. Un nome non dichiarato risponde con `404 RPC_NOT_FOUND`, anche se il database contiene una funzione con quel nome.

## Meta e operazioni

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `GET` | `/livez` | none | Sola verifica di liveness: questo processo è in esecuzione. Non tocca il database, motivo per cui è il percorso di probe che un container dovrebbe utilizzare — `RUNTIME_LIVENESS_PATH` |
| `GET` | `/health`, `/api/health` | none | Liveness e readiness. Riporta ogni origine dati configurata, non solo quella predefinita |
| `GET` | `/api/docs` | di default il pubblico dell'endpoint dello schema (401 anonimo a meno che non sia impostato `schemaTables.public`, 403 per una credenziale priva di scope di schema o dati); none quando `enableSwagger` è `true`; il gate admin quando `false` | Il documento OpenAPI 3.0 delle tabelle descritte al chiamante da `GET /api/schema/tables` (tutte con `enableSwagger: true`). `404 DOCS_UNAVAILABLE` quando non è configurata alcuna autenticazione |
| `GET` | `/api/swagger` | none | Swagger UI. Solo quando `enableSwagger` è `true`, e mai in produzione |
| `GET` | `/api/meta/schema-version` | none | L'hash dello schema da cui è stato compilato questo backend e la versione del runtime, e nient'altro |
| `GET` | `/api/meta/contract` | `schema:read` | `{ schemaVersion, runtime: { version, contract }, tables }` — ogni tabella così come la vede un amministratore, l'input di `cora generate-sdk --from`. `404` quando non è configurata alcuna autenticazione |
| `GET` | `/metrics` | `CORABASE_METRICS_TOKEN` se impostato | Metriche Prometheus, quando `CORABASE_METRICS=true` |
| `GET` | `/metrics/history` | `CORABASE_METRICS_TOKEN` se impostato | Le serie storiche registrate utilizzate dai grafici di Studio. `501` su un runtime privo di backend |
| `GET` | `/metrics/history/batch` | `CORABASE_METRICS_TOKEN` se impostato | Fino a 16 serie registrate contemporaneamente, `?series=<a>,<b>&minutes=<n>&bucket=<1\|5\|30\|180>`, raggruppate in bucket. Include richieste al minuto ed errori per superficie. `501` su un runtime privo di backend |

Le connessioni WebSocket arrivano come upgrade HTTP sullo stesso server anziché su un percorso dedicato — vedi [Realtime](/docs/backend/realtime/).

## Superficie MCP

Montata solo quando `CORABASE_MCP_ENABLED=true`, che richiede anche `CORABASE_PUBLIC_URL` — vedi [Configurazione](/docs/getting-started/configuration/#mcp-surface). Disattivata per impostazione predefinita: nessun `CORABASE_ROLE` la abilita automaticamente, poiché concede l'accesso al progetto a software di terze parti e questa è una decisione riservata a un utente.

I documenti `.well-known` risiedono nell'**origin**, non sotto `basePath`: RFC 8414 e RFC 9728 definiscono tali percorsi rispetto all'origine, e un client li recupera prima di possedere qualsiasi token.

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `GET` | `/.well-known/oauth-protected-resource` | none | Metadati RFC 9728 che identificano questa risorsa e il relativo server di autorizzazione. Disponibile anche nel formato con suffisso di percorso |
| `GET` | `/.well-known/oauth-authorization-server` | none | Metadati RFC 8414: gli endpoint, i tipi di autorizzazione (grant type) e i metodi PKCE supportati da questo deployment |
| `POST` | `/mcp` | OAuth bearer, o una chiave API | L'endpoint del protocollo MCP. Agisce **come l'utente autenticato** (o come l'entità per cui agisce la chiave), quindi ogni lettura e scrittura è soggetta alla stessa RLS. Gli scope `data:*` determinano quali strumenti vengono offerti |
| `GET` | `/mcp` | OAuth bearer, o una chiave API | Risponde con `405` e `Allow: POST, DELETE`: questo server non apre stream avviati dal server. Il token viene verificato prima, quindi uno mancante o scaduto riceve invece la richiesta `401` |
| `DELETE` | `/mcp` | none | Risponde con `204`. L'endpoint non mantiene alcuna sessione, quindi non c'è nulla da terminare |
| `POST` | `/api/oauth/register` | rate-limited | Registrazione dinamica dei client secondo RFC 7591. Rifiutato quando `CORABASE_MCP_OPEN_REGISTRATION=false` |
| `GET` | `/api/oauth/authorize` | session | La schermata di consenso a cui viene reindirizzato un client |
| `POST` | `/api/oauth/authorize/decision` | session | La risposta dell'utente — approva o nega |
| `POST` | `/api/oauth/token` | credenziali client + PKCE | Scambia un codice di autorizzazione o effettua il refresh |
| `POST` | `/api/oauth/revoke` | credenziali client | Revoca del token secondo RFC 7009 |
| `GET` | `/api/oauth/grants` | session | Quali client questo utente ha autorizzato |
| `DELETE` | `/api/oauth/grants/:clientId` | session | Ne revoca uno, consentendo all'utente di annullare un consenso senza richiedere un amministratore |

L'endpoint MCP del pannello di amministrazione non fa parte di questa superficie: accetta la sessione del pannello di amministrazione, mai un token OAuth, ed è montato insieme alle route di amministrazione indipendentemente dall'impostazione di `CORABASE_MCP_ENABLED`, su un driver che applica la RLS a ogni chiamata.

| Metodo | Percorso | Gate | Dettagli |
|---|---|---|---|
| `POST` | `/api/admin/apps/mcp` | session, mai anonimo | **Sperimentale.** Gli stessi strumenti di `/mcp`, per l'utente autenticato, con `data:read`, `data:write` e `data:delete`, soggetti alla sua RLS. La vista `savedAppsView` del pannello di amministrazione apre le [app salvate](/docs/ai/remote-mcp/) tramite di esso |

## Correlati

- [API REST](/docs/backend/api/) — la panoramica completa delle route dei dati: filtri, ordinamento, paginazione, errori
- [Endpoint di autenticazione](/docs/backend/auth-endpoints/) — formati di richiesta e risposta per la tabella di autenticazione precedente
- [Ambiente e configurazione](/docs/getting-started/configuration/) — le variabili che determinano quali di queste route sono montate
