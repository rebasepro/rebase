---
sourceHash: e374acd04649e3cf
title: Autenticación
sidebar_label: Autenticación
description: Configura autenticación JWT, proveedores OAuth, correo SMTP, protección contra bots y la tabla de usuarios en el backend de Corabase.
---

La autenticación abarca tres páginas, porque consta de tres tareas. Esta trata sobre la **configuración**: qué va en el bloque `auth` y en el entorno.

- [Endpoints y tokens](/docs/backend/auth-endpoints/) — las rutas que monta el backend, los formatos de respuesta, MFA, el contexto de base de datos que ve una política, JWKS y claves de servicio.
- [Adaptadores de autenticación personalizados](/docs/backend/auth-adapters/) — reemplazo del proveedor integrado con Clerk, Firebase Auth o el tuyo propio.

## Descripción general

Corabase incluye un sistema completo de autenticación en el backend:

- **Tokens JWT** — Flujo de tokens de acceso y actualización (refresh) con expiración configurable
- **Proveedores OAuth** — Google, LinkedIn, GitHub, Microsoft, Apple y más
- **Correo SMTP** — Flujos de restablecimiento de contraseña y verificación de correo electrónico
- **Hooks de autenticación** — Hooks del ciclo de vida para la creación de usuarios y más
- **Adaptadores de autenticación personalizados** — Conecta Firebase Auth, Auth0, Clerk o cualquier proveedor externo
- **Clave de servicio (Service key)** — Clave estática para autenticación de servidor a servidor
- **Auto-inicialización (Auto-bootstrapping)** — Fuera de producción, el primer usuario obtiene automáticamente el rol de administrador; un despliegue en producción define a su administrador mediante `CORABASE_ADMIN_EMAIL` / `CORABASE_ADMIN_PASSWORD`

## Configuración

:::note[Dónde va esto]
**Runtime administrado:** entorno — `JWT_SECRET`, `AUTH_*`, `SMTP_*`, `CAPTCHA_*` y los pares `*_CLIENT_ID` / `*_CLIENT_SECRET` de proveedores, uno para cada uno de los doce proveedores ([las variables de entorno](#nombres-de-variables-de-entorno); el de Apple consta de cuatro claves, no de un par). La tabla de usuarios es el [`defineAuthTable`](#la-tabla-de-usuarios) exportado desde `backend/schema/index.ts`.
**Sin ruta administrada:** `auth.hooks`. Son funciones; expulsa (eject) para pasarlas.
**Eyectado (Ejected):** `initializeCorabaseBackend({ auth })` en `backend/src/index.ts`.
:::

El bloque `auth` en `initializeCorabaseBackend` controla toda la autenticación del backend:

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

### El bloque `auth`, al detalle

| Clave | Tipo | Por defecto | Qué hace |
|-----|------|---------|--------------|
| `jwtSecret` | `string` | — | Secreto de firma HS256. Requerido en producción |
| `signingKeys` | `JwtSigningKeyConfig[]` | — | Claves de firma asimétricas — consulta [Tokens asimétricos y JWKS](/docs/backend/auth-endpoints/#asymmetric-tokens-and-jwks) |
| `activeKid` | `string` | primera clave | Cuál de las `signingKeys` emite nuevos tokens |
| `accessExpiresIn` | `string` | `1h` | Tiempo de vida del token de acceso |
| `refreshExpiresIn` | `string` | `30d` | Tiempo de vida del token de actualización. Deslizante: cada rotación lo renueva, por lo que este es el tiempo que una sesión sobrevive a la **inactividad**. El runtime pasa `JWT_REFRESH_EXPIRES_IN`, que por defecto también es `30d`. Los navegadores limitan la cookie de actualización a 400 días, por lo que un valor mayor no aporta nada en modo cookie |
| `refreshTokenReuseIntervalSeconds` | `number` | `10` | Cuánto tiempo un token de actualización que ya fue rotado aún puede emitir un hermano de su sesión, para que un cliente que perdió una respuesta de actualización no cierre sesión |
| `refreshTokenReuse` | `"reject" \| "revoke-session"` | `"reject"` | Qué hace un token de actualización presentado después de esa ventana. `"reject"` lo rechaza (`TOKEN_ALREADY_USED`) y lo registra, manteniendo la sesión: esto no es detección de reutilización, ya que quien actualizó primero conserva la sesión. `"revoke-session"` finaliza todo el inicio de sesión ante dicha repetición (`SESSION_REVOKED`), como hace GoTrue, y el propietario vuelve a iniciar sesión. `AUTH_REFRESH_TOKEN_REUSE` |
| `requireAuth` | `boolean` | `true` | Requiere una sesión para la API de datos |
| `allowRegistration` | `boolean` | `false` | Abre `POST /api/auth/register`. Fuera de producción, el primer usuario en una tabla vacía es admitido en cualquier caso; en producción, el administrador se define con `CORABASE_ADMIN_EMAIL` |
| `disableSelfRegistration` | `boolean` | `false` | Interruptor general (kill switch): también cierra la ventana de inicialización del primer usuario que `allowRegistration: false` deja abierta |
| `allowAnonymous` | `boolean` | `false` | Habilita `POST /api/auth/anonymous`. Deliberadamente no está condicionado por `allowRegistration` — una aplicación pública mayormente de lectura puede requerir sesiones sin cuentas. Convertir un invitado en una cuenta (`POST /api/auth/anonymous/link`) se considera registro y también necesita `allowRegistration` — y que `allowAnonymous` siga activo: si se desactiva, también rechaza a los invitados que ya han iniciado sesión, de modo que ninguno puede convertirse en cuenta (`403 ANONYMOUS_AUTH_DISABLED`) |
| `allowUserLookup` | `boolean` | `false` | Monta `POST /api/auth/find-user` para flujos de invitación por correo electrónico |
| `captcha` | `CaptchaConfig` | — | Protección contra bots en las rutas que envían correos — consulta [Protección contra bots](#protección-contra-bots) |
| `defaultRole` | `string` | — | Rol asignado a un usuario recién registrado cuando no se especifica ninguno. No puede ser `admin` ni un rol declarado que contenga un alcance del plano de administración: el inicio (boot) rechaza ambos |
| `serviceKey` | `string` | — | Clave estática para llamadas de servidor a servidor — consulta [Autenticación con clave de servicio](/docs/backend/auth-endpoints/#service-key-authentication) |
| `email` | `EmailConfig` | — | SMTP, para restablecimiento de contraseña, verificación, invitaciones y magic links |
| `magicLink` | `boolean` | `false` | Habilita el inicio de sesión sin contraseña por correo electrónico. Requiere configurar `email`; sin él, las rutas responden `503 EMAIL_NOT_CONFIGURED` |
| `emailOtp` | `boolean` | `false` | Habilita códigos de inicio de sesión de seis dígitos por correo electrónico — consulta [Códigos de un solo uso](#códigos-de-un-solo-uso-por-correo-electrónico). Mismo requisito de correo |
| `deviceLogin` | `{ verificationUrl: string }` | — | Permite que una terminal u otro dispositivo sin navegador inicie sesión a través de uno — consulta [Inicio de sesión en dispositivos](/docs/backend/device-sign-in/). Requiere una base de datos SQL |
| `magicLinkCreatesUsers` | `boolean` | `false` | Registro sin contraseña: una solicitud de magic link o código por correo para una dirección sin cuenta crea una nueva (sin contraseña, sin verificar hasta que se utilice el enlace o código), siempre que `allowRegistration` esté activo. Ejecuta `beforeUserCreate` y asigna el rol por defecto. Desactivado, esas solicitudes no crean nada y responden a una dirección desconocida de la misma manera que a una conocida. `AUTH_MAGIC_LINK_CREATES_USERS` |
| `requireEmailVerification` | `boolean` | `false` | Rechaza el inicio de sesión con contraseña hasta que se verifique la dirección, y registra requiriendo confirmación previa — consulta [Verificación de correo electrónico](/docs/backend/email-verification/). Requiere `email`; el inicio lo rechaza si falta |
| `cookieAuth` | `CookieAuthConfig \| false` | activo | Entrega el token de actualización como una cookie `httpOnly`, `Secure` y `SameSite` en lugar de en el cuerpo JSON; `false` lo responde en el cuerpo — ver más abajo |
| `providers` | `OAuthProvider[]` | `[]` | El array canónico de OAuth; los campos de proveedores nombrados se resuelven en él |
| `allowedRedirectUris` | `string[]` | — | Restringe qué URIs de redirección aceptan las rutas OAuth |
| `hooks` | `AuthHooks` | — | `beforeUserCreate`, `afterUserCreate`, `afterUserDelete`, … |

#### Tokens de actualización en una cookie `httpOnly`

```typescript no-verify
auth: { cookieAuth: { sameSite: "Lax" } }
```

El token de actualización es la credencial de larga duración, y en el cuerpo cualquier vulnerabilidad XSS en la página puede leerlo. `cookieAuth` lo guarda en una cookie que los scripts de la página no pueden tocar: está activo a menos que se configure lo contrario, siempre en el runtime y desde la versión 0.30 en `initializeCorabaseBackend`. El token de **acceso** permanece en el cuerpo, para la cabecera `Authorization`. Una solicitud con `x-rebase-auth-flow: json` recibe el token de actualización en el cuerpo; con `cookieAuth: false` lo hacen todas las solicitudes, y un cliente de navegador necesita `authFlowMode: "json"`.

Se deben cumplir dos condiciones para evitar que el inicio de sesión falle por completo en lugar de degradarse: las peticiones del cliente (fetches) a los endpoints de autenticación necesitan `credentials: "include"`, y CORS debe permitir credenciales — lo que significa una lista explícita de orígenes, nunca `origin: "*"`. `AUTH_COOKIE_SAME_SITE` es la variable de entorno correspondiente a `sameSite`, y `AUTH_COOKIE_SECURE` a `secure`.

La cookie lleva el atributo `Secure` a menos que lo desactives, y nada en la solicitud puede alterarlo: si se leyera del protocolo de la solicitud, que es `http` detrás de cualquier proxy de terminación TLS, enviaría el token en texto plano. `AUTH_COOKIE_SECURE=false` es la única alternativa para un despliegue servido sobre HTTP simple (una dirección de red local o LAN, un appliance), y genera una advertencia al iniciar. `http://localhost` no lo necesita.

| Clave | Por defecto | |
|-----|---------|--|
| `cookieName` | `__rb_refresh` | |
| `domain` | dominio actual | |
| `path` | `/` | |
| `sameSite` | `Lax` | `None` es únicamente para un frontend genuinamente cross-site |
| `secure` | `true` | Secure por defecto; `AUTH_COOKIE_SECURE=false` para http plano |

:::caution[Los hooks de tabla no se ejecutan para usuarios de autenticación]
La creación y actualización de usuarios a través del sistema de autenticación — registro, administración de usuarios por admin y OAuth — escriben **directamente** en el almacén de usuarios y omiten la canalización de guardado de la tabla. Un hook `beforeSave`/`afterSave`/`beforeDelete`/`afterDelete` en la tabla de usuarios **no** se ejecutará en estas rutas. Para efectos secundarios como aprovisionar un equipo personal al registrarse, utiliza los hooks del ciclo de vida de autenticación (`afterUserCreate`, `beforeUserCreate`, `afterUserDelete`, …), los cuales reciben el registro de usuario completamente poblado.

OAuth ejecuta los mismos hooks que los demás métodos de inicio de sesión: `beforeLogin` (con la dirección del proveedor y `"oauth"`), `beforeUserCreate` cuando el inicio de sesión crea la cuenta, `afterUserCreate` y `onAuthenticated`. `onAuthenticated` también se dispara al refrescar el token (`"refresh"`), al restablecer la contraseña (`"password-reset"`) y con un segundo factor (`"mfa"`). `beforeLogin` no se ejecuta en una actualización de token, ya que no es un inicio de sesión. Para bloquear una cuenta que ya ha iniciado sesión, inhabilítala con `PUT /api/admin/users/:uid { disabled: true }`: esto rechazará cada inicio de sesión y actualización de token, y finalizará cada sesión y token que posea.

`beforeEmailChange(user, newEmail)` se ejecuta cuando un usuario autenticado solicita cambiar su cuenta a otra dirección. Cualquier regla de dirección que apliques en el registro dentro de `beforeUserCreate` (por ejemplo, permitir solo tu propio dominio) debe incluirse aquí también; de lo contrario, un miembro podría registrarse con una dirección permitida y luego cambiarla a cualquier otra.

Un hook que rechaza una acción (`beforeUserCreate`, `beforeLogin`, `beforeUserDelete`, `beforeEmailChange`) lanza una excepción. El cliente que realiza la petición recibe `400 HOOK_REJECTED` con el mensaje del error, o el código de estado que contenga el error: un `ApiError` o cualquier error con un `status` 4xx.
:::

### Protección contra bots

La limitación de tasa (rate limiting) acota a un solo cliente. Mil direcciones enviando una petición cada una nunca alcanzarán una ventana por IP — y `/auth/register`, `/auth/forgot-password` y `/auth/magic-link` envían correos, por lo que la factura de un formulario desprotegido se paga con la reputación de tu dominio de envío.

```ts
auth: {
    captcha: {
        enabled: true,
        provider: "turnstile",              // or "hcaptcha"
        secret: process.env.CAPTCHA_SECRET
    }
}
```

O desde las variables de entorno, que es lo que tiene un despliegue administrado:

```bash
CAPTCHA_PROVIDER=turnstile
CAPTCHA_SECRET=...
CAPTCHA_ROUTES=register,forgotPassword,magicLink,emailOtp   # optional; this is the default
```

El cliente envía el token del widget como `captchaToken` en el cuerpo JSON, o en la cabecera propia del widget `cf-turnstile-response` / `h-captcha-response`. Ambas opciones son aceptadas; configura `tokenField` para usar una clave diferente en el cuerpo.

**`login` no está protegido por defecto.** Un desafío (challenge) en cada inicio de sesión penaliza a cada usuario real, y el relleno de credenciales (credential stuffing) es precisamente para lo que sirven el limitador de tasa y el bloqueo de cuentas. Agrégalo a `routes` si lo deseas.

`POST /auth/anonymous/link`, donde un invitado obtiene un correo y una contraseña, cuenta como registro: requiere el desafío de `register` y ejecuta `beforeUserCreate`, al igual que `/auth/register`. El inicio de sesión de invitados en sí (`POST /auth/anonymous`) no requiere ningún desafío.

#### Falla en modo cerrado (fail-closed)

Si no se puede contactar con el proveedor, la verificación falla y la solicitud es rechazada. De lo contrario, un atacante capaz de provocar esa interrupción podría desactivar la protección, que es precisamente lo que un desafío nunca debe permitir.

El coste es que una caída del proveedor bloquea los registros. Esto es evidente, visible y se resuelve eliminando una clave de configuración — un fallo mucho mejor que uno silencioso que solo se descubre cuando el dominio de correo entra en una lista de bloqueo.

#### Un error de configuración impide el arranque

`enabled: true` sin proveedor, con un proveedor desconocido o sin secreto provocará el rechazo al iniciar. Un desafío que esté silenciosamente ausente cuando la configuración indica que está presente es el único fallo que esto no puede permitirse.

Al emisor solo se le informa de que el desafío falló — nunca si el token estaba ausente, malformado, ya utilizado o era inverificable. La causa exacta va a los registros (logs), porque revelárselo a un script le da pistas sobre cómo aproximarse más.

### Correo electrónico en desarrollo

Sin `SMTP_HOST`, el correo de autenticación no tiene a dónde ir. En lugar de rechazar la solicitud, un servidor de desarrollo captura el mensaje e imprime sus enlaces:

```
⚠️  No SMTP is configured, so auth email is being captured here instead of sent.
ℹ️  [email] Sign in to Acme → you@example.com
             http://localhost:5173/auth/magic-link?token=…
```

Sigue el enlace y el flujo se completará en la página que sirva esa ruta: el CMS sirve `/reset-password`, `/verify-email`, `/confirm-email-change` y el `/auth/magic-link` del magic link; cualquier otro frontend necesitará una página propia para cada una (consulta [Magic Links](/docs/sdk/authentication/#magic-links) en el SDK). Nada en el token cambia: se genera, almacena y valida exactamente igual a como se haría desde una bandeja de entrada real; solo la entrega es distinta.

Esto está activo siempre que se cumplan las tres condiciones, y no existe ningún ajuste que las cambie:

- `SMTP_HOST` no está configurado — un servidor de correo configurado siempre tiene prioridad;
- `NODE_ENV` no es `production`. Un correo capturado de restablecimiento de contraseña contiene un token de restablecimiento funcional, por lo que el búfer de captura actúa como un almacén de credenciales y no debe existir en producción;
- `FRONTEND_URL` es una URL absoluta `http(s)`, ya que de lo contrario el enlace enviado por correo no tendría base y no funcionaría al recibirlo.

Si alguna de ellas no se cumple, `POST /auth/magic-link` y `POST /auth/forgot-password` responden `503 EMAIL_NOT_CONFIGURED` como antes. En producción, define `SMTP_HOST` (o `auth.email.sendEmail`) para enviar correos reales.

#### Leer el correo capturado sin una terminal

El registro solo es útil para quien lo esté observando. Un servidor en Docker, una segunda ventana o una línea que se desplazó hacia arriba dejan un enlace que se imprimió y no se puede encontrar — por ello, la misma captura se sirve a través de HTTP:

```
GET    /api/admin/dev/emails      → { enabled: true, messages: [ … ] }
DELETE /api/admin/dev/emails      → empties the mailbox
```

Cada mensaje contiene `to`, `subject`, `at`, las partes `html` y `text`, y `links` — las URLs absolutas encontradas en el cuerpo, en el orden del documento, que es lo que realmente interesa.

Requiere el scope `users:write`, a través del mismo mecanismo de control que usan cron, logs y respaldos (backups), y responde `501 DEV_MAILBOX_UNAVAILABLE` cuando no hay nada que servir — con SMTP configurado, el correo se entrega en lugar de retenerse. `NODE_ENV=production` lo rechaza independientemente de cualquier otra configuración: lo que contienen estos mensajes es un inicio de sesión funcional.

### Códigos de un solo uso por correo electrónico

Un magic link abre la sesión en cualquier dispositivo que contenga la bandeja de entrada. Ese es el dispositivo adecuado en una laptop y el incorrecto en cualquier otro lugar — un televisor, una terminal, un segundo navegador, un quiosco. Un código supera esa brecha, porque es la persona quien lo traslada.

```ts
auth: {
    emailOtp: true,   // or AUTH_EMAIL_OTP=true
    email: { /* … */ }
}
```

```ts
await corabase.auth.sendEmailOtp("someone@example.com");
// …the person reads six digits out of their inbox…
const { user } = await corabase.auth.verifyEmailOtp("someone@example.com", "384102");
```

La dirección se envía de nuevo junto con el código, y esto no es una simple conveniencia. Lo que se almacena es un hash de la dirección *y* el código juntos, por lo que cualquier intento de adivinar es contra una cuenta identificada específica — no contra todas las cuentas de la tabla a la vez, que es lo que una búsqueda solo por código generaría a partir de un millón de posibilidades.

El resto de factores que hacen que seis dígitos sean suficientes:

- **Diez minutos**, y un solo uso.
- **Cinco intentos de verificación por dirección por ventana**, indexados por la dirección en lugar de la IP del emisor: el atacante puede rotar la IP, pero la cuenta bajo ataque no cambia. Los contadores residen donde esté el almacén de límite de tasa del despliegue — por réplica por defecto, compartido con `CORABASE_RATE_LIMIT_STORE=sql`.
- **Dígitos uniformes**, generados con `randomInt` en lugar de un módulo de bytes aleatorios.
- `POST /auth/otp` responde de forma idéntica para una dirección sin cuenta, por lo que no puede utilizarse para averiguar si alguien es cliente.

Leer un código de la bandeja de entrada verifica la dirección, por lo que un inicio de sesión exitoso la marca como verificada — exactamente igual a lo que ocurre al abrir un magic link. En una cuenta que aún no estaba verificada, esa primera prueba también elimina lo que nadie verificó: la contraseña, cada identidad vinculada cuyo proveedor no verificó la dirección y cada credencial emitida en la cuenta con anterioridad. Consulta [Vinculación de cuentas entre métodos de inicio de sesión](#vinculación-de-cuentas-entre-métodos-de-inicio-de-sesión).

### Personalización de marca en los correos por defecto

Las plantillas integradas de restablecimiento de contraseña, verificación, invitación, bienvenida, magic-link y cambio de correo renderizan un logotipo sobre la tarjeta. Proviene de `email.logoUrl`:

```ts
email: {
    // …
    appName: "Acme",
    logoUrl: "https://acme.example/logo.png"   // 48×48, absolute https URL
}
```

Debe ser un **PNG o JPG en una URL absoluta `http(s)`**. Los clientes de correo no renderizan SVG y bloquean las URIs `data:`, y la imagen es solicitada por el cliente del destinatario en lugar de tu servidor — por lo tanto, una ruta relativa, una URI data o un archivo local no renderizará ningún logotipo en lugar de mostrar una imagen rota. `appName` se utiliza como texto `alt`, de modo que un cliente con las imágenes desactivadas seguirá mostrando el nombre.

El valor de reserva (fallback) es deliberadamente asimétrico. `appName` recurre por defecto a `Corabase`, pero el logotipo solo recurre a la marca de Corabase mientras la instalación **no** haya sido renombrada. Si estableces `appName` con cualquier otro valor, no obtendrás logotipo hasta que definas `logoUrl`; de lo contrario, los usuarios de Acme recibirían el logotipo de Corabase en correos firmados por el dominio de Acme.

Si reemplazas una plantilla mediante `email.templates`, nada de esto aplica: tu función controla todo el cuerpo. `templates.emailChange(confirmUrl, user, newEmail)` es el enlace enviado por correo a la nueva dirección cuando un usuario cambia la suya, y `templates.emailChangeNotice(user, newEmail)` es la notificación enviada a la anterior; `user.email` representa la dirección actual en ambos casos.

### Proveedores OAuth

Cada proveedor OAuth se configura con un `clientId` como mínimo. Algunos proveedores requieren un `clientSecret`:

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

`gitlab` también admite un `baseUrl` opcional para instancias de GitLab autohospedadas.

#### Nombres de variables de entorno

Un despliegue administrado o empaquetado (bundle) no tiene un bloque `auth` en el cual escribir — configura el servidor en su totalidad a través del entorno —, por lo que cada proveedor mencionado anteriormente tiene un par `<PROVIDER>_CLIENT_ID` / `<PROVIDER>_CLIENT_SECRET`, y ambas partes deben definirse para que el proveedor quede configurado:

```bash
DISCORD_CLIENT_ID=…
DISCORD_CLIENT_SECRET=…
```

`GET /api/auth/config` listará entonces `discord` en `enabledProviders`, que es la forma de verificar que el par fue recibido.

Google se configura únicamente con `GOOGLE_CLIENT_ID`: su flujo con token de ID no necesita secreto, por lo que `GOOGLE_CLIENT_SECRET` es opcional.

Apple no tiene client secret: Corabase firma un JWT ES256 por cada intercambio. Requiere `APPLE_TEAM_ID`, `APPLE_KEY_ID` y `APPLE_PRIVATE_KEY` (el contenido del archivo `.p8`, incluidos los saltos de línea), además de `APPLE_CLIENT_ID` (el Services ID, para la web), `APPLE_BUNDLE_IDS` (identificadores separados por comas de tus aplicaciones nativas de iOS y macOS), o ambos. El Services ID es público, por lo que `/auth/config` lo publica para la función **Iniciar sesión con Apple** del panel de administración.

Dos opciones no tienen variable de entorno equivalente y requieren el bloque `auth` (es decir, un backend eyectado o configurado por código): `microsoft.tenantId`, que de lo contrario utiliza por defecto `common` y acepta cualquier tenant de Entra (con cualquier tenant, una dirección se considera verificada solo cuando el registro de la aplicación emite el claim `xms_edov`), y `gitlab.baseUrl`, para una instancia autohospedada.

Cada campo nombrado se resuelve al iniciar en `auth.providers`, que es el array canónico y el punto de extensión para todo aquello que los campos nombrados no cubran. Las entradas se construyen con las factorías `create*Provider`, y ambas formas se fusionan: los campos nombrados se agregan después de las entradas explícitas:

```typescript no-verify
import { createGoogleProvider, createGitHubProvider } from "@corabase/server";

auth: {
    providers: [
        createGoogleProvider({ clientId: "…", clientSecret: "…" }),
        createGitHubProvider({ clientId: "…", clientSecret: "…" })
    ]
}
```

#### Restricción de las URIs de redirección

```typescript no-verify
auth: { allowedRedirectUris: ["https://admin.example.com/"] }
```

Si no se define, la única verificación en una redirección OAuth es la coincidencia con las URIs registradas en el propio proveedor — lo que autoriza **cada** URI registrada en ese cliente OAuth, incluida la entrada `localhost` que alguien añadió para desarrollo y el host de staging que nadie eliminó. Listar los orígenes que este backend realmente sirve lo restringe exclusivamente a ellos. Las URIs se comparan considerando origen y ruta; los parámetros de consulta (query), el fragmento y la barra final (trailing slash) se ignoran.

### Vinculación de cuentas entre métodos de inicio de sesión

¿Qué sucede cuando alguien se registra con correo electrónico y contraseña como `ada@example.com`, y más tarde hace clic en "Iniciar sesión con Google" en una cuenta de Google con esa misma dirección? Corabase **vincula ambas en una sola cuenta**, pero únicamente cuando el proveedor certifica que el correo electrónico está verificado. Nunca crea silenciosamente una segunda cuenta para la misma dirección.

En `POST /api/auth/<provider>` el orden de resolución es:

1. **Identidad de proveedor conocida**: si esta identidad exacta de proveedor ha iniciado sesión antes, se devuelve ese usuario. No se consulta el correo electrónico.
2. **Cuenta existente con el mismo correo electrónico, el proveedor verificó el correo**: la identidad se asocia y el usuario inicia sesión en ella. Una sola cuenta, dos vías de acceso. Una cuenta no verificada se verifica primero (ver más abajo).
3. **Cuenta existente con el mismo correo electrónico, el proveedor no lo verificó**: se rechaza con `403 EMAIL_NOT_VERIFIED` y `details.reason` `provider-email-unverified`. No se crea ni se modifica nada.
4. **No existe cuenta con ese correo electrónico**: se crea una nueva cuenta, verificada si el proveedor verificó el correo.

El paso 3 es el caso crítico de seguridad. Si un correo electrónico no verificado por el proveedor fuera suficiente para vincular cuentas, cualquiera que lograse que un proveedor emitiese una dirección que no le pertenece podría apoderarse de la cuenta de Corabase correspondiente. Google siempre declara `email_verified` para cuentas de Google reales, por lo que el paso 2 es la ruta habitual para el inicio de sesión con Google; el paso 3 detecta principalmente proveedores que permiten a los usuarios proporcionar una dirección arbitraria sin confirmar.

El estado de la cuenta también importa. Nada verifica la dirección proporcionada a `POST /auth/register`, por lo que cualquiera puede registrar la dirección de otra persona con una contraseña, o iniciar sesión simulándola a través de un proveedor que no la valide, y esperar. Vincular el inicio de sesión de Google del verdadero propietario a esa cuenta no debe dejar activa la vía de acceso de la otra persona.

Un proveedor que haya verificado la dirección, un enlace de verificación, un magic link, un código por correo o un restablecimiento de contraseña comprueban la dirección y verifican la cuenta. En una cuenta que aún no estaba verificada, la primera prueba de este tipo elimina la contraseña (un restablecimiento establece la nueva) y cada identidad vinculada cuyo proveedor no haya verificado esa dirección, y finaliza todas las sesiones antes de marcar la cuenta como verificada: una contraseña que nadie verificó desaparece tras el primer inicio de sesión con Google. También revoca cada [clave de API personal](/docs/backend/api-keys/#personal-keys) de la cuenta, elimina cada factor MFA y sus códigos de recuperación, y cancela cualquier cambio de dirección pendiente. Cualquiera de estos elementos podría haber sido creado desde una sesión de la cuenta antes de que apareciera su verdadero propietario, y cualquiera de ellos habría sobrevivido a dicha sesión: una clave actuando en nombre de la cuenta, un factor que solo su creador puede responder, o un enlace de confirmación que traslada la cuenta a otra bandeja de entrada.

Un enlace de verificación conserva lo que la persona que lo sigue también demuestra: una sesión activa de la cuenta o su contraseña. Consulta [Verificación de correo electrónico](/docs/backend/email-verification/). Las cuentas creadas por un administrador mediante `POST /api/admin/users` se almacenan ya verificadas, por lo que un usuario invitado puede utilizar "Iniciar sesión con Google" de inmediato. Un repositorio de autenticación personalizado sin `unlinkUserIdentity` rechaza dicha comprobación con `409 UNVERIFIED_IDENTITIES` cuando existe alguna identidad que deba eliminarse.

Este comportamiento no es configurable — deliberadamente no existe ninguna opción para vincular cuentas con correos electrónicos no verificados.

### Verificación de correo electrónico

Al registrarse, se envía por correo un enlace de verificación a la nueva cuenta, y abrirlo conserva únicamente lo que la persona que lo sigue también demuestre. `requireEmailVerification` hace que el registro requiera confirmación previa. Consulta [Verificación de correo electrónico](/docs/backend/email-verification/).

## Tablas creadas automáticamente

<span class="since-badge" data-since="0.42">Desde 0.42</span> En el primer arranque, Corabase aprovisiona automáticamente el esquema `corabase` y las siguientes tablas en la base de datos:

- **`corabase.users`** — Cuentas de usuario con correo electrónico, hash de contraseña, metadatos y una columna `roles` de tipo text[] (los roles se almacenan como arrays de texto en línea para optimizar consultas y evitar joins).
- **`corabase.user_identities`** — Las identidades OAuth vinculadas a cada cuenta, una fila por identidad de proveedor.
- **`corabase.refresh_tokens`** — Sesiones de larga duración que contienen tokens de actualización hasheados, agentes de usuario (user agents) y direcciones IP. Incluye un índice único en `token_hash`. Un inicio de sesión es un `session_id`, compartido por cada token derivado de su rotación; no existe una restricción por dispositivo, por lo que dos navegadores detrás de una misma dirección son dos sesiones. Cada token de una sesión también contiene su nivel de aseguramiento (`aal`) y cómo se inició sesión (`method`, que `providerId` reporta).
- **`corabase.password_reset_tokens`** — Tokens expirables de un solo uso para flujos de recuperación de contraseña.
- **`corabase.magic_link_tokens`** — Tokens expirables de un solo uso para inicio de sesión mediante magic link.
- **`corabase.mfa_factors`** — Métodos de autenticación multifactor inscritos (por ejemplo, secretos TOTP cifrados con AES-256).
- **`corabase.mfa_challenges`** — Registros de verificación que rastrean intentos activos de verificación MFA.
- **`corabase.recovery_codes`** — Códigos de respaldo/recuperación multifactor hasheados.
- **`corabase.app_config`** — Almacén clave-valor para configuraciones del sistema.

Los tokens que expiran — enlaces de restablecimiento, magic links y códigos de correo, tokens de actualización, desafíos MFA — se eliminan una vez por hora tras haber expirado. La limpieza (sweep) se ejecuta en los procesos que gestionan los temporizadores (cada rol excepto `functions` en un despliegue dividido, a menos que `CORABASE_CRON_SCHEDULER=false` los retire de `api`) y en una sola instancia del clúster (fleet): cada hora se reclama en `corabase.cron_claims` bajo el identificador de tarea `corabase:auth:expired-tokens`, al igual que un intervalo cron. Con `cronPersistence: false` no hay tabla de reclamaciones y cada una de esas instancias realiza la limpieza. Un token expirado se rechaza al ser presentado independientemente de si la limpieza se ha ejecutado o no; la limpieza solo evita que las tablas crezcan indefinidamente.

## Inicialización del primer usuario (Bootstrap)

Cuando no existen usuarios en la base de datos y el servidor **no** se está ejecutando con `NODE_ENV=production`, la primera persona en registrarse se convierte automáticamente en administrador. A partir de entonces, el registro está controlado por el ajuste `allowRegistration`.

En producción esa ventana está cerrada, ya que un host con un nombre público es accesible antes de que su operador se haya registrado, y quienquiera que llegase primero tomaría el control. En su lugar, un despliegue en producción define a su primer administrador en las variables de entorno — `CORABASE_ADMIN_EMAIL` y `CORABASE_ADMIN_PASSWORD`, creados en el arranque mientras la tabla aún está vacía — o asigna el rol mediante la clave de servicio. Con la ventana cerrada, una tabla vacía rechaza el registro de inicialización con `SETUP_REQUIRED` (e indica dicho motivo), una primera cuenta creada mediante registro abierto es una cuenta normal, `GET /api/auth/config` nunca reporta `needsSetup`, `POST /api/admin/bootstrap` rechaza la solicitud, y el log de arranque advierte si la tabla está vacía y no se ha especificado ningún administrador.

En un entorno local (laptop), esto significa que siempre puedes inicializar una base de datos nueva sin tener que poblarla manualmente. Para evitar ejecuciones concurrentes y condiciones de carrera en la generación del esquema durante la recarga en caliente (HMR) o el inicio, las operaciones de inicialización se sincronizan mediante un bloqueo consultivo (advisory lock) de Postgres:
```sql
SELECT pg_advisory_xact_lock(hashtext('rebase_auth_functions_init'));
```

## La tabla de usuarios

Los usuarios se almacenan en la tabla declarada con `defineAuthTable` en `backend/schema`. Es una tabla ordinaria a la que se le añaden las columnas que la autenticación necesita, una política que permite a cada usuario leer su propia fila y una restricción exclusiva para administradores en la columna `roles`. Su bloque `auth` declara los roles, los scopes de la aplicación, las claves de API personales y los hooks que se ejecutan cuando un administrador crea un usuario o restablece una contraseña:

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

[La tabla de usuarios](/docs/schema/auth-table/) detalla las columnas, las políticas inyectadas, `onCreateUser` y `onResetPassword`; [Roles y scopes](/docs/backend/roles-and-scopes/) detalla lo que otorga cada rol y scope.

## Pasos siguientes

- **[Endpoints y tokens](/docs/backend/auth-endpoints/)** — cada ruta que monta esta configuración
- **[Roles y scopes](/docs/backend/roles-and-scopes/)** — qué puede hacer cada rol y cómo las claves y tokens lo restringen
- **[Adaptadores de autenticación personalizados](/docs/backend/auth-adapters/)** — integra tu propio proveedor de identidad
- **[Autenticación en Frontend](/docs/frontend/authentication/)** — interfaz de inicio de sesión, controlador de autenticación, gestión de usuarios
- **[Seguridad a nivel de fila (RLS)](/docs/collections/security-rules/)** — control de acceso a nivel de fila
- **[Autenticación en el SDK tipado](/docs/sdk/authentication/)** — métodos de autenticación en el SDK tipado
