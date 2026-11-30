# BaaS typecheck fixture

Proves that a **BaaS-only** Corabase project typechecks with React absent.

This is the test whose absence let the type surface rot. The runtime guard
(`pnpm check:headless`) proved the backend never *executes* React, and it passed
the whole time — every React import in `@rebasepro/types` is erased at build. But
13 shipped `.d.ts` files began with `import React from "react"` while
`@types/react` was declared only as a devDependency, so a real BaaS install had
nothing to resolve them against.

## How react's absence is simulated

`stubs/react-absent.d.ts` is a module whose default export has exactly one
member, `__rebase_react_is_not_installed__`. `tsconfig.json` maps `react`,
`react-dom` and `react/jsx-runtime` onto it.

Any core type that *uses* a React type — `React.ReactNode`,
`React.ComponentType`, `import { ReactNode } from "react"` — becomes a type
error, naming the offending file. Because the program resolves `@rebasepro/*` to
**source**, the check needs no prior build and cannot be fooled by stale `dist`.

`jsx` is deliberately left unset: a `.tsx` file containing real JSX anywhere in
the BaaS graph fails too.

This pairs with the type-level headless guard, which scans for the *presence* of
a `react` specifier: `pnpm check:types-headless` in core sources and manifests,
`pnpm check:types-headless:dts` in the built `.d.ts`. Two different questions:
the guard asks "does any core file name React?", this fixture asks "does the BaaS
type surface still work when React does not exist?". Both are needed — the guard
cannot see through a type alias, and the fixture cannot see an unused import.

## What it covers

- `src/server.ts` — a BaaS backend: `initializeRebaseBackend` + Postgres adapter.
- `src/table.ts` — a `backend/schema` table (`defineTable`) with columns,
  validation, a relation, every RLS rule flavour and hooks, typed against
  `@rebasepro/types`. This is the proof that the *schema* half of a project is
  fully typed with no React.
- `src/sdk.ts` — `@rebasepro/client` usage, including typed accessors.
- `src/typed-sdk/` — a typed client against a generated `Database`.
  `database.types.ts` is the codegen's output for the `defineTable`s in
  `schema.ts` (kept in step
  by `packages/codegen/test/baas-typecheck-fixture.test.ts`), and `probes.ts`
  asserts what that client refuses — each `@ts-expect-error` a call the server
  refuses — and what it must accept.
- `registered/` — a project that registers its generated `Database` on
  `Register` (and its schema module too: the generated one wins), so
  `context.data`, `rebase.dataAsAdmin`, functions and crons are typed.
- `registered-tables/` — a project that registers only its schema module
  (`Register.tables`, no codegen run): the same surfaces and a client typed by
  `DatabaseOf<typeof schema>`.
- `src/admin_absent.ts` — the negative half: `admin` on a table, an `.admin()`
  column modifier, `customizeTable` and the `Admin*Options` types must not
  compile from core. `@ts-expect-error` is the assertion, so the file fails if
  any of them ever starts to.

## Run

```bash
pnpm check:baas-types
```
