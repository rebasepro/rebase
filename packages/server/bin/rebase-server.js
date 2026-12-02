#!/usr/bin/env node
/**
 * The Corabase runtime entrypoint.
 *
 * Runs a built project bundle. This is what the official runtime image
 * executes, and what a self-hosted deployment runs directly:
 *
 *     corabase-server ./dist-bundle
 *     CORABASE_BUNDLE=/bundle corabase-server
 *
 * `rebase-server`, its name before the rename to Corabase, is the same program:
 * both bins run this file. The file keeps the old name for now because
 * `src/boot/esm-resolve-cache.test.ts` reads it by that path.
 *
 * The bundle is the project; this process is the engine. Keeping them separate
 * is what allows the engine to be upgraded — a security patch, a performance
 * fix — without rebuilding anyone's application.
 */
import { installEsmResolveCache } from "../dist/esm-resolve-cache.js";

const args = process.argv.slice(2);

if (args[0] === "--help" || args[0] === "-h") {
    console.log(`
corabase-server — run a built Corabase project bundle

Usage:
  corabase-server [bundle-dir]

Arguments:
  bundle-dir            Path to the bundle. Defaults to $CORABASE_BUNDLE, then ./dist-bundle

Key environment variables:
  NODE_ENV              "production" for a deployment. It closes the first-admin
                        window, requires CORS_ORIGINS, refuses local file
                        storage and turns the OpenAPI docs off
  DATABASE_URL          Connection string for the default database (required)
  ALLOW_LOCALHOST_IN_PRODUCTION  "true" when the database (or any other
                        service a variable names) runs on this same machine.
                        Production refuses localhost addresses without it
  JWT_SECRET            Signing secret, >=32 chars (required in production)
  CORABASE_SERVICE_KEY    Server-to-server credential that bypasses row-level
                        security. Treat it like a database superuser password
  PORT                  Port to bind (default 3001)
  CORS_ORIGINS          Comma-separated allowed origins (required in production)
  CORABASE_ADMIN_EMAIL    The first admin account, created once while the user
  CORABASE_ADMIN_PASSWORD table is empty (>=12 chars). In production the first
                        account to register is NOT promoted, so without these
                        a fresh deployment has no way in
  DISABLE_SELF_REGISTRATION  "true" to refuse sign-ups outright
  CORABASE_METRICS        "true" to expose Prometheus metrics at /metrics
  CORABASE_MIGRATE_ON_BOOT  none | ensure (default). "ensure" creates missing
                        tables and columns at boot, INCLUDING your schema's,
                        additively, and applies their row-level security. It
                        never alters, drops or narrows: those go through
                        'cora db push' from a checkout

Additional databases and buckets are configured by suffixing the variable with
the source key, e.g. DATABASE_URL__ANALYTICS or S3_BUCKET__MEDIA.

Docs: https://corabase.dev/docs/deployment/self-hosting/
`.trim());
    process.exit(0);
}

if (args[0] === "--version" || args[0] === "-v") {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { dirname, join } = await import("node:path");
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
    console.log(pkg.version);
    process.exit(0);
}

// Installed before the server is imported, so its own module graph resolves
// through the cache too. `runFromBundle` installs it as well; this only starts
// it earlier. The server is imported dynamically for that reason: a static
// import would be loaded before this line runs.
installEsmResolveCache();
const { runFromBundle } = await import("../dist/index.es.js");
await runFromBundle({ bundleDir: args[0] });
