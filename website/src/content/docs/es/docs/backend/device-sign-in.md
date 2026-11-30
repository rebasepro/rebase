---
sourceHash: f8f069fd2c363f14
title: Inicio de sesión de dispositivos
sidebar_label: Inicio de sesión de dispositivos
description: "Permite que una terminal u otro dispositivo sin navegador inicie sesión a través de uno: un código corto, un enlace y la aprobación de un usuario autenticado. La concesión de autorización de dispositivos de RFC 8628, tal como la usa corabase cloud login."
---

Una terminal, una aplicación de TV o un script no tienen un navegador propio, y escribir una
contraseña en ellos es algo que conviene evitar. El inicio de sesión de dispositivos delega el trabajo a un
navegador donde la persona ya ha iniciado sesión: el dispositivo muestra un código corto
y un enlace, la persona lo aprueba allí y el dispositivo recibe una
sesión como respuesta. Sigue el RFC 8628, la concesión de autorización de dispositivos de OAuth 2.0; es
la forma en que `corabase cloud login` inicia sesión en Corabase Cloud.

```ts
auth: {
    deviceLogin: { verificationUrl: "https://app.example.com/device" }
}
```

`verificationUrl` es una página de tu aplicación. Se abre con el código como
`?code=BCDF-GHJK`, y como usuario autenticado muestra de qué trata la solicitud y
la aprueba o la deniega:

```ts
const request = await client.auth.describeDeviceLogin(code);   // device name, IP, status
await client.auth.approveDeviceLogin(request.userCode);        // or denyDeviceLogin
```

El dispositivo inicia y realiza sondeos (polling):

```ts
const { deviceCode, userCode, verificationUriComplete, interval } = await client.auth.startDeviceLogin({ clientName: "My CLI on laptop" });
// show userCode and verificationUriComplete, then every `interval` seconds:
const result = await client.auth.pollDeviceLogin(deviceCode);
// { status: "pending" | "slow_down", interval } | { status: "denied" } | { status: "expired" }
// | { status: "approved", user, accessToken, refreshToken }: this client is now signed in
```

Un dispositivo realiza sondeos en un bucle como este:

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

Qué lo mantiene seguro:

- **Aprobar requiere una sesión activa**, y el dispositivo obtiene esa cuenta. Muestra
  el código, el nombre del dispositivo y desde dónde se solicitó en la página, e indica
  que solo se apruebe un código que el propio dispositivo de la persona muestre: el ataque contra esta concesión
  consiste en que un extraño envíe a alguien un enlace para aprobar el dispositivo del extraño.
- **El segundo factor se transfiere.** Una cuenta con un factor verificado solo puede
  aprobar desde una sesión `aal2`, y la sesión del dispositivo tiene el nivel
  de la sesión que la aprobó.
- **Diez minutos, decidido una vez, entregado una vez.** El código del dispositivo se almacena
  hasheado, en `rebase.auth_device_logins`, cerrado al rol de RLS.
- **Una aprobación finaliza junto con las sesiones de la cuenta.** Hasta que el dispositivo la
  recoge, una aprobación es una credencial. Cerrar sesión en todas partes, un cambio o
  restablecimiento de contraseña, y la primera verificación por parte del propietario de una dirección no verificada finalizan cada uno
  todas las sesiones, y una aprobación realizada antes de ellos no le otorga nada al dispositivo
  (`invalid_grant`): debe comenzar de nuevo.
- **Sondeo regulado.** A un dispositivo que sondea más rápido que su intervalo se le responde
  `slow_down` y su intervalo aumenta en cinco segundos.
- El sondeo siempre responde con la sesión en el cuerpo, independientemente de lo que indique `cookieAuth`:
  un dispositivo no tiene almacén de cookies.

Las rutas son `POST /auth/device`, `POST /auth/device/token`,
`GET /auth/device/:code`, `POST /auth/device/approve` y
`POST /auth/device/deny`. `/auth/config` reporta `deviceLogin: true` mientras está
activo.

A continuación: el resto de las [opciones de `auth`](/docs/backend/authentication/), el
[índice de endpoints](/docs/backend/endpoints/) y los [códigos de error](/docs/backend/errors/)
que responden las rutas de aprobación, y [`corabase cloud login`](/docs/cli/cloud/), que
inicia sesión de esta manera.
