---
sourceHash: 2770d83ffa857f4d
title: Claves de API
sidebar_label: Claves de API
description: "Claves de larga duración para scripts, CI, agentes e integraciones: claves de servicio y claves personales, los scopes que poseen, cómo se combinan con la seguridad a nivel de fila y las rutas que las gestionan."
---

## API Keys

Una clave de API es una credencial de portador (bearer credential) de larga duración, `rk_live_…`, para un emisor que no es una persona en un navegador: un script, un trabajo de CI, un agente, un cliente MCP u otro servicio. Lo que una clave puede hacer se define en una lista de [scopes](/docs/backend/roles-and-scopes/), como `data:read:orders` o `cron:write`.

Existen dos tipos:

- Una **clave de servicio** (service key) es la identidad de máquina propia del proyecto. Actúa como `api-key:<id>`, no como una persona. Cualquiera que posea el scope `keys:write` las gestiona, en `/api/admin/api-keys`.
- Una **clave personal** (personal key) actúa como la cuenta que la creó. Cada cuenta gestiona las suyas propias, en `/api/auth/keys`, cuando la aplicación las habilita.

### Uso de una clave

Envíela como un token bearer, al igual que un token de acceso. `$API_URL` es la dirección de su backend: lo que haya impreso `corabase dev` o la URL de su despliegue.

```bash
curl "$API_URL/api/data/orders" \
  -H "Authorization: Bearer rk_live_abc123..."
```

La misma clave funciona en la API REST, el almacenamiento, las funciones personalizadas, las superficies de administración que alcancen sus scopes, el WebSocket en tiempo real y el [endpoint `/mcp`](/docs/ai/remote-mcp/).

## Claves de servicio

### Creación de una clave

Una clave de servicio necesita un nombre y al menos un scope.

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

O con el SDK del cliente:

```ts
const { key } = await client.apiKeys.createKey({
    name: "Order sync",
    scopes: ["data:read:orders", "data:write:orders"],
    expires_at: "2027-01-01T00:00:00.000Z"
});
console.log(key.key); // the only time the plaintext is returned
```

La respuesta incluye la clave completa en texto plano (`rk_live_...`) **exactamente una vez**. Guárdela de inmediato.

| Campo | Tipo | Descripción |
|---|---|---|
| `name` | `string` | Una etiqueta legible para personas |
| `scopes` | `string[]` | Lo que la clave puede hacer. Al menos uno |
| `roles` | `string[]` | Roles de RLS bajo los que opera la clave, además de `service`. Opcional |
| `rate_limit` | `number \| null` | Peticiones por ventana de 15 minutos. `null` o ausente utiliza el valor predeterminado del servidor para claves de API, 1000. Consulte [Límite de peticiones](#límite-de-peticiones-rate-limit) |
| `expires_at` | `string \| null` | Expiración en formato ISO-8601. Ausente significa que nunca expira |

### Scopes y RLS: dos controles independientes

Una petición realizada con una clave pasa por dos comprobaciones, y ambas deben permitirla:

1. **Los scopes de la clave**, comprobados por la ruta: `data:write:orders` permite a la clave escribir en `orders` y en ningún otro lugar.
2. **Seguridad a nivel de fila (RLS)**, comprobada por la base de datos. Una clave nunca la elude. Una clave de servicio se ejecuta como `uid: "api-key:<id>"` con el rol `service`, más cualquier rol (`roles`) que se le haya otorgado. Las reglas de tipo propietario (`owner_id = rebase.uid()`) nunca coincidirán con ella.

Por lo tanto, una clave que posea `data:read` aún puede recibir resultados vacíos. Es el funcionamiento normal de RLS, no un error. Conceda el rol `service` en las reglas de `rls` de la tabla, o asigne a la clave el rol `admin`.

#### Una clave de servicio lee cero filas hasta que una regla conceda `service`

Este es el paso que hace parecer que una clave con los scopes correctos no funciona. La política de RLS que Corabase agrega a cada tabla por defecto compila a:

```sql
(SELECT (rebase.uid() IS NULL) OR (string_to_array(rebase.roles(), ',') && ARRAY['admin']))
```

Ese es el contexto del servidor, o un administrador. Una clave de servicio sin el rol `admin` no coincide con ninguna de las dos ramas. En una tabla cuyo `rls` sea `"admin-only"`, la petición tiene éxito con un resultado vacío y sin ningún error que explique la causa. Conceda el rol explícitamente en el `rls` de la tabla:

```ts
rls: [
    { operation: "select", roles: ["service"], using: "true" }
]
```

Dado que `rebase.uid()` contiene el id de la clave, una regla también puede limitar el alcance de las filas a una clave específica:

```ts
rls: [
    {
        operation: "select",
        condition: policy.compare(policy.authUid(), "eq", policy.literal("api-key:<id>"))
    }
]
```

#### El rol `admin`

`roles: ["admin"]` (`--roles admin` en el CLI) hace que la clave se ejecute también bajo el rol de RLS `admin`, por lo que supera las políticas de administración predeterminadas de cualquier tabla que las conserve. Esas políticas cubren `SELECT`, `INSERT`, `UPDATE` y `DELETE`, por lo que la seguridad a nivel de fila no restringe las lecturas, escrituras o eliminaciones de la clave: puede leer, modificar y eliminar cualquier fila que sus scopes alcancen. El rol también supera las comprobaciones de administrador fuera de la base de datos: `requireAdmin` en [funciones personalizadas](/docs/backend/custom-functions/) y las escrituras que el almacenamiento reserva a administradores. No concede ningún scope: la clave solo puede acceder a lo que indique su lista de `scopes`.

Un creador solo puede asignar a una clave los roles que él mismo posea, a menos que sea un administrador.

### Acceso completo, para CI y migraciones

`--full-access` otorga a la clave todos los scopes que posee su creador, excepto `keys:read` y `keys:write`, los cuales ninguna clave puede poseer. A través del CLI, que utiliza la clave de servicio, esto representa todos los scopes del plano de datos y del plano de administración. Agregue `--roles admin` y la seguridad a nivel de fila ya no limitará qué filas puede leer, modificar o eliminar:

```bash
corabase api-keys create -n "CI" --full-access --roles admin --expires-in 90
```

Esa es la configuración adecuada para CI, migraciones y herramientas internas de confianza. No es la configuración adecuada para un agente.

### Límite de peticiones (Rate limit)

El `rate_limit` de una clave define cuántas peticiones puede realizar en una ventana de 15 minutos, y cada vía de acceso computa en el mismo contador (bucket), `api-key:<id>`:

- sus peticiones HTTP a las API de datos, almacenamiento y funciones;
- sus tramas de datos en el socket en tiempo real: lecturas (fetches), recuentos (counts), guardados (saves) y eliminaciones (deletes), además de suscripciones y peticiones de historial de canal que excedan la [cuota](/docs/backend/realtime/#what-a-write-costs-and-the-limits) de cada socket;
- sus peticiones a [`/mcp`](/docs/ai/remote-mcp/).

Sin un `rate_limit`, el bucket adopta el valor predeterminado del servidor para claves de API, que es 1000. Una clave personal no tiene un `rate_limit` propio y computa en su propio bucket con ese valor predeterminado. Al superar el límite, una petición HTTP responde con `429` y una trama de socket con `RATE_LIMITED`.

Las rutas de administración bajo `/api/admin`, y los mensajes de administración del socket como los del editor SQL, no tienen límite de peticiones.

Un administrador que simule una clave ("Simulate access", `x-rebase-simulate-api-key-id`) consume su propia cuota, no la de la clave: la integración que opera con esa clave mantiene todo su cupo intacto. Simular o suplantar a un usuario se carga al administrador de la misma manera.

## Claves personales

Una clave personal actúa **como su propietario**: con su uid y con sus roles tal y como estén en el momento de cada petición. Las reglas basadas en propietarios coinciden con ella, por lo que lee exactamente lo que su propietario leería, restringido por sus scopes. Es idónea para los scripts propios de una persona, una CLI en su portátil o una herramienta que conecte a su propia cuenta.

Están desactivadas por defecto, ya que cada una es una credencial de larga duración para una cuenta. Actívelas en el bloque `auth` de la [tabla de usuarios](/docs/schema/auth-table/):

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

A continuación, una cuenta con sesión iniciada gestiona sus propias claves:

```ts
const { key } = await client.personalKeys.createKey({
    name: "My laptop",
    scopes: ["data:read", "functions:invoke:export"]
});
console.log(key.key); // shown once

const { keys } = await client.personalKeys.listKeys();
await client.personalKeys.revokeKey(keys[0].id);
```

Lo mismo a través de REST. `$ACCESS_TOKEN` es el token de acceso de la propia cuenta, obtenido al iniciar sesión:

```bash
curl -X POST "$API_URL/api/auth/keys" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "name": "My laptop", "scopes": ["data:read"] }'
```

Una clave personal admite `name`, `scopes` y `expires_at`. No admite `roles`, ya que se ejecuta con los de su propietario, ni `rate_limit`. Enviar cualquiera de ellos devuelve un `400 INVALID_INPUT`.

Lo que una clave personal posee son sus scopes, reducidos a lo que su propietario posee en el momento **actual**. Si se revoca un rol del propietario, cada clave que haya creado se reduce en consecuencia. Si se elimina la cuenta, sus claves dejan de funcionar. Si se desactiva `personalKeys`, todas las claves personales también dejan de funcionar. Y en una cuenta cuya dirección aún no había sido verificada, la primera verificación de la dirección (un enlace mágico, un código de correo electrónico, un restablecimiento, un proveedor que la valide) revoca todas las claves creadas con anterioridad: otra persona podría haber registrado la dirección. Consulte [Vinculación de cuentas](/docs/backend/authentication/#account-linking-across-sign-in-methods).

Solo una cuenta puede tener claves personales. Una clave de API, la clave de servicio y una sesión de invitado son rechazadas: `403 API_KEY_SELF_MANAGEMENT_FORBIDDEN` para una clave, `403 PERSONAL_KEY_NEEDS_ACCOUNT` para las otras dos. Con la funcionalidad desactivada, cada ruta responde con `403 PERSONAL_KEYS_DISABLED`.

## A qué accede cada scope

### Datos

`data:read`, `data:write` y `data:delete`, de forma global o limitados a una tabla específica (`data:read:posts`). La operación se determina a partir del método HTTP: `GET`, `HEAD` y `OPTIONS` corresponden a lectura; `POST`, `PUT` y `PATCH` a escritura; `DELETE` a eliminación. `POST /api/data/:slug/bulk/delete` cuenta como eliminación, aunque sea un `POST`.

En una ruta anidada, la operación se comprueba contra la tabla en la que termina la ruta, y cada tabla intermedia que atraviese requiere `data:read`. Una clave que solo posea `data:read:posts` no podrá acceder a `/api/data/authors/1/posts` hasta que también pueda leer `authors`.

### Almacenamiento

`storage:read` lista y descarga. `storage:write` sube archivos y crea carpetas, y cubre cada paso de una subida reanudable (TUS), incluida la comprobación de desplazamiento (offset) y la cancelación. `storage:delete` elimina. El objetivo es el id de una fuente de almacenamiento. El id de la fuente predeterminada es `(default)`, por lo que `storage:read:(default)` solo lee la fuente predeterminada, y `storage:write:avatars` escribe en una fuente llamada `avatars`. Tras la comprobación del scope, [`storageAuthorize`](/docs/backend/storage-authorization/) sigue ejecutándose con la identidad de la clave.

### Funciones

`functions:invoke` invoca todas las funciones personalizadas. `functions:invoke:<name>` invoca una en particular. Listar las funciones en `GET /api/functions` requiere el scope general.

No asigne `functions:invoke` a una clave que deba ser de solo lectura. Una función es código y puede escribir. Dentro de una función, `getScopes(c)` y `hasScope(c, …)` leen lo que la clave posee, y una aplicación puede declarar sus propios scopes para que una función los verifique. Consulte [Funciones personalizadas](/docs/backend/custom-functions/#scopes-and-app-scopes).

### Superficies de administración

Un scope del plano de administración en una clave permite alcanzar dicha superficie. Un programador que active trabajos cron requiere `cron:write`. Un recolector de registros requiere `logs:read`. Un trabajo de copia de seguridad requiere `backups:read`. El [índice de endpoints](/docs/backend/endpoints/#admin) detalla el scope que requiere cada ruta.

`keys:read` y `keys:write` nunca pueden asignarse a una clave. Una clave que pudiera gestionar claves podría emitir su propia sucesora o ampliar sus propios privilegios. Cualquier petición a las rutas de claves realizada con una clave se rechaza con `403 API_KEY_SELF_MANAGEMENT_FORBIDDEN`. Gestione las claves como una persona que posea `keys:write` o mediante la clave de servicio.

### Tiempo real

Una clave también autentica el WebSocket: envíela en el mensaje `AUTHENTICATE`. Las lecturas (fetches) y suscripciones requieren `data:read` en su tabla, los guardados `data:write`, y las eliminaciones `data:delete`. Una suscripción a una ruta anidada requiere el scope general. Los canales (broadcast y presence) se rechazan para claves. Los mensajes del editor SQL y de ramas requieren `database:read` o `database:write`.

## Agentes y servidores MCP

Un agente requiere la clave con los permisos más *restringidos* posibles para desempeñar su labor. Comience con scopes limitados y asígnele una fecha de expiración:

```bash
corabase api-keys create -n "My Agent" --scopes data:read:articles --expires-in 30
```

Omita `data:delete` si el agente puede editar pero no debe eliminar. `delete` está separado de `write` precisamente por este motivo.

## Reglas de emisión

Cada clave se comprueba contra quien la crea, de la misma forma en ambas rutas:

| Rechazo | Cuándo |
|---|---|
| `400 INVALID_SCOPES` | Un scope está mal formado, es desconocido o incluye un destino que no admite. `details.validScopes` enumera los scopes que una clave puede poseer. Excluye `keys:*`, el cual ninguna clave puede poseer |
| `400 UNKNOWN_SCOPE_TARGET` | Un destino hace referencia a una tabla, fuente de almacenamiento o función que este backend no proporciona |
| `400 KEY_MANAGEMENT_SCOPE` | Se solicitó `keys:read` o `keys:write` |
| `403 SCOPE_EXCEEDS_CREATOR` | Un scope que el creador no posee. Una clave nunca puede poseer más privilegios que la cuenta que la creó |
| `403 ROLE_EXCEEDS_CREATOR` | Un rol de clave de servicio que el creador no posee, cuando el creador no es un administrador |
| `400 INVALID_ROLE` | El nombre de un rol está vacío o contiene `,` `{` `}` `"` `\` o un carácter de control, que RLS interpretaría como otros roles |
| `403 KEY_OUTRANKS_CALLER` | En una modificación (`PUT`) o revocación (`DELETE`): la clave ya posee un rol o scope que el emisor no posee, y el emisor no es un administrador |

Una petición para la cual la propia clave carece de un scope responde con `403 SCOPE_MISSING`, indicando el scope en `details.requiredScope`. Consulte [Códigos de error](/docs/backend/errors/#authentication-and-accounts).

## Gestión de claves

| Método | Ruta | Requiere |
|---|---|---|
| `GET` | `/api/admin/api-keys` | `keys:read` |
| `GET` | `/api/admin/api-keys/:id` | `keys:read` |
| `POST` | `/api/admin/api-keys` | `keys:write` |
| `PUT` | `/api/admin/api-keys/:id` | `keys:write`. Modifica `name`, `scopes`, `roles`, `rate_limit` o `expires_at`, bajo las mismas reglas de creación |
| `DELETE` | `/api/admin/api-keys/:id` | `keys:write`. Revoca |
| `GET` | `/api/auth/keys` | Una cuenta: sus propias claves personales |
| `POST` | `/api/auth/keys` | Una cuenta, con `personalKeys` activado |
| `DELETE` | `/api/auth/keys/:id` | Una cuenta: revoca una de sus propias claves |

Cada ruta devuelve las claves enmascaradas: `key_prefix`, nunca el hash. Cada clave informa su tipo (`kind`: `service` o `personal`), sus `scopes`, sus `roles` y, en el caso de una clave personal, su `owner_uid`.

El CLI cubre las claves de servicio: `corabase api-keys list`, `get`, `create`, `revoke`, y `scopes`, que enumera todos los scopes que el backend reconoce. Consulte la [referencia del CLI](/docs/cli/#corabase-api-keys). Se autentica con `CORABASE_SERVICE_KEY` desde `.env`, y solo lo envía al servidor que `corabase dev` está ejecutando para este proyecto, por lo que con ese servidor detenido no envía nada. Para un servidor ejecutado de otra manera, como `corabase start` o un contenedor, defina `CORABASE_BASE_URL` con su dirección ([el propio entorno del CLI](/docs/getting-started/configuration/#the-clis-own-environment)).

## Claves creadas antes de los scopes

Las claves creadas antes de la existencia de los scopes contienen una lista de permisos (`permissions`) y un indicador de administrador (`admin`). Al iniciarse, el almacén asigna a cada una los scopes que le corresponden ahora. Nada se amplía; cuando una concesión antigua no tiene una equivalencia exacta, se restringe:

| Concesión antigua | Scopes actuales |
|---|---|
| `{ "collection": "posts", "operations": ["read", "write"] }` | `data:read:posts`, `data:write:posts` |
| `"*"` | `data:<op>` y `storage:<op>` para cada operación, más `functions:invoke` si tenía `write` |
| `"storage"` | `storage:<op>` para cada operación |
| `"functions"` | `functions:invoke`, solo si tenía `write` |
| `"functions/<name>"` | `functions:invoke:<name>`, solo si tenía `write` |
| `admin: true` | el rol `admin`, más `users:read`, `users:write`, `schema:read`, `schema:write`, `backups:read`, `cron:read`, `cron:write`, `logs:read` |

El secreto no cambia, por lo que una integración sigue funcionando. Dos concesiones se restringen:

- Una concesión de función sin `write` se convierte en nada. Anteriormente, un `GET` contaba como lectura, pero una función es código y ejecutar una función no es una lectura.
- Una clave de administrador no obtiene `database:*`, al cual nunca pudo acceder anteriormente, ni `keys:*`, el cual ninguna clave puede poseer.

Las columnas antiguas `permissions` y `admin` se conservan en su lugar, de modo que volver a una versión anterior del entorno de ejecución aún puede leer sus claves. Una petición que envíe `permissions` o `admin` en lugar de `scopes` es rechazada con `400 INVALID_INPUT`.

## Próximos pasos

- [Roles y scopes](/docs/backend/roles-and-scopes/): cada scope y cómo los contienen los roles
- [Índice de endpoints](/docs/backend/endpoints/): el scope que necesita cada ruta
- [Reglas de seguridad (RLS)](/docs/collections/security-rules/): lo que la base de datos aplica por encima de los scopes de una clave
