---
sourceHash: e374acd04649e3cf
title: Autenticazione
sidebar_label: Autenticazione
description: Configura l'autenticazione JWT, i provider OAuth, le email SMTP, la protezione dai bot e la tabella degli utenti sul backend di Corabase.
---

L'autenticazione è suddivisa in tre pagine, poiché svolge tre compiti distinti. Questa pagina è dedicata alla **configurazione**: cosa inserire nel blocco `auth` e nelle variabili d'ambiente.

- [Endpoint e token](/docs/backend/auth-endpoints/) — le route montate dal backend, la struttura delle risposte, l'MFA, il contesto del database visibile a una policy, JWKS e le service key.
- [Adattatori di autenticazione personalizzati](/docs/backend/auth-adapters/) — sostituire il provider integrato con Clerk, Firebase Auth o una soluzione proprietaria.

## Panoramica

Corabase include un sistema completo di autenticazione backend:

- **Token JWT** — Flusso di access e refresh token con scadenza configurabile
- **Provider OAuth** — Google, LinkedIn, GitHub, Microsoft, Apple e altri
- **Email SMTP** — Flussi di reimpostazione della password e verifica dell'email
- **Hook di autenticazione** — Hook del ciclo di vita per la creazione degli utenti e altro
- **Adattatori di autenticazione personalizzati** — Integra Firebase Auth, Auth0, Clerk o qualsiasi provider esterno
- **Service key** — Chiave statica per l'autenticazione server-to-server
- **Auto-bootstrapping** — Al di fuori della produzione, il primo utente ottiene automaticamente il ruolo di amministratore; un deployment in produzione definisce il proprio amministratore tramite `CORABASE_ADMIN_EMAIL` / `CORABASE_ADMIN_PASSWORD`

## Configurazione

:::note[Dove va inserita]
**Runtime gestito:** variabili d'ambiente — `JWT_SECRET`, `AUTH_*`, `SMTP_*`, `CAPTCHA_*` e le coppie `*_CLIENT_ID` / `*_CLIENT_SECRET` per ciascuno dei dodici provider ([i nomi esatti](#i-nomi-delle-variabili-dambiente); per Apple sono quattro chiavi, non una coppia). La tabella degli utenti è il [`defineAuthTable`](#la-tabella-degli-utenti) esportato da `backend/schema/index.ts`.
**Nessuna route gestita:** `auth.hooks`. Sono funzioni; è necessario eseguire l'eject per passarle.
**Con eject eseguito:** `initializeCorabaseBackend({ auth })` in `backend/src/index.ts`.
:::

Il blocco `auth` in `initializeCorabaseBackend` controlla tutta l'autenticazione del backend:

```typescript no-verify
const backend = await initializeCorabaseBackend({
    // ...
    auth: {
        jwtSecret: env.JWT_SECRET,           // Required — signing secret
        accessExpiresIn: "1h",               // Access token lifetime (default: 1h)
        refreshExpiresIn: "30d",             // Refresh token lifetime (default: 30d)
        serviceKey: env.CORABASE_SERVICE_KEY,  // Optional — for server-to-server calls
        allowRegistration: true,             // Allow new signups (default: false)

        // OAuth providers
        google: env.GOOGLE_CLIENT_ID
            ? { clientId: env.GOOGLE_CLIENT_ID }
            : undefined,

        // SMTP email (for password reset, email verification)
        email: env.SMTP_HOST
            ? {
                from: env.SMTP_FROM || `${env.APP_NAME} <noreply@example.com>`,
                smtp: {
                    host: env.SMTP_HOST,
                    port: env.SMTP_PORT,              // 587 for TLS, 465 for SSL
                    secure: env.SMTP_SECURE,           // true for port 465
                    auth: env.SMTP_USER
                        ? { user: env.SMTP_USER, pass: env.SMTP_PASS! }
                        : undefined,
                    name: env.SMTP_NAME,               // Optional EHLO/HELO hostname
                    timeoutMs: 30_000,                 // Connect, greeting and silence limit (the default)
                },
                appName: env.APP_NAME,
                logoUrl: env.EMAIL_LOGO_URL,           // Logo shown atop the default templates
                resetPasswordUrl: env.FRONTEND_URL,    // URL for password reset page
            }
            : undefined,

        // Lifecycle hooks
        hooks: {
            afterUserCreate: async (user) => {
                console.log(`New user registered: ${user.email}`);
            }
        }
    }
});
```

### Il blocco `auth`, in dettaglio

| Chiave | Tipo | Predefinito | Descrizione |
|-----|------|---------|--------------|
| `jwtSecret` | `string` | — | Segreto di firma HS256. Obbligatorio in produzione |
| `signingKeys` | `JwtSigningKeyConfig[]` | — | Chiavi di firma asimmetriche — consulta [Token asimmetrici e JWKS](/docs/backend/auth-endpoints/#asymmetric-tokens-and-jwks) |
| `activeKid` | `string` | prima chiave | Indica quale chiave tra `signingKeys` emette i nuovi token |
| `accessExpiresIn` | `string` | `1h` | Durata dell'access token |
| `refreshExpiresIn` | `string` | `30d` | Durata del refresh token. A scorrimento: ogni rotazione la rinnova, quindi corrisponde a quanto a lungo una sessione sopravvive all'**inattività**. Il runtime passa `JWT_REFRESH_EXPIRES_IN`, che anch'esso ha come valore predefinito `30d`. I browser limitano il cookie di refresh a 400 giorni, quindi un valore più lungo non apporta vantaggi in modalità cookie |
| `refreshTokenReuseIntervalSeconds` | `number` | `10` | Per quanto tempo un refresh token già ruotato può ancora emettere un duplicato della propria sessione, in modo che un client che perde la risposta di refresh non venga disconnesso |
| `refreshTokenReuse` | `"reject" \| "revoke-session"` | `"reject"` | Cosa succede a un refresh token presentato dopo tale intervallo. `"reject"` lo rifiuta (`TOKEN_ALREADY_USED`) e lo registra nei log, mantenendo valida la sessione: questo non è un rilevamento del riutilizzo, poiché chi ha effettuato il refresh per primo mantiene la sessione. `"revoke-session"` interrompe l'intero accesso in caso di replay (`SESSION_REVOKED`), come fa GoTrue, e l'utente deve autenticarsi nuovamente. Variabile `AUTH_REFRESH_TOKEN_REUSE` |
| `requireAuth` | `boolean` | `true` | Richiede una sessione per l'API dei dati |
| `allowRegistration` | `boolean` | `false` | Apre `POST /api/auth/register`. Al di fuori della produzione, il primo utente su una tabella vuota viene comunque ammesso; in produzione l'amministratore viene specificato con `CORABASE_ADMIN_EMAIL` |
| `disableSelfRegistration` | `boolean` | `false` | Interruttore di emergenza: chiude anche la finestra di bootstrap per il primo utente lasciata aperta da `allowRegistration: false` |
| `allowAnonymous` | `boolean` | `false` | Abilita `POST /api/auth/anonymous`. Volutamente non vincolato da `allowRegistration` — un'app pubblica a prevalente lettura potrebbe richiedere sessioni senza account. Trasformare un ospite in un account (`POST /api/auth/anonymous/link`) costituisce registrazione e richiede anche `allowRegistration` — e che `allowAnonymous` rimanga attivo: se disattivato, rifiuta anche gli ospiti già autenticati, impedendo loro di convertirsi in un account (`403 ANONYMOUS_AUTH_DISABLED`) |
| `allowUserLookup` | `boolean` | `false` | Monta `POST /api/auth/find-user` per i flussi di invito tramite email |
| `captcha` | `CaptchaConfig` | — | Protezione dai bot sulle route che inviano email — consulta [Protezione dai bot](#protezione-dai-bot) |
| `defaultRole` | `string` | — | Ruolo assegnato a un utente appena registrato quando non ne viene specificato uno. Non può essere `admin`, né un ruolo dichiarato con uno scope di livello amministrativo: in entrambi i casi l'avvio viene bloccato |
| `serviceKey` | `string` | — | Chiave statica per chiamate server-to-server — consulta [Autenticazione con Service Key](/docs/backend/auth-endpoints/#service-key-authentication) |
| `email` | `EmailConfig` | — | SMTP, per il ripristino password, verifica, inviti e magic link |
| `magicLink` | `boolean` | `false` | Abilita l'accesso senza password tramite email. Richiede `email` configurato; in caso contrario, le route rispondono con `503 EMAIL_NOT_CONFIGURED` |
| `emailOtp` | `boolean` | `false` | Abilita codici di accesso a sei cifre via email — consulta [Codici monouso via email](#codici-monouso-via-email). Stesso requisito di configurazione email |
| `deviceLogin` | `{ verificationUrl: string }` | — | Consente a un terminale o a un dispositivo privo di browser di autenticarsi tramite un altro browser — consulta [Accesso da dispositivo](/docs/backend/device-sign-in/). Richiede un database SQL |
| `magicLinkCreatesUsers` | `boolean` | `false` | Registrazione senza password: una richiesta di magic-link o codice email per un indirizzo senza account ne crea uno (senza password, non verificato finché il link o codice non viene utilizzato), se `allowRegistration` è attivo. Esegue `beforeUserCreate` e assegna il ruolo predefinito. Se disabilitato, queste richieste non creano nulla e rispondono a un indirizzo sconosciuto esattamente come farebbero per uno noto. Variabile `AUTH_MAGIC_LINK_CREATES_USERS` |
| `requireEmailVerification` | `boolean` | `false` | Rifiuta l'accesso con password finché l'indirizzo non viene verificato e impone la registrazione previa conferma — consulta [Verifica dell'email](/docs/backend/email-verification/). Richiede `email`; l'avvio fallisce senza di esso |
| `cookieAuth` | `CookieAuthConfig \| false` | attivo | Trasmette il refresh token come cookie `httpOnly`, `Secure`, `SameSite` anziché nel corpo JSON; con `false` viene restituito nel corpo — vedi sotto |
| `providers` | `OAuthProvider[]` | `[]` | L'array OAuth canonico; i campi nominati dei provider vengono risolti al suo interno |
| `allowedRedirectUris` | `string[]` | — | Limita i redirect URI accettati dalle route OAuth |
| `hooks` | `AuthHooks` | — | `beforeUserCreate`, `afterUserCreate`, `afterUserDelete`, … |

#### Refresh token in un cookie `httpOnly`

```typescript no-verify
auth: { cookieAuth: { sameSite: "Lax" } }
```

Il refresh token è la credenziale a lungo termine: se inserito nel corpo, qualsiasi vulnerabilità XSS
sulla pagina potrebbe leggerlo. `cookieAuth` lo memorizza in un cookie non accessibile agli script di pagina: è
attivo a meno che non venga disabilitato, sempre nel runtime e a partire dalla versione 0.30 in `initializeCorabaseBackend`.
L'**access** token rimane nel corpo, per l'header `Authorization`. Una richiesta
con `x-corabase-auth-flow: json` riceve il refresh token nel corpo; con
`cookieAuth: false` ogni richiesta lo riceve nel corpo, e un client browser richiede `authFlowMode: "json"`.

Devono essere rispettate due condizioni, altrimenti l'accesso fallisce completamente anziché degradare normalmente: le chiamate `fetch` del client
verso gli endpoint di autenticazione devono includere `credentials: "include"`, e il CORS deve consentire
le credenziali — il che richiede un elenco esplicito di origini, mai `origin: "*"`.
`AUTH_COOKIE_SAME_SITE` è la variabile d'ambiente per `sameSite`, e
`AUTH_COOKIE_SECURE` per `secure`.

Il cookie include l'attributo `Secure` a meno che non venga esplicitamente disabilitato: niente all'interno della richiesta
può dedurlo autonomamente (leggendolo dal protocollo della richiesta, che risulterebbe `http` dietro a un qualsiasi proxy
con terminazione TLS, invierebbe il token in chiaro). `AUTH_COOKIE_SECURE=false` è l'unica via d'uscita
per un deployment distribuito su semplice HTTP (un indirizzo LAN, un'appliance), e
genera un avviso all'avvio. `http://localhost` non ne ha bisogno.

| Chiave | Predefinito | |
|-----|---------|--|
| `cookieName` | `__rb_refresh` | |
| `domain` | dominio corrente | |
| `path` | `/` | |
| `sameSite` | `Lax` | `None` è riservato esclusivamente a frontend realmente cross-site |
| `secure` | `true` | Sicuro per impostazione predefinita; `AUTH_COOKIE_SECURE=false` per connessioni http non cifrate |

:::caution[Gli hook di tabella non vengono eseguiti per gli utenti auth]
La creazione e gli aggiornamenti degli utenti tramite il sistema di autenticazione — registrazione, gestione
utenti da parte dell'amministratore e OAuth — scrivono **direttamente** nello store utenti e aggirano la
pipeline di salvataggio della tabella. Un hook `beforeSave`/`afterSave`/`beforeDelete`/`afterDelete`
sulla tabella degli utenti **non** verrà eseguito per questi percorsi. Per
effetti collaterali come il provisioning di un team personale alla registrazione, usa gli hook del ciclo di vita dell'autenticazione
(`afterUserCreate`, `beforeUserCreate`, `afterUserDelete`, …), i quali
ricevono il record utente con tutti i campi valorizzati.

OAuth esegue gli stessi hook degli altri tipi di accesso: `beforeLogin` (con l'indirizzo
del provider e `"oauth"`), `beforeUserCreate` quando l'accesso comporta la creazione
dell'account, `afterUserCreate` e `onAuthenticated`. `onAuthenticated` viene
attivato anche durante il refresh di un token (`"refresh"`), il reset della password (`"password-reset"`) e
con un secondo fattore (`"mfa"`). `beforeLogin` non viene eseguito in occasione di un refresh, in quanto non
si tratta di un nuovo accesso. Per bloccare un account già autenticato, disabilitalo con
`PUT /api/admin/users/:uid { disabled: true }`: questo rifiuterà ogni tentativo di accesso e
refresh, invalidando ogni sessione e token associato.

`beforeEmailChange(user, newEmail)` viene eseguito quando un utente autenticato richiede di
modificare l'indirizzo associato al proprio account. Eventuali vincoli sull'indirizzo imposti in fase di registrazione
in `beforeUserCreate` (ad esempio, solo il proprio dominio) devono essere replicati qui, altrimenti
un utente potrebbe registrarsi con un indirizzo valido e poi passare a uno non consentito.

Un hook che nega l'operazione (`beforeUserCreate`, `beforeLogin`, `beforeUserDelete`,
`beforeEmailChange`) solleva un'eccezione. Il chiamante riceve un errore `400 HOOK_REJECTED` con il messaggio dell'eccezione, oppure
lo status associato all'errore: un'istanza di `ApiError` o qualsiasi errore con codice di stato 4xx.
:::

### Protezione dai bot

Il rate limiting limita le richieste da parte di un singolo chiamante. Tuttavia, mille indirizzi IP distinti che inviano una richiesta ciascuno
non supereranno mai una soglia per IP — e `/auth/register`, `/auth/forgot-password` e
`/auth/magic-link` comportano tutti l'invio di email, per cui il costo di un form non protetto si riflette
sulla reputazione del proprio dominio mittente.

```ts
auth: {
    captcha: {
        enabled: true,
        provider: "turnstile",              // or "hcaptcha"
        secret: process.env.CAPTCHA_SECRET
    }
}
```

Oppure tramite le variabili d'ambiente, configurazione tipica di un deployment gestito:

```bash
CAPTCHA_PROVIDER=turnstile
CAPTCHA_SECRET=...
CAPTCHA_ROUTES=register,forgotPassword,magicLink,emailOtp   # optional; this is the default
```

Il client invia il token generato dal widget come `captchaToken` nel corpo JSON, oppure
nell'header proprietario del widget (`cf-turnstile-response` / `h-captcha-response`). Entrambe le modalità sono
supportate; imposta `tokenField` per utilizzare una proprietà diversa nel body.

**`login` non è protetto per impostazione predefinita.** Sottoporre a verifica ogni tentativo di accesso penalizza tutti
gli utenti legittimi, mentre per gli attacchi di credential stuffing sono già previsti il rate limiter e il blocco dell'account.
Puoi comunque aggiungerlo a `routes` se necessario.

`POST /auth/anonymous/link`, dove a un utente anonimo vengono associati email e password, viene considerata
una registrazione: richiede la verifica per `register` ed esegue `beforeUserCreate`,
esattamente come avviene per `/auth/register`. L'accesso ospite in sé (`POST /auth/anonymous`) non richiede
alcuna verifica captcha.

#### Comportamento fail-closed

Se il provider non è raggiungibile, la verifica fallisce e la richiesta viene
respinta. Un aggressore in grado di indurre tale disservizio potrebbe altrimenti disattivare
la protezione, compromettendo il presupposto fondamentale del meccanismo di challenge.

L'inconveniente consiste nel fatto che un disservizio del provider blocca le nuove registrazioni. Si tratta tuttavia di un problema evidente,
visibile e risolvibile rimuovendo una singola chiave di configurazione — un esito preferibile rispetto a un malfunzionamento silente
rilevato solo quando il dominio email è ormai finito in blacklist.

#### Una configurazione errata impedisce l'avvio

Specificare `enabled: true` senza alcun provider, con un provider sconosciuto o in assenza del relativo secret impedirà
l'avvio dell'applicazione. Una protezione silente assente a fronte di una configurazione che la dichiara attiva
è un rischio che il sistema non può permettersi.

Al chiamante viene notificato esclusivamente che la verifica del captcha è fallita — senza mai rivelare se il token fosse
assente, malformato, già utilizzato o impossibile da verificare. I dettagli vengono riportati unicamente
nei log del server, poiché comunicarli a uno script automatico gli fornirebbe indicazioni utili per aggirare il controllo.

### Email in fase di sviluppo

In assenza di `SMTP_HOST`, le email di autenticazione non possono essere recapitate. Invece di rifiutare la
richiesta, il server di sviluppo intercetta il messaggio e ne stampa i link nel terminale:

```
⚠️  No SMTP is configured, so auth email is being captured here instead of sent.
ℹ️  [email] Sign in to Acme → you@example.com
             http://localhost:5173/auth/magic-link?token=…
```

Aprendo il link, il flusso si conclude sulla pagina preposta a quel percorso: il
CMS gestisce `/reset-password`, `/verify-email`, `/confirm-email-change` e `/auth/magic-link` per i magic link;
un frontend alternativo dovrà predisporre una pagina specifica per ciascun caso
(consulta la sezione dell'SDK [Magic Link](/docs/sdk/authentication/#magic-links)). Nessuna proprietà del token
cambia: viene generato, archiviato e validato esattamente come se provenisse da una casella
di posta reale; cambia unicamente il canale di recapito.

Questa modalità è attiva quando tutte e tre le seguenti condizioni sono soddisfatte, senza possibilità di deroga tramite configurazione:

- `SMTP_HOST` non è impostato — un server di posta configurato ha sempre la precedenza;
- `NODE_ENV` non è impostato su `production`. Un'email di reset password intercettata contiene un token
  di ripristino funzionante, perciò il buffer di cattura costituirebbe un archivio di credenziali critico che non
  deve assolutamente esistere in produzione;
- `FRONTEND_URL` è un URL assoluto con schema `http(s)`, altrimenti il link
  generato non avrebbe un indirizzo base valido e risulterebbe inutilizzabile.

Se anche una sola di queste condizioni non viene rispettata, `POST /auth/magic-link` e
`POST /auth/forgot-password` risponderanno con `503 EMAIL_NOT_CONFIGURED` come in precedenza. In
produzione, imposta `SMTP_HOST` (o `auth.email.sendEmail`) per recapitare le email normalmente.

#### Consultare le email intercettate senza ricorrere al terminale

I messaggi a terminale risultano utili solo finché vengono monitorati attivamente. Un server in esecuzione su Docker,
una finestra secondaria o una schermata che scorre rapidamente possono rendere introvabile un link stampato — per tale motivo,
le medesime email intercettate sono rese consultabili tramite HTTP:

```
GET    /api/admin/dev/emails      → { enabled: true, messages: [ … ] }
DELETE /api/admin/dev/emails      → svuota la casella di posta
```

Ogni messaggio riporta i campi `to`, `subject`, `at`, le sezioni `html` e `text`, nonché
`links` — ovvero gli URL assoluti estratti dal corpo nel loro ordine di apparizione, che
costituiscono l'informazione di effettivo interesse.

L'endpoint richiede lo scope `users:write`, tramite il medesimo controllo utilizzato per cron, log e backup, e
restituisce `501 DEV_MAILBOX_UNAVAILABLE` quando non ci sono messaggi da servire — con SMTP
configurato, le email vengono recapitate invece di essere trattenute. `NODE_ENV=production` ne rifiuta
l'accesso a prescindere: i messaggi contengono a tutti gli effetti credenziali di accesso valide.

### Codici monouso via email

Un magic link avvia la sessione sul dispositivo in cui è aperta la casella di posta. Ciò
risulta appropriato su un portatile, ma inadatto in molti altri contesti — uno schermo TV,
un terminale, un browser differente o un chiosco informativo. Un codice numerico supera questa limitazione,
perché l'utente può inserirlo manualmente.

```ts
auth: {
    emailOtp: true,   // or AUTH_EMAIL_OTP=true
    email: { /* … */ }
}
```

```ts
await corabase.auth.sendEmailOtp("someone@example.com");
// …l'utente legge le sei cifre dalla propria casella di posta…
const { user } = await corabase.auth.verifyEmailOtp("someone@example.com", "384102");
```

L'indirizzo email viene reinviato insieme al codice, e non si tratta di una mera comodità. Ciò che viene
memorizzato è l'hash dell'indirizzo combinato *insieme* al codice: di conseguenza, un eventuale tentativo di indovinare il valore
è mirato a un singolo account specifico — e non contro l'intera tabella degli account in un unico passaggio,
il che trasformerebbe un milione di possibilità in un vettore di attacco vulnerabile a ricerche prive di indirizzo.

I seguenti accorgimenti garantiscono la sicurezza delle sei cifre:

- **Validità di dieci minuti** e utilizzo singolo.
- **Cinque tentativi di verifica per indirizzo per ciascuna finestra temporale**, calcolati sull'indirizzo
  anziché sull'IP del chiamante: l'IP può essere facilmente ruotato dall'aggressore, a differenza dell'account
  preso di mira. I conteggi vengono memorizzati nello store di rate-limiting del deployment —
  per singola replica per impostazione predefinita, oppure condivisi impostando `CORABASE_RATE_LIMIT_STORE=sql`.
- **Cifre con distribuzione uniforme**, generate tramite `randomInt` anziché l'operatore modulo su byte casuali.
- `POST /auth/otp` risponde in modo indistinguibile per indirizzi non registrati, impedendo così
  di determinare se un dato utente sia presente nel sistema.

L'inserimento del codice ricevuto via email certifica la proprietà dell'indirizzo: un accesso riuscito
lo contrassegna quindi come verificato — esattamente come accade con un magic link. Su un account
non ancora verificato, questa prima conferma elimina inoltre tutte le informazioni non verificate in precedenza:
la password impostata, ogni identità collegata il cui provider non abbia confermato l'indirizzo e
qualsiasi credenziale creata sull'account in precedenza. Consulta
[Collegamento degli account tra diversi metodi di autenticazione](#collegamento-degli-account-tra-diversi-metodi-di-autenticazione).

### Personalizzazione grafica delle email predefinite

I template predefiniti per reimpostazione password, verifica, invito, benvenuto, magic link e
modifica email visualizzano un logo in cima alla scheda. Tale valore è ricavato da `email.logoUrl`:

```ts
email: {
    // …
    appName: "Acme",
    logoUrl: "https://acme.example/logo.png"   // 48×48, URL assoluto con https
}
```

Deve trattarsi di un file **PNG o JPG raggiungibile tramite URL assoluto `http(s)`**. I client email non
supportano SVG e bloccano gli URI di tipo `data:`. Inoltre, l'immagine viene scaricata dal client
del destinatario anziché dal server: per questo motivo percorsi relativi, data URI o file locali
non mostreranno alcun logo, evitando di mostrare un'immagine non funzionante. `appName` viene utilizzato come testo alternativo `alt`,
garantendo la visibilità del nome anche con il caricamento delle immagini disattivato.

Il comportamento di fallback è asimmetrico: `appName` ricade sul valore `Corabase`, mentre
il logo mostra il simbolo di Corabase solo se l'installazione **non** ha modificato
il proprio nome. Se `appName` viene impostato su un valore differente, nessun logo verrà mostrato fino alla definizione
esplicita di `logoUrl` — evitando così che gli utenti di Acme ricevano comunicazioni con il logo di Corabase da un indirizzo del dominio Acme.

Se decidi di sostituire un template tramite `email.templates`, queste considerazioni non si applicano: la
tua funzione gestirà l'intero contenuto del messaggio. `templates.emailChange(confirmUrl, user, newEmail)`
rappresenta il link inviato al nuovo indirizzo in caso di cambio email, mentre
`templates.emailChangeNotice(user, newEmail)` è l'avviso inviato all'indirizzo precedente;
in entrambi i contesti, `user.email` corrisponde all'indirizzo attualmente registrato.

### Provider OAuth

Ogni provider OAuth richiede come configurazione minima un `clientId`. Alcuni necessitano inoltre di un `clientSecret`:

```typescript
auth: {
    google:    { clientId: "..." },
    linkedin:  { clientId: "...", clientSecret: "..." },
    github:    { clientId: "...", clientSecret: "..." },
    microsoft: { clientId: "...", clientSecret: "...", tenantId: "..." },
    apple:     { clientId: "...", bundleIds: ["..."], teamId: "...", keyId: "...", privateKey: "..." },
    facebook:  { clientId: "...", clientSecret: "..." },
    twitter:   { clientId: "...", clientSecret: "..." },
    discord:   { clientId: "...", clientSecret: "..." },
    gitlab:    { clientId: "...", clientSecret: "..." },
    bitbucket: { clientId: "...", clientSecret: "..." },
    slack:     { clientId: "...", clientSecret: "..." },
    spotify:   { clientId: "...", clientSecret: "..." },
}
```

`gitlab` supporta inoltre un'opzione facoltativa `baseUrl`, utile per installazioni GitLab self-hosted.

#### I nomi delle variabili d'ambiente

Un deployment gestito o tramite bundle non espone un blocco `auth` in cui scrivere codice: la configurazione del
server avviene interamente tramite variabili d'ambiente. Ciascun provider sopra elencato richiede
quindi una coppia `<PROVIDER>_CLIENT_ID` / `<PROVIDER>_CLIENT_SECRET`, ed entrambi i valori devono
essere impostati affinché il provider risulti attivo:

```bash
DISCORD_CLIENT_ID=…
DISCORD_CLIENT_SECRET=…
```

L'endpoint `GET /api/auth/config` mostrerà quindi `discord` all'interno di `enabledProviders`, consentendo
di verificare la corretta acquisizione della coppia di valori.

Google può essere configurato indicando unicamente `GOOGLE_CLIENT_ID`: il suo flusso basato su ID token non richiede un secret, rendendo `GOOGLE_CLIENT_SECRET` facoltativo.

Apple non adotta un client secret convenzionale: Corabase firma un token JWT ES256 per ciascuna richiesta. Richiede `APPLE_TEAM_ID`,
`APPLE_KEY_ID` e `APPLE_PRIVATE_KEY` (il contenuto del file `.p8`, inclusi i ritorni a capo),
unitamente ad `APPLE_CLIENT_ID` (il Services ID per il web), `APPLE_BUNDLE_IDS`
(elenco separato da virgole degli identificatori per app iOS e macOS native), oppure entrambi. Il Services ID
è un'informazione pubblica, per cui `/auth/config` la espone per consentire il funzionamento del pulsante **Accedi con Apple** nel pannello di amministrazione.

Due impostazioni non prevedono una corrispondente variabile d'ambiente e richiedono l'uso del blocco `auth` (ossia un backend con eject o configurato via codice): `microsoft.tenantId`, che
altrimenti assume come valore predefinito `common` consentendo qualsiasi tenant Entra (a prescindere dal tenant, un indirizzo è considerato verificato solo se la registrazione dell'applicazione include il claim `xms_edov`), e
`gitlab.baseUrl`, per istanze self-hosted.

Ogni proprietà esplicita viene convertita all'avvio all'interno dell'array canonico `auth.providers`,
che rappresenta anche il punto di estensione per scenari non gestiti dai campi standard. I singoli elementi vengono creati mediante le factory `create*Provider`, e le due modalità
si fondono: i campi nominati vengono accodati dopo le definizioni esplicite:

```typescript no-verify
import { createGoogleProvider, createGitHubProvider } from "@corabase/server";

auth: {
    providers: [
        createGoogleProvider({ clientId: "…", clientSecret: "…" }),
        createGitHubProvider({ clientId: "…", clientSecret: "…" })
    ]
}
```

#### Limitare i Redirect URI

```typescript no-verify
auth: { allowedRedirectUris: ["https://admin.example.com/"] }
```

Se non specificato, l'unica verifica applicata al redirect OAuth è la corrispondenza con gli URI autorizzati
presso il provider stesso — il che autorizza **qualsiasi** URI registrato su quel client OAuth,
inclusi record quali `localhost` creati durante lo sviluppo o host di staging non rimossi. L'indicazione esplicita
delle origini effettivamente gestite dal backend permette di restringerli solo a quelli desiderati. Il confronto degli URI
si basa su origine e percorso; parametri di query, frammenti e barre finali (`/`) non vengono presi in considerazione.

### Collegamento degli account tra diversi metodi di autenticazione

Cosa succede se un utente si registra con email/password come `ada@example.com`,
e in seguito seleziona "Accedi con Google" associato al medesimo indirizzo? Corabase
**collega i due accessi a un unico account**, ma solo nel caso in cui il provider
attesti l'indirizzo email come verificato. Il sistema non creerà mai in modo silente un secondo account
per la stessa email.

Con `POST /api/auth/<provider>`, l'ordine di risoluzione è il seguente:

1. **Identità provider già nota**: se l'identità specifica di quel provider è già stata
   utilizzata in precedenza, viene restituito l'utente associato. L'indirizzo email non viene preso in esame.
2. **Account esistente con medesima email e verificata dal provider**: l'identità
   viene associata all'utente, che viene autenticato su quell'account. Si ottiene un unico account accessibile
   con due modalità. Nel caso di un account non ancora verificato, la verifica viene completata contestualmente (vedi sotto).
3. **Account esistente con medesima email, non verificata dal provider**:
   l'operazione viene respinta con stato `403 EMAIL_NOT_VERIFIED` e `details.reason` impostato a
   `provider-email-unverified`. Nessuna entità viene creata o modificata.
4. **Nessun account associato a quell'email**: viene creato un nuovo account, contrassegnato come
   verificato solo se il provider ha confermato l'indirizzo.

Il punto 3 rappresenta un presidio di sicurezza essenziale. Se per il collegamento fosse sufficiente
un'email non verificata fornita dal provider, chiunque riuscisse a farsi rilasciare da un provider
un indirizzo non proprio potrebbe appropriarsi dell'account Corabase corrispondente. Dal momento che Google garantisce
sempre `email_verified` per gli account effettivi, il punto 2 rappresenta il percorso tipico per
l'accesso con Google; il punto 3 intercetta principalmente provider che consentono agli utenti di specificare un indirizzo
arbitrario privo di conferma.

Anche lo stato pregresso dell'account riveste importanza. Nessuna convalida viene eseguita a monte sull'indirizzo
fornito a `POST /auth/register`: chiunque potrebbe quindi registrare l'indirizzo di un'altra persona
associandovi una password, oppure accedervi mediante un provider che non ne certifichi il possesso, restando in attesa. Di conseguenza, collegare l'accesso Google del legittimo proprietario
non deve preservare il canale d'accesso precedentemente creato da terzi.

Un provider che abbia attestato l'indirizzo, un link di verifica, un magic link, un
codice via email o un reset della password provano la proprietà dell'indirizzo e verificano l'account. Su
un account non ancora verificato, la prima prova di questo tipo rimuove la password
(un reset ne imposta una nuova) e ogni identità collegata il cui provider non abbia
verificato tale indirizzo, invalidando ogni sessione attiva prima di marcare l'account
come verificato: una password mai confermata viene dunque revocata al primo accesso con Google.
Vengono inoltre revocate tutte le [chiavi API personali](/docs/backend/api-keys/#personal-keys)
dell'account, rimossi tutti i fattori MFA con i relativi codici di recupero e annullate
eventuali modifiche dell'indirizzo email in sospeso. Ciascuno di questi elementi avrebbe potuto essere configurato
durante una sessione precedente all'arrivo del legittimo titolare, sopravvivendo
ad essa: una chiave API con i privilegi dell'account, un fattore MFA controllato dall'impostore, o un
link di conferma atto a deviare l'account verso una diversa casella postale.

Un link di verifica preserva solo ciò che l'utente che lo apre è in grado di confermare:
una sessione attiva dell'account oppure la relativa password. Consulta la sezione [Verifica dell'email](/docs/backend/email-verification/). Gli account creati da un
amministratore con `POST /api/admin/users` vengono salvati già come verificati, consentendo
all'invitato di utilizzare immediatamente "Accedi con Google". Un repository auth personalizzato sprovvisto
del metodo `unlinkUserIdentity` rifiuterà tale conferma con `409 UNVERIFIED_IDENTITIES` qualora
sia presente un'identità da dissociare.

Questo comportamento non è personalizzabile: non esiste deliberatamente alcuna opzione per autorizzare il collegamento
a partire da email non verificate.

### Verifica dell'email

La registrazione comporta l'invio all'indirizzo indicato di un link di verifica;
aprendo tale link vengono mantenute solo le credenziali che l'utente è contestualmente
in grado di provare. Il parametro `requireEmailVerification` impone che l'attivazione della registrazione
avvenga solo dopo la conferma. Consulta [Verifica dell'email](/docs/backend/email-verification/).

## Tabelle create automaticamente

<span class="since-badge" data-since="0.42">Dalla 0.42</span> Al primo avvio, Corabase crea automaticamente lo schema `corabase` e le seguenti tabelle all'interno del database:

- **`corabase.users`** — Account utente con email, hash della password, metadati e una colonna `roles` di tipo text[] (i ruoli sono memorizzati come array di testo inline per ottimizzare le query evitando join).
- **`corabase.user_identities`** — Le identità OAuth collegate a ciascun account, con una riga per ogni identità del provider.
- **`corabase.refresh_tokens`** — Sessioni persistenti contenenti l'hash dei refresh token, user agent e indirizzi IP. Include un indice univoco su `token_hash`. A ogni login corrisponde un `session_id`, condiviso da tutti i token generati per rotazione da esso; non essendovi vincoli per dispositivo, due browser differenti associati al medesimo IP costituiscono due sessioni separate. Ciascun token include il livello di garanzia (`aal`) e il metodo impiegato per l'accesso (`method`, restituito da `providerId`).
- **`corabase.password_reset_tokens`** — Token monouso a scadenza impiegati nei flussi di recupero password.
- **`corabase.magic_link_tokens`** — Token monouso a scadenza per l'accesso tramite magic link.
- **`corabase.mfa_factors`** — Metodi di autenticazione a più fattori registrati (es. segreti TOTP cifrati con AES-256).
- **`corabase.mfa_challenges`** — Log di verifica per il tracciamento dei tentativi di autenticazione MFA attivi.
- **`corabase.recovery_codes`** — Codici di backup/recupero multi-fattore salvati in formato hash.
- **`corabase.app_config`** — Tabella chiave-valore per le configurazioni di sistema.

I token soggetti a scadenza — link di reset, magic link, codici email, refresh token,
challenge MFA — vengono rimossi una volta all'ora a seguito del loro termine di validità. La pulizia viene eseguita
dai processi responsabili della gestione dei timer (tutti i ruoli ad eccezione di `functions` nelle architetture distribuite, salvo che `CORABASE_CRON_SCHEDULER=false` non li escluda da `api`) e
su una singola istanza del pool: ciascuna finestra oraria viene acquisita nella tabella `corabase.cron_claims`
con l'identificativo di job `corabase:auth:expired-tokens`, analogamente a un task cron. In presenza di
`cronPersistence: false` la tabella delle acquisizioni non viene utilizzata, determinando l'esecuzione della pulizia
su ciascuna istanza idonea. Qualsiasi token scaduto viene rigettato al momento dell'utilizzo a prescindere dall'avvenuta
pulizia; l'operazione periodica ha il solo scopo di prevenire l'eccessiva crescita dimensionale delle tabelle.

## Bootstrap del primo utente

In assenza di utenti nel database e purché il server **non** sia in esecuzione con `NODE_ENV=production`, il primo utente a registrarsi ottiene automaticamente il ruolo di amministratore. Da quel momento in poi, le successive registrazioni saranno regolate dal parametro `allowRegistration`.

In ambiente di produzione questa finestra di bootstrap è disattivata: un host raggiungibile pubblicamente
potrebbe essere registrato prima del completamento delle operazioni da parte dell'amministratore, esponendo il sistema al rischio
che chiunque vi acceda per primo ne assuma il controllo. Nei deployment in produzione il primo account di amministrazione viene configurato tramite variabili d'ambiente — `CORABASE_ADMIN_EMAIL` e `CORABASE_ADMIN_PASSWORD`, create all'avvio a tabella ancora vuota — oppure assegnando il ruolo tramite service key. A finestra chiusa, se la tabella è vuota la registrazione di bootstrap viene rifiutata con `SETUP_REQUIRED` (con relativo messaggio esplicito), un primo account creato tramite registrazione aperta assume il ruolo di utente standard, `GET /api/auth/config` non restituisce mai `needsSetup`, la chiamata a `POST /api/admin/bootstrap` viene rigettata e nei log di avvio compare un avviso qualora la tabella sia vuota e nessun amministratore sia stato indicato.

In locale su computer di sviluppo questo comportamento consente di inizializzare database vergini senza ricorrere a seeding manuale. Per scongiurare esecuzioni concorrenti e race condition nella generazione dello schema durante il riavvio a caldo (HMR) o l'inizializzazione, le operazioni di bootstrap vengono sincronizzate mediante un lock consultivo Postgres:
```sql
SELECT pg_advisory_xact_lock(hashtext('rebase_auth_functions_init'));
```

## La tabella degli utenti

Gli utenti vengono memorizzati nella tabella definita tramite `defineAuthTable` nel file
`backend/schema`. Si tratta di una tabella standard arricchita con le colonne necessarie al modulo auth,
una policy che consente a ciascun utente di visualizzare unicamente il proprio record e una restrizione riservata agli amministratori sulla
colonna `roles`. Il relativo blocco `auth` definisce i ruoli, gli scope dell'applicazione, le chiavi
API personali e gli hook richiamati quando un amministratore provvede alla creazione di un utente o alla reimpostazione di una
password:

```ts
import { defineAuthTable, col } from "@corabase/server/schema";

export const users = defineAuthTable("users", {
    columns: {
        id:    col.uuid().primaryKey().defaultRandom(),
        email: col.text().notNull().unique(),
    },
    rls: "admin-only",
    auth: {
        roles: { support: { name: "Support", scopes: ["users:read", "users:write", "logs:read"] } },
        personalKeys: true,
    },
});
```

La pagina [La tabella degli utenti](/docs/schema/auth-table/) illustra le colonne, le policy
predefinite, `onCreateUser` e `onResetPassword`; la guida [Ruoli e scope](/docs/backend/roles-and-scopes/)
descrive nel dettaglio i permessi accordati da ciascun ruolo e scope.

## Passaggi successivi

- **[Endpoint e token](/docs/backend/auth-endpoints/)** — l'elenco completo delle route registrate da questa configurazione
- **[Ruoli e scope](/docs/backend/roles-and-scopes/)** — i permessi accordati a ciascun ruolo e come token e chiavi possono restringerli
- **[Adattatori di autenticazione personalizzati](/docs/backend/auth-adapters/)** — come integrare un proprio identity provider
- **[Autenticazione frontend](/docs/frontend/authentication/)** — interfaccia di login, controller auth e gestione degli utenti
- **[Row-level security](/docs/collections/security-rules/)** — controllo dell'accesso a livello di riga
- **[Autenticazione nell'SDK tipizzato](/docs/sdk/authentication/)** — metodi di autenticazione disponibili nell'SDK con supporto dei tipi
