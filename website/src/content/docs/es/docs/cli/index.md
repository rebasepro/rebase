---
sourceHash: 02c51d3f874ebba0
title: Referencia de la CLI
sidebar_label: CLI
description: Comandos de la CLI de Corabase para la inicialización de proyectos, generación de esquemas, migraciones de bases de datos y generación del SDK.
---

## Descripción general

La CLI de Corabase (`rebase`) gestiona tu proyecto desde el andamiaje (scaffolding) hasta el despliegue.

## Instalación

```bash
pnpm add -g @corabase/cli
```

O ejecuta cualquier comando sin instalarlo: `pnpm dlx @corabase/cli <command>`.

## Salida legible por máquina

`--json` es el modificador, y fuera de la familia `cloud` es el único: `corabase status`, `corabase resources`, `corabase apps list`, `corabase upgrade` y `corabase verify` colocan entonces un único valor JSON en stdout —el resultado, o una envoltura `{"error": {"message", "code", "hint", "issues"}}` con una salida distinta de cero— en **cada** finalización del comando, para que quien lo invoque pueda analizar stdout incondicionalmente. Sin él, escriben texto legible por humanos y los fallos van a stderr. `corabase cloud` utiliza la misma envoltura y es la única excepción al modificador: también activa JSON por sí mismo cuando stdout no es una TTY, o cuando se establece `CORABASE_JSON=1`. Por lo tanto, `corabase cloud status | cat` es JSON mientras que `corabase status | cat` no lo es; en un script, pasa `--json` explícitamente en lugar de depender de cualquiera de las reglas.

## Comandos

### `corabase init`

Inicializa un nuevo proyecto de Corabase:

```bash
corabase init [directory]
```

Configura un `backend/` (las tablas en `backend/schema/`) y un `frontend/` (el panel de administración, con sus personalizaciones de tablas en `frontend/src/cms/`); `--headless` genera únicamente el `backend/`, sin `backend/schema/`. [Estructura del proyecto](/docs/getting-started/project-structure/) muestra ambos árboles.

| Flag | Qué hace |
|---|---|
| `-t, --template <preset>` | `blog`, `ecommerce` o `blank`. Por defecto `blog` |
| `--headless` | Solo backend: sin panel de administración y sin `backend/schema/`: el servidor expone las propias tablas de la base de datos. `--template` no tiene efecto, porque no hay tablas que sembrar |
| `-y, --yes` | Nunca preguntar. **Requerido siempre que no haya una terminal para responder**, como en CI. Omite git init y la instalación de dependencias; los valores predeterminados interactivos responden sí a ambos, así que pasa `--git` / `--install` si los deseas |
| `-i, --install` | Instala dependencias tras el andamiaje. Sin él, init pregunta (por defecto sí); bajo `--yes`, no se instala nada |
| `--no-install` | No instala nada y no pregunta |
| `-g, --git` | Inicializa un repositorio y realiza el primer commit. Sin él, init pregunta (por defecto sí); bajo `--yes`, sin repositorio |
| `--database-url <url>` | Usa una base de datos existente en lugar de la gestionada. Debe ser una URL `postgres://` o `postgresql://`: cualquier otra cosa se rechaza antes de escribir un archivo, y el prompt interactivo vuelve a preguntar |
| `--introspect` | Genera `backend/schema` a partir de esa base de datos. Implica `--template blank` y requiere `--install` |
| `--project <slug>` | Vincula el andamiaje a un proyecto de Corabase Cloud |
| `--setup-key <key>` | La clave de un solo uso que autentica esa vinculación |
| `-a, --agent <name>` | Configura agentes de programación de IA: las [skills](/docs/ai/skills) y el [servidor MCP](/docs/ai/mcp). Repetible o separado por comas: `claude`, `cursor`, `windsurf`, `gemini`, `codex`, `kiro`, `copilot` o `all`. Sin él, `init` pregunta y preselecciona los agentes instalados en la máquina; bajo `--yes`, ninguno |

### `corabase dev`

Inicia el servidor de desarrollo:

```bash
corabase dev
```

Inicia tanto el frontend como el backend con recarga en caliente (hot reloading), y regenera el esquema de Drizzle y los tipos del SDK (`generated/sdk/`) al iniciar y en cada guardado bajo `backend/schema/`. El backend que inicia también expone el [endpoint MCP remoto](/docs/ai/remote-mcp/) en `/mcp` sin necesidad de configuración, a menos que una línea `CORABASE_MCP_ENABLED` en la shell o en `.env` determine lo contrario; la línea `MCP:` del banner imprime su URL, y [`corabase mcp connect`](/docs/cli/project/#corabase-mcp) conecta un cliente de IA a él.

Ambos puertos se derivan de la ruta del proyecto para que varios proyectos de Corabase puedan ejecutarse
en paralelo. Usa las URLs que imprime `corabase dev`. Fija uno con `corabase dev --port 3001`.

Una aplicación estática en `corabase.json` sin paso de compilación (sin `build`, y donde `output` es
su `root`, como un sitio HTML simple) es servida por el backend desde ese
directorio, en su `path`, del mismo modo que `corabase start` la sirve desde el bundle, y
`FRONTEND_URL` se establece hacia ella (en el puerto del backend) para que los enlaces enviados por correo aterricen allí.
Sus [`redirects` y `cleanUrls`](/docs/architecture/redirects-and-clean-urls/) también se sirven, y una aplicación que declare redirecciones no necesita un `index.html`.
Una aplicación con compilación se ejecuta en Vite en su propio puerto, y `FRONTEND_URL` es el de Vite.

Una edición en `.env` reinicia el backend, que vuelve a leer el archivo, al igual que hace el panel de administración. Lo que
`corabase dev` define por sí mismo se conserva hasta que lo reinicies: `PORT`, y
`DATABASE_URL` cuando está en la base de datos gestionada o en Docker.

Con
`--database-url`, `corabase dev` primero comprueba que algo responda en ese host
y puerto. Si nada lo hace, lo indica mencionando la flag, y sale con código `1` sin
haber iniciado nada; también deja intactas las variables de base de datos en `.env`, sin iniciar nunca
su contenedor de compose.

### `corabase build`

Compila el proyecto en un bundle desplegable en `dist-bundle/`:

```bash
corabase build
```

El bundle es el artefacto que despliegas: la imagen de runtime lo carga, por lo que no hay
ninguna imagen de aplicación que debas construir tú mismo. Flags útiles:

| Flag | Efecto |
|------|--------|
| `--output <dir>` (o `--out`) | Escribe el bundle en un lugar distinto a `dist-bundle/` (una aplicación a la vez) |
| `--vendor` | Siempre instala e incluye las dependencias del bundle |
| `--no-vendor` | Nunca incluye las dependencias; el pod las instala en cada inicio |
| `--skip-type-check` | Omite la comprobación de tipos (más rápido, menos seguro) |
| `--no-static` | No integra el frontend dentro del bundle del backend (cada app estática sigue obteniendo su propio bundle) |
| `--skip-static-build` | Integra el frontend tal como ya está compilado, sin ejecutar su comando de build |

Un frontend —cada app estática de `corabase.json` con una configuración de Vite— cuya configuración no use `rebaseBackendGuard()` (de
`@corabase/app/vitePlugin`) es rechazado: es lo que mantiene el código del servidor fuera del
bundle del navegador, y evita que Vite incluya en línea un archivo de backend como una URL `data:`
(falla la compilación, mencionándose a sí mismo, cuando otro plugin reemplaza su
`build.assetsInlineLimit`). `frontend/src/cms/ui-config.json` se traslada al bundle como
`entry.uiConfig`, la presentación del espacio de trabajo que sirve un backend desplegado.

Las dependencias se empaquetan de forma predeterminada (vendored) para que una nueva instancia no pague una instalación de 35 a 55
segundos. Un árbol que supere los 2 GB en disco se descarta, ya que
el límite de subida es de 1 GB comprimido.

Cada aplicación estática que
contiene el bundle obtiene una copia brotli (`.br`) y una copia gzip (`.gz`) junto a cada
asset con hash de contenido de 1 KB o más: los archivos que un navegador almacena en caché durante un año.
El runtime envía la que el navegador acepte, por lo que esos archivos no implican trabajo de
compresión por petición, incluida la primera visita tras un despliegue, y los
navegadores que aceptan brotli lo reciben (alrededor de un 11% más pequeño que gzip en el
JavaScript del administrador). La propia salida de compilación de tu frontend se mantiene tal cual; solo cambia
la copia dentro del bundle. En la aplicación de ejemplo, esto añade menos de un segundo a la compilación
y unos 2.4 MB al bundle.

### `corabase upgrade`

Actualiza cada paquete `@corabase/*` que el proyecto tenga fijado a una versión, y luego
instala con el gestor de paquetes los nombres de su archivo de bloqueo (lockfile). `corabase upgrade` toma la
versión más reciente; `--to 0.21.0` una versión exacta, sin búsqueda en el registro; `--to canary` un
dist-tag. Cada versión fijada en `dependencies`, `devDependencies` y
`optionalDependencies`, en cada `package.json` del proyecto, conserva su `^`
o `~`, y nada más en el archivo cambia. `peerDependencies` y
especificaciones de `workspace:`, `link:`, `file:`, git y tags se listan y se dejan intactas.
Las anulaciones (overrides) en `pnpm-workspace.yaml` y `package.json` también se actualizan, pero una anulación `link:` o
`file:` prevalece sobre cualquier versión fijada: se informa de ello y
`--drop-local-overrides` la elimina. `--dry-run` no escribe nada, `--no-install`
omite la instalación y `--json` imprime un único documento.

Un proyecto en una versión preliminar, como un canary, permanece en su canal a menos que `latest`
sea más reciente. Un dist-tag que movería una versión fijada hacia atrás es rechazado
(`downgrade_refused` bajo `--json`) a menos que pases `--allow-downgrade`; un `--to`
exacto se aplica y se marca como una degradación. Un `--dry-run` de una actualización que
la ejecución real rechazaría muestra lo que cambiaría y sale con código 0, y bajo `--json` su
documento incluye el rechazo como `wouldRefuse` (`{ code, message, hint }`).
Una vez instalado, también actualiza las [agent skills](/docs/ai/skills/#updating-the-skills) del proyecto a partir de la nueva CLI (`skills` en el documento `--json`). Otros comandos terminan con una línea en stderr cuando hay una versión más reciente disponible; [`CORABASE_NO_UPDATE_CHECK=1`](/docs/getting-started/configuration/) la oculta.

### `corabase start`

Ejecuta el bundle compilado de la misma manera que lo ejecuta un despliegue:

```bash
corabase start
```

Lee `PORT` y el resto de `.env`, a diferencia de `corabase dev`, en el `NODE_ENV` que
establezcan. Un `.env` generado por el andamiaje indica `development`, por lo que la primera cuenta en registrarse
sigue convirtiéndose en administrador, y `corabase start` lo indica al principio; define `NODE_ENV=production`
para un servidor de producción. `corabase start --bundle ./dist-bundle` ejecuta un bundle en otra ubicación.

`corabase start` no inicia ninguna base de datos, y el `.env` del andamiaje no tiene
`DATABASE_URL`, por lo que una ejecución local sobre la base de datos que usa `corabase dev` es
`DATABASE_URL="$(corabase db url)" corabase start`.
Sin una URL, imprime esa línea antes de arrancar.

### `corabase apps list`

Muestra las aplicaciones que declara este repositorio:

```bash
corabase apps list
```

Un repositorio puede declarar más de una aplicación desplegable (un backend y un sitio de marketing,
por ejemplo). Así es como ves sobre qué actuarán `corabase build` y el despliegue.

### `corabase eject`

Toma el control del proceso del servidor y su imagen:

```bash
corabase eject
```

Escribe el punto de entrada del backend y un `Dockerfile` en el proyecto y desacopla su
backend, de modo que el repositorio construye su propia imagen en lugar de ejecutar el
runtime publicado. A partir de ese momento, **las actualizaciones del runtime de la plataforma ya no lo alcanzarán**,
y CORS, la configuración de autenticación, el almacenamiento y el apagado quedan bajo tu control.

Previsualízalo con `corabase eject --dry-run`, que lista lo que cambiaría y
no modifica nada. `--force` reemplaza un `backend/src/index.ts` o
`env.ts` existente, conservando el archivo actual como `<name>.bak`.

El servidor expulsado (ejected)
mantiene las subidas locales en `uploads/` del proyecto, ejecutado desde el código fuente o compilado, tal como
hace `corabase dev`. Se ejecuta en `backend/`, por lo que un `STORAGE_PATH` relativo allí se
lee desde `backend/`.

### `corabase schema generate` / `corabase schema stale`

```bash
corabase schema generate       # backend/schema → backend/src/schema.generated.ts
corabase schema stale          # name what differs from the tables, exit 1 if anything does
corabase schema stale --fix    # regenerate the file instead
```

Cada comando que lee el esquema acepta `--schema-dir <dir>` para un proyecto
que lo mantenga en otra parte; `--collections` fue eliminado. `corabase dev` mantiene el
archivo actualizado, por lo que `stale` es la comprobación adecuada para una compilación o CI. Consulta
[Generación de esquemas](/docs/cli/schema/).

### `corabase db`

```bash
corabase db push                 # apply the tables to the database (development)
corabase db generate             # write a SQL migration file
corabase db migrate              # apply the pending migrations
corabase db url                  # print the connection string this project uses
corabase db pull --from <url>    # copy another database into the local one
corabase db backup               # pg_dump; db backups list and db restore beside it
corabase db branch create <name> # a copy to work on; switch, list and prune it too
corabase db stop                 # stop the managed development database
corabase db reset                # delete it and start over
corabase db request-role migrate --to <role> # move requests to another Postgres role
corabase db provision --print    # the SQL that sets up the request role, for a DBA
```

Cada uno se encuentra en [Comandos de base de datos](/docs/cli/database/), junto con el orden en que un
comando selecciona su base de datos; `push`, `generate` y `migrate` se tratan en
profundidad en [Generación de esquemas](/docs/cli/schema/).

### `corabase console`

Un REPL de Node con los datos del proyecto disponibles, o un fragmento ejecutado con `-e`:

```bash
corabase console
corabase console -e "rebase.dataAsAdmin.posts.find({ limit: 5 })"
```

`rebase` (`dataAsAdmin`, `sql`, `withAuth(user)`) y `tables` (las
tablas del proyecto, cargadas desde `backend/schema`) están en el ámbito (scope), y `await`
en el nivel superior funciona. La base de datos se resuelve de la misma forma que la
resuelve `corabase db push`, y abrirla no cambia nada en ella. Con `-e`, el resultado esperado
se imprime como JSON en stdout y cualquier error lanzado sale con código `1`. Flags: `--eval`/`-e`,
`--schema-dir`, `--database-url`, `--docker`. Consulta
[Scripts y la consola](/docs/backend/scripts/).

### `corabase migrate`

Migraciones unidireccionales desde una estructura que esta versión ya no lee:
`corabase migrate collections-to-tables` (`config/collections` → `backend/schema`
y `frontend/src/cms`) y `corabase migrate sdk-calls` (`data.collection("x")`
→ `data.table("x")` en tu propio código). Sus flags, lo que escriben y la
sección "Revisar antes de desplegar" se encuentran en
[Generación de esquemas](/docs/cli/schema/#corabase-migrate).

### `corabase apps init` / `corabase apps config`

```bash
corabase apps list             # the apps this project declares
corabase apps init             # write a corabase.json inferred from this project
corabase apps config <app>     # the client configuration for one app
```

`apps init` no toma ningún nombre: infiere cada aplicación a partir del proyecto y escribe
el `corabase.json` completo, y se niega a reemplazar uno existente a menos que pases
`--force`.

Se rechaza un argumento
de nombre. `--force` conserva lo que la inferencia no puede deducir del archivo que reemplaza:
el nombre de cada aplicación, su `path` y su ruta `cms`. Todo lo demás se infiere
nuevamente, y una aplicación declarada que ya no encuentre se marcará como eliminada, por lo que en un
andamiaje vuelve a escribir el `corabase.json` con el que se inicializó. El comando de
compilación de la app estática usa el gestor de paquetes del proyecto.

Para una
copia de trabajo no vinculada a un proyecto de Cloud, `apps config` indica que no está vinculada,
esté o no ejecutándose `corabase dev`, y proporciona la URL del backend tal como
la sirve `corabase dev`.

### `corabase apps add admin`

```bash
corabase apps add admin                  # at /, or at /admin when another app is at /
corabase apps add admin --path /console  # anywhere else, or an https URL of its own
```

Añade el panel de administración a un proyecto headless o migrado, tal como `corabase init` lo habría generado. Qué escribe, qué versión fija y cuándo se rechaza: [Añadir un panel de administración más adelante](/docs/getting-started/headless/#adding-an-admin-panel-later).

### `corabase status`

Todo lo que declara este proyecto y si el entorno realmente lo vincula:

```bash
corabase status               # every resource, and the variables it reads
corabase status --json        # machine-readable
```

```
  backend  ·  managed  Corabase's runtime boots your bundle
  declared in  backend/resources.ts
  configured by  .env

  buckets
  ✓ media  s3 · account:minio
      ✓ S3_BUCKET__MEDIA
      ✓ S3_ACCESS_KEY_ID__MINIO (shared, for S3_ACCESS_KEY_ID__MEDIA)
  ○ exports  s3
      · S3_BUCKET__EXPORTS not set
      └ declared, not configured — uploads here answer 501 STORAGE_SOURCE_NOT_CONFIGURED
```

Tres archivos deciden a qué puede acceder un backend, y esto imprime los tres juntos:
`corabase.json` indica dónde está tu código y quién ejecuta el servidor,
`backend/resources.ts` indica qué necesita el proyecto, y el entorno indica cómo
acceder a cada recurso. Todo lo demás —`rebase.resources.json`, el manifiesto
del bundle— se genera a partir del segundo para lectores que no pueden ejecutar tu
código, y nunca lo escribes manualmente.

Un `○` es el estado que conviene conocer antes de un despliegue en lugar de después:
declarado, no configurado. Una `✗` significa que el entorno define algo *erróneamente*,
lo que impide el arranque en lugar de degradar el servicio.

Un
`rebase.resources.json` que ya no coincida con las declaraciones recibe una línea `○`.
Uno que aún no se haya escrito no la recibe: `corabase build` lo escribe en cada
compilación, por lo que un proyecto que nunca se ha compilado, como un andamiaje recién creado, no
tiene nada que corregir.

### `corabase resources`

Lo que este proyecto declara que necesita: las bases de datos, buckets, topics y
queues que solicita `backend/resources.ts`, y los crons y funciones que definen sus archivos:

```bash
corabase resources            # list them
corabase resources --write    # regenerate rebase.resources.json
corabase resources --check    # fail if the committed graph is stale
corabase resources --json     # machine-readable
```

`corabase resources --check` es la flag que un trabajo de CI utiliza para fallar en caso de que un
`rebase.resources.json` ya no coincida con `backend/resources.ts`.
`--json` se combina
con él: ante una discrepancia, `corabase resources --check --json` sale con código 1 con una
envoltura de error (`resource_graph_missing` o `resource_graph_stale`), y en caso de éxito
el grafo incluye `check.status`. `--write --json` escribe el archivo y reporta
`written.changed`.

Un recurso se declara en `backend/resources.ts` —`database("analytics")`,
`bucket("media")`, `topic("signups")`, `queue("thumbnails")`— o es un archivo
bajo `backend/crons` o `backend/functions`, y nunca se escribe a mano en
`rebase.resources.json`, que se genera a partir de esas declaraciones para que un host pueda
leer lo que un proyecto necesita sin compilarlo. Cada entrada registra quién la usa
(`table:events`, `column:posts.cover`, `function:report`).

Un backend también tiene una base de datos predeterminada y una fuente de almacenamiento predeterminada que nadie
declara. Ambas se listan aquí, marcadas como `implicit`, y ninguna se escribe en
`rebase.resources.json`: el host las suministra, por lo que registrarlas solicitaría
el aprovisionamiento de algo que nadie pidió.
Declarar una con nombre,
como `bucket("media")`, mantiene la predeterminada donde está, por lo que ambas
se muestran. Solo declarar la predeterminada en sí, o marcar un bucket con
`default: true`, la reemplaza.

Para ver qué mantiene la plataforma para un proyecto en comparación con lo que declara su código,
y para eliminar una base de datos aprovisionada que el código ya no mencione, consulta
[`corabase cloud resources`](/docs/cli/cloud#resources).

`corabase cloud` —todos los comandos para Corabase Cloud: auth, vinculación de proyectos, despliegues, configuración, bases de datos, recursos, cómputo y más— tiene [su propia página](/docs/cli/cloud).

### `corabase generate-sdk`

```bash
corabase generate-sdk
```

Escribe un cliente tipado para las tablas que exporta `backend/schema/index.ts` en
`generated/sdk/`, con `TableName` y `tablesDictionary`; `--from <link|url>`
lee en su lugar el contrato de un backend en ejecución. `--register` también tipa
los datos del lado del servidor: escribe los tipos y la declaración `Register` en
`backend/generated/` y lo recuerda en `corabase.json` (`registerDatabase`).
Consulta [Datos tipados en el servidor](/docs/backend/typed-server-data) y
[Generación de esquemas](/docs/cli/schema/#corabase-generate-sdk).

### `corabase doctor`

```bash
corabase doctor
```

El comando que debes ejecutar cuando algo va mal y aún no sabes qué es.
Informa y nunca modifica nada, por lo que es seguro contra cualquier base de datos a la que
puedas acceder.

**Sin una base de datos.** Estas comprobaciones se ejecutan primero, porque todo lo que impide que un proyecto
funcione en absoluto ocurre antes de que se pueda comparar una tabla:

| Comprobación | Por qué |
| --- | --- |
| Versión de Node | Contra el rango que declara la CLI. Una versión demasiado antigua no se reporta como "Node no soportado": se manifiesta como un error de sintaxis dentro de una dependencia. |
| Gestores de paquetes | Dos archivos de bloqueo (lockfiles) en un proyecto. `npm install` en un workspace de pnpm reescribe `node_modules` en una estructura con la que pnpm discrepa, y el síntoma es `Cannot find module` horas después. |
| Slugs duplicados | Dos tablas que declaran el mismo slug. El esquema se niega a compilar con ello, y esto nombra a ambas. |
| Sanidad de `.env` | Un `JWT_SECRET` de menos de 32 caracteres (con el cual producción se niega a arrancar), y `NODE_ENV=production` sin `CORS_ORIGINS` ni `FRONTEND_URL`. Los valores nunca se imprimen. |
| Desajuste de versión de `@corabase/*` | El mismo paquete fijado a diferentes versiones en los archivos `package.json` del proyecto. Dos copias rompen el `instanceof` entre ellas, lo que falla como un type guard que rechaza su propio tipo. |
| Cadenas de conexión | Un `=` no codificado en un parámetro de URL, que las propias herramientas de PostgreSQL se niegan a analizar; por lo tanto, las copias de seguridad y `psql` fallan mientras la aplicación sigue funcionando. |
| Funciones personalizadas | Lo que cada función necesita de su host, y cuáles de ellas no se ejecutarían en un runtime de edge. |

**Contra la base de datos**: la del propio proyecto, resuelta de la misma forma que la
resuelve `corabase db url`, por lo que en un andamiaje nuevo es la base de datos gestionada, la cual inicia
`doctor`:

| Comprobación | Por qué |
| --- | --- |
| Tablas → esquema generado | Si `schema.generated.ts` está desactualizado. |
| Tablas → base de datos | Tablas, columnas, enums, claves foráneas y uniones (junctions) faltantes. |
| Extensiones requeridas | Una columna `col.vector()` necesita pgvector, que Corabase instala solo donde un proyecto lo declaró. |
| Sello de esquema (Schema stamp) | Si esta base de datos fue aprovisionada a partir de estas tablas. Es un hash, por lo que puede indicar que las dos difieren, pero nunca cuál va por delante. Un sello `v1:` de un runtime anterior a 0.31 se reporta una vez, con la reasignación de sello: `corabase db push`. |
| Tablas → tipos del SDK | Si el SDK tipado generado está desactualizado. |
| Políticas RLS | Si las políticas de la base de datos coinciden con el `rls` que declaraste, y si alguna política nombra un rol que este servidor no puede usar. |

Si la base de datos no es accesible, sus fases se reportan como omitidas con el
motivo correspondiente y el resto se sigue ejecutando; consulta [Resolución de problemas](/docs/troubleshooting/).

Sale con código distinto de cero cuando una comprobación encuentra un error, o cuando una fase no pudo ejecutarse
porque la base de datos proporcionada rechaza las conexiones. Una fase omitida porque
no se pudo resolver ninguna base de datos no se considera un fallo.

`corabase doctor --policies` ejecuta únicamente las comprobaciones de RLS (sin diferencias de esquema, sin
tipos de SDK) y falla por bloqueo cerrado (fails closed), lo que lo convierte en la opción adecuada para usar como control en CI contra una
base de datos desplegada.

`corabase doctor --database`
ejecuta únicamente la verificación previa de la base de datos: si el rol con el que se ejecutan las peticiones autenticadas
existe, está restringido y se puede cambiar a él, qué otros usuarios pueden cambiar
a él, si cada rol puede conectarse y qué tablas, permisos y políticas
compartiría Corabase con otros roles. Cada hallazgo indica el SQL que se debe ejecutar como
administrador, la configuración de `rls` que adapta Corabase a la base de datos en su lugar, o
ambos. Lee el catálogo y no cambia nada, y sale con código 1 cuando un hallazgo es
un fallo. También funciona en un proyecto headless. Consulta
[Ejecución en una base de datos existente o compartida](/docs/deployment/existing-database/).

### `corabase verify`

```bash
corabase verify
corabase verify --json
corabase verify --live
corabase verify --live --database-url postgresql://…
```

Comprueba si las tablas son seguras para desplegar, en un comando rápido para CI y para
hooks de agentes de IA. Funciona sin conexión por defecto y nunca modifica nada.

| Paso | Qué causa el fallo |
| --- | --- |
| Definiciones de tablas (`schema`) | `backend/schema` no carga o no compila a través del cargador con el que arranca el backend: una relación con una tabla que el índice no exporta, `rls: "inherit"` sin `defaultRls`, una tabla sin clave primaria: un hallazgo por problema. Una tabla sin `rls` es uno de ellos. |
| Cobertura de RLS (`rls`) | Una tabla con una columna `user_id`, `owner_id`, `organization_id` o `tenant_id` cuyas reglas —las suyas propias o el `defaultRls` que hereda— permiten que un rol lea todas las filas sin tenerla en cuenta. Una advertencia. `rls-policy-recursion`: una regla que lee su propia tabla en una subconsulta, o dos tablas cuyas reglas se leen mutuamente, lo que Postgres se niega a expandir, de modo que cada sentencia que protege falla con `42P17 infinite recursion detected in policy`; el hallazgo nombra la tabla que lee y la solución, trasladando la lectura a una función `SECURITY DEFINER`. Un error, o una advertencia cuando el bucle no es seguro. |
| Actualización de migraciones (`migrations`) | Una tabla o columna que declaran las tablas pero que ningún archivo en `backend/drizzle/migrations` crea, o una que eliminaron pero que una migración aún crea. Se omite para un proyecto que aún no tiene migraciones. |
| Personalizaciones del CMS (`cms`) | Un `customizeTable(...)` en `frontend/src/cms` (o el `src/cms` de una app estática en `corabase.json`) que no coincide con las tablas, leído estáticamente (los módulos no se ejecutan). `cms-unknown-table`: el slug no nombra ninguna tabla, por lo que el panel lo ignora (se sugiere el slug más cercano). `cms-unknown-field`: una clave bajo `fields` no es ni una columna ni una relación (el nombre SQL de una columna se responde con su clave). `cms-hidden-required`: un campo fuera del formulario (`hiddenInForm`, `readOnly`, `disabled`) cuya columna es `NOT NULL` sin valor por defecto y sin nada que el servidor rellene, por lo que crear un registro desde el panel siempre falla; una advertencia cuando un hook o transformación `beforeSave` pueda rellenarlo, y silenciado por `filledByServer`. `cms-duplicate-customization`: un mismo slug personalizado dos veces. `cms-not-static` (una advertencia): una llamada cuyo slug, opciones o `fields` no son literales o una `const` del mismo archivo, por lo que nada en ella fue comprobado. `cms-ui-config-not-mounted` (una advertencia): `frontend/src/cms/ui-config.json` existe pero no se pasa a `<RebaseCMS>` como `uiConfig`. `cms-backend-guard-missing`: la configuración de Vite del frontend no usa `rebaseBackendGuard()`, por lo que `corabase build` lo rechazaría. Un proyecto headless no tiene `frontend/src/cms` y omite el paso. |
| Auditoría de RLS en vivo (`live`) | Con `--live`: el catálogo [`rls-check`](/docs/rls-check) contra la base de datos del proyecto, y si se han aplicado todas las migraciones. La base de datos se resuelve de la misma forma que los comandos `db`: `--database-url`, `DATABASE_URL`, `--docker`, de lo contrario la base de datos de desarrollo gestionada. Una base de datos que no esté configurada o no responda es un error, no una omisión: se solicitó la auditoría explícitamente. Una política de lectura `USING (true)` compilada a partir de una regla `access: "public"` es una advertencia mientras la API requiera un token (`AUTH_REQUIRE`, activado por defecto) —cada usuario autenticado lee todas las filas— y un error con `AUTH_REQUIRE=false`, donde las filas son anónimas. |

`--json` imprime un único objeto, `{ ok, schemaDir, steps, findings, summary }`:
cada paso es `{ id, title, status, detail? }` (`status` es `passed`, `failed`,
`warnings` o `skipped`), y cada hallazgo contiene `step`, `check` (un tipo estable
en kebab-case), `severity`, `message`, y cuando corresponda `fix`, `table`,
`file`, `line` y la ruta punteada `path` dentro de la tabla (`posts.rls[0]`), para que un agente pueda
reparar lo que rompió. `summary` cuenta `errors` y `warnings`. `--quiet` no imprime nada cuando todo pasa. Sale con código distinto
de cero ante un error; las advertencias no provocan fallo.

Un proyecto creado mediante andamiaje lo ejecuta para Claude Code tras cada edición bajo `backend/schema/`: consulta
[`corabase skills install`](#corabase-skills-install).

### Comandos para una aplicación en ejecución

`corabase api`, `corabase data`, `corabase users`, `corabase cron`, `corabase logs`, `corabase functions`, `corabase rls simulate`, `corabase auth login` y `corabase storage ls|cp|rm|url|stat` actúan sobre una aplicación en ejecución a través de su API: el `corabase dev` local, un servidor que indiques con `--url`, o un proyecto de Corabase Cloud con `--project`. Consulta [Una aplicación en ejecución](/docs/cli/project/).

### `corabase auth`

Comandos de gestión de autenticación:

```bash
corabase auth reset-password --email admin@example.com --password NewPassword123!
```

### `corabase api-keys`

Gestiona las claves de API de servicio del proyecto: la credencial que utiliza un agente, script u
otro servicio, a diferencia de la sesión de un usuario final:

```bash
corabase api-keys list
corabase api-keys get abc123-def456
corabase api-keys create --name "Blog CI" --scopes data:read:posts,data:write:posts --expires-in 90
corabase api-keys create --name "Ops" --full-access --roles admin --expires-at 2027-01-31
corabase api-keys revoke abc123-def456
```

`--scopes` define lo que puede hacer la clave, separado por comas o repetido; `--full-access`
le otorga todos los ámbitos que posee la clave de servicio excepto `keys:*`. `--roles` añade roles
de RLS además de `service`, `--expires-in` toma días y `--expires-at` una fecha ISO.
`corabase api-keys scopes` lista todos los ámbitos que conoce el backend. Una clave se muestra una sola vez.
Se aplican tanto los ámbitos de la clave como la seguridad a nivel de fila (RLS) de la identidad con la que actúa.
Consulta [Claves de API](/docs/backend/api-keys/).

### `corabase storage`

Mantenimiento
global de archivos almacenados a través del backend en ejecución con
`CORABASE_SERVICE_KEY` de `.env`:

```bash
corabase storage orphans                         # files no row names
corabase storage orphans --source media --delete # and delete them, after asking
corabase storage move --from "(default)" --to media --prefix avatars
corabase storage move --from "(default)" --to media --prefix avatars --delete-source
```

`orphans` lee cada fila de cada tabla tal como está almacenada (incluidas las filas
eliminadas de forma lógica [soft-deleted], superando cualquier hook `beforeQuery` y `afterRead`) y cada
entrada del [historial](/docs/backend/history/), ya que una reversión restaura lo que contiene.
Lista los archivos de una fuente (`--source`, la fuente predeterminada cuando se omite)
que ninguna cadena en ninguna de ellas mencione: una clave, una URL, una
referencia `rebase-storage:` en un texto. Los archivos con una antigüedad menor a `--older-than` horas (24 por defecto) se omiten,
porque el panel de administración sube un archivo antes de que se guarde la fila que lo nombra.
El escaneo se ejecuta en el backend en segundo plano, por lo que un proyecto demasiado grande para escanearse
dentro de una sola petición (detrás de un ingress que causaría timeout) aun así finaliza. La
CLI lo inicia y luego muestra su progreso (archivos listados, filas leídas, tablas
completadas y las que no se pudieron leer) hasta que termina. Con la
[cola de trabajos](/docs/backend/jobs/) activada, el escaneo es un trabajo `storage.orphans` que
ejecutan los workers de trabajos. Sin ella, el escaneo se ejecuta dentro del proceso del servidor al
que se solicitó, y la CLI lo indica: reiniciar ese proceso detiene el escaneo. Un escaneo
es un intento de trabajo, limitado por `jobs.timeoutMs` (15 minutos por defecto). Auméntalo,
o establécelo en 0, para una fuente que tome más tiempo. `--json` imprime el mismo
informe que antes, más su `scanId`.

`--delete` pregunta antes de eliminar (`--yes` omite la pregunta y es obligatorio
si no hay terminal). Solo elimina a partir del escaneo que se acaba de imprimir, y únicamente dentro
de los 15 minutos posteriores a la finalización de dicho escaneo. No se elimina nada mientras una
tabla no se pueda leer: una tabla con hooks de lectura en una base de datos cuyo driver
no pueda leer más allá de ellos cuenta como no leída. Antes de eliminar cualquier cosa, el servidor
lee nuevamente cada fila y entrada de historial contra los archivos listados. Luego pregunta
por cada archivo nuevamente justo antes de eliminarlo. Un archivo que ahora sea referenciado por una fila,
que se haya subido de nuevo desde el escaneo, o que haya desaparecido, se conserva, y la CLI
lo lista como conservado. Los archivos que solo son referenciados por tablas que Corabase no expone parecen
no utilizados: verifica antes de eliminar. Frente a un backend de la versión 0.25.1 o anterior, la
CLI escanea de la forma antigua, dentro de una sola petición.

`move` copia los archivos bajo `--prefix` a otra fuente bajo las mismas claves,
una página a la vez. Un archivo que el destino ya contenga con el mismo tamaño se omite,
por lo que un traslado detenido se reanuda ejecutándolo de nuevo; `--delete-source` elimina cada
archivo de la fuente una vez que el destino lo contenga, y se rechaza cuando las dos
fuentes almacenan en el mismo bucket o directorio. Una vez finalizado el traslado, la CLI
vuelve a listar la fuente con una nueva inspección e indica cada archivo que el traslado no
movió: con `--delete-source`, cualquier archivo que aún permanezca en el origen; sin él, cualquier archivo
del que el destino no contenga una copia del mismo tamaño. Sale con código 1 cuando existe alguno, y
ejecutar el mismo traslado de nuevo lo procesa. `--json` los imprime como `notMoved`. Leer el informe de
un escaneo requiere `database:read`. Iniciar un escaneo, eliminar y mover requieren
`database:write`, que posee la clave de servicio.

### `corabase skills install`

Instala las skills de referencia de Corabase para tus asistentes de programación con IA (cada `--agent` mencionado anteriormente):

```bash
corabase skills install
corabase skills install --agent claude,cursor
corabase skills install --agent all
corabase skills --hooks
```

Consulta [Agent Skills](/docs/ai/skills) para ver la lista completa y dónde se escriben los archivos.

`--hooks` instala la protección de Claude Code con la que `corabase init` suministra cada
proyecto: `.claude/hooks/post-edit-collection.sh`, registrado como un hook
`PostToolUse` en `.claude/settings.json`, que ejecuta `corabase verify --quiet` tras cada edición
bajo `backend/schema/` o `frontend/src/cms/` y devuelve cualquier problema al agente. Las
configuraciones y hooks existentes se conservan. `corabase skills --hooks` instala únicamente el hook.

### `corabase telemetry`

Uso compartido de telemetría anónima, desactivado hasta que des tu consentimiento. Un `corabase init` interactivo
pregunta al final, y el prompt es 'no' por defecto, por lo que no se comparte nada a menos que
respondas afirmativamente. La respuesta se guarda por máquina (`~/.rebase/telemetry.json`): tras un sí,
`init` nunca vuelve a preguntar, y tras un no, el siguiente `init` vuelve a preguntar. Cada
copia del proyecto obtiene un id aleatorio de proyecto, conservado en su archivo ignorado por git
`.rebase/telemetry-project.json`.

```bash
corabase telemetry status
corabase telemetry show
corabase telemetry enable
corabase telemetry disable
```

`status` imprime la configuración actual, `show` imprime exactamente lo que se enviaría
—esté o no activado el uso compartido, para que puedas leer la carga útil antes de decidir— y
los otros dos lo modifican. Si nunca ejecutaste `init`, nunca se recopiló nada.

## Próximos pasos

- **[Generación de esquemas](/docs/cli/schema/#production-workflow)** — El flujo de trabajo de migraciones, desde la edición de una tabla hasta producción
- **[Esquema como código](/docs/architecture/schema-as-code)** — Cómo funciona la generación de esquemas
- **[Inicio rápido](/docs/getting-started/quickstart)** — Comienza ahora
