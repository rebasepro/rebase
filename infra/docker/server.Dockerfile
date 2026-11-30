# The official Corabase runtime image.
#
# It contains the engine and nothing of any particular project. A project is
# supplied as a **bundle** mounted at /bundle, which is what makes the two
# separable: the image can be rebuilt for a security patch and every project
# running on it picks that up on restart, without anyone rebuilding an app.
#
#   docker run -v ./dist-bundle:/bundle -e DATABASE_URL=... rebasepro/server
#
# Build from the repository root:
#   docker build -f infra/docker/server.Dockerfile -t rebasepro/server:0.17.3 .

# ── Stage 1: build the workspace packages ────────────────────────────────────
#
# `--platform=$BUILDPLATFORM` pins this stage to the architecture of the machine
# doing the building, so it runs ONCE natively instead of once per target under
# qemu. It is the difference between a 3-minute release and an 11-minute one:
# the multi-arch build spent 746s on linux/arm64 against 117s on linux/amd64,
# and 608s of that gap was this stage — 451s to compile TypeScript, 92s to
# install, 65s to assemble /runtime — all of it emulated, and none of it
# producing anything architecture-specific.
#
# Safe because everything this stage hands to the runtime is portable: JavaScript
# `dist/` output, and a node_modules tree of pure-JS packages. Checked rather
# than assumed — /app in the published 0.20.0 image is bit-identical across
# linux/amd64 and linux/arm64 (9796 files, one md5, zero `.node` binaries).
#
# What would break it is a NATIVE dependency: a `.node` addon resolves to the
# builder's architecture and would be copied, silently, into an image for a
# different one — a crash on a self-hoster's Apple silicon and nowhere in CI.
# The runtime stage refuses to build if one appears, so this cannot rot quietly.
FROM --platform=$BUILDPLATFORM node:22-slim AS build

RUN corepack enable

WORKDIR /src

# Manifests first so the dependency layer survives source edits.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# The root `prepare` script runs on install. It sets up git hooks and exits
# without doing anything here (no checkout), but the file has to exist.
COPY tooling/scripts/install-git-hooks.mjs tooling/scripts/
COPY packages/types/package.json packages/types/
COPY packages/utils/package.json packages/utils/
COPY packages/common/package.json packages/common/
COPY packages/client/package.json packages/client/
COPY packages/codegen/package.json packages/codegen/
COPY packages/ui/package.json packages/ui/
COPY packages/mcp-apps/package.json packages/mcp-apps/
COPY packages/rls-check/package.json packages/rls-check/
COPY packages/server/package.json packages/server/
COPY packages/server-postgres/package.json packages/server-postgres/
# The admin panel, for the MCP App views only (see the source COPY below).
COPY packages/app/package.json packages/app/
COPY packages/cms/package.json packages/cms/
COPY packages/cms-types/package.json packages/cms-types/
COPY packages/forms/package.json packages/forms/
COPY packages/inference/package.json packages/inference/
COPY packages/studio/package.json packages/studio/

# The runtime never runs atlas — it is imported only by server-postgres's CLI
# (migration authoring), never on the boot path, and the image only supports
# REBASE_MIGRATE_ON_BOOT=ensure|none, neither of which shells out to it. Its
# install script downloads a binary from a third-party host (atlasbinaries.com),
# so building it here adds a network dependency and a supply-chain surface for a
# tool the runtime cannot use. Mark it explicitly not-built so pnpm skips the
# download AND does not fail asking for a decision (pnpm 11 errors on an
# undecided ignored build). The package still installs, it just has no binary —
# exactly right, because nothing in the runtime invokes one.
RUN sed -i "s#'@ariga/atlas': true#'@ariga/atlas': false#" pnpm-workspace.yaml

# `@rebasepro/cms...` is not a dependency of anything the server declares: the
# views build reaches the admin through source aliases, so its packages' own
# dependencies (react-router, prosemirror, …) have to be installed by name.
RUN pnpm install --frozen-lockfile --filter @rebasepro/server... --filter @rebasepro/server-postgres... --filter @rebasepro/cms... --filter @rebasepro/studio...

COPY packages/types packages/types
COPY packages/utils packages/utils
COPY packages/common packages/common
COPY packages/client packages/client
COPY packages/codegen packages/codegen
# The Database view's security advisor runs rls-check's checks; the server
# inlines it, so it builds first and reaches the runtime only inside its dist.
COPY packages/rls-check packages/rls-check
# The server inlines every @rebasepro/* package it imports, and `/mcp` imports
# @rebasepro/mcp-apps, whose built HTML is the MCP App views. Those views are
# built from the UI kit, so ui and mcp-apps build before the server; neither
# reaches the runtime stage except inside the server's dist.
#
# The generic view mounts the real admin panel, which `vite.views.config.ts`
# aliases to each package's `src` (and imports a build helper from
# `app/src/mcp_view_build`) — so those packages are never built here, only read.
# Their `src` alone, so an edit to their tests does not rebuild the image.
# plugin-insights is not imported at all: `views/index.css` scans its source for
# Tailwind classes, and without it the view's stylesheet would quietly differ.
COPY packages/app/src packages/app/src
COPY packages/app/tsconfig.json packages/app/
COPY packages/cms/src packages/cms/src
COPY packages/cms/tsconfig.json packages/cms/
COPY packages/cms-types/src packages/cms-types/src
COPY packages/cms-types/tsconfig.json packages/cms-types/
COPY packages/forms/src packages/forms/src
COPY packages/forms/tsconfig.json packages/forms/
COPY packages/inference/src packages/inference/src
COPY packages/inference/tsconfig.json packages/inference/
COPY packages/plugin-insights/src packages/plugin-insights/src
COPY packages/ui packages/ui
COPY packages/studio packages/studio
COPY packages/mcp-apps packages/mcp-apps
COPY packages/server packages/server
COPY packages/server-postgres packages/server-postgres
# `tooling/scripts`, not `scripts`. Every package build below shells out to
# `../../tooling/scripts/{add-dts-extensions,assert-build-output}.mjs`, and the
# directory moved there in 1530c79c5 while this line did not — so the image has
# not been buildable since, failing at COPY with `"/scripts": not found` before
# any of those scripts could be missed.
COPY tooling/scripts tooling/scripts

RUN pnpm --filter @rebasepro/types build \
    && pnpm --filter @rebasepro/utils build \
    && pnpm --filter @rebasepro/common build \
    && pnpm --filter @rebasepro/client build \
    && pnpm --filter @rebasepro/codegen build \
    && pnpm --filter @rebasepro/ui build \
    && pnpm --filter @rebasepro/studio build:standalone \
    && pnpm --filter @rebasepro/mcp-apps build \
    && pnpm --filter @rebasepro/rls-check build \
    && pnpm --filter @rebasepro/server build \
    && pnpm --filter @rebasepro/server-postgres build

# Assemble a plain, hoisted node_modules the runtime image can use directly.
# pnpm's symlinked store does not survive a COPY between stages intact, and the
# runtime has no package manager to repair it with.
RUN mkdir -p /runtime \
    && cd /runtime \
    && npm init -y > /dev/null \
    && npm install --omit=dev --no-audit --no-fund \
        "hono@^4.13.16" \
        "@hono/node-server@^2.1.6" \
        "drizzle-orm@^0.45.2" \
        "jsonwebtoken@^9.0.3" \
        "ws@^8.21.0" \
        "zod@^4.6.6" \
        "pg@^8.21.0" \
        "@aws-sdk/client-s3@^3.1068.0" \
        "@aws-sdk/s3-request-presigner@^3.1068.0" \
        "nodemailer@^10.0.13" \
        "google-auth-library@^10.7.0" \
        "ts-morph@28.0.0" \
        "json-logic-js@^2.0.5" \
        "fast-equals@6.0.2" \
        "object-hash@^3.0.0" \
        "bcryptjs@^3.0.3" \
    && mkdir -p node_modules/@rebasepro
# `@aws-sdk/*`, `nodemailer`, `google-auth-library` and `ts-morph` are drivers
# for features the RUNTIME implements and loads with `await import(...)` only
# when a project turns them on: S3 object storage, SMTP email, Google sign-in,
# and live schema editing.
#
# They belong in the image for the same reason `pg` does — the runtime is what
# constructs the storage, email, OAuth and schema-editor code, so those imports
# resolve from HERE. A project declaring `@aws-sdk/client-s3` in its own dependencies does not
# help: that copy lands in /bundle/node_modules, which is not on the resolution
# path of a module living in /app.
#
# Without them a tenant boots clean, passes every health probe, serves every
# other route, and fails ONLY when the feature is first used:
#   - S3: writes threw "@aws-sdk/client-s3 is required for S3 storage". That
#     surfaced as documents which appeared to save — the row and its thumbnail
#     updated, so the dashboard preview showed the new artwork — but reopened
#     empty, because the payload upload was the one part that threw.
#   - Google: every ID-token sign-in, and every code exchange (Google returns an
#     ID token with the code), threw "google-auth-library is required for Google
#     OAuth", which the user saw as "Invalid google credentials". Only the
#     access-token flow, plain fetch, got through. Dadaki's production sign-in
#     was down this way until it moved to that flow on 2026-10-02.
#   - Live schema editing: a bundle has no collection source, so a deployed
#     server edits against `liveSchema.repository`, rewriting the file with
#     ts-morph in a scratch directory. Without it the editor reported
#     SCHEMA_EDITOR_MISSING_DEPENDENCY and told the tenant to `pnpm add -D
#     ts-morph`, which cannot help here for the reason above — on the one
#     deployment the docs say it works on. Exact pin, because the peer is.
#
# The optional peers deliberately NOT here. Each `not-in-image:` line is read by
# tooling/scripts/check-runtime-provided-deps.mjs, which fails on an optional
# peer that is neither installed above nor named below — so leaving a driver out
# is a decision written down with its reason, never an omission nobody made:
#
#   not-in-image: @google-cloud/storage — tenant pods cannot reach the GKE metadata server, so GCS is reached over its S3-compatible API instead
#   not-in-image: sharp — native, and managed intake rejects native dependencies outright

# The workspace packages are copied into the runtime stage below, one by one, so
# that only built output ships. (They are deliberately NOT copied here: a
# `COPY --from=build` inside the `build` stage itself is self-referential.)

# ── Stage 2: the runtime ─────────────────────────────────────────────────────
FROM node:22-slim AS runtime

# tini reaps zombies and forwards signals, so SIGTERM reaches the process and
# graceful shutdown actually runs instead of being killed after the grace period.
#
# The PostgreSQL client tools are here for scheduled backups. `createBackupCron`
# runs `pg_dump` (and `pg_dumpall` for the roles sidecar) from inside this
# process, and the image used to ship neither: a deployment that followed
# `.env.example` and added the backup cron failed every night with "Could not
# find the 'pg_dump' binary", while the Backups panel said to wait for the next
# scheduled run.
#
# From the PGDG repository rather than Debian's, because the major matters:
# `pg_dump` refuses a server newer than itself, Debian ships one fixed major per
# release, and every compose file a user is handed runs Postgres 18. Keep
# PG_CLIENT_MAJOR at or above the newest Postgres those files name —
# `check:runtime-image` fails when it falls behind. A newer client dumps an
# older server, so raising it never strands anyone.
#
# Its bin directory goes first on PATH so `pg_dump` resolves to the real binary
# rather than Debian's version-picking wrapper. The key is fetched with node,
# which the base image already has, rather than installing curl for one request.
ARG PG_CLIENT_MAJOR=18
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini ca-certificates \
    && install -d /usr/share/postgresql-common/pgdg \
    && node -e "fetch('https://www.postgresql.org/media/keys/ACCC4CF8.asc').then(async r => { if (!r.ok) throw new Error('PGDG key: HTTP ' + r.status); require('fs').writeFileSync('/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc', await r.text()); })" \
    && . /etc/os-release \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
        > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends "postgresql-client-${PG_CLIENT_MAJOR}" \
    && rm -rf /var/lib/apt/lists/* \
    && "/usr/lib/postgresql/${PG_CLIENT_MAJOR}/bin/pg_dump" --version \
    && "/usr/lib/postgresql/${PG_CLIENT_MAJOR}/bin/pg_dumpall" --version \
    && "/usr/lib/postgresql/${PG_CLIENT_MAJOR}/bin/pg_restore" --version

# Where the image keeps its own copy of the framework. The runtime collapses a
# bundle's duplicate `@rebasepro/server` onto this one after installing the
# bundle's dependencies — a second copy is a different module instance, so every
# custom function would resolve a framework whose singleton was never
# initialised and throw "server not initialized yet" on every request.
ENV NODE_ENV=production \
    PORT=8080 \
    REBASE_RUNTIME_MODULES=/app/node_modules \
    PATH=/usr/lib/postgresql/${PG_CLIENT_MAJOR}/bin:$PATH

WORKDIR /app

COPY --from=build /runtime/node_modules ./node_modules
COPY --from=build /src/packages/types/dist ./node_modules/@rebasepro/types/dist
COPY --from=build /src/packages/types/package.json ./node_modules/@rebasepro/types/package.json
COPY --from=build /src/packages/utils/dist ./node_modules/@rebasepro/utils/dist
COPY --from=build /src/packages/utils/package.json ./node_modules/@rebasepro/utils/package.json
COPY --from=build /src/packages/common/dist ./node_modules/@rebasepro/common/dist
COPY --from=build /src/packages/common/package.json ./node_modules/@rebasepro/common/package.json
COPY --from=build /src/packages/client/dist ./node_modules/@rebasepro/client/dist
COPY --from=build /src/packages/client/package.json ./node_modules/@rebasepro/client/package.json
COPY --from=build /src/packages/codegen/dist ./node_modules/@rebasepro/codegen/dist
COPY --from=build /src/packages/codegen/package.json ./node_modules/@rebasepro/codegen/package.json
COPY --from=build /src/packages/server/dist ./node_modules/@rebasepro/server/dist
COPY --from=build /src/packages/server/bin ./node_modules/@rebasepro/server/bin
COPY --from=build /src/packages/server/package.json ./node_modules/@rebasepro/server/package.json
COPY --from=build /src/packages/server-postgres/dist ./node_modules/@rebasepro/server-postgres/dist
COPY --from=build /src/packages/server-postgres/src ./node_modules/@rebasepro/server-postgres/src
COPY --from=build /src/packages/server-postgres/package.json ./node_modules/@rebasepro/server-postgres/package.json
COPY --from=build /src/packages/studio/dist-standalone /studio

# The guard for the `--platform=$BUILDPLATFORM` above.
#
# That flag builds the stage this tree came from on the BUILDER's architecture,
# which is only sound while the tree stays pure JavaScript. A native addon added
# to the /runtime install list — or pulled in as a transitive optional
# dependency, which needs no edit here at all — would be compiled for the
# builder and copied into an image for a different architecture. It would pass
# every test in CI, where the two are the same, and fail on a self-hoster's
# machine with an ELF header error from inside node.
#
# So the build refuses, here, naming the file. `--omit=dev` does not exclude
# optional dependencies, which is exactly how this arrives unannounced.
RUN found="$(find /app/node_modules -name '*.node' -type f | head -n 5)"; \
    if [ -n "$found" ]; then \
      echo "ERROR: native binaries in a stage built for the BUILD platform:"; \
      echo "$found"; \
      echo "The build stage is pinned to \$BUILDPLATFORM, so these were compiled"; \
      echo "for the builder and would ship broken on every other architecture."; \
      echo "Either drop the dependency or unpin stage 1 (and accept qemu)."; \
      exit 1; \
    fi

COPY infra/docker/entrypoint.mjs ./entrypoint.mjs

# An empty mount point, so `docker run` without a volume fails with the runtime's
# own "no bundle here" message rather than an ENOENT from the loader.
#
# And `/storage`, where the scaffolded compose file mounts its storage volume.
# An empty named volume takes the owner of the directory it is mounted over,
# and one mounted where the image has nothing is root's — every upload then
# failed EACCES for the `node` user below. Every local bucket's directory sits
# under it (`/storage/uploads`, `/storage/uploads__media`), on that one volume.
RUN mkdir -p /bundle /storage /studio && chown -R node:node /app /bundle /storage /studio

# Unprivileged: nothing here needs root, and a compromised hook should not be
# able to write to the image.
USER node

EXPOSE 8080

# Readiness is a database round-trip; liveness deliberately is not, so a database
# blip cannot make an orchestrator kill an otherwise healthy process.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/livez').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# The framework version this image CONTAINS, written into the image itself.
#
# `planRegistration` infers it from the image tag — `imageTag.split("-")[0]` —
# which is sound at exactly the moment the tag is minted and nowhere else. It has
# already been wrong: releases 1.14.0 and 1.15.0 are tagged `0.16.1-canary.g<sha>`
# and both contain 0.16.0, so the control plane carries two rows asserting a
# version their own artifact does not have. A name that implies a fact is not the
# fact.
#
# This is not read at runtime. It exists so the build can check the tag against
# the contents (see `verify-framework-label` in infra/cloudbuild-runtime.yaml) and
# a mistagged image fails its own build instead of becoming a false row.
RUN node -e "const v=require('/app/node_modules/@rebasepro/server/package.json').version; require('fs').writeFileSync('/app/.framework-version', v); console.log('framework version: '+v)"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "./entrypoint.mjs"]
