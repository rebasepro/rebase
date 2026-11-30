---
sourceHash: f8f069fd2c363f14
title: Login por dispositivo
sidebar_label: Login por dispositivo
description: "Permita que um terminal ou outro dispositivo sem navegador faça login por meio de um: um código curto, um link e uma aprovação por um usuário autenticado. A concessão de autorização de dispositivo da RFC 8628, como o corabase cloud login a utiliza."
---

Um terminal, um aplicativo de TV ou um script não possuem um navegador próprio, e digitar uma senha neles é algo a ser evitado. O login por dispositivo transfere esse trabalho para um navegador onde a pessoa já está conectada: o dispositivo exibe um código curto e um link, a pessoa aprova lá, e o dispositivo recebe uma sessão em resposta. Ele segue a RFC 8628, a concessão de autorização de dispositivo (device authorization grant) do OAuth 2.0; é assim que o `corabase cloud login` faz login no Corabase Cloud.

```ts
auth: {
    deviceLogin: { verificationUrl: "https://app.example.com/device" }
}
```

A `verificationUrl` é uma página da sua aplicação. Ela é aberta com o código como `?code=BCDF-GHJK` e, com o usuário conectado, mostra o que é a solicitação e a aprova ou nega:

```ts
const request = await client.auth.describeDeviceLogin(code);   // device name, IP, status
await client.auth.approveDeviceLogin(request.userCode);        // or denyDeviceLogin
```

O dispositivo inicia e faz polling:

```ts
const { deviceCode, userCode, verificationUriComplete, interval } = await client.auth.startDeviceLogin({ clientName: "My CLI on laptop" });
// show userCode and verificationUriComplete, then every `interval` seconds:
const result = await client.auth.pollDeviceLogin(deviceCode);
// { status: "pending" | "slow_down", interval } | { status: "denied" } | { status: "expired" }
// | { status: "approved", user, accessToken, refreshToken }: this client is now signed in
```

Um dispositivo faz polling em um loop como este:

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

O que garante a segurança:

- **A aprovação exige uma sessão ativa**, e o dispositivo obtém essa conta. Exiba o código, o nome do dispositivo e de onde a solicitação partiu na página, e instrua a aprovar apenas um código que o próprio dispositivo da pessoa estiver exibindo: o ataque a essa concessão consiste em um estranho enviar um link para alguém aprovar o dispositivo do invasor.
- **O segundo fator é mantido.** Uma conta com um fator verificado só pode aprovar a partir de uma sessão `aal2`, e a sessão do dispositivo herda o nível da sessão que a aprovou.
- **Dez minutos, decidido uma vez, entregue uma vez.** O código do dispositivo é armazenado com hash em `rebase.auth_device_logins`, restrito à role de RLS.
- **Uma aprovação termina junto com as sessões da conta.** Até que o dispositivo a colete, uma aprovação funciona como uma credencial. Encerrar a sessão em todos os lugares, uma alteração ou redefinição de senha e a primeira comprovação do proprietário de um endereço não verificado encerram, cada um, todas as sessões, e uma aprovação feita antes disso não concede nada ao dispositivo (`invalid_grant`): ele recomeça.
- **Polling compassado.** Um dispositivo que faz polling com frequência maior que o seu intervalo recebe a resposta `slow_down` e seu intervalo aumenta em cinco segundos.
- O polling sempre responde com a sessão no corpo, independentemente do que o `cookieAuth` definir: um dispositivo não possui armazenamento de cookies (cookie jar).

As rotas são `POST /auth/device`, `POST /auth/device/token`, `GET /auth/device/:code`, `POST /auth/device/approve` e `POST /auth/device/deny`. O `/auth/config` informa `deviceLogin: true` enquanto estiver ativado.

A seguir: as demais [opções de `auth`](/docs/backend/authentication/), o [índice de endpoints](/docs/backend/endpoints/) e os [códigos de erro](/docs/backend/errors/) que as rotas de aprovação respondem, e o [`corabase cloud login`](/docs/cli/cloud/), que faz login dessa forma.
