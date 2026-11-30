# Product

<!-- impeccable:product-schema 1 -->

Shared product truth for the Corabase monorepo. App-specific records extend this file
and do not repeat it:

- [`website/PRODUCT.md`](../website/PRODUCT.md) — the marketing site and docs at corabase.dev
- [`packages/cms/PRODUCT.md`](../packages/cms/PRODUCT.md) — the CMS / admin panel
- [`packages/ui/PRODUCT.md`](../packages/ui/PRODUCT.md) — the public design system

## Platform

web

## Users

Three audiences, in the order the product serves them:

1. **The developer who owns the database.** Adopts Corabase to turn a Postgres
   database they already control into a product backend. Works in a terminal and
   an editor, in TypeScript, with `pnpm`. Evaluates on whether they can keep
   owning the data and the code.
2. **The operator team the developer hands the panel to.** Editors, ops, and
   support staff who live in the admin panel to read and change production data.
   They did not choose Corabase and will not read its docs.
3. **The agent.** MCP clients and coding agents operating the backend through
   scoped API keys, under the same authorization the humans get. Treated as a
   first-class caller, not an integration.

## Product Purpose

Corabase turns a Postgres database into a product backend — REST, a typed SDK,
realtime, auth, storage, functions, cron, and backups — with access control
enforced by Postgres itself. When a human needs to touch the data, the same
collection definition renders a full admin panel.

What leads is the consequence of that sentence, not the sentence itself: **the
back office stops being a project**. "One definition, every surface" is the
mechanism that proves it, not the headline (`website/SITE-STORY.md` §1).

Success is a developer pointing Corabase at a database they own and getting a
production-ready backend, without a second data model and without a vendor
holding their credentials.

## Positioning

Five claims, ranked, as in `website/SITE-STORY.md` §2, which holds the reasoning
behind each. Anything below them is a feature, not a claim.

1. **Security lives in the database.** Row-level security, fail-closed by
   default, generated from the collection definition — not middleware someone can
   forget to call. Tables without RLS are not served.
2. **One definition, every surface.** A collection compiles to a Drizzle schema,
   REST routes, an OpenAPI spec, typed SDK accessors, and RLS policies — and the
   admin panel that comes with them. There is no second data model.
3. **The panel is a client, not a back door.** It is the same definition
   rendered for people: a React app reading the data through the same public
   API, in the same `rebase_user` role, under the same row-level security.
   Whatever it can see, the customer's policies said so, and they can read them.
   Delete it and no API response moves. A competitor's studio is privileged;
   this panel has no more reach than the user holding it.

   The claim covers the data plane only. An admin in the panel still reaches
   `/api/admin/*` (backups, RLS audit, schema editor, cron, logs), and the
   injected `default_admin_read` policy lets admins read more rows than other
   users. What holds is that this is a policy in the customer's own database,
   not a service role quietly bypassing it. "Separate product" survives as
   internal vocabulary for the architecture and never appears in
   customer-facing copy.
4. **Agent-native.** MCP server, scoped API keys, installable agent skills. An
   agent operates the backend through the same authorization the humans get.
5. **It is yours.** MIT, end to end — the schema editor, the generated APIs, the
   typed SDK, all of it. Self-hosted on the customer's own infrastructure,
   holding their own credentials. It ranks last because it is worth nothing to
   a reader who has not yet decided the product is good, and more than any other
   claim to one who has: it belongs at the close, not the open.

Three adoption modes are the shape of the offer (see
[MODULAR-ARCHITECTURE.md](MODULAR-ARCHITECTURE.md)): **BaaS** (the API and typed
SDK alone — the panel's packages are never installed), **CMS** (BaaS +
schema-driven admin panel), and **Full** (CMS + Studio). Those are architecture
names. In customer-facing copy they are three products, told in this order:
**Corabase Backend**, **Corabase CMS** and **Corabase Studio**. The story has two
layers, the backend and the admin panel on top of it; CMS and Studio are the
panel's two sides, the team's and the developers'. The category noun is
**backend** ("the open-source backend for Postgres"). "BaaS",
"backend-as-a-service", "platform" and "framework" name competitors'
categories, never Corabase's. The full naming sheet is in `website/SITE-STORY.md`
§2.

*Phrasing note, 2026-08-29:* this used to read "API only, no React in the
dependency tree". That is accurate and it does not survive being quoted at a
reader — outside this file nobody has been told React was ever on the table, so
it answers a question nobody asked and reads as defensive. The dependency fact
is the useful part; keep it stated as a fact about what gets installed.

## Operating Context

- Adoption starts at a terminal: `pnpm dlx @corabase/cli init`, then
  `pnpm install` and `pnpm run dev` — no Docker and no schema step. With no
  `DATABASE_URL` set, `corabase dev` runs a managed PostgreSQL (PGlite) inside the
  project and creates the tables at boot. Ports are derived from the project's
  path, so the panel and API URLs are the ones `corabase dev` prints.
- Self-hosting is the default deployment story: the developer runs it on their
  own infrastructure and holds their own credentials. Corabase Cloud runs the same
  bundle on the same published runtime image, as a private beta.
- `npx @corabase/rls-check $DATABASE_URL` audits a database Corabase has never
  seen, with nothing installed — the one claim that can be verified by a stranger
  in seconds.
- Evaluation happens against named competitors: Supabase, Firebase, Payload,
  Directus, Strapi, Hasura, Retool, Django.
- Community and support run through Discord and GitHub.

## Capabilities and Constraints

**Confirmed capabilities**

- PostgreSQL-first, via Drizzle ORM, with schema introspection and automatic
  migrations. MongoDB and Firebase drivers also exist.
- Auth, S3-compatible storage, realtime (LISTEN/NOTIFY-based CDC), backups and
  restore, serverless functions, cron.
- Studio: SQL editor, schema visualizer, RLS editor, logs, API explorer.
- MCP server; scoped API keys; installable agent skills.
- Admin panel views: virtualized spreadsheet table, card grid, list, kanban
  board, and arbitrary custom React views. Import/export in CSV, JSON, and Excel.

**Durable constraints**

- Open source, MIT, at `github.com/rebasepro/rebase`. Packages publish to npm
  under `@corabase/*`, all at one version, and the line is still `0.x`: a
  public beta, not a 1.0.
- **Self-hosting ships without conditions; Corabase Cloud is a private beta.**
  Cloud is live, runs real tenants, and opens in batches. It is priced per
  resource — what a project reserves, not per seat — and there are no plan
  tiers and no "Pro" plan. Access is requested, not bought from a page. Every
  surface that mentions it quotes the one `cloud.status` string
  (`website/src/i18n/en.ts`), so the status cannot drift page to page. Never
  present it as generally available or self-serve, and never quote a price the
  pricing page does not.
- **`/europe` argues control, not location.** Its point is who the second party
  is: self-host and there is none, or let Corabase Cloud operate it with the
  processor and sub-processor named. It does not claim competitors cannot host
  in the EU — they can. See `website/PRODUCT.md`.
- `pnpm` exclusively. Node `>=22.22.0` for the server line.
- React `>=19.2.7`, `react-router` 8, Tailwind CSS v4, Radix UI, lucide-react.
- Authorization is Postgres RLS. A `securityRules` edit is only real once a
  migration applies it.

**Terminology** — *collection* (the single TypeScript definition), *snapshot* (a
record in the admin panel), *driver* (the data backend), *Studio* (the database
workspace), *admin panel* (CMS and Studio together), *BaaS / CMS / Full* (the
three adoption modes; internal names, see Positioning).

## Brand Commitments

- Name **Corabase**; domain `corabase.dev`; npm scope `@corabase`; logo at
  `https://corabase.dev/img/logo_small.png`.
- **Backend-first positioning is binding.** The backend leads. The admin panel
  comes second, and it comes with it: it is never framed as optional, an add-on,
  or something you opt into. Leading with the panel undersells the product and
  mispositions it against Supabase-class competitors.
- A binding design language already exists and is not renegotiated per surface.
  Its authority lives in `packages/ui/src/theme.css` (tokens) and
  `website/SITE-STORY.md` §6 (site-level rules). New work reads them; it does not
  restate or replace them without an explicit decision.
- **No emoji in product or marketing UI.** Icons are lucide paths, inherited
  colour, sized to the text.
- Claims must be defensible against a reader who knows the competing products.
  A comparison that cannot be defended costs more than it is worth.

## Evidence on Hand

- Live demo: `demo.corabase.dev`. Docs: `corabase.dev/docs`. Community: Discord.
- Real product screenshots under `https://corabase.dev/img/` (e.g.
  `demo_products.png`) and `website/public/`.
- `packages/rls-check` produces real terminal output that marketing renders
  verbatim (`RlsCheckReport.astro` ← `packages/rls-check/src/report.ts`).
- Runnable example apps: `app/`, `examples/firebase`, `examples/sdk-demo`.
- **Client logos and case studies are real and already shipped** — see
  `website/src/components/ClientLogos.astro` (logo wall, with the assets in
  `website/public/img/logos/`) and `website/src/components/CaseStudiesCarousel.astro`
  (seven named projects with live URLs). Note the logo wall is deliberately
  labelled as teams shipping on *"Corabase and FireCMS"*, not on Corabase alone;
  future copy must keep that distinction rather than implying they are all
  Corabase users.
- **Absences future work must not fabricate:** no written testimonials or
  pull-quotes, no published benchmarks, no user or download counts, no price
  list for Corabase Cloud (it is priced per resource, by request).

## Product Principles

1. **The backend stands alone.** Every surface must hold up for someone who will
   never install the admin panel.
2. **One definition, no second model.** If a surface needs data shape, it derives
   it from the collection rather than restating it.
3. **Prove it, don't assert it.** A claim earns its place with something the
   reader can run or watch — real output, a live demo, a verifiable command.
4. **Modularity is the promise.** Nothing is bundled that the user did not ask
   for; anything added must be removable without moving the API response.
5. **The operator is not the buyer.** The person who chose Corabase and the person
   who lives in the panel are different people with different needs, and the
   panel answers to the second one.

## Accessibility & Inclusion

- WCAG AA contrast is treated as a floor, not an aspiration: brand colours have
  already been changed to meet it (the secondary was moved off `#FF5B79` at
  2.99:1 to `#E11D48` at 4.70:1 for exactly this reason).
- `prefers-reduced-motion` is honoured in existing UI and must stay honoured.
- Radix UI primitives carry the keyboard and ARIA semantics; components wrap them
  rather than reimplementing the behaviour.
- **Undecided:** no specific conformance target (e.g. WCAG 2.2 AA) has been
  formally committed to.
