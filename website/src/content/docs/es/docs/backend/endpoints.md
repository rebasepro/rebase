---
sourceHash: cb87c680c18842a2
title: Índice de endpoints
sidebar_label: Índice de endpoints
description: Cada ruta HTTP que monta un backend de Corabase — datos, autenticación, almacenamiento, administración, meta — con el control de acceso en cada una y la página que la explica.
---

Cada ruta que monta el servidor, en una sola tabla, con lo necesario para acceder a ella.

Las rutas asumen el `basePath` predeterminado de `/api`; `CORABASE_BASE_PATH` las
traslada a todas juntas. `/health`, `/livez` y `/metrics` se ubican fuera de este
a propósito, ya que un orquestador sondea `/health` y no debería tener que conocer
la ruta base. `/health` *también* se monta debajo de este, de modo que `/api/health`
responde de la misma manera en lugar de devolver un 404 en el momento exacto en
que alguien comprueba si el servidor está activo.

Un gate de validación — `tooling/scripts/docs-verify/check-endpoint-index.mjs` —
compara esta tabla con las rutas que registra el código fuente, de modo que no se
puede agregar una nueva superficie sin que aparezca aquí.

## Gates

| Gate | Significado |
|---|---|
| **none** | Sin autenticación. Cualquiera que pueda alcanzar el host puede invocarlo |
| **session** | Un emisor con sesión iniciada: un token de acceso o una API key con alcance para la operación |
| **`resource:action`** | Un emisor que posee ese [scope](/docs/backend/roles-and-scopes/): un administrador, una persona cuyo rol lo declare, una API key creada con él, o la service key |
| **RLS** | Autenticado, y luego la base de datos decide fila por fila — consulta [Security Rules](/docs/collections/security-rules/) |
| **dev** | Montado únicamente fuera de producción |

## Datos

Generadas por tabla, por lo que las rutas llevan tus slugs en lugar de una lista
fija. `:slug` es el slug de una tabla (su nombre, a menos que `defineTable` defina `slug`).

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `GET` | `/api/data/:slug` | RLS | [Consultas](/docs/backend/filtering/) |
| `POST` | `/api/data/:slug` | RLS | [API REST](/docs/backend/api/) |
| `POST` | `/api/data/:slug/query` | RLS | El listado, con parámetros de consulta en el cuerpo — [Consultas demasiado largas para una URL](/docs/backend/vector-search/#queries-too-long-for-a-url) |
| `GET` | `/api/data/:slug/count` | RLS | [Consultas](/docs/backend/filtering/) |
| `POST` | `/api/data/:slug/count` | RLS | El recuento, con parámetros de consulta en el cuerpo — [Consultas demasiado largas para una URL](/docs/backend/vector-search/#queries-too-long-for-a-url) |
| `GET` | `/api/data/:slug/aggregate` | RLS | [API REST](/docs/backend/api/#rest-endpoints) |
| `POST` | `/api/data/:slug/refresh` | `view.roles` | Recalcula una vista materializada, en aquellas vistas que están materializadas — [Vistas](/docs/collections/views/#materialized-views) |
| `GET` | `/api/data/:slug/:id` | RLS | [API REST](/docs/backend/api/) |
| `PATCH` | `/api/data/:slug/:id` | RLS | [API REST](/docs/backend/api/) |
| `PUT` | `/api/data/:slug/:id` | RLS | Alias obsoleto de `PATCH` — misma escritura parcial, responde `Deprecation: true` |
| `DELETE` | `/api/data/:slug/:id` | RLS | [API REST](/docs/backend/api/) |
| `POST` | `/api/data/:slug/bulk` | RLS | Inserta múltiples filas, opcionalmente con upsert — [API REST](/docs/backend/api/) |
| `PATCH` | `/api/data/:slug/bulk` | RLS | Actualiza múltiples filas por id — [API REST](/docs/backend/api/) |
| `POST` | `/api/data/:slug/bulk/delete` | RLS | Elimina múltiples filas por id — [API REST](/docs/backend/api/) |
| `POST` | `/api/data/_batch` | RLS | Escribe a través de múltiples tablas en una sola transacción — [Escritura a través de REST](/docs/backend/writes/#cross-table-batches) |
| `GET` | `/api/data/:slug/:id/history` | RLS | [Historial de entidades](/docs/backend/history/) |
| `POST` | `/api/data/:slug/:id/history/:historyId/revert` | RLS | [Historial de entidades](/docs/backend/history/) |

`:id` es la clave de la fila. En una tabla con clave compuesta, es el valor de
cada columna de la clave, en el orden de la clave, unidos por `:::` (cada parte
codificada para URL): una tabla con clave en `(agency_id, id)` direcciona una fila
como `/api/data/proposals/<agency_id>:::<id>`. Una dirección con un número incorrecto
de partes se rechaza con `400 COMPOSITE_KEY_ADDRESS`, indicando las columnas de la clave.

El recuento y la agregación son rutas independientes, registradas antes de `/:id`
para que `aggregate` no se interprete como un id de entidad. `?select=` y `?groupBy=`
son sus parámetros, y `select` es obligatorio en `/aggregate`.

La búsqueda de texto, búsqueda vectorial, inclusión de relaciones y selección
de campos *son* parámetros de consulta en `GET /api/data/:slug` en lugar de
rutas — `searchString`, `vector_search`, `include`, `fields`. Consulta [API REST](/docs/backend/api/).

Un proyecto que no declara tablas y no introspecciona ninguna sirve este
prefijo como un único error `404 NO_TABLES`. Consulta [Solo backend](/docs/getting-started/headless/).

## Autenticación

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `GET` | `/api/auth/config` | none | Lo que puede ofrecer la pantalla de inicio de sesión: registro, restablecimiento de contraseña, magic link, códigos por correo electrónico, inicio de sesión como invitado, proveedores OAuth y si la configuración del primer administrador está pendiente |
| `POST` | `/api/auth/register` | none | [Autenticación](/docs/backend/authentication/) |
| `POST` | `/api/auth/login` | none | [Endpoints de autenticación](/docs/backend/auth-endpoints/) |
| `POST` | `/api/auth/refresh` | none (un refresh token) | [Endpoints de autenticación](/docs/backend/auth-endpoints/) |
| `POST` | `/api/auth/logout` | session | [Endpoints de autenticación](/docs/backend/auth-endpoints/) |
| `GET` | `/api/auth/me` | session | [Endpoints de autenticación](/docs/backend/auth-endpoints/) |
| `PATCH` | `/api/auth/me` | session | [Endpoints de autenticación](/docs/backend/auth-endpoints/) |
| `GET` | `/api/auth/sessions` | session | [Endpoints de autenticación](/docs/backend/auth-endpoints/) |
| `DELETE` | `/api/auth/sessions` | session | Revoca todas las demás sesiones |
| `DELETE` | `/api/auth/sessions/:id` | session | Revoca una |
| `POST` | `/api/auth/forgot-password` | none | [Autenticación](/docs/backend/authentication/) |
| `POST` | `/api/auth/reset-password` | none (un token de restablecimiento) | [Autenticación](/docs/backend/authentication/) |
| `POST` | `/api/auth/change-password` | session | [Autenticación](/docs/backend/authentication/) |
| `POST` | `/api/auth/change-email` | session | Envía un enlace de confirmación por correo electrónico a la nueva dirección — [Cambiar una dirección de correo electrónico](/docs/backend/auth-endpoints/#changing-an-email-address) |
| `POST` | `/api/auth/confirm-email-change` | none (un token de enlace) | Traslada la cuenta a la nueva dirección — [Cambiar una dirección de correo electrónico](/docs/backend/auth-endpoints/#changing-an-email-address) |
| `POST` | `/api/auth/send-verification` | session | [Autenticación](/docs/backend/authentication/) |
| `GET` | `/api/auth/verify-email` | none (un token de verificación) | [Autenticación](/docs/backend/authentication/) |
| `POST` | `/api/auth/verify-email` | none (un token de verificación y una sesión o la contraseña para conservarla) | [Verificación de correo electrónico](/docs/backend/email-verification/) |
| `POST` | `/api/auth/magic-link` | none | [Autenticación](/docs/backend/authentication/) |
| `POST` | `/api/auth/magic-link/verify` | none (un token de enlace) | [Autenticación](/docs/backend/authentication/) |
| `POST` | `/api/auth/otp` | none | Códigos de un solo uso por correo electrónico |
| `POST` | `/api/auth/otp/verify` | none (un código) | Códigos de un solo uso por correo electrónico |
| `POST` | `/api/auth/device` | none | [Inicio de sesión en dispositivos](/docs/backend/device-sign-in/). Desactivado a menos que el backend lo habilite |
| `POST` | `/api/auth/device/token` | none (un código de dispositivo) | [Inicio de sesión en dispositivos](/docs/backend/device-sign-in/): el sondeo del dispositivo |
| `GET` | `/api/auth/device/:userCode` | session | [Inicio de sesión en dispositivos](/docs/backend/device-sign-in/): lo que muestra la página de aprobación |
| `POST` | `/api/auth/device/approve` | session (`aal2` con un segundo factor) | [Inicio de sesión en dispositivos](/docs/backend/device-sign-in/) |
| `POST` | `/api/auth/device/deny` | session | [Inicio de sesión en dispositivos](/docs/backend/device-sign-in/) |
| `POST` | `/api/auth/anonymous` | none | Sesiones de invitado. Desactivado a menos que esté definido `ALLOW_ANONYMOUS` |
| `POST` | `/api/auth/anonymous/link` | session (un invitado) | Convierte un invitado en una cuenta |
| `POST` | `/api/auth/find-user` | session | Desactivado a menos que esté definido `AUTH_ALLOW_USER_LOOKUP` — es una superficie de enumeración |
| `POST` | `/api/auth/:provider` | none | Uno por cada proveedor OAuth/OIDC configurado |
| `POST` | `/api/auth/link/:provider` | session | Vincula un proveedor a la cuenta que ha iniciado sesión |
| `POST` | `/api/auth/mfa/enroll` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/verify` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `GET` | `/api/auth/mfa/factors` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `DELETE` | `/api/auth/mfa/unenroll` | session | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/recovery-codes` | session (`aal2`) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/challenge` | none (un inicio de sesión en curso) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `POST` | `/api/auth/mfa/challenge/verify` | none (un id de challenge) | [MFA](/docs/backend/auth-endpoints/#multi-factor-authentication-totp) |
| `GET` | `/api/auth/scopes` | session | Cada scope que conoce este backend y los que posee el emisor — [Roles y scopes](/docs/backend/roles-and-scopes/) |
| `GET` | `/api/auth/keys` | session (una cuenta) | Las [claves personales](/docs/backend/api-keys/#personal-keys) propias del emisor |
| `POST` | `/api/auth/keys` | session (una cuenta) | La clave en texto plano se devuelve una sola vez. `403 PERSONAL_KEYS_DISABLED` a menos que la tabla de auth configure `auth.personalKeys` |
| `DELETE` | `/api/auth/keys/:id` | session (una cuenta) | Revoca una de las claves propias del emisor |
| `GET` | `/.well-known/jwks.json` | none | El JWKS público, cuando la [firma asimétrica](/docs/backend/auth-endpoints/#asymmetric-tokens-and-jwks) está configurada |

## Administración

Todo lo que está bajo `/api/admin` requiere un scope del plano de administración,
y cada superficie especifica el suyo: `users:read` lista cuentas, `cron:write` dispara
un trabajo. Un administrador los posee todos, al igual que la service key. Una persona
posee los que declaran sus roles, y una API key los que se le asignaron al crearla. Una
clave con alcance limitado a una tabla no accede a nada de esto. Consulta [Roles y scopes](/docs/backend/roles-and-scopes/).

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `POST` | `/api/admin/bootstrap` | none, y solo mientras no exista ningún administrador | Rechazado en producción — consulta [Inicialización del primer usuario](/docs/backend/authentication/#first-user-bootstrap) |
| `GET` | `/api/admin/users` | `users:read` | Gestión de usuarios |
| `POST` | `/api/admin/users` | `users:write` | Gestión de usuarios. Se rechazan los roles superiores a los del propio emisor |
| `POST` | `/api/admin/users/import` | `users:write` | [Importa cuentas](/docs/backend/auth-endpoints/#importing-accounts) conservando sus id: sin correo, sin contraseña a menos que se incluya su hash bcrypt; los id o correos ya existentes se omiten. Como máximo 100 por solicitud. Se rechazan los roles superiores a los del propio emisor |
| `GET` | `/api/admin/users/pick` | `users:read`, o acceso de escritura a una tabla con una columna `.userId()` | La [lectura del selector de usuarios](/docs/backend/auth-endpoints/): únicamente id, nombre, correo y avatar. Una tabla cuyas reglas de escritura sean SQL puro no cuenta |
| `GET` | `/api/admin/users/:uid` | `users:read` | Gestión de usuarios |
| `PUT` | `/api/admin/users/:uid` | `users:write` | Rechazado para una cuenta que posea más privilegios que el emisor |
| `DELETE` | `/api/admin/users/:uid` | `users:write` | Rechazado para una cuenta que posea más privilegios que el emisor |
| `POST` | `/api/admin/users/:uid/reset-password` | `users:write` | Emite una contraseña temporal |
| `DELETE` | `/api/admin/users/:uid/mfa` | `users:write` | Elimina los segundos factores y códigos de recuperación de la cuenta, finaliza sus sesiones |
| `GET` | `/api/admin/guests` | `users:read` | Invitados, ordenados primero por los vistos hace más tiempo. `?lastSeenBefore=` los filtra a lo que eliminaría el delete de abajo, y `total` los cuenta |
| `DELETE` | `/api/admin/guests` | `users:write` | Elimina un lote de los invitados vistos por última vez antes de `?lastSeenBefore=`, el cual es obligatorio. Responde `{ deleted, skipped, remaining }`. Repetir mientras `remaining` no sea 0, con `?offset=` establecido en la cantidad de omitidos. Las cuentas reales no se pueden afectar |
| `DELETE` | `/api/admin/guests/:uid` | `users:write` | Elimina un invitado. Una cuenta se rechaza con `NOT_ANONYMOUS` |
| `GET` | `/api/admin/roles` | `users:read` | `admin` y los roles que declara el proyecto, con sus scopes |
| `GET` | `/api/admin/api-keys` | `keys:read` | [API keys](/docs/backend/api-keys/). Nunca una API key |
| `POST` | `/api/admin/api-keys` | `keys:write` | La clave en texto plano se devuelve una sola vez, al momento de la creación |
| `GET` | `/api/admin/api-keys/:id` | `keys:read` | [API keys](/docs/backend/api-keys/) |
| `PUT` | `/api/admin/api-keys/:id` | `keys:write` | [API keys](/docs/backend/api-keys/) |
| `DELETE` | `/api/admin/api-keys/:id` | `keys:write` | [API keys](/docs/backend/api-keys/) |
| `GET` | `/api/admin/cron` | `cron:read` | [Trabajos cron](/docs/backend/cron-jobs/) |
| `GET` | `/api/admin/cron/:id` | `cron:read` | [Trabajos cron](/docs/backend/cron-jobs/) |
| `PUT` | `/api/admin/cron/:id` | `cron:write` | Habilita o deshabilita un trabajo |
| `GET` | `/api/admin/cron/:id/logs` | `cron:read` | [Trabajos cron](/docs/backend/cron-jobs/) |
| `POST` | `/api/admin/cron/:id/trigger` | `cron:write` | Ejecuta un trabajo ahora. `?async=1` responde `202` una vez iniciado — [API de trabajos cron](/docs/backend/cron-jobs-api/#example-trigger-a-job-manually) |
| `GET` | `/api/admin/backups` | `backups:read` | Inventario de copias de seguridad |
| `GET` | `/api/admin/backups/download` | `backups:read` | Transmite una copia de seguridad en streaming. Con `?token=` proveniente de un enlace de descarga, no se necesita ningún encabezado, únicamente para esa copia de seguridad |
| `POST` | `/api/admin/backups/download-url` | `backups:read` | Un enlace a una copia de seguridad, `{ key }` → `{ url, token, expiresIn }`, válido por 60 segundos — [Copias de seguridad](/docs/deployment/backups/#download-a-backup) |
| `POST` | `/api/admin/storage/orphans/scans` | `database:write` | Inicia un escaneo de los archivos almacenados que ninguna fila referencia, `?storageId=&olderThanHours=`, en segundo plano. Responde `202` con el registro del escaneo: `id`, `status` (`queued`) y `runner` (`worker` cuando es un trabajo `storage.orphans` en la cola de trabajos, `in-process` cuando el servidor lo ejecuta por sí mismo). Su registro se escribe en el origen, bajo la ruta reservada `_rebase/maintenance/` |
| `GET` | `/api/admin/storage/orphans/scans/:id` | `database:read` | El registro del escaneo, `?storageId=`. Mientras se ejecuta: `progress` (`filesScanned`, `rowsScanned`, `collectionsScanned` de `collectionsTotal`, `unscanned`). Una vez `completed`: `result`, el informe que respondía el antiguo `GET /orphans`. Una ejecución que dejó de reportar durante 10 minutos se responde como `failed`. `404 STORAGE_SCAN_NOT_FOUND` cuando el origen no contiene dicho escaneo |
| `DELETE` | `/api/admin/storage/orphans?scan=:id` | `database:write` | Elimina los huérfanos de un escaneo completado en segundo plano, `202`. Cada uno se verifica nuevamente contra cada fila y entrada de historial, y se consulta de nuevo justo antes de ser eliminado. El resultado es el campo `deletion` del registro de escaneo. `409` con `STORAGE_SCAN_NOT_COMPLETE`, `STORAGE_SCAN_INCOMPLETE`, `STORAGE_SCAN_EXPIRED` o `STORAGE_SCAN_DELETION_STARTED` |
| `GET` | `/api/admin/storage/orphans` | `database:read` | Obsoleto: el escaneo dentro de la solicitud, `?storageId=&olderThanHours=`. Responde con `Deprecation: true`. Usa `POST /orphans/scans` |
| `DELETE` | `/api/admin/storage/orphans` | `database:write` | Obsoleto, sin `?scan=`: escanea nuevamente y elimina dentro de la solicitud. `409 STORAGE_SCAN_INCOMPLETE` cuando una tabla no se pudo leer |
| `POST` | `/api/admin/storage/move` | `database:write` | Copia una carpeta a otro origen bajo las mismas claves, una página por llamada — lo que envía `cora storage move`; `400 STORAGE_SAME_LOCATION` para `deleteSource` entre dos orígenes que almacenan en el mismo lugar |
| `POST` | `/api/admin/storage/move/verify` | `database:write` | Lista el origen nuevamente después de un traslado, con el mismo cuerpo, una página por llamada: `{ checked, notMoved: [{ key, reason }], cursor? }` — cada archivo que aún permanece en el origen con `deleteSource`, cada archivo del cual el destino no tiene copia sin él. `cora storage move` lo consulta cuando se completa el traslado |
| `GET` | `/api/admin/logs` | `logs:read` | El búfer de registros recientes |
| `GET` | `/api/admin/logs/latest` | `logs:read` | Las entradas más recientes |
| `GET` | `/api/admin/logs/stream` | `logs:read` | Server-sent events |
| `GET` | `/api/admin/rls-audit` | `schema:read` | El último resultado de la auditoría programada |
| `GET` | `/api/admin/rls-simulator/options` | `schema:read` | Roles, roles de reglas de usuarios y service keys activas que un administrador puede simular |
| `POST` | `/api/admin/rls-simulator/preview` | `schema:read` | Cada tabla tal como `{ role?, userId?, apiKeyId? }` accede a ella: filas visibles frente a las del emisor, ocultas por scope o RLS, campos enmascarados. Solo sesión de administrador |
| `POST` | `/api/admin/sql/csv` | `database:write` | Transmite el resultado completo de una consulta de solo lectura como CSV — "Download full result as CSV" de [Studio](/docs/studio/) |
| `GET` | `/api/admin/sql/snippets` | `database:read` | Los snippets guardados de la consola SQL que el emisor puede ver: los propios y los del equipo |
| `POST` | `/api/admin/sql/snippets` | `database:write` | Guarda un snippet (`name`, `sql`, `visibility`: `personal` o `team`, `favorite`) |
| `PATCH` | `/api/admin/sql/snippets/:id` | `database:write` | Modifica los campos de un snippet; solo su propietario o un administrador |
| `DELETE` | `/api/admin/sql/snippets/:id` | `database:write` | Elimina un snippet; solo su propietario o un administrador |
| `GET` | `/api/admin/branches/:name/diff` | `database:write` | Lo que cambió en una [rama](/docs/backend/branching/#reviewing-and-merging-a-branch): esquema, políticas y filas, `?sampleLimit=&schemas=&maxRowsPerTable=` |
| `POST` | `/api/admin/branches/:name/merge` | `database:write` | Escribe las filas de la rama en su elemento principal (parent), `{ expectedFingerprint, onConflict?, skipBlocked? }`; `409` cuando cualquiera de los lados cambió desde el diff o las filas entran en conflicto |
| `GET` | `/api/admin/schema/status` | `schema:read` | [Edición de esquemas en vivo](/docs/backend/live-schema-editing/) |
| `POST` | `/api/admin/schema/plan` | `schema:read` | Planifica un cambio; nunca aplica ninguno |
| `POST` | `/api/admin/schema/apply` | `schema:write` | Solo una persona, a menos que esté definido `CORABASE_LIVE_SCHEMA_ALLOW_MACHINE_APPLY` |
| `POST` | `/api/admin/schema/reconcile/plan` | `schema:read` | Planifica relajar restricciones `NOT NULL` y eliminar las columnas no declaradas nombradas en `drop`, para [reconciliación de esquema](/docs/cli/schema/#cora-schema-reconcile); nunca aplica ninguno |
| `POST` | `/api/admin/schema/reconcile/apply` | `schema:write` | Aplica un plan de reconciliación, únicamente si su `digest` coincide con el `confirm` enviado |
| `POST` | `/api/admin/schema/reload` | `schema:write` | Reintrospecciona PostgreSQL y recarga REST, Realtime, OpenAPI, políticas de almacenamiento, webhooks, roles y trabajos programados en el lugar sin necesidad de reiniciar |
| `GET` | `/api/admin/db/tables` | `database:read` | Lista las tablas de PostgreSQL del usuario con columnas, índices, políticas RLS y superposiciones `corabase.table_meta` |
| `POST` | `/api/admin/db/tables` | `database:write` | Crea una tabla de PostgreSQL con políticas RLS y metadatos iniciales opcionales (`dryRun: true` previsualiza el SQL), luego recarga en vivo |
| `PATCH` | `/api/admin/db/tables/:table` | `database:write` | Renombra una tabla, alterna Row Level Security (`rlsEnabled`) o actualiza la configuración de superposición de API `corabase.table_meta` (`meta`: solo cambian las claves enviadas; `null`, `[]` o `{}` limpia un valor), luego recarga en vivo |
| `DELETE` | `/api/admin/db/tables/:table` | `database:write` | Elimina una tabla de PostgreSQL (requiere `{ confirm: "<table>" }` a menos que sea `dryRun: true`) |
| `POST` | `/api/admin/db/tables/:table/columns` | `database:write` | Añade una columna a una tabla de PostgreSQL y recarga en vivo |
| `PATCH` | `/api/admin/db/tables/:table/columns/:column` | `database:write` | Modifica una columna (nombre, tipo, nulabilidad, valor por defecto) y recarga en vivo |
| `DELETE` | `/api/admin/db/tables/:table/columns/:column` | `database:write` | Elimina una columna (requiere `{ confirm: "<column>" }` a menos que sea `dryRun: true`) |
| `POST` | `/api/admin/db/tables/:table/indexes` | `database:write` | Crea un índice en una tabla de PostgreSQL |
| `DELETE` | `/api/admin/db/tables/:table/indexes/:index` | `database:write` | Elimina un índice en una tabla de PostgreSQL |
| `POST` | `/api/admin/db/tables/:table/policies` | `database:write` | Crea una política RLS de PostgreSQL en una tabla y recarga en vivo |
| `DELETE` | `/api/admin/db/tables/:table/policies/:policy` | `database:write` | Elimina una política RLS de PostgreSQL en una tabla y recarga en vivo |
| `GET` | `/api/admin/db/tables/:table/details` | `database:read` | Restricciones de una tabla, claves foráneas en ambos sentidos, triggers, permisos (grants), políticas, uso de índices, estadísticas de almacenamiento y definición como SQL |
| `POST` | `/api/admin/db/tables/:table/constraints` | `database:write` | Añade una restricción de clave foránea, única o de verificación (check) (`dryRun: true` previsualiza el SQL) |
| `DELETE` | `/api/admin/db/tables/:table/constraints/:constraint` | `database:write` | Elimina una restricción |
| `PATCH` | `/api/admin/db/tables/:table/triggers/:trigger` | `database:write` | Habilita o deshabilita un trigger (`{ enabled }`) |
| `DELETE` | `/api/admin/db/tables/:table/triggers/:trigger` | `database:write` | Elimina un trigger |
| `POST` | `/api/admin/db/tables/:table/maintenance` | `database:write` | Ejecuta `ANALYZE` o `VACUUM (ANALYZE)` en la tabla (`{ action }`) |
| `POST` | `/api/admin/db/tables/:table/refresh` | `database:write` | Refresca una vista materializada |
| `GET` | `/api/admin/db/tables/:table/rows` | `database:read` | Filas como el propietario de la base de datos: `limit`, `offset`, `orderBy`, `direction` y `filters` (JSON); `format=csv` transmite en streaming cada coincidencia |
| `POST` | `/api/admin/db/tables/:table/rows` | `database:write` | Inserta filas (`{ rows }`), todas o ninguna |
| `PATCH` | `/api/admin/db/tables/:table/rows` | `database:write` | Actualiza una fila mediante su clave primaria (`{ key, values }`) |
| `DELETE` | `/api/admin/db/tables/:table/rows` | `database:write` | Elimina filas mediante clave primaria (`{ keys }`) |
| `GET` | `/api/admin/db/insights/sources` | `database:read` | Las bases de datos que la vista de Base de datos puede inspeccionar (`?source=` en las siguientes rutas) |
| `GET` | `/api/admin/db/insights/overview` | `database:read` | Versión del servidor, tamaño de la base de datos y conexiones en uso |
| `GET` | `/api/admin/db/insights/advisors` | `database:read` | Hallazgos de seguridad de `rls-check` y hallazgos de rendimiento (índices no utilizados o duplicados, claves foráneas sin indexar, claves primarias faltantes, filas muertas) |
| `GET` | `/api/admin/db/insights/queries` | `database:read` | Las sentencias más pesadas de `pg_stat_statements` (`sort`, `limit`), o el motivo por el cual no se puede leer |
| `POST` | `/api/admin/db/insights/queries/reset` | `database:write` | Restablece `pg_stat_statements` |
| `GET` | `/api/admin/db/insights/activity` | `database:read` | Sesiones en ejecución con sus tiempos de espera, duraciones y bloqueadores |
| `POST` | `/api/admin/db/insights/activity/:pid/cancel` | `database:write` | Cancela la sentencia en ejecución de una sesión (`pg_cancel_backend`) |
| `POST` | `/api/admin/db/insights/activity/:pid/terminate` | `database:write` | Finaliza una sesión (`pg_terminate_backend`) |
| `GET` | `/api/admin/db/catalog/functions` | `database:read` | Funciones fuera de los esquemas protegidos, con sus definiciones |
| `DELETE` | `/api/admin/db/catalog/functions/:schema/:name` | `database:write` | Elimina una función (su firma en el cuerpo) |
| `GET` | `/api/admin/db/catalog/triggers` | `database:read` | Cada trigger, con su tabla y función |
| `GET` | `/api/admin/db/catalog/types` | `database:read` | Enums con sus valores, dominios y tipos compuestos |
| `POST` | `/api/admin/db/catalog/types/:schema/:name/values` | `database:write` | Añade un valor a un enum (`ALTER TYPE … ADD VALUE`) |
| `GET` | `/api/admin/db/catalog/extensions` | `database:read` | Extensiones que ofrece el servidor y cuáles están instaladas |
| `POST` | `/api/admin/db/catalog/extensions/:name` | `database:write` | Instala una extensión (`CREATE EXTENSION`) |
| `DELETE` | `/api/admin/db/catalog/extensions/:name` | `database:write` | Elimina una extensión (`DROP EXTENSION`) |
| `GET` | `/api/admin/storage/policies` | `database:read` | Lista las políticas declarativas de almacenamiento sin código de `corabase.storage_policies` |
| `POST` | `/api/admin/storage/policies` | `database:write` | Crea una política declarativa de acceso al almacenamiento |
| `PATCH` | `/api/admin/storage/policies/:id` | `database:write` | Actualiza una política declarativa de acceso al almacenamiento |
| `DELETE` | `/api/admin/storage/policies/:id` | `database:write` | Elimina una política declarativa de acceso al almacenamiento |
| `GET` | `/api/admin/webhooks` | `database:read` | Lista los webhooks de base de datos sin código de `corabase.webhooks` |
| `POST` | `/api/admin/webhooks` | `database:write` | Crea un webhook de base de datos |
| `PATCH` | `/api/admin/webhooks/:id` | `database:write` | Actualiza un webhook de base de datos |
| `DELETE` | `/api/admin/webhooks/:id` | `database:write` | Elimina un webhook de base de datos |
| `POST` | `/api/admin/webhooks/:id/test` | `database:write` | Envía una entrega de prueba en vivo a un endpoint de webhook configurado |
| `GET` | `/api/admin/roles` | `users:read` | Lista `admin`, los roles declarados en código y los roles creados en tiempo de ejecución en `corabase.roles`, con sus scopes y de dónde proviene cada uno |
| `POST` | `/api/admin/roles` | `users:write` | Crea o actualiza un rol creado en tiempo de ejecución. Se rechaza para un rol declarado en código, un scope del plano de datos o desconocido, o un scope que el emisor no posea |
| `PUT` | `/api/admin/roles/:name` | `users:write` | Actualiza un rol creado en tiempo de ejecución, bajo las mismas reglas |
| `DELETE` | `/api/admin/roles/:name` | `users:write` | Elimina un rol creado en tiempo de ejecución del cual el emisor posee todos los scopes |
| `GET` | `/api/admin/cron/jobs` | `cron:read` | Lista los trabajos cron programados de SQL/HTTP sin código de `corabase.cron_jobs` |
| `POST` | `/api/admin/cron/jobs` | `cron:write` | Crea un trabajo cron programado de SQL o HTTP sin código. Un trabajo de SQL ejecuta su sentencia como la propia conexión del servidor, por lo que también requiere `database:write` |
| `PATCH` | `/api/admin/cron/jobs/:id` | `cron:write` | Actualiza un trabajo cron programado sin código; un trabajo SQL, o uno que pase a serlo, también requiere `database:write` |
| `DELETE` | `/api/admin/cron/jobs/:id` | `cron:write` | Elimina un trabajo cron programado sin código |
| `GET` | `/api/admin/schema-editor/status` | `schema:read` | Si el editor está disponible y el motivo cuando no lo esté |
| `GET` | `/api/admin/schema-editor/tables` | `schema:read` | Cada tabla que exporta `backend/schema/index.ts` tal como la lee el editor, indicando qué se edita en código (solo lectura) y por qué — [Edición de esquemas en vivo](/docs/backend/live-schema-editing/#the-edits-tablepatch) |
| `POST` | `/api/admin/schema-editor/preview` | `schema:write` | `{ patches: TablePatch[] }`: los archivos que la edición escribiría, compilados; no escribe nada |
| `POST` | `/api/admin/schema-editor/apply` | `schema:write` | La misma edición, escrita en `backend/schema`; no se toca la base de datos |
| `GET` | `/api/admin/schema-editor/unmapped-tables` | `schema:read` | Tablas que tiene la base de datos y que `backend/schema` no declara: `{ tables: [{ schema, table, rlsEnabled, policies, unimportable? }] }` |
| `GET` | `/api/admin/schema-editor/unmapped-tables/:schema/:table` | `schema:read` | Una de ellas descrita: `{ table: { …, descriptor, rlsRaised?, notes } }`, para "Importar una tabla existente". `404` cuando es desconocida o ya está declarada, `400 SCHEMA_EDIT_REFUSED` si no tiene clave primaria |
| `GET` | `/api/admin/ui-config` | session | Las preferencias de interfaz de usuario del espacio de trabajo por tabla, las propias del emisor y si el emisor puede modificar las del espacio de trabajo — consulta [Personalizar una tabla](/docs/frontend/customize-table/#customizations-ui-configjson-and-preferences) |
| `PUT` | `/api/admin/ui-config/workspace/:slug` | `schema:write` | Fusiona un delta `UiTablePreferences` en las preferencias de espacio de trabajo de una tabla (`replace` reemplaza). Escrito en `frontend/src/cms/ui-config.json` donde el servidor pueda escribir en el código fuente del proyecto, de lo contrario en `corabase.ui_preferences` |
| `DELETE` | `/api/admin/ui-config/workspace/:slug` | `schema:write` | Elimina las preferencias de espacio de trabajo de una tabla |
| `PUT` | `/api/admin/ui-config/user/:slug` | session (una persona) | Las preferencias propias del emisor para una tabla. Una API key no tiene ninguna: `403 UI_PREFERENCES_NEED_A_PERSON` |
| `DELETE` | `/api/admin/ui-config/user/:slug` | session (una persona) | Elimina las preferencias propias del emisor para una tabla |
| `GET` | `/api/admin/dev/emails` | dev + `users:write` | Correos que el transporte de desarrollo capturó en lugar de enviar |
| `DELETE` | `/api/admin/dev/emails` | dev + `users:write` | Vacía el buzón capturado |

`/api/admin/cron`, `/api/admin/logs` y `/api/admin/schema-editor` también se sirven
en sus rutas anteriores a la versión 0.17 sin el segmento `/admin`. Esos alias son
para proyectos que no han migrado; escribe el nuevo código utilizando la ruta canónica.

## Esquema

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `GET` | `/api/schema/tables` | session, o una credencial con `schema:read` o un scope `data:*` | Cada tabla que sirve este backend, como un arreglo JSON de descriptores filtrados según el emisor |
| `GET` | `/api/schema/tables/:slug` | como arriba | Un descriptor. `404 TABLE_NOT_FOUND` cuando a este emisor no se le sirve esa tabla |

Los descriptores son a partir de lo cual el CMS renderiza sus valores predeterminados,
desde donde el Studio dibuja el visualizador de esquema y el editor de RLS, y desde
donde las aplicaciones MCP renderizan tablas y formularios. Contienen columnas con sus
tipos de Postgres, nulabilidad, reglas de validación y almacenamiento, relaciones por
slug y la postura de seguridad a nivel de fila (RLS). El código de los hooks nunca sale
del servidor: un descriptor solo indica qué hooks tiene una tabla.

Lo que se le sirve a un emisor depende de quién sea:

| Emisor | Tablas | Elementos filtrados |
|---|---|---|
| Un administrador, un titular de `schema:read` o la service key | todas las tablas, incluidas las vistas simples | columnas `.private()`, para todos |
| Cualquier otra persona con sesión iniciada, incluidos los invitados | solo las tablas a las que alcanza una regla permisiva para sus roles (además de la tabla de auth y las vistas materializadas cuyos `roles` posea) | columnas y relaciones para las cuales sus roles no superen `access.read`; columnas `.private()`; únicamente las reglas que puedan aplicarse a sus roles; relaciones hacia tablas que no se le sirven; flags de hooks; SQL puro en reglas, políticas compiladas, consultas de vistas e índices |
| Una credencial (API key, token de MCP o de plataforma) | las tablas que nombran sus scopes `data:*`, o todas ellas con `schema:read` | igual que arriba, evaluado según los scopes que posea |
| Nadie con sesión iniciada | ninguna — `401` — a menos que el backend establezca `schemaTables: { public: true }` | en ese caso, las tablas con una regla `select` pública, filtradas como para el emisor con menos privilegios: ninguna columna con una lista `access.read`, sin SQL puro, sin políticas |

Una persona conserva `metadata`, `softDelete`, `tenant`, `history` y `search` en
las tablas que se le sirven. `schemaTables: { persons: "all" }` en las opciones
del backend describe cada tabla y regla a todo emisor con sesión iniciada; el
valor predeterminado es `"granted"`. Las conexiones MCP se evalúan como una
credencial, mediante el mismo serializador.

La identidad del emisor proviene del adaptador de autenticación del backend, el
mismo al que consultan las rutas de datos, por lo que un backend con un [adaptador personalizado](/docs/backend/auth-adapters/#the-adapter-decides-the-caller-everywhere)
se sirve aquí (y en `/api/docs` y en cada superficie de administración) con los
roles que devuelve su adaptador; una credencial que no reconozca da como resultado un `401`.

Una credencial que no posea ni `schema:read` ni un scope `data:*` recibe
`403 SCOPE_MISSING`. Un backend sin autenticación configurada responde a cada
solicitud con `404 SCHEMA_UNAVAILABLE`: no hay emisor para el cual filtrar la
información, y `auth.requireAuth: false` no modifica esto.

Las respuestas incluyen `ETag: W/"<schema version>-<view>"`, `Cache-Control: private,
no-cache` y el encabezado `x-corabase-schema`; una solicitud cuyo `If-None-Match`
especifique la etiqueta actual recibe `304`. La etiqueta cambia cuando cambia el
esquema, incluso tras una edición del esquema en vivo.

`schemaTables` es una opción de `initializeCorabaseBackend` sin variable de entorno:
un proyecto generado mediante scaffolding accede a ella realizando un eject.

## Almacenamiento

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `POST` | `/api/storage/upload` | session + `storageAuthorize` | [Almacenamiento](/docs/backend/storage/) |
| `GET` | `/api/storage/file/*` | session + `storageAuthorize` | [Almacenamiento](/docs/backend/storage/) |
| `DELETE` | `/api/storage/file/*` | session + `storageAuthorize` | [Almacenamiento](/docs/backend/storage/) |
| `GET` | `/api/storage/metadata/*` | session + `storageAuthorize` | [Almacenamiento](/docs/backend/storage/) |
| `POST` | `/api/storage/metadata` | session + `storageAuthorize`, por clave | [Almacenamiento](/docs/backend/storage/#storage-endpoints): metadatos para hasta 100 objetos |
| `GET` | `/api/storage/list` | session + `storageAuthorize` | [Almacenamiento](/docs/backend/storage/) |
| `POST` | `/api/storage/folder` | session + `storageAuthorize` | [Almacenamiento](/docs/backend/storage/) |
| `GET` | `/api/storage/sources` | session | Los orígenes de almacenamiento nombrados que sirve este backend |
| `OPTIONS` | `/api/storage/tus` | none | Subidas reanudables: las versiones y extensiones de TUS que admite este servidor |
| `POST` | `/api/storage/tus` | session + `storageAuthorize` | Subidas reanudables: creación |
| `GET` | `/api/storage/tus/:id` | el propietario de la subida | Subidas reanudables: offset |
| `PATCH` | `/api/storage/tus/:id` | el propietario de la subida | Subidas reanudables: anexión (append) |
| `DELETE` | `/api/storage/tus/:id` | el propietario de la subida | Subidas reanudables: cancelación |

Un despliegue sin almacenamiento configurado sirve este prefijo como un error `501`
indicando la variable que necesita, en lugar de devolver un 404 como si la funcionalidad
no existiera — excepto `GET /api/storage/sources`, que responde `200` con una lista vacía.

## Push

Montado únicamente con `push: true` (`CORABASE_PUSH=true`). Con push activado pero sin
claves, cada ruta responde `503 PUSH_NOT_CONFIGURED`. Las API keys y la service key
se rechazan: una suscripción pertenece al navegador de una persona.

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `GET` | `/api/push/key` | session | La clave pública VAPID — [Notificaciones push](/docs/backend/push-notifications/) |
| `POST` | `/api/push/subscriptions` | session | Este navegador recibe notificaciones, para el emisor — [Notificaciones push](/docs/backend/push-notifications/#routes) |
| `DELETE` | `/api/push/subscriptions` | session | Las detiene, en el navegador propio del emisor — [Notificaciones push](/docs/backend/push-notifications/#routes) |

## Funciones

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `GET` | `/api/functions` | session | Los nombres de las funciones servidas y cuántos archivos no se pudieron cargar |
| any | `/api/functions/<name>` | lo que declare la función. Una API key también necesita `functions:invoke` | [Funciones personalizadas](/docs/backend/custom-functions/) |

Una ruta por cada archivo bajo `backend/functions/`, por lo que las rutas proceden
de tu proyecto. `GET /api/functions` las lista únicamente para un emisor con
sesión iniciada — una sesión, una API key o la service key — y responde a
cualquier otro con `401`: el inventario de endpoints personalizados de un despliegue
no es público.

## RPC

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `POST` | `/api/rpc/<name>` | el `access` del RPC: none para `"public"` (con límite de tasa), session para `"authenticated"`; luego RLS dentro de la función. Una API key también necesita `data:read` (`data:write` para un RPC con `write: true`) | [Funciones SQL como RPC](/docs/backend/rpc/) |

Una ruta por cada `defineRpc` exportado desde `backend/schema/index.ts`, por lo que
las rutas proceden de tu proyecto. Un nombre que nadie declaró responde `404
RPC_NOT_FOUND`, incluso cuando la base de datos tenga una función con ese nombre.

## Metadatos y operaciones

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `GET` | `/livez` | none | Liveness únicamente: si este proceso se está ejecutando. No toca la base de datos, razón por la cual es la ruta de sondeo que un contenedor debería usar — `RUNTIME_LIVENESS_PATH` |
| `GET` | `/health`, `/api/health` | none | Liveness y readiness. Reporta cada fuente de datos configurada, no solo la predeterminada |
| `GET` | `/api/docs` | la audiencia del endpoint de esquema por defecto (401 anónimo a menos que sea `schemaTables.public`, 403 para una credencial sin un scope de esquema o datos); none cuando `enableSwagger` es `true`; el gate de admin cuando es `false` | El documento OpenAPI 3.0 de las tablas que `GET /api/schema/tables` describe al emisor (todas ellas con `enableSwagger: true`). `404 DOCS_UNAVAILABLE` cuando no hay autenticación configurada |
| `GET` | `/api/swagger` | none | Swagger UI. Solo cuando `enableSwagger` es `true`, y nunca en producción |
| `GET` | `/api/meta/schema-version` | none | El hash del esquema a partir del cual se compiló este backend y la versión del runtime, y nada más |
| `GET` | `/api/meta/contract` | `schema:read` | `{ schemaVersion, runtime: { version, contract }, tables }` — cada tabla tal como la ve un administrador, la entrada de `cora generate-sdk --from`. `404` cuando no hay autenticación configurada |
| `GET` | `/metrics` | `CORABASE_METRICS_TOKEN` cuando esté configurado | Métricas de Prometheus, cuando `CORABASE_METRICS=true` |
| `GET` | `/metrics/history` | `CORABASE_METRICS_TOKEN` cuando esté configurado | Las series registradas detrás de los gráficos de Studio. `501` en un runtime sin backend |
| `GET` | `/metrics/history/batch` | `CORABASE_METRICS_TOKEN` cuando esté configurado | Hasta 16 series registradas a la vez, `?series=<a>,<b>&minutes=<n>&bucket=<1\|5\|30\|180>`, agrupadas en intervalos. Incluye solicitudes por minuto y errores por superficie. `501` en un runtime sin backend |

Las conexiones WebSocket llegan como una actualización HTTP (upgrade) en el
mismo servidor en lugar de en una ruta propia — consulta [Realtime](/docs/backend/realtime/).

## Superficie MCP

Montado únicamente cuando `CORABASE_MCP_ENABLED=true`, lo cual también requiere
`CORABASE_PUBLIC_URL` — consulta
[Configuración](/docs/getting-started/configuration/#mcp-surface). Desactivado de
forma predeterminada: ningún `CORABASE_ROLE` activa esto, ya que otorga acceso al proyecto
a software de terceros y esa es una decisión que debe tomar una persona.

Los documentos `.well-known` se encuentran en el **origen**, no bajo `basePath`: el RFC 8414
y el RFC 9728 definen esas rutas relativas al origen, y un cliente las obtiene
antes de poseer cualquier token.

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `GET` | `/.well-known/oauth-protected-resource` | none | Metadatos RFC 9728 que nombran este recurso y su servidor de autorización. Se sirve también en el formato con sufijo de ruta |
| `GET` | `/.well-known/oauth-authorization-server` | none | Metadatos RFC 8414: los endpoints, tipos de concesión (grant types) y métodos PKCE que admite este despliegue |
| `POST` | `/mcp` | OAuth bearer, o una API key | El endpoint del protocolo MCP. Actúa **como el usuario que ha iniciado sesión** (o como quien represente la clave), por lo que cada lectura y escritura está sujeta al mismo RLS. Los scopes `data:*` deciden qué herramientas se ofrecen |
| `GET` | `/mcp` | OAuth bearer, o una API key | Responde `405` con `Allow: POST, DELETE`: este servidor no abre streams iniciados por el servidor. El token se comprueba primero, por lo que uno faltante o caducado recibe el challenge `401` en su lugar |
| `DELETE` | `/mcp` | none | Responde `204`. El endpoint no mantiene ninguna sesión, por lo que no hay nada que finalizar |
| `POST` | `/api/oauth/register` | con límite de tasa | Registro dinámico de clientes RFC 7591. Rechazado cuando `CORABASE_MCP_OPEN_REGISTRATION=false` |
| `GET` | `/api/oauth/authorize` | session | La pantalla de consentimiento a la que se redirige a un cliente |
| `POST` | `/api/oauth/authorize/decision` | session | La respuesta de la persona a esta — aprobar o denegar |
| `POST` | `/api/oauth/token` | client credentials + PKCE | Intercambia un código de autorización o renueva el token |
| `POST` | `/api/oauth/revoke` | client credentials | Revocación de tokens RFC 7009 |
| `GET` | `/api/oauth/grants` | session | Qué clientes ha aprobado este usuario |
| `DELETE` | `/api/oauth/grants/:clientId` | session | Revoca uno, permitiendo que una persona deshaga un consentimiento sin requerir a un administrador |

El endpoint MCP propio del panel de administración no forma parte de esta superficie:
utiliza la sesión del panel de administración, nunca un token OAuth, y se monta junto
con las rutas de administración independientemente de si `CORABASE_MCP_ENABLED` está
configurado o no, sobre un controlador que aplica el alcance de RLS a cada llamada.

| Método | Ruta | Gate | Más información |
|---|---|---|---|
| `POST` | `/api/admin/apps/mcp` | session, nunca anónimo | **Experimental.** Las mismas herramientas que `/mcp`, para la persona que inició sesión, con `data:read`, `data:write` y `data:delete`, bajo su RLS. La vista `savedAppsView` del panel de administración abre las [aplicaciones guardadas](/docs/ai/remote-mcp/) a través de él |

## Relacionado

- [API REST](/docs/backend/api/) — las rutas de datos al completo: filtros, ordenación, paginación, errores
- [Endpoints de autenticación](/docs/backend/auth-endpoints/) — estructuras de solicitud y respuesta para la tabla de autenticación anterior
- [Entorno y configuración](/docs/getting-started/configuration/) — las variables que determinan cuáles de estas rutas se montan
