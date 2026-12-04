import { ui, defaultLang } from "../i18n/ui";
import { CLOUD_FLAGS, CLOUD_PRICES, CLOUD_SIGNUP_URL, HOURS_IN_MONTH, REGION_FACTS, cpuCeilingMillicores, cpuLabel, defaultProjectLines, dialRates, eur, fill, fromPrice, includedItems, memoryLabel, offerKey, projectLines, regionPrices, vcpuCount } from "../data/cloud-offer";
import { millicores } from "../data/cloud-unit-rates.mjs";

type LangKey = keyof typeof ui;

export function generateMarkdownForPage(page: string, lang: string): string {
  const currentLang = (lang in ui ? lang : defaultLang) as LangKey;
  const t = ui[currentLang];

  const tr = (key: string): string => {
    const val = (t as Record<string, string>)[key] || (ui[defaultLang] as Record<string, string>)[key] || "";
    return val;
  };

  const cleanHtml = (text: string): string => {
    return text
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<b[^>]*>(.*?)<\/b>/gi, "**$1**")
      .replace(/<strong[^>]*>(.*?)<\/strong>/gi, "**$1**")
      .replace(/<em[^>]*>(.*?)<\/em>/gi, "*$1*")
      .replace(/<i[^>]*>(.*?)<\/i>/gi, "*$1*")
      .replace(/<code[^>]*>(.*?)<\/code>/gi, "`$1`")
      .replace(/<a[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi, "[$2]($1)")
      .replace(/<[^>]*>/g, "");
  };

  /**
   * `cleanHtml` turns `<br/>` into a newline, which is right in a paragraph and
   * wrong inside a bullet — a title carrying one split the list item across two
   * lines and broke the list. This also drops a trailing full stop, because
   * these titles are followed by a colon and "already running.:" is not a
   * sentence anyone wrote.
   */
  const inline = (text: string): string =>
    cleanHtml(text).replace(/\s+/g, " ").replace(/\s*[.:]\s*$/, "").trim();


  if (page === "index" || page === "") {
    /*
     * This is what an agent reads about Corabase — `/index.md` is what `llms.txt`
     * is assembled from — so it must say what the page says.
     *
     * It once built "Key Benefits" from `howitworks.*`, copy that renders on NO
     * page (grep it), and whose bold term in each bullet named the PROBLEM
     * rather than the benefit — so the file told a model that Corabase's key
     * benefits were boilerplate admin UIs and brittle auth.
     *
     * It now follows the home page's spine, beat for beat, from keys the page
     * actually renders: the claim, then mechanism (01), security (02) with the
     * audit that lets you check it, what you get (03), agents (04), the
     * unnumbered release section (whatsnew.*), customers (05), and the close.
     * The panel is half of "what you get" rather than a beat of its own, and the ownership line lives in the close — both exactly
     * as they now render. See PRODUCT.md: "when a home-page beat changes,
     * change the generator in the same commit".
     */
    return `# ${cleanHtml(tr("index.meta.title"))}

${cleanHtml(tr("index.meta.description"))}

## What Corabase is

${cleanHtml(tr("hero.title.part1"))} ${cleanHtml(tr("hero.title.part2"))}

${cleanHtml(tr("hero.subtitle"))}

## The claims, in the order the page makes them

1. **One definition, every surface** — ${inline(tr("power.title"))}: ${cleanHtml(tr("power.subtitle"))}
2. **Security lives in the database** — ${inline(tr("security.title"))}: ${cleanHtml(tr("security.desc"))}
3. **And you can check it** — ${inline(tr("rlscheck.title"))}: ${cleanHtml(tr("rlscheck.subtitle"))} Run \`npx @corabase/rls-check\` against any Postgres — read-only, no account, nothing installed.
4. **What you get** — ${inline(tr("engine.title"))}: ${cleanHtml(tr("engine.subtitle"))}
   - ${inline(tr("panel.title"))}: ${cleanHtml(tr("modes.subtitle"))}
5. **Agent-native** — ${inline(tr("agentera.badge"))}: ${cleanHtml(tr("agentera.p1"))}
6. **${inline(tr("whatsnew.badge"))}** — ${inline(tr("whatsnew.title"))}: ${cleanHtml(tr("whatsnew.p1"))}
   - ${inline(tr("whatsnew.claude.title"))}: ${cleanHtml(tr("whatsnew.claude.desc"))}
   - ${inline(tr("whatsnew.parts.title"))}: ${cleanHtml(tr("whatsnew.parts.desc"))}
   - ${inline(tr("whatsnew.rows.title"))}: ${cleanHtml(tr("whatsnew.rows.desc"))}
7. **Shipped, not promised** — ${inline(tr("showcase.title.part1") + " " + tr("showcase.title.part2"))}: ${cleanHtml(tr("showcase.subtitle"))}
8. **It is yours** — ${inline(tr(offerKey("cta.title")))}: ${cleanHtml(tr("opensource.desc"))}

## Three adoption modes

Corabase is a backend, with an admin panel on top of it:

- **Corabase Backend** — REST, a typed SDK, realtime, auth, storage, functions, cron and backups over your own Postgres, with or without the admin panel.
- **Corabase CMS** — the team's side of the admin panel: tables, forms, media and roles, generated from the same table definitions and customized in your frontend.
- **Corabase Studio** — the developers' side of the admin panel: SQL editor, schema visualizer, RLS editor, logs and an API explorer. Studio is the developer workspace. It registers inside the same panel as CMS.

Authorization is Postgres row-level security in every mode, and no panel changes the API.

## Real products built on it

Built by the Corabase team, each on a Postgres database its owner controls.

- **${cleanHtml(tr("showcase.case2.title"))}** (${cleanHtml(tr("showcase.case2.badge"))}) — ${cleanHtml(tr("showcase.case2.desc"))}
- **${cleanHtml(tr("showcase.case.title"))}** (${cleanHtml(tr("showcase.case.badge"))}) — ${cleanHtml(tr("showcase.case.desc"))}
- **${cleanHtml(tr("showcase.case0.title"))}** (${cleanHtml(tr("showcase.case0.badge"))}) — ${cleanHtml(tr("showcase.case0.desc"))}

## Corabase Cloud

${inline(tr("cloud.home.title"))} — ${cleanHtml(tr("cloud.home.subtitle"))}

- **${inline(tr("cloud.home.hetzner.title"))}** — ${cleanHtml(tr("cloud.home.hetzner.desc"))}
- **${inline(tr("cloud.home.storage.title"))}** — ${cleanHtml(tr("cloud.home.storage.desc"))}
- **${inline(tr("cloud.home.postgres.title"))}** — ${cleanHtml(tr("cloud.home.postgres.desc"))}
- **${inline(tr("cloud.home.dials.title"))}** — ${cleanHtml(tr("cloud.home.dials.desc"))}
- **${inline(tr("cloud.home.deploys.title"))}** — ${cleanHtml(tr("cloud.home.deploys.desc"))}
- **${inline(tr("cloud.home.exit.title"))}** — ${cleanHtml(tr("cloud.home.exit.desc"))}

${cleanHtml(tr(offerKey("cloud.status")))}

## Where to run it

- **${inline(tr("cta.lane.local.title"))}** — ${cleanHtml(tr("cta.lane.local.desc"))}
- **${inline(tr("cta.lane.selfhost.title"))}** — ${cleanHtml(tr("cta.lane.selfhost.desc"))}
- **${inline(tr("cta.lane.cloud.title"))}** — ${cleanHtml(tr(offerKey("cta.lane.cloud.desc")))} ${fill(tr("cta.lane.cloud.price"), { price: eur(fromPrice().amount) })}

\`pnpm dlx @corabase/cli init\`
`;
  }

  if (page === "cloud") {
    const facts = REGION_FACTS[CLOUD_FLAGS.region];
    const def = regionPrices().examples.default;
    const sz = (x: { cpu: string; memory: string }) => `${memoryLabel(x.memory)} · ${cpuLabel(x.cpu)}`;
    const requests = `${(CLOUD_PRICES.included.requestsPerMonth / 1_000_000).toLocaleString("en")} million`;
    return `# ${cleanHtml(tr("cloud.meta.title"))}

${cleanHtml(tr("cloud.meta.description"))}

## ${inline(tr("cloud.page.hero.title"))}

${cleanHtml(fill(tr("cloud.page.hero.lead"), { place: facts.place, provider: facts.provider }))}

${cleanHtml(tr("cloud.page.hero.sub"))}

## ${inline(tr("cloud.page.get.title"))}

${cleanHtml(tr("cloud.page.get.desc"))}

- **${inline(tr("cloud.page.get.app.title"))}** — ${cleanHtml(tr("cloud.page.get.app.desc"))}
- **${inline(tr("cloud.page.get.db.title"))}** — ${cleanHtml(tr("cloud.page.get.db.desc"))}
- **${inline(tr("cloud.page.get.files.title"))}** — ${cleanHtml(tr("cloud.page.get.files.desc"))}

${inline(tr("cloud.page.get.extras"))}: ${[1, 2, 3, 4].map((n) => inline(tr(`cloud.page.get.extra${n}`))).join(", ")}.

## ${inline(tr("cloud.page.size.title"))}

${cleanHtml(fill(tr("cloud.page.size.desc"), { app: sz(def.app), db: sz(def.database) }))}

- **${inline(tr("cloud.page.size.app.label"))}: ${inline(tr("cloud.page.size.app.value"))}** — ${cleanHtml(tr("cloud.page.size.app.note"))}
- **${inline(tr("cloud.page.size.db1.label"))}: ${inline(tr("cloud.page.size.db1.value"))}** — ${cleanHtml(tr("cloud.page.size.db1.note"))}
- **${inline(tr("cloud.page.size.db2.label"))}: ${inline(tr("cloud.page.size.db2.value"))}** — ${cleanHtml(tr("cloud.page.size.db2.note"))}

## ${inline(tr("cloud.page.burst.title"))}

${cleanHtml(tr(offerKey("cloud.page.burst.desc")))}

## ${inline(tr("cloud.page.ha.title"))}

${cleanHtml(tr("cloud.page.ha.desc"))} ${cleanHtml(tr("cloud.page.ha.cost"))}

## ${inline(tr("cloud.page.bill.title"))}

${cleanHtml(tr("cloud.page.bill.desc"))}

- **${inline(tr("cloud.page.bill.p1.title"))}** — ${cleanHtml(tr("cloud.page.bill.p1.desc"))}
- **${inline(tr("cloud.page.bill.p2.title"))}** — ${cleanHtml(tr("cloud.page.bill.p2.desc"))}
- **${inline(tr("cloud.page.bill.p3.title"))}** — ${cleanHtml(fill(tr("cloud.page.bill.p3.desc"), { requests, files: String(CLOUD_PRICES.included.filesGb) }))}

${inline(tr("cloud.page.bill.default.label"))}: ${eur(def.monthlyEur)} ${inline(tr("cloud.page.bill.default.per"))}. Every size and price: https://corabase.dev/pricing

## ${inline(tr("cloud.page.start.title"))}

1. ${cleanHtml(tr(offerKey("cloud.page.start.s1")))}
2. ${cleanHtml(tr("cloud.page.start.s2"))} \`cora cloud login\`, \`cora cloud billing setup\`, \`cora cloud projects create --link\`
3. ${cleanHtml(tr("cloud.page.start.s3"))} \`cora cloud deploy\`

## Status

${cleanHtml(tr(offerKey("cloud.status")))}
`;
  }


  if (page === "compare") {
    return `# Corabase compared to the alternatives

Corabase eliminates the custom boilerplate work between database, API, and UI by generating your admin panel and type-safe APIs directly from your database schema.

- **${cleanHtml(tr("opensource.title"))}**: ${cleanHtml(tr("opensource.desc"))}
- **${cleanHtml(tr("showcase.sync.title"))}**: ${cleanHtml(tr("showcase.sync.subtitle"))}
  - **${cleanHtml(tr("showcase.sync.tab1.title"))}**: ${cleanHtml(tr("showcase.sync.tab1.desc"))}
  - **${cleanHtml(tr("showcase.sync.tab2.title"))}**: ${cleanHtml(tr("showcase.sync.tab2.desc"))}
  - **${cleanHtml(tr("showcase.sync.tab3.title"))}**: ${cleanHtml(tr("showcase.sync.tab3.desc"))}
`;
  }

  if (page === "agencies") {
    return `# Corabase for Agencies

## ${cleanHtml(tr("agencies.hero.title"))}
${cleanHtml(tr("agencies.hero.subtitle"))}

### ${cleanHtml(tr("agencies.weapon.title"))}
${cleanHtml(tr("agencies.weapon.desc1"))}
${cleanHtml(tr("agencies.weapon.desc2"))}

### ${cleanHtml(tr("agencies.accelerate.title"))}
- **${cleanHtml(tr("agencies.accelerate.f1.title"))}**: ${cleanHtml(tr("agencies.accelerate.f1.desc"))}
- **${cleanHtml(tr("agencies.accelerate.f2.title"))}**: ${cleanHtml(tr("agencies.accelerate.f2.desc"))}
- **${cleanHtml(tr("agencies.accelerate.f3.title"))}**: ${cleanHtml(tr("agencies.accelerate.f3.desc"))}

### Customization & Developer Experience
${cleanHtml(tr("agencies.customize.title"))}
- ${cleanHtml(tr("agencies.customize.desc1"))}
- ${cleanHtml(tr("agencies.customize.desc2"))}

### Agency Features
- **${cleanHtml(tr("agencies.features.f1.title"))}**: ${cleanHtml(tr("agencies.features.f1.desc"))}
- **${cleanHtml(tr("agencies.features.f2.title"))}**: ${cleanHtml(tr("agencies.features.f2.desc"))}
- **${cleanHtml(tr("agencies.features.f3.title"))}**: ${cleanHtml(tr("agencies.features.f3.desc"))}
- **${cleanHtml(tr("agencies.features.f4.title"))}**: ${cleanHtml(tr("agencies.features.f4.desc"))}
- **${cleanHtml(tr("agencies.features.f5.title"))}**: ${cleanHtml(tr(offerKey("agencies.features.f5.desc")))}
- **${cleanHtml(tr("agencies.features.f6.title"))}**: ${cleanHtml(tr("agencies.features.f6.desc"))}
`;
  }

  if (page === "about") {
    return `# About Corabase

## ${cleanHtml(tr("about.hero.title"))}
${cleanHtml(tr("about.hero.subtitle"))}

### Our Story
${cleanHtml(tr("about.story.p1"))}

${cleanHtml(tr("about.story.p2"))}

${cleanHtml(tr("about.story.p3"))}

### Our Values
- **${cleanHtml(tr("about.values.v1.title"))}**: ${cleanHtml(tr("about.values.v1.desc"))}
- **${cleanHtml(tr("about.values.v2.title"))}**: ${cleanHtml(tr("about.values.v2.desc"))}
- **${cleanHtml(tr("about.values.v3.title"))}**: ${cleanHtml(tr("about.values.v3.desc"))}
`;
  }

  if (page === "backend") {
    return `# Corabase — Backend & APIs

Define your tables in TypeScript and get a complete API server.

## Features
- **Hono & Drizzle Engine**: Built on lightweight Hono server and Drizzle ORM.
- **REST API**: Full CRUD endpoints with pagination, filtering, sorting, and relations.

- **WebSocket Realtime**: Live data subscriptions, broadcast channels, and presence tracking.
- **Auto-generated Documentation**: Instant OpenAPI/Swagger docs for all routes.
`;
  }

  if (page === "admin") {
    return `# Corabase CMS

The admin panel that ships with a Corabase backend — a client of the same API, under the same policies.

## How it relates to the backend
- **Derived from the tables**: the panel reads the tables the server serves at \`GET /api/schema/tables\` and builds a default view and form for each one.
- **Customized in your frontend**: \`customizeTable\` files in \`frontend/src/cms\` change labels, views, layouts and components; the server never reads them, so the REST, auth and realtime APIs are identical with or without a panel.
- **Same data path**: the panel reads and writes through the same APIs you build on, under the same Postgres row-level security.

## Features
- **Every view**: data grid, cards, list and Kanban over the same rows, with inline editing.
- **Rich content editing**: block editor, Markdown fields and structured content written straight to Postgres.
- **Media & storage**: uploads and previews backed by your own storage bucket.
- **History & audit**: per-table version history with side-by-side comparison and revert.
- **Import & export**: CSV, JSON and Excel with automatic field mapping.
- **Users & roles**: account management against the same roles your RLS policies read.
- **Extensible in React**: custom fields, previews, entity views and actions imported into the table's \`customizeTable\` file.
`;
  }

  if (page === "ai") {
    return `# Corabase — AI & Agents

Let AI agents read, write, and act on your Postgres data autonomously.

## Capabilities
- **Model Context Protocol (MCP) Server**: Exposes your Postgres data plus schema, user, storage, cron, function and deploy tools — more than fifty — to AI assistants like Cursor and Claude.
- **Scoped API Keys**: Per-table, per-operation permissions for agents, enforced by Postgres row-level security on every query.
- **${inline(tr("whatsnew.claude.title"))}**: ${cleanHtml(tr("whatsnew.claude.desc"))}
`;
  }

  if (page === "studio") {
    return `# Corabase Studio

The developer workspace inside the Corabase panel, running against your own Postgres.

## Features
- **SQL console**: Multiple tabs, autocomplete against your real schema, \`EXPLAIN\`, and results you can edit in place.
- **Row-level security**: Read and edit the policies on each table, enforced natively in PostgreSQL.
- **Schema visualizer**: An interactive diagram of your tables, columns and relationships.
- **Database branches**: Copy the database, review what a branch changed, then merge it back or delete it.
- **Operations**: Cron jobs, logs, storage, backups, a JS console, the API explorer and scoped API keys.
- **Tables are code**: Tables are declared with \`defineTable\` in \`backend/schema/\` and reviewed in a pull request.
`;
  }

  if (page === "sdk") {
    return `# Corabase typed SDK

A typed client library to interact with your Corabase backend from client-side or server-side TypeScript.

## Features
- **Type Safety**: Automatic TypeScript types generated directly from your tables.
- **CRUD Operations**: Securely fetch and update rows with IDE autocomplete.
- **Realtime Subscriptions**: Subscribe to table updates or broadcast channels over WebSockets.
- **Auth & Storage**: Built-in methods to handle login, sign-up, JWT auth, and resumable file uploads.
`;
  }

  if (page === "cli") {
    return `# Corabase CLI & Tooling

A powerful terminal CLI to scaffold, introspect, migrate, and deploy Corabase projects.

## Core Commands
- \`init\`: Initialize a new Corabase project in the current directory.
- \`schema introspect\`: Read an existing PostgreSQL database and write \`defineTable\` files to \`backend/schema\`.
- \`db push\`: Push schema changes to your database.
- \`dev\`: Spin up the admin panel, API, and WebSocket server locally.
`;
  }

  if (page === "security") {
    return `# Corabase — Security & Auth

Bulletproof, version-controlled access control for your PostgreSQL database.

## Security Architecture
- **Row-Level Security (RLS)**: Define RLS policies directly in your TypeScript schema — no raw SQL required.
- **Role-Based Access Control (RBAC)**: Fine-grained permissions per table, per field, and per user role.
- **JWT Authentication**: Secure JSON Web Token plumbing out of the box.
- **SSO & OAuth**: OIDC single sign-on including Microsoft Entra ID, plus Google, GitHub, Apple, LinkedIn and more.
`;
  }

  if (page === "ui") {
    return `# Corabase UI Components

Tailwind-styled, accessible React components to build premium custom layouts.

## UI Toolkit
- **Spreadsheet Grids**: Performant, editable table views for large datasets.
- **Form Layouts**: Dynamic, schema-aware inputs, rich text editors, and file dropzones.
- **Visualizations**: Interactive chart widgets, dashboard metrics, and progress grids.
`;
  }

  if (page === "startups") {
    return `# Corabase for Startups

Ship your product faster with schema-driven development. Eliminate backend boilerplate and focus on your core product.

## Benefits
- **Zero Boilerplate**: Define your schema once; get admin, API, and SDK instantly.
- **Database Native**: Connect directly to your existing Postgres — no vendor lock-in.
- **Scale Securely**: RLS policies and JWT auth version-controlled in Git.
- **Cost Effective**: Open-source and free to run yourself, no per-seat developer pricing.
`;
  }

  if (page === "developers") {
    return `# Corabase — Developers Overview

Corabase is the open-source backend for Postgres, with an admin panel for your team. You declare Postgres tables in TypeScript; the schema, REST API, typed SDK and admin panel come out of them.

## Key Principles
- **Schema-as-Code**: Your TypeScript definitions are the single source of truth.
- **AST Generation**: Edits made in Corabase Studio are written back to your TypeScript files, and your files drive Studio.
- **Extensible**: Override form fields and add custom dashboard views using standard React components.
- **Lightweight**: Zero SSR, zero bloated monoliths — runs as a fast React SPA.
`;
  }

  if (page === "product") {
    return `# Corabase — Product overview

Corabase is the open-source backend for Postgres — REST, a typed SDK, realtime, auth, storage, functions and cron — with an admin panel for your team on top. Access rules compile to Postgres row-level security, so every client obeys them.

## Key Components
- **Corabase Backend**: a Hono server for REST, realtime over WebSocket, auth, storage, functions and cron.
- **Corabase CMS**: the team's side of the admin panel — spreadsheet editing, forms, media and roles.
- **Corabase Studio**: the developers' side — SQL editor, a visual schema editor that writes back to your TypeScript, RLS policies and logs.
- **Typed SDK**: an isomorphic client for typed queries, auth, storage and realtime.
- **Component library**: the React components the admin panel is built from.
`;
  }

  // The pricing mirror carries the real numbers, from the same generated list
  // and flags the page renders, so what an agent reads cannot disagree with it.
  if (page === "pricing") {
    const region = regionPrices();
    const facts = REGION_FACTS[CLOUD_FLAGS.region];
    const burst = facts.cpuBurst;
    const burstValues: Record<string, string> = burst ? { times: String(burst.times), cap: String(burst.capVcpu) } : {};
    const from = fromPrice();
    const ex = region.examples;
    const lines = defaultProjectLines();
    const rates = dialRates();
    // CPU as the page states it: what the pod may use, then the share it reserves.
    const size = (kind: "app" | "database", x: { cpu: string; memory: string }) => {
      const reserved = millicores(x.cpu);
      const ceiling = cpuCeilingMillicores(kind, x.cpu);
      const cpu = ceiling > reserved
        ? fill(tr("pricing.dials.cpu.burst"), { ceiling: vcpuCount(ceiling), reserved: vcpuCount(reserved) })
        : cpuLabel(x.cpu);
      return `${cpu} / ${memoryLabel(x.memory)}`;
    };
    const smallest = projectLines(ex.smallest);
    const receipt = (name: string, shape: typeof ex.default, priced: typeof lines, secondCopy: boolean) => {
      const total = secondCopy ? priced.totalWithSecondCopy : priced.total;
      return [
        `### ${name}: ${eur(total)} a month`,
        "",
        `- ${tr("pricing.calc.line.app")} (${size("app", shape.app)}): ${eur(priced.app)}`,
        `- ${tr("pricing.calc.line.database")} (${size("database", shape.database)}): ${eur(priced.database)}`,
        `- ${tr("pricing.calc.line.disk")} (${shape.diskGi} GB): ${eur(priced.disk)}`,
        ...(secondCopy ? [`- ${tr("pricing.calc.line.secondCopy")}: ${eur(priced.secondCopy)}`] : []),
        `- About ${eur(total / HOURS_IN_MONTH, 3)} an hour.`
      ].join("\n");
    };
    const receipts = [
      receipt(tr("pricing.dials.size.smallest"), ex.smallest, smallest, false),
      receipt(tr("pricing.dials.size.default"), ex.default, lines, false),
      receipt(tr("pricing.dials.size.secondCopy"), ex.default, lines, true)
    ].join("\n\n");
    const included = includedItems().map((i) => `- ${fill(tr(i.key), i.values)}`).join("\n");
    const lede = [
      fill(tr("pricing.hero.lede"), { place: facts.place }),
      ...(CLOUD_FLAGS.sleep ? [fill(tr("pricing.hero.sleep"), { asleep: eur(ex.sleeping.asleepMonthlyEur) })] : [])
    ].join(" ");
    const start = CLOUD_FLAGS.selfServe ? `Create a project: ${CLOUD_SIGNUP_URL}` : `${tr("cloud.status")}`;
    const rules = [
      `- **${tr("pricing.billing.hourly.title")}**: ${tr("pricing.billing.hourly.body")}`,
      `- **${tr("pricing.billing.change.title")}**: ${tr("pricing.billing.change.body")}`,
      `- **${tr("pricing.billing.resize.title")}**: ${cleanHtml(tr("pricing.billing.resize.app"))} ${cleanHtml(tr("pricing.billing.resize.db"))} ${cleanHtml(tr("pricing.billing.resize.db2"))}`,
      ...(burst ? [`- **${tr("pricing.billing.burst.title")}**: ${fill(tr("pricing.billing.burst.body"), burstValues)}`] : [])
    ].join("\n");
    return `# Corabase pricing

${tr("pricing.hero.headline")} ${burst ? tr("pricing.hero.headline2") : tr("pricing.hero.headline2.noburst")}

${lede} ${tr("pricing.hero.vat")}

## Corabase Cloud: ${fill(tr("pricing.cloud.from"), { price: eur(from.amount) })}

${start}

## ${tr("pricing.dials.title")}

${tr("pricing.dials.subtitle")}

${receipts}

## ${tr("pricing.dials.rates.title")} (a month)

- ${tr("pricing.dials.rate.minimum")}: ${eur(rates.minimumEur)} ${tr("pricing.dials.per.project")}
- ${tr("pricing.dials.rate.appCpu")}: ${eur(rates.appVcpuEur)} ${tr("pricing.dials.per.vcpu")}
- ${tr("pricing.dials.rate.appMemory")}: ${eur(rates.appGbEur)} ${tr("pricing.dials.per.gb")}
- ${tr("pricing.dials.rate.databaseCpu")}: ${eur(rates.databaseVcpuEur)} ${tr("pricing.dials.per.vcpu")}
- ${tr("pricing.dials.rate.databaseMemory")}: ${eur(rates.databaseGbEur)} ${tr("pricing.dials.per.gb")}
- ${tr("pricing.dials.rate.disk")}: ${eur(rates.diskGbEur, 3)} ${tr("pricing.dials.per.gb")}
- ${tr("pricing.dials.rate.secondCopy")}: ${tr("pricing.dials.rate.secondCopyValue")}

${fill(tr("pricing.dials.rates.note"), { hours: String(HOURS_IN_MONTH) })} The calculator on https://corabase.dev/pricing uses the same list the console quotes from.

## ${tr("pricing.billing.title")}

${rules}

## Included in every project

${included}

Beyond them: files ${eur(CLOUD_PRICES.overage.filesEurPerGb)} per GB a month, requests ${eur(CLOUD_PRICES.overage.requestsEurPerMillion)} per million.

## ${tr("pricing.faq.trial.q")}

${tr("pricing.faq.trial.a")}

## Enterprise

${cleanHtml(tr("pricing.ent.desc"))} Contact: hello@corabase.dev
`;
  }

  if (page === "contact") {
    return `# Contact Corabase Team

Get in touch for enterprise support, dedicated hosting plans, or custom database integrations.

- **Email**: hello@corabase.dev
- **GitHub**: https://github.com/corabase/corabase
- **Discord Community**: Join our developer community on Discord.
`;
  }

  const pageTitle = page.charAt(0).toUpperCase() + page.slice(1).replace("-", " ");
  return `# Corabase — ${pageTitle}

Manage your PostgreSQL database with a schema-driven admin panel and auto-generated APIs.

- **Developer First**: Built with React 19, TypeScript, and Hono.
- **Postgres Native**: Integrates with your existing database schemas, enums, relations, and RLS rules.
- **Fast Delivery**: Eliminates CRUD glue code.
- **Visual Schema Builder**: Customize your schema visually while keeping TypeScript definitions in version control.
`;
}
