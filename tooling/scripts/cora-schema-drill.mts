/**
 * The 0.39 ↔ 0.40 drill with REAL runtimes on both sides, which the e2e suite
 * cannot do (it has only this tree's code). Needs Docker and a built detached
 * worktree of the 0.39 release commit.
 *
 *     TSX_TSCONFIG_PATH=tsconfig.typecheck.json node --import tsx \
 *         tooling/scripts/cora-schema-drill.mts --old-tree <path to the 0.39 worktree>
 *
 * 1. a throwaway Postgres, Cloud-shaped (`app` without CREATEROLE, the 0.39
 *    roles and the 0.40 roles created by a superuser), restored from
 *    `boot-baselines/v0.39.0`;
 * 2. this tree boots it: the database moves to `cora`;
 * 3. the 0.39 tree boots it: it must refuse, and create nothing;
 * 4. `cora db schema-rename --revert` (this tree's module);
 * 5. the 0.39 tree boots it: it must come up, on its own data;
 * 6. this tree boots it again: forward once more.
 *
 * Prints each step and exits non-zero on the first one that does not hold.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const oldIndex = args.indexOf("--old-tree");
const OLD = oldIndex === -1 ? undefined : path.resolve(args[oldIndex + 1]);
if (!OLD || !fs.existsSync(path.join(OLD, "packages/server-postgres"))) {
    console.error("usage: cora-schema-drill.mts --old-tree <path to a built 0.39 worktree>");
    process.exit(2);
}
const fromPackage = createRequire(path.join(ROOT, "packages/server-postgres/package.json"));
const pg = (await import(pathToFileURL(fromPackage.resolve("pg")).href)).default;
const { startPgContainer, stopPgContainer } = await import(`${ROOT}/packages/server-postgres/test/e2e/pg-setup.ts`);
const { coraRolesSetupSql } = await import(`${ROOT}/packages/server-postgres/src/security/legacy-roles.ts`);
const { revertCoraSchema } = await import(`${ROOT}/packages/server-postgres/src/schema/legacy-schema.ts`);

const BASELINE = path.join(ROOT, "packages/server-postgres/test/e2e/boot-baselines/v0.39.0");
for (const file of ["boot-against.mts", "boot-baseline-fixture.mts"]) {
    fs.copyFileSync(path.join(ROOT, "tooling/scripts", file), path.join(OLD, "tooling/scripts", file));
}

let failed = false;
const step = (ok: boolean, message: string) => {
    console.log(`${ok ? "✓" : "✗"} ${message}`);
    if (!ok) failed = true;
};

const container = await startPgContainer();
try {
    const psql = (database: string, sql: string) => execFileSync("docker",
        ["exec", "-i", container.containerName, "psql", "-U", "rebase", "-d", database, "-v", "ON_ERROR_STOP=1", "-q"],
        { input: sql });
    psql("rebase", "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEROLE NOCREATEDB");
    psql("rebase", fs.readFileSync(path.join(BASELINE, "roles.sql"), "utf8"));
    psql("rebase", "CREATE DATABASE tenant OWNER app");
    psql("tenant", fs.readFileSync(path.join(BASELINE, "database.sql"), "utf8"));
    psql("tenant", coraRolesSetupSql("app"));
    const url = new URL(container.connectionString);
    url.pathname = "/tenant";
    url.username = "app";
    url.password = "app";

    const one = async (sql: string) => {
        const client = new pg.Client({ connectionString: url.toString() });
        await client.connect();
        try { return (await client.query(sql)).rows[0]; } finally { await client.end(); }
    };
    const bootTree = (tree: string) => spawnSync(process.execPath,
        ["--import", "tsx", "tooling/scripts/boot-against.mts", "--database-url", url.toString()],
        { cwd: tree, env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.typecheck.json" }, encoding: "utf8" });

    let run = bootTree(ROOT);
    step(run.status === 0, "0.40 boots the 0.39 database");
    let state = await one(`SELECT to_regclass('cora.users') IS NOT NULL AS cora_users,
        (SELECT count(*)::int FROM pg_class WHERE relnamespace = to_regnamespace('rebase') AND relkind IN ('r','p')) AS rebase_tables`);
    step(state.cora_users === true && state.rebase_tables === 0, "the database is on cora, and rebase holds no table");

    run = bootTree(OLD);
    const refusal = `${run.stderr}\n${run.stdout}`.match(/\[boot-against\] refused: (.*)/)?.[1] ?? "";
    step(run.status !== 0, `0.39 refuses to boot the moved database (${refusal.slice(0, 160)})`);
    state = await one(`SELECT (SELECT count(*)::int FROM pg_class WHERE relnamespace = to_regnamespace('rebase') AND relkind IN ('r','p')) AS rebase_tables,
        (SELECT count(*)::int FROM cora.users) AS users`);
    step(state.rebase_tables === 0 && state.users === 3, "and created nothing: no table in rebase, the 3 users still in cora");

    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    const reverted = await revertCoraSchema(async (text: string) => (await client.query(text)).rows);
    await client.end();
    step(reverted.reverted, "cora db schema-rename --revert moves it back");

    run = bootTree(OLD);
    step(run.status === 0, `0.39 boots the reverted database${run.status === 0 ? "" : `: ${run.stderr.slice(-400)}`}`);
    state = await one("SELECT (SELECT count(*)::int FROM rebase.users) AS users, to_regnamespace('cora') IS NULL AS no_cora");
    step(state.users === 3 && state.no_cora === true, "on its own data: 3 users in rebase, no cora schema");

    run = bootTree(ROOT);
    step(run.status === 0, "0.40 boots it again");
    state = await one("SELECT (SELECT count(*)::int FROM cora.users) AS users");
    step(state.users === 3, "forward once more, 3 users in cora");
} finally {
    await stopPgContainer(container.containerName);
}
process.exit(failed ? 1 : 0);
