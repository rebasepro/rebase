---
sourceHash: 2770d83ffa857f4d
title: Chiavi API
sidebar_label: Chiavi API
description: "Chiavi a lunga durata per script, CI, agenti e integrazioni: chiavi di servizio e chiavi personali, gli scope che detengono, come si integrano con la row-level security e le route che le gestiscono."
---

## Chiavi API

Una chiave API è una credenziale bearer a lunga durata, `rk_live_…`, destinata a un chiamante che non è una persona in un browser: uno script, un job di CI, un agente, un client MCP, un altro servizio. Le operazioni consentite a una chiave sono definite da un elenco di [scope](/docs/backend/roles-and-scopes/), come `data:read:orders` o `cron:write`.

Ne esistono di due tipi:

- Una **chiave di servizio** (service key) è l'identità macchina del progetto stesso. Agisce come `api-key:<id>`, non come una persona. Chiunque possieda `keys:write` le gestisce, sotto `/api/admin/api-keys`.
- Una **chiave personale** (personal key) agisce come l'account che l'ha creata. Ciascun account gestisce le proprie, sotto `/api/auth/keys`, quando l'applicazione le abilita.

### Utilizzo di una chiave

Inviala come token bearer, come faresti con un token di accesso. `$API_URL` è l'indirizzo del tuo backend: qualunque valore sia stato stampato da `corabase dev`, oppure l'URL della tua distribuzione.

```bash
curl "$API_URL/api/data/orders" \
  -H "Authorization: Bearer rk_live_abc123..."
```

La stessa chiave funziona sulle API REST, sullo storage, sulle funzioni personalizzate, sulle superfici di amministrazione raggiungibili dai suoi scope, sul WebSocket realtime e sull'[endpoint `/mcp`](/docs/ai/remote-mcp/).

## Chiavi di servizio

### Crearne una

Una chiave di servizio richiede un nome e almeno uno scope.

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

Oppure con l'SDK client:

```ts
const { key } = await client.apiKeys.createKey({
    name: "Order sync",
    scopes: ["data:read:orders", "data:write:orders"],
    expires_at: "2027-01-01T00:00:00.000Z"
});
console.log(key.key); // the only time the plaintext is returned
```

La risposta include la chiave completa in chiaro (`rk_live_...`) **una sola volta**. Salvala immediatamente.

| Campo | Tipo | Descrizione |
|---|---|---|
| `name` | `string` | Un'etichetta leggibile per le persone |
| `scopes` | `string[]` | Cosa la chiave può fare. Almeno uno |
| `roles` | `string[]` | Ruoli RLS con cui viene eseguita la chiave, oltre a `service`. Facoltativo |
| `rate_limit` | `number \| null` | Richieste per intervallo di 15 minuti. `null` o assente usa il valore predefinito del server per le chiavi API, 1000. Consulta [Rate limit](#rate-limit) |
| `expires_at` | `string \| null` | Scadenza ISO-8601. Se assente, non scade mai |

### Scope e RLS: due controlli indipendenti

Una richiesta effettuata con una chiave passa attraverso due verifiche, ed entrambe devono autorizzarla:

1. **Gli scope della chiave**, verificati dalla route: `data:write:orders` consente alla chiave di scrivere su `orders` e nient'altro.
2. **La row-level security**, verificata dal database. Una chiave non la bypassa mai. Una chiave di servizio viene eseguita come `uid: "api-key:<id>"` con il ruolo `service`, oltre a qualsiasi `roles` le sia stato assegnato. Le regole basate sul proprietario (`owner_id = rebase.uid()`) non corrispondono mai ad essa.

Quindi una chiave che possiede `data:read` può comunque ottenere risultati vuoti. Questo è il normale funzionamento di RLS, non un bug. Concedi il ruolo `service` nelle regole `rls` della tabella, oppure assegna alla chiave il ruolo `admin`.

#### Una chiave di servizio legge zero righe finché una regola non concede `service`

Questo è il passaggio che fa sembrare non funzionante una chiave con gli scope corretti. La policy RLS che Corabase aggiunge a ogni tabella per impostazione predefinita viene compilata in:

```sql
(SELECT (rebase.uid() IS NULL) OR (string_to_array(rebase.roles(), ',') && ARRAY['admin']))
```

Questo è il contesto del server o un amministratore. Una chiave di servizio senza il ruolo `admin` non soddisfa nessuno dei due rami. Su una tabella la cui regola `rls` è `"admin-only"`, la richiesta ha esito positivo con un risultato vuoto e nessun errore che ne spieghi il motivo. Concedi il ruolo in modo esplicito nella configurazione `rls` della tabella:

```ts
rls: [
    { operation: "select", roles: ["service"], using: "true" }
]
```

Poiché `rebase.uid()` contiene l'id della chiave, una regola può anche limitare l'ambito delle righe a una singola chiave:

```ts
rls: [
    {
        operation: "select",
        condition: policy.compare(policy.authUid(), "eq", policy.literal("api-key:<id>"))
    }
]
```

#### Il ruolo `admin`

`roles: ["admin"]` (`--roles admin` nella CLI) fa eseguire la chiave anche con il ruolo RLS `admin`, consentendole di soddisfare le policy admin predefinite di ogni tabella che le mantiene. Tali policy coprono `SELECT`, `INSERT`, `UPDATE` e `DELETE`, quindi la row-level security non limita le operazioni di lettura, scrittura o eliminazione della chiave: questa può leggere, modificare ed eliminare ogni riga raggiungibile dai suoi scope. Il ruolo supera inoltre i controlli di amministrazione al di fuori del database: `requireAdmin` nelle [funzioni personalizzate](/docs/backend/custom-functions/) e le scritture che lo storage riserva agli amministratori. Non concede alcuno scope aggiuntivo: la chiave accede comunque solo a ciò che è elencato nei suoi `scopes`.

Chi crea una chiave può assegnarle solo i ruoli che possiede personalmente, a meno che non sia un amministratore.

### Accesso completo, per CI e migrazioni

`--full-access` assegna alla chiave tutti gli scope posseduti dal suo creatore, ad eccezione di `keys:read` e `keys:write`, che nessuna chiave può detenere. Tramite la CLI, che utilizza la chiave di servizio, ciò include ogni scope del data plane e dell'admin plane. Aggiungi `--roles admin` e la row-level security non limiterà più quali righe può leggere, modificare o eliminare:

```bash
corabase api-keys create -n "CI" --full-access --roles admin --expires-in 90
```

Questa è la configurazione corretta per CI, migrazioni e strumenti proprietari attendibili. Non è la configurazione adatta per un agente.

### Rate limit

Il `rate_limit` di una chiave indica quante richieste può effettuare in un intervallo di 15 minuti, e ogni punto di accesso viene conteggiato all'interno di un unico bucket, `api-key:<id>`:

- le sue richieste HTTP alle API per dati, storage e funzioni;
- i suoi frame di dati sul socket realtime: recuperi (fetch), conteggi, salvataggi ed eliminazioni, nonché le sottoscrizioni e le richieste di cronologia del canale oltre la [quota consentita](/docs/backend/realtime/#what-a-write-costs-and-the-limits) per ciascun socket;
- le sue richieste a [`/mcp`](/docs/ai/remote-mcp/).

Senza un `rate_limit`, il bucket adotta il valore predefinito del server per le chiavi API, pari a 1000. Una chiave personale non ha un `rate_limit` proprio e viene conteggiata nel rispettivo bucket a tale valore predefinito. Oltre tale limite, una richiesta HTTP risponde con `429` e un frame del socket con `RATE_LIMITED`.

Le route di amministrazione sotto `/api/admin` e i messaggi di amministrazione del socket, come quelli dell'editor SQL, non sono soggetti a rate limit.

Un amministratore che simula una chiave ("Simulate access", `x-rebase-simulate-api-key-id`) consuma la propria quota, non quella della chiave: l'integrazione che opera con quella chiave conserva l'intero budget a sua disposizione. La simulazione o l'impersonificazione di un utente viene addebitata all'amministratore allo stesso modo.

## Chiavi personali

Una chiave personale agisce **come il suo proprietario**: con il suo uid e i suoi ruoli esattamente come risultano al momento di ciascuna richiesta. Le regole basate sul proprietario (owner-style) trovano corrispondenza, quindi la chiave legge esattamente ciò che leggerebbe il suo proprietario, ristretto ai suoi scope. È adatta agli script personali di un utente, a una CLI sul proprio computer portatile o a uno strumento collegato al proprio account.

Sono disabilitate per impostazione predefinita, poiché ognuna rappresenta una credenziale a lunga durata per un account. Abilitale nel blocco `auth` della [tabella degli utenti](/docs/schema/auth-table/):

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

A quel punto, un account autenticato può gestire le proprie chiavi:

```ts
const { key } = await client.personalKeys.createKey({
    name: "My laptop",
    scopes: ["data:read", "functions:invoke:export"]
});
console.log(key.key); // shown once

const { keys } = await client.personalKeys.listKeys();
await client.personalKeys.revokeKey(keys[0].id);
```

Lo stesso vale via REST. `$ACCESS_TOKEN` è il token di accesso dell'account ottenuto al momento dell'accesso:

```bash
curl -X POST "$API_URL/api/auth/keys" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "My laptop", "scopes": ["data:read"] }'
```

Una chiave personale accetta `name`, `scopes` ed `expires_at`. Non include alcun parametro `roles`, poiché viene eseguita con i ruoli del suo proprietario, né `rate_limit`. L'invio di uno di questi due parametri genera un errore `400 INVALID_INPUT`.

Ciò che una chiave personale detiene sono i suoi scope, limitati a quanto posseduto dal suo proprietario **in quel preciso momento**. Rimuovendo un ruolo dal proprietario, tutte le chiavi da lui create si riducono di conseguenza. Se si elimina l'account, le sue chiavi smettono di funzionare. Disattivando `personalKeys`, anche tutte le chiavi personali smettono di funzionare. Inoltre, per un account il cui indirizzo non è stato ancora verificato, la prima prova dell'indirizzo (un magic link, un codice via email, un ripristino, un provider che ne attesta la validità) revoca ogni chiave creata in precedenza: qualcun altro potrebbe aver registrato l'indirizzo. Consulta [Collegamento degli account (Account Linking)](/docs/backend/authentication/#account-linking-across-sign-in-methods).

Solo un account può avere chiavi personali. Una chiave API, la chiave di servizio e una sessione guest vengono rifiutate: `403 API_KEY_SELF_MANAGEMENT_FORBIDDEN` per una chiave, `403 PERSONAL_KEY_NEEDS_ACCOUNT` per le altre due. Con la funzionalità disattivata, ogni route risponde con `403 PERSONAL_KEYS_DISABLED`.

## A cosa dà accesso ciascuno scope

### Dati

`data:read`, `data:write` e `data:delete`, generici o ristretti a una singola tabella (`data:read:posts`). L'operazione deriva dal metodo HTTP: `GET`, `HEAD` e `OPTIONS` leggono, `POST`, `PUT` e `PATCH` scrivono, `DELETE` elimina. `POST /api/data/:slug/bulk/delete` è considerata un'eliminazione, sebbene sia una `POST`.

Su un percorso annidato, l'operazione viene verificata sulla tabella in cui termina il percorso, e ogni tabella attraversata richiede `data:read`. A una chiave che possiede solo `data:read:posts` viene rifiutato l'accesso a `/api/data/authors/1/posts` finché non può leggere anche `authors`.

### Storage

`storage:read` elenca e scarica. `storage:write` carica e crea cartelle, e copre ogni passaggio di un caricamento ripristinabile (TUS), inclusi il controllo dell'offset e l'annullamento. `storage:delete` elimina. La destinazione è l'id di una sorgente di archiviazione (storage source). L'id della sorgente predefinita è `(default)`, quindi `storage:read:(default)` legge solo la sorgente predefinita, mentre `storage:write:avatars` scrive in una sorgente denominata `avatars`. Dopo la verifica dello scope, viene comunque eseguita [`storageAuthorize`](/docs/backend/storage-authorization/) con l'identità della chiave.

### Funzioni

`functions:invoke` richiama tutte le funzioni personalizzate. `functions:invoke:<name>` ne richiama una specifica. L'elenco delle funzioni tramite `GET /api/functions` richiede lo scope generico.

Non assegnare `functions:invoke` a una chiave che intendi mantenere di sola lettura. Una funzione è codice e può eseguire operazioni di scrittura. All'interno di una funzione, `getScopes(c)` e `hasScope(c, …)` leggono ciò che la chiave detiene, e un'applicazione può dichiarare i propri scope personalizzati affinché una funzione li verifichi. Consulta [Funzioni personalizzate](/docs/backend/custom-functions/#scopes-and-app-scopes).

### Superfici di amministrazione

Uno scope del piano amministrativo (admin plane) assegnato a una chiave consente l'accesso a tale superficie. Uno scheduler che attiva processi cron richiede `cron:write`. Un log shipper richiede `logs:read`. Un processo di backup richiede `backups:read`. L'[indice degli endpoint](/docs/backend/endpoints/#admin) elenca lo scope richiesto da ciascuna route.

`keys:read` e `keys:write` non possono mai essere assegnati a una chiave. Una chiave in grado di gestire chiavi potrebbe coniare il proprio successore o ampliare i propri permessi. Qualsiasi richiesta alle route delle chiavi effettuata con una chiave viene rifiutata con `403 API_KEY_SELF_MANAGEMENT_FORBIDDEN`. Gestisci le chiavi come utente in possesso di `keys:write`, oppure tramite la chiave di servizio.

### Realtime

Una chiave autentica anche il WebSocket: inviala nel messaggio `AUTHENTICATE`. Le operazioni di recupero (fetch) e le sottoscrizioni richiedono `data:read` sulla relativa tabella, i salvataggi `data:write`, le eliminazioni `data:delete`. Una sottoscrizione a un percorso annidato richiede lo scope generico. I canali (broadcast e presence) sono negati per le chiavi. I messaggi dell'editor SQL e dei branch richiedono `database:read` o `database:write`.

## Agenti e server MCP

Un agente richiede la chiave *più restrittiva* possibile adatta al suo scopo. Inizia con uno scope limitato e imposta una scadenza:

```bash
corabase api-keys create -n "My Agent" --scopes data:read:articles --expires-in 30
```

Ometti `data:delete` quando l'agente può modificare ma non deve rimuovere. L'operazione `delete` è separata da `write` proprio per questo motivo.

## Regole di creazione (minting)

Ogni chiave viene verificata rispetto a chi la crea, nello stesso modo su entrambe le route:

| Rifiuto | Quando |
|---|---|
| `400 INVALID_SCOPES` | Uno scope non è valido, è sconosciuto o contiene una destinazione non consentita. `details.validScopes` elenca gli scope che una chiave può detenere. Omette `keys:*`, che nessuna chiave può possedere |
| `400 UNKNOWN_SCOPE_TARGET` | Una destinazione indica una tabella, una sorgente di storage o una funzione che questo backend non gestisce |
| `400 KEY_MANAGEMENT_SCOPE` | È stato richiesto `keys:read` o `keys:write` |
| `403 SCOPE_EXCEEDS_CREATOR` | Uno scope che il creatore non possiede. Una chiave non ha mai più permessi dell'account che l'ha creata |
| `403 ROLE_EXCEEDS_CREATOR` | Un ruolo per la chiave di servizio che il creatore non possiede, quando il creatore non è un amministratore |
| `400 INVALID_ROLE` | Il nome di un ruolo è vuoto o contiene `,` `{` `}` `"` `\` o un carattere di controllo, che RLS interpreterebbe come altri ruoli |
| `403 KEY_OUTRANKS_CALLER` | In fase di modifica (`PUT`) o revoca (`DELETE`): la chiave possiede già un ruolo o uno scope che il chiamante non ha, e il chiamante non è un amministratore |

Una richiesta per la quale la chiave stessa non dispone dello scope necessario riceve risposta `403 SCOPE_MISSING`, con lo scope specificato in `details.requiredScope`. Consulta [Codici di errore](/docs/backend/errors/#authentication-and-accounts).

## Gestione delle chiavi

| Metodo | Percorso | Richiede |
|---|---|---|
| `GET` | `/api/admin/api-keys` | `keys:read` |
| `GET` | `/api/admin/api-keys/:id` | `keys:read` |
| `POST` | `/api/admin/api-keys` | `keys:write` |
| `PUT` | `/api/admin/api-keys/:id` | `keys:write`. Modifica `name`, `scopes`, `roles`, `rate_limit` o `expires_at`, secondo le stesse regole della creazione |
| `DELETE` | `/api/admin/api-keys/:id` | `keys:write`. Revoca |
| `GET` | `/api/auth/keys` | Un account: le proprie chiavi personali |
| `POST` | `/api/auth/keys` | Un account, con `personalKeys` abilitato |
| `DELETE` | `/api/auth/keys/:id` | Un account: revoca una delle proprie chiavi |

Ogni route restituisce le chiavi mascherate: `key_prefix`, mai l'hash. Ciascuna chiave riporta il proprio `kind` (`service` o `personal`), i propri `scopes`, i propri `roles` e, nel caso di una chiave personale, il proprio `owner_uid`.

La CLI supporta le chiavi di servizio: `corabase api-keys list`, `get`, `create`, `revoke` e `scopes`, che elenca tutti gli scope riconosciuti dal backend. Consulta il [riferimento della CLI](/docs/cli/#corabase-api-keys). Si autentica tramite `CORABASE_SERVICE_KEY` da `.env` e lo invia solo al server che `corabase dev` sta eseguendo per questo progetto; quindi, a server arrestato non invia nulla. Per un server eseguito in un altro modo, ad esempio con `corabase start` o in un container, imposta `CORABASE_BASE_URL` con il suo indirizzo ([l'ambiente proprio della CLI](/docs/getting-started/configuration/#the-clis-own-environment)).

## Chiavi create prima dell'introduzione degli scope

Le chiavi create prima dell'esistenza degli scope contengono un elenco `permissions` e un flag `admin`. All'avvio, il sistema assegna a ciascuna gli scope che le spettano attualmente. Nessun permesso viene ampliato; dove una vecchia autorizzazione non ha una corrispondenza esatta, viene ristretta:

| Vecchia autorizzazione | Scope attuali |
|---|---|
| `{ "collection": "posts", "operations": ["read", "write"] }` | `data:read:posts`, `data:write:posts` |
| `"*"` | `data:<op>` e `storage:<op>` per ciascuna operazione, più `functions:invoke` se includeva `write` |
| `"storage"` | `storage:<op>` per ciascuna operazione |
| `"functions"` | `functions:invoke`, solo se includeva `write` |
| `"functions/<name>"` | `functions:invoke:<name>`, solo se includeva `write` |
| `admin: true` | il ruolo `admin`, oltre a `users:read`, `users:write`, `schema:read`, `schema:write`, `backups:read`, `cron:read`, `cron:write`, `logs:read` |

Il secret non cambia, quindi un'integrazione continua a funzionare. Due autorizzazioni vengono ristrette:

- Un'autorizzazione su una funzione senza `write` decade completamente. In precedenza una richiesta `GET` era considerata come lettura, ma una funzione è codice e la sua invocazione non è una lettura.
- Una chiave admin non riceve alcun `database:*`, a cui non poteva accedere neanche prima, e nessun `keys:*`, che nessuna chiave può possedere.

Le vecchie colonne `permissions` e `admin` vengono mantenute, in modo che un rollback a una versione precedente del runtime possa ancora leggere le sue chiavi. Una richiesta che invia `permissions` o `admin` al posto di `scopes` viene rifiutata con `400 INVALID_INPUT`.

## Prossimi passi

- [Ruoli e scope](/docs/backend/roles-and-scopes/): tutti gli scope e come i ruoli li contengono
- [Indice degli endpoint](/docs/backend/endpoints/): lo scope richiesto da ciascuna route
- [Regole di sicurezza (RLS)](/docs/collections/security-rules/): ciò che il database applica oltre agli scope di una chiave
