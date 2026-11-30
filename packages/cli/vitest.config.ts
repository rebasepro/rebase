import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Nothing this suite runs may reach the telemetry collector.
 *
 * Several tests spawn the real `bin/rebase.js` — `bin-output.test.ts` runs
 * `rebase status extra` five times to prove stderr carries no ANSI escapes —
 * and a spawned CLI inherits this process's environment, consults the
 * developer's own `~/.rebase/telemetry.json`, and posts to production. On a
 * machine that has opted in, one `pnpm test` wrote five `cli.error` rows
 * recording a command nobody typed. The `CI` guard in `suppressionReason`
 * covers the build runners; it does not cover a laptop, which is where this
 * suite is run most.
 *
 * Set here rather than in each spawning test, because the next test to spawn
 * the binary should not have to know this. The four telemetry test files
 * `delete` this variable in their own `beforeEach` — they manage the whole
 * environment deliberately — so nothing here weakens what they assert.
 */
// REBASE_ROOT_RULES: some suites scaffold inside this repository, and a
// scaffold below a repository root writes into that root's CLAUDE.md and AGENTS.md.
// REBASE_NO_UPDATE_CHECK: a spawned CLI would otherwise ask the npm registry
// for dist-tags in the background, and end its stderr with "Corabase X is out"
// whenever the developer's ~/.rebase/release-check.json says so.
export const TEST_ENV = { REBASE_TELEMETRY_DISABLED: "1", REBASE_ROOT_RULES: "0", REBASE_NO_UPDATE_CHECK: "1" };

/**
 * `@rebasepro/<name>` → `packages/<name>/src/index.ts`, for every workspace
 * package this one depends on, directly or through another, that has one — read from `package.json`, not
 * listed here, which is how `server-postgres/vitest.e2e.config.ts` does it and
 * why its list stopped drifting.
 *
 * Without it every suite here imported `@rebasepro/types`, `/server`,
 * `/codegen` and `/server-postgres` through their `exports`, which point at
 * `dist`: a change to `packages/types` plus a CLI test checked the LAST BUILD.
 * In a fresh worktree the integration suite failed outright ("Failed to resolve
 * entry for package @rebasepro/types"), and with the primary checkout's `dist`
 * linked in it passed against that build — so a mutation in the source survived,
 * and the CLI e2e passed locally against a `dist` from before the commit it was
 * failing on in CI.
 *
 * Exact match only: a string key would also rewrite `@rebasepro/server/functions`
 * into `…/server/src/index.ts/functions`. A subpath entry point is left to normal
 * resolution (its `dist`). And this reaches only what vitest loads — a test that
 * spawns `bin/rebase.js` runs the built CLI, which is what the e2e is for.
 */
export function workspaceSourceAliases(): { find: RegExp; replacement: string }[] {
    // Transitively: `@rebasepro/codegen`'s source imports `@rebasepro/common`,
    // and left to normal resolution that import reached common's `dist` —
    // so a codegen change that moved a helper into common ran the CLI suite
    // against the last build of common, which did not have it.
    const seen = new Set<string>();
    const pending = ["cli"];
    while (pending.length > 0) {
        const dir = pending.pop()!;
        const manifestUrl = new URL(`../${dir}/package.json`, import.meta.url);
        if (!existsSync(manifestUrl)) continue;
        const manifest = JSON.parse(readFileSync(manifestUrl, "utf8")) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
            peerDependencies?: Record<string, string>;
        };
        const declared = dir === "cli"
            ? [manifest.dependencies, manifest.devDependencies]
            : [manifest.dependencies, manifest.peerDependencies];
        for (const [name, range] of declared.flatMap((deps) => Object.entries(deps ?? {}))) {
            if (!name.startsWith("@rebasepro/") || !range.startsWith("workspace:") || seen.has(name)) continue;
            seen.add(name);
            pending.push(name.slice("@rebasepro/".length));
        }
    }
    return [...seen]
        .map((name) => ({
            name,
            source: fileURLToPath(new URL(`../${name.slice("@rebasepro/".length)}/src/index.ts`, import.meta.url))
        }))
        // `@rebasepro/agent-skills` lives under tooling/ and ships markdown, not a
        // TypeScript entry; it has no source to point at.
        .filter(({ source }) => existsSync(source))
        .flatMap(({ name, source }) => [
            // `@rebasepro/server/schema` is what a project's schema files
            // import; it is a subpath with a source entry of its own.
            ...(name === "@rebasepro/server"
                ? [{ find: /^@rebasepro\/server\/schema$/, replacement: fileURLToPath(new URL("../server/src/schema/index.ts", import.meta.url)) }]
                : []),
            // `@rebasepro/common/migrate` is the codemod's core: the legacy
            // model and the lift.
            ...(name === "@rebasepro/common"
                ? [{ find: /^@rebasepro\/common\/migrate$/, replacement: fileURLToPath(new URL("../common/src/migrate/index.ts", import.meta.url)) }]
                : []),
            { find: new RegExp(`^${name}$`), replacement: source }
        ]);
}

export default defineConfig({
    test: {
        // At most four workers (vitest's default is one per core); see
        // packages/server/jest.config.cjs. An explicit --maxWorkers still wins.
        maxWorkers: 4,
        globals: true,
        environment: "node",
        env: TEST_ENV,
        include: ["src/**/*.test.ts"],
        // The DB-backed suite runs under vitest.integration.config.ts. It is
        // excluded here because those tests start real databases, and the CPU
        // they take made unrelated fast tests time out on contention alone.
        exclude: ["**/node_modules/**", "src/**/*.integration.test.ts"],
        testTimeout: 15_000
    },
    resolve: { alias: workspaceSourceAliases() }
});
