---
sourceHash: 9a30a136daa02a81
title: Estructura del proyecto
sidebar_label: Estructura del proyecto
description: "La estructura de un proyecto de Corabase: las tablas en backend/schema, los módulos de backend que lee el runtime y las personalizaciones del panel de administración en frontend/src/cms, con y sin el panel."
---

:::note[Seis términos que usa esta página]
Cada uno de ellos significa algo específico aquí, y la mayoría significa algo
diferente en otros ámbitos de la industria.

- **Table** — una tabla de Postgres, declarada en TypeScript con `defineTable` en
  `backend/schema/`. El SQL, las políticas de seguridad a nivel de fila (RLS), la API, los
  tipos del SDK y los valores predeterminados del panel de administración provienen de ella.
- **Collection** — lo que muestra el panel de administración: una tabla renderizada como una lista y un
  formulario, personalizada en `frontend/src/cms/`, o una colección de Firestore que el panel
  lee directamente.
- **Studio** — la parte para desarrolladores del panel de administración: consola SQL, políticas
  RLS, diagrama de esquema, ramas (branches), registros (logs). La misma aplicación que usa tu equipo de contenido,
  detrás de un selector.
- **Managed runtime** — la imagen publicada de `rebasepro/server` inicia tu
  proyecto. No escribes ningún archivo de servidor y obtienes actualizaciones del runtime sin necesidad de
  reconstruir. La alternativa es `corabase eject`, más abajo.
- **Bundle** — lo que produce `corabase build`: tus tablas, funciones y crons,
  compilados, con un manifiesto que indica dónde está cada uno. Es lo que inicia el
  runtime administrado.
- **Resource** — algo que el proyecto necesita desde dondequiera que se ejecute: una base de datos,
  un bucket, un topic. Declarado en `backend/resources.ts`, vinculado mediante variables de
  entorno.
:::

`corabase init` genera una de dos estructuras básicas. Ambas tienen el mismo `backend/`; la
diferencia radica en si el proyecto incluye el panel de administración.

**Con el panel de administración** (por defecto):

```
my-app/
├── .env                    # Generated for you: JWT_SECRET, a database password, a free port
├── corabase.json             # Which apps this repository contains, and how each is built
├── package.json            # Root workspace config
├── tsconfig.json           # Typechecks scripts/; each workspace typechecks on its own
├── docker-compose.yml      # Self-hosting: Postgres + the published runtime image
├── scripts/
│   └── example.ts          # Lists the tables and reads a few rows: `pnpm example`
│
├── backend/
│   ├── schema/             # Your tables
│   │   ├── index.ts        # Exports every table, and the optional defaultRls
│   │   ├── posts.ts        # defineTable("posts", …)
│   │   └── users.ts        # defineAuthTable("users", …)
│   ├── resources.ts        # What this project needs from wherever it runs
│   ├── storage.ts          # Who may read, write and list files (storageAuthorize)
│   ├── functions/          # Custom API routes, auto-mounted at /api/functions/<name>
│   │   └── hello.ts
│   └── src/
│       └── schema.generated.ts   # Drizzle schema, regenerated from your tables
│
└── frontend/               # The admin panel (React + Vite)
    ├── src/
    │   ├── App.tsx
    │   ├── main.tsx
    │   └── cms/            # How tables look in the panel: customizeTable(...)
    │       └── posts.tsx
    └── vite.config.ts
```

**Solo backend** (`corabase init --headless`): el mismo `backend/`, sin
`frontend/`, y tampoco `backend/schema/`. El servidor lee las propias tablas de la base de datos
al iniciar y sirve cada una que tenga habilitada la seguridad a nivel de fila (RLS). Consulta
[Solo backend](/docs/getting-started/headless/).

```
my-api/
├── .env
├── corabase.json
├── package.json
└── backend/
    ├── storage.ts
    └── functions/
```

Aparecen dos archivos más cuando los necesitas, y el runtime lee ambos:
`backend/hooks.ts`, cuya exportación `hooks` se ejecuta para cada tabla
([Hooks globales](/docs/backend/hooks/)), y `backend/crons/`, para tareas
programadas. `corabase generate-sdk --register` añade `backend/generated/`.

`tsc --noEmit` en la raíz comprueba `scripts/`; en `backend/` o `frontend/`
comprueba ese espacio de trabajo (workspace). No existe un paquete `config/` separado: el frontend
importa una tabla de `backend/schema` únicamente como tipo (`import type`). Una
importación de valor de cualquier cosa bajo `backend/` enviaría código del servidor (hooks y
los secretos que leen) al navegador, por lo que `rebaseBackendGuard()` de
`@corabase/app/vitePlugin`, en el `frontend/vite.config.ts` generado, hace fallar
`vite build` y `vite dev` cuando algo se resuelve dentro de `backend/`, indicando el
importador, la importación y el archivo. `corabase build` rechaza un frontend sin
él. Para agregarlo a un proyecto existente, impórtalo y añade `rebaseBackendGuard()`
a `plugins` en `frontend/vite.config.ts`.

:::note[No hay un backend/src/index.ts]
Y tampoco un `Dockerfile`. Un proyecto generado declara `runtime: "managed"` en
`corabase.json`, lo que significa que la **imagen publicada de `rebasepro/server` inicia tu
proyecto como un bundle**, el mismo artefacto tanto si lo autoalojas (self-host) como si lo despliegas
en Corabase Cloud. Configuras el servidor a través de `corabase.json`, los archivos en
`backend/` y variables de entorno, en lugar de escribir un punto de entrada.

Si deseas tener control total del proceso (tu propio middleware, tus propias rutas, tu propia
configuración de autenticación), `corabase eject` escribe el punto de entrada, un Dockerfile y un archivo
compose que los construye. Consulta [Integración con servidor personalizado](/docs/backend/custom-server).
:::

## Tablas (`backend/schema/`)

Las tablas son la **única fuente de verdad** para tu modelo de datos:

```typescript title="backend/schema/products.ts"
import { defineTable, col } from "@corabase/server/schema";

export const products = defineTable("products", {
    columns: {
        id:    col.uuid().primaryKey().defaultRandom(),
        name:  col.text().notNull(),
        price: col.numeric(),
    },
    rls: "admin-only",
});
```

El nombre se convierte en el endpoint REST (`/api/data/products`), el nombre de la tabla en
Postgres y la ruta del panel; `table` y `slug` los anulan. `rls` es
obligatorio. Una tabla se toma en cuenta una vez que `backend/schema/index.ts` la exporta; si el
índice omite un `defineTable`, se rechazará el arranque. [Tablas](/docs/schema/)
cubre todas las opciones.

## Frontend (`frontend/`)

El frontend es una aplicación estándar de **Vite + React + TypeScript**. El archivo clave es `App.tsx`, que conecta todos los controladores de Corabase:

```tsx title="frontend/src/App.tsx"
import "@fontsource/jetbrains-mono";
import "@fontsource-variable/inter";
import "@fontsource-variable/instrument-sans";

import { Rebase, RebaseAuth, useRebaseAuthController } from "@corabase/app";
import { RebaseCMS, RebaseShell } from "@corabase/cms";
import { ErrorBoundary } from "@corabase/ui";
import { RebaseStudio } from "@corabase/studio";
import { createRebaseClient } from "@corabase/client";
import { postsCms } from "./cms/posts";
import { authorsCms } from "./cms/authors";
import { tagsCms } from "./cms/tags";
import { usersCms } from "./cms/users";
// The admin panel's shared layout for each table (labels, columns, views).
import uiConfig from "./cms/ui-config.json";

// `corabase dev` injects VITE_API_URL with the port it actually bound, and that
// port is derived from this project's path rather than fixed — so a
// `http://localhost:3001` fallback here names a port nothing is listening on.
// A deployed build serves the admin from the same origin as the API, where an
// empty value is exactly what you want.
const API_URL = import.meta.env.VITE_API_URL;
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;

// One client for the page, created when this module loads. Inside a component,
// even in a `useMemo`, `<React.StrictMode>` builds a second one in development,
// and both restore the session and open their own connections.
const rebaseClient = createRebaseClient({
    baseUrl: API_URL,
    // Store the refresh token in an httpOnly cookie (XSS-safe) rather than
    // localStorage. The backend issues it via `auth.cookieAuth`.
    auth: { authFlowMode: "cookie" }
});

export function App() {
    const authController = useRebaseAuthController({
        client: rebaseClient,
        googleClientId: GOOGLE_CLIENT_ID
    });

    return (
        <ErrorBoundary fullPage>
            <Rebase
                client={rebaseClient}
                authController={authController}
            >
                {/* The sign-in screen. On its own this changes nothing —
                    it is where you pass `loginView` to replace it. */}
                <RebaseAuth />
                {/* Every table the backend serves gets an admin view with no
                    code. A file in ./cms changes how one of them looks:
                    labels, icons, enum colours, custom fields and actions. */}
                <RebaseCMS tableCustomizations={[postsCms, authorsCms, tagsCms, usersCms]} uiConfig={uiConfig} />
                <RebaseStudio/>
                <RebaseShell title="Corabase"/>
            </Rebase>
        </ErrorBoundary>
    );
}
```

`main.tsx` lo monta bajo un `basename` de `react-router` obtenido de
`import.meta.env.BASE_URL`, el cual `corabase build` establece a partir del `path` que esta aplicación
declara en `corabase.json`, de modo que los assets, el enrutador y el servidor coincidan en
un único valor sin tener que escribirlo tres veces.

### Conceptos clave

- **`createRebaseClient`** — Crea el cliente SDK que gestiona las solicitudes HTTP, las conexiones WebSocket y la administración de tokens de autenticación. Llámalo una sola vez, a nivel de módulo: dentro de un componente, incluso en un `useMemo`, `<React.StrictMode>` crea un segundo cliente en desarrollo.
- **`<RebaseCMS tableCustomizations>`** — el panel renderiza cada tabla que el backend sirve en `GET /api/schema/tables`; los objetos `customizeTable` de `frontend/src/cms/` cambian la apariencia de algunas de ellas, y `uiConfig` traslada el diseño compartido desde `frontend/src/cms/ui-config.json`. Consulta [Personalizar una tabla](/docs/frontend/customize-table/#customizations-ui-configjson-and-preferences)
- **`useRebaseAuthController`** — Mantiene al usuario que ha iniciado sesión y el ciclo de vida del token, y es lo que `<Rebase>` distribuye a todos los componentes que están por debajo.

## Backend (`backend/`)

No hay ningún archivo de servidor que leer, y ese es el diseño: un proyecto generado
declara `runtime: "managed"`, por lo que la imagen publicada de `rebasepro/server` inicia
tu proyecto. Lo que contiene `backend/` es el código que el runtime utiliza:

| Ruta | Qué es |
|---|---|
| `backend/schema/` | Las tablas y el `defaultRls` que exporta su índice |
| `backend/resources.ts`, `backend/storage.ts`, `backend/hooks.ts` | Recursos declarados, `storageAuthorize` y hooks globales de tablas |
| `backend/functions/` | Rutas personalizadas, montadas automáticamente en `/api/functions/<filename>` |
| `backend/crons/` | Tareas programadas, detectadas de la misma manera (créalo cuando necesites una) |
| `backend/src/schema.generated.ts` | El esquema Drizzle de tus tablas: escrito por `corabase init` y regenerado en cada `corabase dev` y `corabase build` |

El runtime configura:

- **API REST** en `/api/data/*` — CRUD generado para cada tabla
- **Autenticación** en `/api/auth/*` — registro, inicio de sesión, refresco de token, OAuth
- **Almacenamiento** en `/api/storage/*` — subida y descarga de archivos
- **WebSocket** — sincronización en tiempo real mediante LISTEN/NOTIFY de Postgres
- **Tus funciones y crons**, desde los directorios anteriores

La configuración proviene de `corabase.json`, los archivos en `backend/` y las variables de
entorno. Consulta [Entorno y configuración](/docs/getting-started/configuration).

`corabase build` convierte todo esto en un **bundle** (las tablas compiladas,
funciones y crons, más un manifiesto), el cual es iniciado por el runtime administrado. Nada
del bundle se escribe a mano; si deseas ver uno,
[Runtime y bundles](/docs/architecture/runtime-and-bundles/) detalla lo que contiene.

El panel que sirve el frontend tiene dos partes. **Studio** es la parte para desarrolladores
(la consola SQL, el explorador de políticas RLS, el diagrama de esquema) y se encuentra
detrás del selector en el menú lateral, no en un despliegue separado. Consulta [Studio](/docs/studio/).

Si en cambio deseas tomar el control del proceso (tu propio middleware, rutas y configuración
de autenticación), ejecuta `corabase eject`. **Todo lo que se encuentra debajo de este párrafo es solo para proyectos que han ejecutado eject**:
un proyecto generado inicialmente no tiene ninguno de esos archivos y nada en él llama a
`initializeRebaseBackend`. El comando escribe un punto de entrada que llama directamente a
`initializeRebaseBackend`, además de un Dockerfile y un archivo compose que lo
construye; a partir de ese momento, tú mantienes el servidor y las actualizaciones del runtime de la plataforma ya no
llegarán al proyecto. Dicha interfaz está documentada en
[Integración con servidor personalizado](/docs/backend/custom-server).

## Cómo se conectan

1. **Tú declaras** las tablas en `backend/schema/`
2. **El backend** las compila, crea las tablas y políticas, y monta las rutas REST, en tiempo real y MCP
3. **El panel de administración** las lee desde `GET /api/schema/tables` y renderiza una vista para cada una, modificada por los archivos en `frontend/src/cms/`
4. **La CLI** las lee para generar el esquema de Drizzle (`corabase schema generate`), los tipos del SDK (`corabase generate-sdk`) y, a partir de ese esquema, los archivos de migración (`corabase db generate`)

Mientras `corabase dev` está en ejecución, guardar un archivo bajo `backend/schema/`
regenera `backend/src/schema.generated.ts` y los tipos del SDK en
`generated/sdk/`, reinicia el backend y, al arrancar, crea las tablas y columnas
que falten. Fuera de `corabase dev`, los mismos pasos son `corabase schema generate`
y `corabase generate-sdk`.

Un proyecto anterior a la versión 0.31 tiene en su lugar un directorio `config/collections/`. Todos
los comandos lo rechazarán e indicarán ejecutar `corabase migrate collections-to-tables`, el cual lo
migra; consulta [la guía de actualización](/docs/upgrading/0-30-to-0-31/).

## Próximos pasos

- **[Inicio rápido](/docs/getting-started/quickstart)** — Comienza con un nuevo proyecto de Corabase
- **[Tablas](/docs/schema/)** — Declara tu modelo de datos
- **[Configuración](/docs/getting-started/configuration)** — Todas las variables de entorno y opciones
