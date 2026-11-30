---
sourceHash: f8f069fd2c363f14
title: Geräte-Anmeldung
sidebar_label: Geräte-Anmeldung
description: "Ermöglichen Sie einem Terminal oder einem anderen Gerät ohne Browser die Anmeldung über einen Browser: ein kurzer Code, ein Link und die Bestätigung durch einen angemeldeten Benutzer. RFC 8628 Device Authorization Grant, wie er von corabase cloud login verwendet wird."
---

Ein Terminal, eine TV-App oder ein Skript verfügt über keinen eigenen Browser,
und die Eingabe eines Passworts sollte dabei vermieden werden. Die Geräte-Anmeldung
überträgt diese Aufgabe an einen Browser, in dem die Person bereits angemeldet
ist: Das Gerät zeigt einen kurzen Code und einen Link an, die Person bestätigt
dies dort, und das Gerät erhält als Antwort eine Sitzung. Dies folgt RFC 8628,
dem OAuth 2.0 Device Authorization Grant; auf diese Weise meldet sich
`corabase cloud login` bei Corabase Cloud an.

```ts
auth: {
    deviceLogin: { verificationUrl: "https://app.example.com/device" }
}
```

`verificationUrl` ist eine Seite Ihrer App. Sie wird mit dem Code als
`?code=BCDF-GHJK` geöffnet und zeigt als angemeldeter Benutzer an, worum es
sich bei der Anfrage handelt, und bestätigt oder lehnt sie ab:

```ts
const request = await client.auth.describeDeviceLogin(code);   // device name, IP, status
await client.auth.approveDeviceLogin(request.userCode);        // or denyDeviceLogin
```

Das Gerät startet und pollt:

```ts
const { deviceCode, userCode, verificationUriComplete, interval } = await client.auth.startDeviceLogin({ clientName: "My CLI on laptop" });
// show userCode and verificationUriComplete, then every `interval` seconds:
const result = await client.auth.pollDeviceLogin(deviceCode);
// { status: "pending" | "slow_down", interval } | { status: "denied" } | { status: "expired" }
// | { status: "approved", user, accessToken, refreshToken }: this client is now signed in
```

Ein Gerät pollt in einer Schleife wie dieser:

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

Was für Sicherheit sorgt:

- **Die Bestätigung erfordert eine aktive Sitzung**, und das Gerät erhält Zugriff
  auf dieses Konto. Zeigen Sie den Code, den Namen des Geräts und den Ursprungsort
  der Anfrage auf der Seite an, und weisen Sie darauf hin, nur Codes zu bestätigen,
  die auf dem eigenen Gerät der Person angezeigt werden: Der Angriff auf diesen Grant
  besteht darin, dass ein Fremder jemandem einen Link sendet, um das fremde Gerät
  zu bestätigen.
- **Der zweite Faktor wird übernommen.** Ein Konto mit einem verifizierten Faktor
  kann nur über eine `aal2`-Sitzung bestätigen, und die Sitzung des Geräts erhält
  dieselbe Stufe wie die Sitzung, die sie bestätigt hat.
- **Zehn Minuten, einmalig entschieden, einmalig ausgegeben.** Der Geräte-Code wird
  gehasht in `rebase.auth_device_logins` gespeichert, gesperrt für die RLS-Rolle.
- **Eine Bestätigung endet mit den Sitzungen des Kontos.** Bis das Gerät sie
  abholt, ist eine Bestätigung ein Credential. Ein globales Abmelden (überall
  abmelden), eine Passwortänderung oder ein -reset sowie der erste Nachweis einer
  unbestätigten Adresse durch den Eigentümer beenden jeweils jede Sitzung; eine
  zuvor erteilte Bestätigung liefert dem Gerät nichts (`invalid_grant`): es muss
  von vorn beginnen.
- **Gedrosseltes Polling.** Ein Gerät, das schneller pollt als sein Intervall
  vorgibt, erhält als Antwort `slow_down`, und sein Intervall verlängert sich um
  fünf Sekunden.
- Die Polling-Antwort liefert die Sitzung immer im Body zurück, unabhängig von
  `cookieAuth`: Ein Gerät besitzt keinen Cookie-Speicher.

Die Routen lauten `POST /auth/device`, `POST /auth/device/token`,
`GET /auth/device/:code`, `POST /auth/device/approve` und
`POST /auth/device/deny`. `/auth/config` meldet `deviceLogin: true`, solange es
aktiviert ist.

Weiterführend: die übrigen [`auth`-Optionen](/docs/backend/authentication/), der
[Endpunkt-Index](/docs/backend/endpoints/) und die [Fehlercodes](/docs/backend/errors/),
die die Bestätigungsrouten zurückgeben, sowie [`corabase cloud login`](/docs/cli/cloud/),
das sich auf diese Weise anmeldet.
