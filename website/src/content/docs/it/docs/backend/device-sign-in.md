---
sourceHash: f8f069fd2c363f14
title: Accesso da dispositivo
sidebar_label: Accesso da dispositivo
description: "Consenti a un terminale o a un altro dispositivo privo di browser di accedere tramite uno con browser: un codice breve, un link e l'approvazione di un utente autenticato. Il Device Authorization Grant di RFC 8628, come utilizzato da corabase cloud login."
---

Un terminale, un'app per smart TV o uno script non dispongono di un browser proprio, e digitare una password al loro interno è qualcosa da evitare. L'accesso da dispositivo delega il lavoro a un browser in cui l'utente ha già effettuato l'accesso: il dispositivo mostra un codice breve e un link, l'utente lo approva lì e il dispositivo riceve una sessione in risposta. Segue l'RFC 8628, l'OAuth 2.0 device authorization grant; è il modo in cui `corabase cloud login` accede a Corabase Cloud.

```ts
auth: {
    deviceLogin: { verificationUrl: "https://app.example.com/device" }
}
```

`verificationUrl` è una pagina della tua app. Viene aperta passando il codice come `?code=BCDF-GHJK` e, con l'utente autenticato, mostra i dettagli della richiesta permettendo di approvarla o rifiutarla:

```ts
const request = await client.auth.describeDeviceLogin(code);   // device name, IP, status
await client.auth.approveDeviceLogin(request.userCode);        // or denyDeviceLogin
```

Il dispositivo avvia la procedura ed esegue il polling:

```ts
const { deviceCode, userCode, verificationUriComplete, interval } = await client.auth.startDeviceLogin({ clientName: "My CLI on laptop" });
// show userCode and verificationUriComplete, then every `interval` seconds:
const result = await client.auth.pollDeviceLogin(deviceCode);
// { status: "pending" | "slow_down", interval } | { status: "denied" } | { status: "expired" }
// | { status: "approved", user, accessToken, refreshToken }: this client is now signed in
```

Un dispositivo esegue il polling in un ciclo come questo:

```typescript
const start = await client.auth.startDeviceLogin({ clientName: "My CLI on laptop" });
console.log(`Open ${start.verificationUriComplete} and check the code ${start.userCode}`);

let interval = start.interval;
for (;;) {
    await new Promise(resolve => setTimeout(resolve, interval * 1000));
    const result = await client.auth.pollDeviceLogin(start.deviceCode);
    if (result.status === "approved") break;          // signed in; the session is stored
    if (result.status === "denied" || result.status === "expired") throw new Error(result.status);
    interval = result.interval;                       // "pending", or "slow_down" with a longer one
}
```

Cosa garantisce la sicurezza:

- **L'approvazione richiede una sessione attiva** e il dispositivo ottiene quell'account. Mostra sulla pagina il codice, il nome del dispositivo e l'origine della richiesta, e consiglia di approvare solo un codice mostrato dal proprio dispositivo: l'attacco tipico contro questo flusso consiste in un malintenzionato che invia a qualcuno un link per approvare il dispositivo del malintenzionato stesso.
- **Il secondo fattore viene mantenuto.** Un account con un fattore verificato può approvare solo da una sessione `aal2`, e la sessione del dispositivo eredita il livello della sessione che l'ha approvata.
- **Dieci minuti, deciso una sola volta, rilasciato una sola volta.** Il codice del dispositivo viene memorizzato sotto forma di hash in `rebase.auth_device_logins`, inaccessibile al ruolo RLS.
- **Un'approvazione termina insieme alle sessioni dell'account.** Finché il dispositivo non la recupera, un'approvazione è una credenziale. La disconnessione da tutte le sessioni, una modifica o reimpostazione della password e la prima verifica di un indirizzo non verificato da parte del proprietario terminano ciascuna ogni sessione; un'approvazione effettuata prima di tali eventi non restituisce nulla al dispositivo (`invalid_grant`): dovrà ripartire da capo.
- **Polling cadenzato.** Se un dispositivo effettua il polling più velocemente del proprio intervallo, riceve la risposta `slow_down` e il suo intervallo aumenta di cinque secondi.
- Il polling restituisce sempre la sessione nel corpo della risposta, a prescindere da quanto impostato in `cookieAuth`: un dispositivo non possiede un cookie jar.

Le route sono `POST /auth/device`, `POST /auth/device/token`, `GET /auth/device/:code`, `POST /auth/device/approve` e `POST /auth/device/deny`. `/auth/config` restituisce `deviceLogin: true` quando è attivo.

Passi successivi: le restanti [opzioni `auth`](/docs/backend/authentication/), l'[indice degli endpoint](/docs/backend/endpoints/) e i [codici di errore](/docs/backend/errors/) restituiti dalle route di approvazione, nonché [`corabase cloud login`](/docs/cli/cloud/), che effettua l'accesso in questo modo.
