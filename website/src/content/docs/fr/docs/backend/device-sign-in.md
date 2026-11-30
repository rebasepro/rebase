---
sourceHash: f8f069fd2c363f14
title: Connexion d'appareil
sidebar_label: Connexion d'appareil
description: "Permettez à un terminal ou à un autre appareil sans navigateur de se connecter via un navigateur : un code court, un lien et une approbation par un utilisateur connecté. Le flux d'autorisation d'appareil de la RFC 8628, tel qu'utilisé par corabase cloud login."
---

Un terminal, une application pour téléviseur ou un script ne dispose pas de
navigateur propre, et y saisir un mot de passe est la chose à éviter. La
connexion d'appareil délègue le travail à un navigateur où la personne est déjà
connectée : l'appareil affiche un code court et un lien, la personne l'approuve
à cet endroit, et l'appareil reçoit une session en réponse. Cela suit la RFC
8628, le flux d'autorisation d'appareil OAuth 2.0 (Device Authorization Grant) ;
c'est ainsi que `corabase cloud login` se connecte à Corabase Cloud.

```ts
auth: {
    deviceLogin: { verificationUrl: "https://app.example.com/device" }
}
```

`verificationUrl` est une page de votre application. Elle s'ouvre avec le code
sous la forme `?code=BCDF-GHJK`, et montre à l'utilisateur connecté la nature de
la demande afin qu'il l'approuve ou la refuse :

```ts
const request = await client.auth.describeDeviceLogin(code);   // device name, IP, status
await client.auth.approveDeviceLogin(request.userCode);        // or denyDeviceLogin
```

L'appareil démarre et interroge régulièrement l'API :

```ts
const { deviceCode, userCode, verificationUriComplete, interval } = await client.auth.startDeviceLogin({ clientName: "My CLI on laptop" });
// show userCode and verificationUriComplete, then every `interval` seconds:
const result = await client.auth.pollDeviceLogin(deviceCode);
// { status: "pending" | "slow_down", interval } | { status: "denied" } | { status: "expired" }
// | { status: "approved", user, accessToken, refreshToken }: this client is now signed in
```

Un appareil effectue ces requêtes dans une boucle telle que celle-ci :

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

Ce qui garantit la sécurité :

- **L'approbation nécessite une session active**, et l'appareil accède à ce
  compte. Affichez le code, le nom de l'appareil et l'origine de la demande sur la
  page, et indiquez de n'approuver qu'un code affiché par l'appareil de la
  personne elle-même : l'attaque visant ce mécanisme consiste pour un tiers
  malveillant à envoyer un lien pour faire approuver son propre appareil.
- **Le second facteur est transmis.** Un compte disposant d'un facteur vérifié
  ne peut approuver qu'à partir d'une session `aal2`, et la session de l'appareil
  hérite du niveau de la session qui l'a approuvée.
- **Dix minutes, décidé une seule fois, délivré une seule fois.** Le code de
  l'appareil est stocké sous forme de hachage, dans `rebase.auth_device_logins`,
  inaccessible pour le rôle RLS.
- **Une approbation prend fin avec les sessions du compte.** Tant que l'appareil
  ne l'a pas récupérée, une approbation agit comme un identifiant d'accès. Une
  déconnexion globale, une modification ou réinitialisation de mot de passe, ainsi
  que la première confirmation d'une adresse non vérifiée par son propriétaire
  mettent fin à chaque session ; une approbation créée avant ces événements ne
  donne alors rien à l'appareil (`invalid_grant`), qui doit recommencer.
- **Interrogations cadencées.** Un appareil qui sonde plus vite que son intervalle
  reçoit la réponse `slow_down` et son intervalle augmente de cinq secondes.
- La requête de vérification (poll) renvoie toujours la session dans le corps de
  la réponse, quel que soit le réglage de `cookieAuth` : un appareil ne dispose
  pas de gestionnaire de cookies.

Les routes sont `POST /auth/device`, `POST /auth/device/token`,
`GET /auth/device/:code`, `POST /auth/device/approve` et
`POST /auth/device/deny`. `/auth/config` indique `deviceLogin: true` lorsque la
fonctionnalité est activée.

À suivre : les autres [options d'`auth`](/docs/backend/authentication/),
l'[index des points de terminaison](/docs/backend/endpoints/) et les
[codes d'erreur](/docs/backend/errors/) renvoyés par les routes d'approbation,
ainsi que [`corabase cloud login`](/docs/cli/cloud/), qui utilise ce mode de
connexion.
