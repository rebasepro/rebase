// @ts-check
import { defineConfig } from "astro/config";

import react from "@astrojs/react";
import sitemap from "@astrojs/sitemap";
import path from "node:path";
import fs from "node:fs";
import starlight from "@astrojs/starlight";
import mdx from "@astrojs/mdx";
import yaml from "@rollup/plugin-yaml";
import tailwindcss from "@tailwindcss/vite";

/**
 * Whether the built page asks engines not to index it.
 *
 * Read off the HTML in `dist/` (the sitemap filter runs once the build has
 * written it), so the sitemap and the pages cannot disagree — whichever source
 * set the tag: a marketing page's own meta, a production redirect stub like
 * `/dev/demos`, or a docs page Starlight rendered as an untranslated fallback.
 */
function builtPageIsNoindex(page) {
    const file = new URL(`./dist${new URL(page).pathname}index.html`, import.meta.url);
    if (!fs.existsSync(file)) return false;
    return /<meta\s+name="robots"\s+content="[^"]*noindex/.test(fs.readFileSync(file, "utf8"));
}

// https://astro.build/config
export default defineConfig({
    site: "https://corabase.dev",
    integrations: [
        react({
            experimentalReactChildren: true
        }),
        starlight({
            title: "Corabase Postgres BaaS Docs",
            // The site's 404 is src/pages/404.astro. Starlight's own sent every
            // mistyped corabase.dev URL to a docs-shell page whose way out was
            // "Back to corabase.dev ↗" — an external-link icon, on corabase.dev.
            disable404Route: true,
            // Untranslated locale pages: canonical → English, noindex, and no
            // hreflang pointing at them. See the file for why.
            routeMiddleware: "./src/starlightRouteData.ts",
            // Starlight emits og:title, og:type, og:url and og:description and
            // no og:image at all, so every documentation page previewed as a
            // bare text card. One image for the whole section: a page-specific
            // one would mean generating 1,200 of them, and the section is the
            // useful unit anyway.
            head: [
                { tag: "meta", attrs: { property: "og:image", content: "https://corabase.dev/img/og/docs.png" } },
                { tag: "meta", attrs: { name: "twitter:image", content: "https://corabase.dev/img/og/docs.png" } },
                { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
                // Starlight links favicon.svg itself; these are the rasters and the
                // manifest the marketing layout also links.
                { tag: "link", attrs: { rel: "icon", href: "/favicon.ico", sizes: "32x32" } },
                { tag: "link", attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" } },
                { tag: "link", attrs: { rel: "manifest", href: "/site.webmanifest" } },
                // The brand's mono face, self-hosted; the marketing layout links
                // the same sheet (starlight.css names the family).
                { tag: "link", attrs: { rel: "stylesheet", href: "/styles/fonts-mono.css" } },
                { tag: "meta", attrs: { name: "theme-color", content: "#090A0C" } }
            ],
            locales: { root: { label: "English", lang: "en" }, es: { label: "Español", lang: "es" }, de: { label: "Deutsch", lang: "de" }, fr: { label: "Français", lang: "fr" }, it: { label: "Italiano", lang: "it" }, pt: { label: "Português", lang: "pt" } },
            customCss: [
                "./src/styles/global.css",
                "./src/styles/starlight.css"
            ],
            social: [
                {
                    icon: "github",
                    label: "GitHub",
                    href: "https://github.com/corabase/corabase"
                }
            ],
            expressiveCode: {
                themes: ["github-dark"],
                styleOverrides: {
                    borderRadius: "0.5rem",
                    codeFontFamily: "var(--font-mono)",
                    codeFontSize: "0.875rem",
                    codeBackground: "var(--color-surface-900)"
                },
                frames: {
                    showCopyToClipboardButton: true
                },
                defaultProps: {
                    frame: "none"
                },
                shiki: {
                    // Two fence languages the docs use that Shiki does not resolve
                    // on its own, which made every build log four warnings and
                    // silently fall back to plain `txt`:
                    //
                    // - `env` — the grammar exists but is registered as `dotenv`
                    //   with no alias, and the blocks are plain KEY=value, so this
                    //   is an exact match.
                    // - `caddyfile` — no Caddy grammar is bundled. `nginx` is the
                    //   closest structural fit (site block, braces, directive plus
                    //   arguments) and highlights the host and directive correctly.
                    //   Swap this the day a real Caddy grammar ships.
                    langAlias: {
                        env: "dotenv",
                        caddyfile: "nginx"
                    }
                }
            },
            sidebar: [
                {
                    label: "Getting Started",
                    collapsed: false,
                    items: [
                        { label: "Introduction", slug: "docs" },
                        { label: "Quickstart", slug: "docs/getting-started/quickstart" },
                        { label: "Windows", slug: "docs/getting-started/windows" },
                        { label: "Project Structure", slug: "docs/getting-started/project-structure" },
                        { label: "Environment & Configuration", slug: "docs/getting-started/configuration" },
                        { label: "Troubleshooting", slug: "docs/troubleshooting" },
                        {
                            label: "Upgrading",
                            collapsed: true,
                            items: [
                                { label: "Which hop", slug: "docs/upgrading" },
                                { label: "0.41 → next", slug: "docs/upgrading/0-41-to-next" },
                                { label: "0.40 → 0.41", slug: "docs/upgrading/0-40-to-0-41" },
                                { label: "0.39 → 0.40", slug: "docs/upgrading/0-39-to-0-40" },
                                { label: "0.38 → 0.39", slug: "docs/upgrading/0-38-to-0-39" },
                                { label: "0.30 → 0.31", slug: "docs/upgrading/0-30-to-0-31" },
                                { label: "0.31 moved imports", slug: "docs/upgrading/0-30-to-0-31-imports" },
                                { label: "0.31 hand edits", slug: "docs/upgrading/0-30-to-0-31-by-hand" },
                                { label: "0.29 → 0.30", slug: "docs/upgrading/0-29-to-0-30" },
                                { label: "0.27 → 0.29", slug: "docs/upgrading/0-27-to-0-29" },
                                { label: "0.26 → 0.27", slug: "docs/upgrading/0-26-to-0-27" },
                                { label: "0.25 → 0.26", slug: "docs/upgrading/0-25-to-0-26" },
                                { label: "0.24 → 0.25", slug: "docs/upgrading/0-24-to-0-25" },
                                { label: "0.23 → 0.24", slug: "docs/upgrading/0-23-to-0-24" },
                                { label: "0.21 → 0.23", slug: "docs/upgrading/0-21-to-0-23" },
                                { label: "0.18 → 0.21", slug: "docs/upgrading/0-18-to-0-21" },
                                { label: "0.17 → 0.18", slug: "docs/upgrading/0-17-to-0-18" },
                                { label: "0.14 → 0.17", slug: "docs/upgrading/0-14-to-0-17" },
                                { label: "0.13 → 0.14", slug: "docs/upgrading/0-13-to-0-14" },
                                { label: "0.12 → 0.13", slug: "docs/upgrading/0-12-to-0-13" }
                            ]
                        },
                        { label: "Compatibility", slug: "docs/compatibility" },
                        // Published, mirrored from the repo root on every
                        // `generate-all`, linked from the upgrade guide — and
                        // reachable only by typing the URL until now.
                        { label: "Changelog", slug: "docs/changelog" }
                    ]
                },
                {
                    // The BaaS path. Half of what Corabase is has no admin panel
                    // in it, and until this group existed the only route from
                    // the landing page to the SDK ran through Frontend pages —
                    // so a reader who wanted an API over their database was
                    // reading about React components to get there.
                    label: "Backend only",
                    collapsed: false,
                    items: [
                        { label: "Headless setup", slug: "docs/getting-started/headless" },
                        { label: "Existing or shared database", slug: "docs/deployment/existing-database" },
                        { label: "REST API", slug: "docs/backend/api" },
                        { label: "REST API filtering", slug: "docs/backend/filtering" },
                        { label: "Writing over REST", slug: "docs/backend/writes" },
                        { label: "Typed SDK", slug: "docs/sdk" },
                        { label: "Row-level security", slug: "docs/collections/security-rules" },
                        { label: "Field access", slug: "docs/collections/field-access" },
                        { label: "Tenancy", slug: "docs/collections/tenancy" }
                    ]
                },
                {
                    // The tables are the backend: API, auth, RLS, realtime, the
                    // SDK and MCP all read what `backend/schema` declares. They
                    // come before the admin panel because the panel reads them too.
                    label: "Schema",
                    translations: { de: "Schema", es: "Esquema", fr: "Schéma", it: "Schema", pt: "Esquema" },
                    collapsed: false,
                    items: [
                        { label: "Tables", slug: "docs/schema" },
                        { label: "Columns", slug: "docs/schema/columns" },
                        { label: "JSON documents", slug: "docs/schema/json" },
                        { label: "Relations", slug: "docs/collections/relations" },
                        { label: "Users table", slug: "docs/schema/auth-table" },
                        { label: "Views", slug: "docs/collections/views" },
                        { label: "Soft delete", slug: "docs/collections/soft-delete" },
                        { label: "Table hooks", slug: "docs/collections/callbacks" },
                        { label: "The context.data API", slug: "docs/collections/context-data-api" },
                        { label: "Row-level security", slug: "docs/collections/security-rules" },
                        { label: "Field access", slug: "docs/collections/field-access" },
                        { label: "Tenancy", slug: "docs/collections/tenancy" },
                        { label: "Type inference", slug: "docs/schema/types" }
                    ]
                },
                {
                    // What the admin panel derives from those tables, and how a
                    // project customizes it with `customizeTable`.
                    label: "Admin panel",
                    translations: { de: "Admin-Panel", es: "Panel de administración", fr: "Panneau d'administration", it: "Pannello di amministrazione", pt: "Painel de administração" },
                    collapsed: false,
                    items: [
                        { label: "Tables in the CMS", slug: "docs/collections" },
                        { label: "customizeTable", slug: "docs/frontend/customize-table" },
                        { label: "Fields", slug: "docs/collections/properties" },
                        { label: "Arrays and JSON", slug: "docs/collections/arrays-and-maps" },
                        { label: "File uploads", slug: "docs/collections/file-uploads" },
                        { label: "Validation & conditions", slug: "docs/collections/validation-and-conditions" },
                        { label: "Relations in the admin panel", slug: "docs/collections/relations-in-the-admin-panel" }
                    ]
                },
                {
                    label: "Backend",
                    collapsed: false,
                    items: [
                        { label: "Backend Setup", slug: "docs/backend" },
                        { label: "Extending the server", slug: "docs/backend/extending" },
                        { label: "REST API", slug: "docs/backend/api" },
                        { label: "REST API filtering", slug: "docs/backend/filtering" },
                        { label: "Writing over REST", slug: "docs/backend/writes" },
                        { label: "API keys", slug: "docs/backend/api-keys" },
                        { label: "Error codes", slug: "docs/backend/errors" },
                        { label: "Endpoint index", slug: "docs/backend/endpoints" },
                        { label: "Live schema editing", slug: "docs/backend/live-schema-editing" },
                        { label: "Authentication", slug: "docs/backend/authentication" },
                        { label: "Roles and scopes", slug: "docs/backend/roles-and-scopes" },
                        { label: "Email verification", slug: "docs/backend/email-verification" },
                        { label: "Device sign-in", slug: "docs/backend/device-sign-in" },
                        { label: "Auth endpoints", slug: "docs/backend/auth-endpoints" },
                        { label: "Custom auth adapters", slug: "docs/backend/auth-adapters" },
                        { label: "Storage Configuration", slug: "docs/backend/storage" },
                        { label: "Storage Authorization", slug: "docs/backend/storage-authorization" },
                        { label: "Storage caching and CDNs", slug: "docs/backend/storage-caching" },
                        { label: "Resumable uploads (TUS)", slug: "docs/backend/storage-resumable-uploads" },
                        { label: "Multiple Sources", slug: "docs/backend/multiple-sources" },
                        { label: "Realtime & WebSocket", slug: "docs/backend/realtime" },
                        { label: "Realtime across instances", slug: "docs/backend/realtime-transports" },
                        { label: "Database change capture", slug: "docs/backend/realtime-cdc" },
                        { label: "Search", slug: "docs/backend/search" },
                        { label: "Vector Search", slug: "docs/backend/vector-search" },
                        { label: "Indexes", slug: "docs/backend/indexes" },
                        { label: "Cron Jobs", slug: "docs/backend/cron-jobs" },
                        { label: "Cron Jobs API", slug: "docs/backend/cron-jobs-api" },
                        { label: "Cron across instances", slug: "docs/backend/cron-across-instances" },
                        { label: "Background Jobs", slug: "docs/backend/jobs" },
                        { label: "Push notifications", slug: "docs/backend/push-notifications" },
                        { label: "Custom Functions", slug: "docs/backend/custom-functions" },
                        { label: "Background Work", slug: "docs/backend/background-work" },
                        { label: "Logging", slug: "docs/backend/logging" },
                        { label: "Rate limits in functions", slug: "docs/backend/function-rate-limits" },
                        { label: "SQL functions (RPC)", slug: "docs/backend/rpc" },
                        { label: "Runtime portability", slug: "docs/backend/runtime-portability" },
                        { label: "Typed server-side data", slug: "docs/backend/typed-server-data" },
                        { label: "Global Hooks", slug: "docs/backend/hooks" },
                        { label: "Entity History", slug: "docs/backend/history" },
                        { label: "Database Branching", slug: "docs/backend/branching" },
                        { label: "Custom Server Integration", slug: "docs/backend/custom-server" },
                        { label: "Embedding the Postgres Driver", slug: "docs/backend/embedding-postgres-driver" },
                        { label: "Scripts and the Console", slug: "docs/backend/scripts" }
                    ]
                },
                {
                    label: "Frontend",
                    collapsed: false,
                    items: [
                        { label: "Frontend Setup", slug: "docs/frontend" },
                        { label: "Customizing the Admin", slug: "docs/frontend/customizing" },
                        { label: "Panels in your own pages", slug: "docs/frontend/panels" },
                        { label: "Extending Corabase", slug: "docs/frontend/extending" },
                        { label: "Theming & Branding", slug: "docs/frontend/theming" },
                        { label: "Styling Custom UI", slug: "docs/frontend/styling" },
                        { label: "Translations", slug: "docs/frontend/i18n" },
                        { label: "Component Overrides (Swizzling)", slug: "docs/frontend/component-overrides" },
                        { label: "Authentication & Login", slug: "docs/frontend/authentication" },
                        { label: "Storage & File Uploads", slug: "docs/frontend/storage" },
                        { label: "View Modes", slug: "docs/frontend/view-modes" },
                        { label: "Firebase", slug: "docs/frontend/firebase" },
                        { label: "Custom Fields", slug: "docs/frontend/custom-fields" },
                        { label: "Form Layout", slug: "docs/frontend/form-layout" },
                        { label: "Entity Views", slug: "docs/frontend/entity-views" },
                        { label: "Entity Actions", slug: "docs/frontend/entity-actions" },
                        { label: "Additional Columns", slug: "docs/frontend/additional-columns" },
                        { label: "Slots", slug: "docs/frontend/slots" },
                        { label: "Data Import & Export", slug: "docs/frontend/data-import-export" },
                        { label: "Plugins", slug: "docs/plugins" },
                        { label: "Hooks Reference", slug: "docs/hooks" }
                    ]
                },
                {
                    // Studio is a whole half of the panel — schema editor, SQL
                    // console, policy browser — and it was one entry inside a
                    // collapsed "CLI & Tooling" group, filed next to the
                    // commands. Nobody expanding a tooling group is looking for
                    // the product's developer surface.
                    label: "Studio",
                    collapsed: false,
                    items: [
                        { label: "Studio Tools", slug: "docs/studio" }
                    ]
                },
                {
                    // Generated by tooling/design-sync/gen-ui-docs.mjs from the design
                    // system's own .d.ts and render-verified previews. Do not
                    // hand-edit the pages under docs/ui — regenerate them.
                    // Starlight >= 0.39 removed autogenerated *groups*: the
                    // autogenerate config goes inside `items`, not beside it.
                    label: "UI components",
                    collapsed: true,
                    items: [{ autogenerate: { directory: "docs/ui" } }]
                },
                {
                    label: "Typed SDK",
                    collapsed: false,
                    items: [
                        { label: "Getting Started", slug: "docs/sdk" },
                        { label: "Querying Data", slug: "docs/sdk/querying" },
                        { label: "Pagination", slug: "docs/sdk/pagination" },
                        { label: "Writing Data", slug: "docs/sdk/writing" },
                        { label: "Aggregates & search", slug: "docs/sdk/aggregates-and-search" },
                        { label: "Relations", slug: "docs/sdk/relations" },
                        { label: "Authentication", slug: "docs/sdk/authentication" },
                        { label: "Multi-Factor Authentication", slug: "docs/sdk/multi-factor-authentication" },
                        { label: "Your Own Auth Provider", slug: "docs/sdk/your-own-auth-provider" },
                        { label: "Realtime Subscriptions", slug: "docs/sdk/realtime" },
                        { label: "Offline & Local-First", slug: "docs/sdk/offline" },
                        { label: "Storage & Files", slug: "docs/sdk/storage" }
                    ]
                },
                {
                    label: "AI & Agents",
                    collapsed: false,
                    items: [
                        { label: "Overview", slug: "docs/ai" },
                        { label: "MCP Server", slug: "docs/ai/mcp" },
                        { label: "MCP tool reference", slug: "docs/ai/mcp-tool-reference" },
                        { label: "Remote MCP endpoint", slug: "docs/ai/remote-mcp" },
                        { label: "Corabase connector", slug: "docs/ai/corabase-connector" },
                        { label: "Agent Skills", slug: "docs/ai/skills" },
                        { label: "AI Instruction Files", slug: "docs/ai/instruction-files" }
                    ]
                },
                {
                    label: "CLI & Tooling",
                    collapsed: true,
                    items: [
                        { label: "CLI Commands", slug: "docs/cli" },
                        { label: "A running app", slug: "docs/cli/project" },
                        { label: "Database Commands", slug: "docs/cli/database" },
                        { label: "cora cloud", slug: "docs/cli/cloud" },
                        { label: "Schema Generation", slug: "docs/cli/schema" },
                        { label: "rls-check (RLS audit)", slug: "docs/rls-check" }
                    ]
                },
                {
                    label: "Architecture",
                    collapsed: true,
                    items: [
                        { label: "How Corabase Works", slug: "docs/architecture" },
                        { label: "Schema as Code", slug: "docs/architecture/schema-as-code" },
                        { label: "Runtime & Bundles", slug: "docs/architecture/runtime-and-bundles" },
                        { label: "Apps & Repositories", slug: "docs/architecture/apps-and-repositories" },
                        { label: "Redirects & Clean URLs", slug: "docs/architecture/redirects-and-clean-urls" }
                    ]
                },
                {
                    label: "Deployment",
                    collapsed: true,
                    items: [
                        { label: "Overview", slug: "docs/deployment" },
                        { label: "Deployment Guide", slug: "docs/getting-started/deployment" },
                        { label: "Corabase Cloud", slug: "docs/deployment/cloud" },
                        { label: "Cloud Beta Limits", slug: "docs/deployment/cloud-beta-limits" },
                        { label: "Cloud CI and Agents", slug: "docs/deployment/cloud-agents" },
                        { label: "Cloud Notifications", slug: "docs/deployment/cloud-notifications" },
                        { label: "Managed Runtime", slug: "docs/deployment/managed-runtime" },
                        { label: "Corabase Storage", slug: "docs/deployment/corabase-storage" },
                        { label: "Self-Hosting", slug: "docs/deployment/self-hosting" },
                        { label: "Connection Pooling", slug: "docs/deployment/connection-pooling" },
                        { label: "Split Processes", slug: "docs/deployment/split-processes" },
                        { label: "More Than One Instance", slug: "docs/deployment/multiple-instances" },
                        { label: "Existing or shared database", slug: "docs/deployment/existing-database" },
                        { label: "Backups", slug: "docs/deployment/backups" },
                        { label: "Kubernetes", slug: "docs/deployment/kubernetes" },
                        { label: "AWS", slug: "docs/deployment/aws" },
                        { label: "Google Cloud", slug: "docs/deployment/gcp" },
                        { label: "Azure", slug: "docs/deployment/azure" },
                        { label: "Hetzner Cloud", slug: "docs/deployment/hetzner" },
                        { label: "Scaleway", slug: "docs/deployment/scaleway" },
                        { label: "Railway", slug: "docs/deployment/railway" },
                        { label: "Fly.io", slug: "docs/deployment/flyio" },
                        { label: "InstaPods", slug: "docs/deployment/instapods" },
                        { label: "Hostman", slug: "docs/deployment/hostman" },
                        { label: "Out Plane", slug: "docs/deployment/outplane" }
                    ]
                },
                {
                    label: "Recipes",
                    collapsed: true,
                    items: [
                        { label: "Blog CMS", slug: "docs/recipes/blog-cms" },
                        { label: "Editorial publishing", slug: "docs/recipes/editorial-publishing" },
                        { label: "Importing from WordPress", slug: "docs/recipes/import-from-wordpress" },
                        { label: "Migrating from Supabase", slug: "docs/recipes/migrate-from-supabase" },
                        { label: "Custom Dashboard", slug: "docs/recipes/custom-dashboard" },
                        { label: "Webhook Integration", slug: "docs/recipes/webhooks" }
                    ]
                }
            ],
            components: {
                PageFrame: "./src/components/starlight/PageFrame.astro",
                PageTitle: "./src/components/starlight/PageTitle.astro",
                Header: "./src/components/starlight/Header.astro",
                SiteTitle: "./src/components/starlight/SiteTitle.astro",
                Head: "./src/components/starlight/Head.astro"
            }
        }),
        mdx(),
        sitemap({
            /*
             * A page we ask engines not to index does not belong in the file we
             * hand them. `/pitch` sets `<meta name="robots" content="noindex,
             * nofollow">` and had four rows here — the two halves of the same
             * instruction contradicting each other, in the two places a crawler
             * reads first.
             *
             * The source is the built page, not a list, so adding a second
             * private page needs nothing here.
             */
            filter: (page) => !builtPageIsNoindex(page),
            i18n: {
                defaultLocale: 'en',
                locales: {
                    en: 'en',
                    es: 'es',
                    de: 'de',
                    fr: 'fr',
                    it: 'it',
                    pt: 'pt',
                },
            },
        })
    ],
    build: {
        // The only render-blocking resource left on the landing page was the
        // 28.5KB stylesheet, costing a full round trip before anything could
        // paint. Inlining trades the cross-page stylesheet cache for one fewer
        // hop on first paint, which is the right trade for a marketing site
        // where most visits are a cold single page view.
        inlineStylesheets: "always"
    },
    vite: {
        build: {
            rollupOptions: {
                output: {
                    manualChunks(id) {
                        // Merge Astro's prefetch into ClientRouter
                        if (id.includes("astro/dist/assets/prefetch") ||
                            id.includes("ClientRouter") ||
                            id.includes("astro/transitions")) {
                            return "astro-router";
                        }
                        // Bundle React runtime into a single vendor chunk
                        if (id.includes("node_modules/react/") ||
                            id.includes("node_modules/react-dom/") ||
                            id.includes("react-compiler-runtime") ||
                            id.includes("node_modules/scheduler/") ||
                            id.includes("node_modules/clsx")) {
                            return "react-vendor";
                        }
                        // Bundle @firecms/neat together with NeatBackground
                        if (id.includes("@firecms/neat") ||
                            id.includes("NeatBackground")) {
                            return "neat";
                        }
                    }
                }
            }
        },
        plugins: [
            yaml(),
            tailwindcss()
        ],
        resolve: {
            // `@corabase/*` is here for the same reason React is, and the symptom
            // was worse. The aliases below point three packages at their `src`,
            // so an import of `@corabase/types` from inside `packages/cms/src`
            // and one from `packages/ui/src` reach the same file down two
            // different symlink chains — and Vite kept them as two modules. The
            // FieldWidgetPreview island shipped `@corabase/types` twice.
            //
            // Two copies is normally waste. Here it is a build failure, because
            // `packages/types` registers resource kinds at module scope against a
            // registry it hangs off `globalThis` with `Symbol.for`. Two copies
            // both register `topic`; identical specs are idempotent, so the site
            // built — until one copy was a stale `dist` whose `topic` had
            // `envBases: []` and the other a fresh one with
            // `["CORABASE_TOPIC_URL"]`. Then `registerResourceKind` did what it is
            // supposed to do and refused, and `astro build` died rendering
            // /de/docs/collections/properties. The failure therefore depended on
            // how stale someone's `dist` was, which is why it followed no one.
            dedupe: [
                "react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime", "react-compiler-runtime",
                "@corabase/app",
                "@corabase/cli",
                "@corabase/client",
                "@corabase/cms-types",
                "@corabase/cms",
                "@corabase/codegen",
                "@corabase/common",
                "@corabase/firebase",
                "@corabase/forms",
                "@corabase/inference",
                "@corabase/mcp",
                "@corabase/plugin-ai",
                "@corabase/plugin-insights",
                "@corabase/rls-check",
                "@corabase/server-postgres",
                "@corabase/server",
                "@corabase/studio",
                "@corabase/types",
                "@corabase/ui",
                "@corabase/utils"
            ],
            alias: {
                "@corabase/ui": path.resolve(new URL(".", import.meta.url).pathname, "../packages/ui/src"),
                "@corabase/editor": path.resolve(new URL(".", import.meta.url).pathname, "../packages/editor/src"),
                "@corabase/cms": path.resolve(new URL(".", import.meta.url).pathname, "../packages/cms/src")
            }
        },
        optimizeDeps: {
            include: [
                "react",
                "react-dom",
                "react/jsx-runtime",
                "react/jsx-dev-runtime",
                "react-dom/client",
                "react-compiler-runtime"
            ]
        },
        ssr: {
            noExternal: ["lucide-react", "@firecms/neat"]
        },
        server: {
            fs: {
                allow: [
                    path.resolve(new URL(".", import.meta.url).pathname, ".."),
                    path.resolve(new URL(".", import.meta.url).pathname, "."),
                    path.resolve(new URL(".", import.meta.url).pathname, "../../neat"),
                    // A git worktree borrows the primary checkout's install by
                    // symlinking, so dependencies have realpaths OUTSIDE this
                    // project root and Vite 403s them. Two distinct places, and
                    // missing either one breaks the page in a way that looks like
                    // deleted code rather than a resolution failure:
                    //
                    //   .pnpm         — third-party deps, including @astrojs/react's
                    //                   client entry. Without it NOTHING hydrates:
                    //                   no Neat canvases, no live demos, just
                    //                   static HTML.
                    //   @corabase/*  — the workspace packages, linked to the
                    //                   primary's `packages/`. Without it the
                    //                   /ui reference view 403s on
                    //                   `packages/app/dist/index.es.js` and the
                    //                   island renders blank with no error.
                    //
                    // Both no-op in the primary checkout, where the realpath is
                    // already inside the root.
                    ...(() => {
                        const here = new URL(".", import.meta.url).pathname;
                        const roots = new Set();
                        const store = path.resolve(here, "../node_modules/.pnpm");
                        if (fs.existsSync(store)) roots.add(fs.realpathSync(store));
                        // Both scopes: pnpm puts the workspace links in the
                        // IMPORTER's own node_modules (website/), not only at the
                        // repo root, and it is the website one that carries
                        // @corabase/app. Checking only the root silently allows
                        // nothing and the 403 persists.
                        for (const rel of ["node_modules/@corabase", "../node_modules/@corabase"]) {
                            const scope = path.resolve(here, rel);
                            if (!fs.existsSync(scope)) continue;
                            for (const entry of fs.readdirSync(scope)) {
                                try {
                                    roots.add(path.dirname(fs.realpathSync(path.join(scope, entry))));
                                } catch { /* dangling link — nothing to allow */ }
                            }
                        }
                        return [...roots];
                    })()
                ]
            }
        }
    }
});
