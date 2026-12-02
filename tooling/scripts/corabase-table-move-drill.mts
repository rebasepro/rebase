/**
 * The table move (`cora` → `corabase`) with REAL runtimes on the old side: a
 * release installed from npm, which the e2e suite cannot run (it has only this
 * tree's code). Needs Docker, a cached `postgres:17` image, and npm.
 *
 *     TSX_TSCONFIG_PATH=tsconfig.typecheck.json node --import tsx \
 *         tooling/scripts/corabase-table-move-drill.mts --from 0.41.0 [--npm-dir <dir>]
 *
 * `--from 0.41.0` (tables in `cora`) or `--from 0.39.0` (everything in
 * `rebase`, so both moves). `--npm-dir` is where that release is installed
 * (`npm install @corabase/server@<v> @corabase/server-postgres@<v> hono
 * @hono/node-server pg`), made when missing.
 *
 * 1. a throwaway Postgres 17, Cloud-shaped: `app` owns the database and may not
 *    create roles; a superuser creates the framework roles first;
 * 2. the old release serves it: three users register, sign in, and write notes
 *    of their own (a table declared in the framework's schema) through the API;
 * 3. this tree boots beside it, while it still serves — the move runs;
 * 4. checked: where every table is, the stamp, the policies, the row counts,
 *    sign-in on this tree, and the old process still signing in, reading and
 *    writing through the compatibility views; `cora.users` / `rebase.users`
 *    SQL as the request role;
 * 5. the old release boots again: it must refuse and change nothing;
 * 6. `cora db schema-rename --revert` (this tree), once per step back, and the
 *    old release boots and signs in on its own data;
 * 7. this tree boots again: forward once more.
 *
 * Prints each step and exits non-zero on the first one that does not hold.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const flag = (name: string) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
};
const FROM = flag("--from") ?? "0.41.0";
if (!["0.41.0", "0.40.0", "0.39.0"].includes(FROM)) {
    console.error("usage: corabase-table-move-drill.mts --from <0.41.0|0.40.0|0.39.0> [--npm-dir <dir>]");
    process.exit(2);
}
const LEGACY = FROM === "0.39.0";
const OLD_SCHEMA = LEGACY ? "rebase" : "cora";
const NPM_DIR = path.resolve(flag("--npm-dir") ?? path.join(os.tmpdir(), `corabase-drill-${FROM}`));

const fromPackage = createRequire(path.join(ROOT, "packages/server-postgres/package.json"));
const pg = (await import(pathToFileURL(fromPackage.resolve("pg")).href)).default;
const { coraRolesSetupSql } = await import(`${ROOT}/packages/server-postgres/src/security/legacy-roles.ts`);

let failed = false;
const step = (ok: boolean, message: string, detail?: unknown) => {
    console.log(`${ok ? "✓" : "✗"} ${message}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
    if (!ok) failed = true;
};

if (!fs.existsSync(path.join(NPM_DIR, "node_modules/@corabase/server-postgres/package.json"))) {
    fs.mkdirSync(NPM_DIR, { recursive: true });
    fs.writeFileSync(path.join(NPM_DIR, "package.json"), JSON.stringify({ name: "corabase-drill", private: true, type: "module" }));
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error",
        `@corabase/server@${FROM}`, `@corabase/server-postgres@${FROM}`, "hono@4", "@hono/node-server@1", "pg"], { cwd: NPM_DIR, stdio: "inherit" });
}

const freePort = () => new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
});

const container = `corabase-table-move-drill-${process.pid}`;
const pgPort = await freePort();
execFileSync("docker", ["run", "-d", "--rm", "--name", container, "-e", "POSTGRES_PASSWORD=drill", "-e", "POSTGRES_USER=drill",
    "-p", `127.0.0.1:${pgPort}:5432`, "postgres:17"], { stdio: "ignore" });
const children: ChildProcess[] = [];
try {
    const superuser = `postgresql://drill:drill@127.0.0.1:${pgPort}/postgres`;
    for (let i = 0; ; i++) {
        const ready = spawnSync("docker", ["exec", container, "pg_isready", "-U", "drill", "-d", "postgres"]);
        if (ready.status === 0 && await new pg.Client({ connectionString: superuser }).connect().then(() => true, () => false)) break;
        if (i > 60) throw new Error("Postgres did not start");
        await new Promise((r) => setTimeout(r, 1000));
    }
    const psql = (database: string, sql: string) => execFileSync("docker",
        ["exec", "-i", container, "psql", "-U", "drill", "-d", database, "-v", "ON_ERROR_STOP=1", "-q"], { input: sql });
    psql("postgres", "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEROLE NOCREATEDB");
    psql("postgres", "CREATE DATABASE tenant OWNER app");
    if (LEGACY) psql("tenant", fs.readFileSync(path.join(ROOT, "packages/server-postgres/test/e2e/boot-baselines/v0.39.0/roles.sql"), "utf8"));
    psql("tenant", coraRolesSetupSql("app"));
    const tenant = `postgresql://app:app@127.0.0.1:${pgPort}/tenant`;
    const tenantAsSuperuser = `postgresql://drill:drill@127.0.0.1:${pgPort}/tenant`;

    const sql = async (text: string, params: unknown[] = [], url = tenantAsSuperuser) => {
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        try { return (await client.query(text, params)).rows as Record<string, unknown>[]; } finally { await client.end(); }
    };

    /** Start a runtime; resolves once it serves, or with its refusal. */
    const runtime = async (which: "old" | "new", port: number): Promise<{ child: ChildProcess; refused?: string; ms: number }> => {
        const script = path.join(ROOT, "tooling/scripts/table-move-drill-runtime.mjs");
        const runArgs = which === "old"
            ? [script, "--database-url", tenant, "--port", String(port), "--schema", OLD_SCHEMA, "--packages", NPM_DIR]
            : ["--import", "tsx", script, "--database-url", tenant, "--port", String(port), "--schema", "corabase"];
        const started = Date.now();
        const child = spawn(process.execPath, runArgs, {
            cwd: ROOT,
            env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.typecheck.json", NODE_ENV: "production", LOG_LEVEL: "warn" },
            stdio: ["ignore", "pipe", "pipe"]
        });
        children.push(child);
        let log = "";
        return new Promise((resolve) => {
            const onData = (chunk: Buffer) => {
                log += chunk.toString();
                const refused = /\[drill-runtime\] refused: (.*)/.exec(log);
                if (refused) resolve({ child, refused: refused[1], ms: Date.now() - started });
                else if (log.includes("[drill-runtime] listening")) resolve({ child, ms: Date.now() - started });
            };
            child.stdout?.on("data", onData);
            child.stderr?.on("data", onData);
            child.on("exit", () => resolve({ child, refused: log.slice(-800) || "exited", ms: Date.now() - started }));
        });
    };
    const stop = async (child: ChildProcess) => {
        if (child.exitCode !== null) return;
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
    };
    const http = async (port: number, method: string, route: string, body?: unknown, token?: string) => {
        const res = await fetch(`http://127.0.0.1:${port}${route}`, {
            method,
            headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const text = await res.text();
        let json: unknown;
        try { json = JSON.parse(text); } catch { json = text; }
        return { status: res.status, json };
    };
    const tokenOf = (json: unknown): string | undefined => {
        const tokens = typeof json === "object" && json !== null && "tokens" in json ? json.tokens : undefined;
        return typeof tokens === "object" && tokens !== null && "accessToken" in tokens && typeof tokens.accessToken === "string" ? tokens.accessToken : undefined;
    };
    const people = ["ada", "grace", "edsger"].map((name) => ({ email: `${name}@example.com`, password: `${name}-Password-123!` }));
    const signIn = async (port: number) => Promise.all(people.map(async (p) => tokenOf((await http(port, "POST", "/api/auth/login", p)).json)));
    const counts = async () => {
        const [row] = await sql(`SELECT
            (SELECT count(*)::int FROM ${LEGACY ? "rebase" : "cora"}.users) AS users_old_name,
            (SELECT count(*)::int FROM public.posts) AS posts,
            to_regclass('corabase.users') IS NOT NULL AS moved`);
        const where = row.moved === true ? "corabase" : OLD_SCHEMA;
        const [n] = await sql(`SELECT (SELECT count(*)::int FROM ${where}.users) AS users, (SELECT count(*)::int FROM ${where}.notes) AS notes,
            (SELECT count(*)::int FROM ${where}.refresh_tokens) AS refresh_tokens`);
        return { ...n, posts: row.posts };
    };

    // ── 2. the old release serves, and is used ─────────────────────────
    const oldPort = await freePort();
    const old = await runtime("old", oldPort);
    step(!old.refused, `${FROM} boots a fresh database (${old.ms} ms)`, old.refused);
    for (const p of people) {
        const res = await http(oldPort, "POST", "/api/auth/register", p);
        step(res.status === 200 || res.status === 201, `${FROM}: ${p.email} registers`, res.status >= 300 ? res : res.status);
    }
    const oldTokens = await signIn(oldPort);
    step(oldTokens.every(Boolean), `${FROM}: every user signs in`);
    for (const [i, token] of oldTokens.entries()) {
        const uid = (await sql(`SELECT id::text AS id FROM ${OLD_SCHEMA}.users WHERE email = $1`, [people[i].email]))[0]?.id;
        for (const body of ["first", "second"]) {
            const res = await http(oldPort, "POST", "/api/data/notes", { ownerId: uid, body: `${people[i].email} ${body}` }, token);
            if (res.status >= 300) step(false, `${FROM}: a note written through the API`, res);
        }
    }
    await sql("INSERT INTO public.posts (title) VALUES ('hello'), ('world')");
    const before = await counts();
    step(before.users === 3 && before.notes === 6, `${FROM}: rows in place`, before);

    // ── 3. this tree boots beside it ───────────────────────────────────
    const newPort = await freePort();
    const next = await runtime("new", newPort);
    step(!next.refused, `this tree boots while ${FROM} still serves (${next.ms} ms, the move included)`, next.refused);

    // ── 4. checked ─────────────────────────────────────────────────────
    const [layout] = await sql(`SELECT
        (SELECT count(*)::int FROM pg_class WHERE relnamespace = 'corabase'::regnamespace AND relkind IN ('r','p')) AS corabase_tables,
        (SELECT count(*)::int FROM pg_class WHERE relnamespace = 'cora'::regnamespace AND relkind IN ('r','p')) AS cora_tables,
        (SELECT count(*)::int FROM pg_class WHERE relnamespace = 'cora'::regnamespace AND relkind = 'v') AS cora_views,
        (SELECT count(*)::int FROM pg_proc WHERE pronamespace = 'cora'::regnamespace) AS cora_functions,
        (SELECT count(*)::int FROM pg_proc WHERE pronamespace = 'corabase'::regnamespace) AS corabase_functions,
        (SELECT value FROM corabase.schema_meta WHERE key = 'auth_schema_version') AS stamp`);
    step(Number(layout.cora_tables) === 0 && Number(layout.corabase_tables) > 10 && Number(layout.corabase_functions) === 0
        && Number(layout.cora_functions) > 5 && layout.stamp === "4", "tables in corabase, functions in cora, stamp 4", layout);
    const policies = await sql(`SELECT schemaname, tablename, policyname, qual, with_check FROM pg_policies
        WHERE schemaname IN ('corabase', 'cora', 'rebase', 'public') ORDER BY 1, 2, 3`);
    step(policies.every((p) => p.schemaname === "corabase" || p.schemaname === "public")
        && policies.some((p) => p.tablename === "notes" && `${p.qual} ${p.with_check}`.includes("cora.uid()"))
        && policies.every((p) => !/\b(rebase|corabase)\.uid\(/.test(`${p.qual} ${p.with_check}`)),
    "every policy is on a corabase or public table and calls cora.uid()", policies.map((p) => `${p.schemaname}.${p.tablename}.${p.policyname}`));
    const after = await counts();
    step(JSON.stringify({ ...after, refresh_tokens: 0 }) === JSON.stringify({ ...before, refresh_tokens: 0 }), "row counts unchanged", { before, after });
    const newTokens = await signIn(newPort);
    step(newTokens.every(Boolean), "this tree: every user signs in with the password set on the old release");
    const adaNotes = await http(newPort, "GET", "/api/data/notes", undefined, newTokens[0]);
    const listed = (adaNotes.json as { data?: unknown[] })?.data;
    step(adaNotes.status === 200 && Array.isArray(listed) && listed.length === 2, "this tree: a user reads their own notes, and only those", { status: adaNotes.status, n: Array.isArray(listed) ? listed.length : listed });

    // The old process, mid-rollout, through the views.
    const oldAgain = await signIn(oldPort);
    step(oldAgain.every(Boolean), `${FROM}, still running: every user signs in (refresh tokens written through ${OLD_SCHEMA}.refresh_tokens)`);
    const oldRead = await http(oldPort, "GET", "/api/data/notes", undefined, oldAgain[1]);
    const oldListed = (oldRead.json as { data?: unknown[] })?.data;
    step(oldRead.status === 200 && Array.isArray(oldListed) && oldListed.length === 2, `${FROM}, still running: reads its notes through ${OLD_SCHEMA}.notes`, { status: oldRead.status });
    const graceUid = (await sql("SELECT id::text AS id FROM corabase.users WHERE email = 'grace@example.com'"))[0]?.id;
    const oldWrite = await http(oldPort, "POST", "/api/data/notes", { ownerId: graceUid, body: "written by the old process" }, oldAgain[1]);
    const [landed] = await sql("SELECT count(*)::int AS n FROM corabase.notes WHERE body = 'written by the old process'");
    step(oldWrite.status < 300 && landed.n === 1, `${FROM}, still running: writes a note, which lands in corabase.notes`, { status: oldWrite.status });

    // Compatibility SQL, as the request role, under the table's policies.
    const asRole = async (statements: (client: InstanceType<typeof pg.Client>) => Promise<unknown>) => {
        const client = new pg.Client({ connectionString: tenant });
        await client.connect();
        try {
            await client.query("BEGIN");
            await client.query("SET LOCAL ROLE cora_user");
            await client.query("SELECT set_config('app.uid', $1, true), set_config('app.user_roles', 'user', true)", [graceUid]);
            return await statements(client);
        } finally {
            await client.query("ROLLBACK").catch(() => undefined);
            await client.end();
        }
    };
    // `rebase.<table>` exists only where the 0.40 move made it: on a database from 0.39.
    for (const schema of LEGACY ? ["cora", "rebase"] : ["cora"]) {
        const result = await asRole(async (client) => {
            const self = await client.query(`SELECT email FROM ${schema}.users`);
            const mine = await client.query(`SELECT count(*)::int AS n FROM ${schema}.notes`);
            const ins = await client.query(`INSERT INTO ${schema}.notes (owner_id, body) VALUES ($1, 'via ${schema}') RETURNING id`, [graceUid]);
            const upd = await client.query(`UPDATE ${schema}.notes SET body = body || '!' WHERE id = $1 RETURNING body`, [ins.rows[0].id]);
            const del = await client.query(`DELETE FROM ${schema}.notes WHERE id = $1`, [ins.rows[0].id]);
            const foreign = await client.query(`INSERT INTO ${schema}.notes (owner_id, body) VALUES ('someone-else', 'x')`).then(() => "allowed", (e: Error) => e.message);
            return { self: self.rows.map((r) => r.email), mine: mine.rows[0].n, updated: upd.rows[0]?.body, deleted: del.rowCount, foreign };
        });
        step(JSON.stringify(result) === JSON.stringify({ self: ["grace@example.com"], mine: 3, updated: `via ${schema}!`, deleted: 1, foreign: "new row violates row-level security policy for table \"notes\"" }),
            `${schema}.users / ${schema}.notes read and write as cora_user, under the table's policies`, result);
    }

    // ── 5. the old release boots again ─────────────────────────────────
    await stop(old.child);
    // Everything a boot could change: the relations, the function
    // definitions, the policies, the stamp.
    const fingerprint = async () => (await sql(`SELECT
        (SELECT md5(string_agg(c.oid::regclass::text || ':' || c.relkind::text, ',' ORDER BY 1)) FROM pg_class c
         WHERE c.relnamespace IN ('cora'::regnamespace, 'corabase'::regnamespace, 'public'::regnamespace)) AS relations,
        (SELECT md5(string_agg(pg_get_functiondef(p.oid), ',' ORDER BY p.oid::regprocedure::text)) FROM pg_proc p
         WHERE p.pronamespace = 'cora'::regnamespace AND p.prokind IN ('f', 'p')) AS functions,
        (SELECT md5(string_agg(schemaname || tablename || policyname || coalesce(qual, '') || coalesce(with_check, ''), ',' ORDER BY 1)) FROM pg_policies) AS policies,
        (SELECT value FROM corabase.schema_meta WHERE key = 'auth_schema_version') AS stamp`))[0];
    const before5 = await fingerprint();
    const reboot = await runtime("old", await freePort());
    const after5 = await fingerprint();
    const changed = Object.keys(before5).filter((key) => before5[key] !== after5[key]);
    step(Boolean(reboot.refused) && changed.length === 0, `${FROM} booted again refuses, and changes nothing`, { refused: reboot.refused?.slice(0, 240), changed });
    await stop(reboot.child);

    // ── 6. back, one step per run ──────────────────────────────────────
    await stop(next.child);
    const revert = () => spawnSync(process.execPath, ["--import", "tsx", "packages/server-postgres/src/cli.ts", "db", "schema-rename", "--revert", "--yes", "--database-url", tenant],
        { cwd: ROOT, env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.typecheck.json" }, encoding: "utf8" });
    let reverted = revert();
    step(reverted.status === 0 && /cora schema again/.test(reverted.stdout), "cora db schema-rename --revert: the tables are back in cora", reverted.stdout.trim().split("\n").slice(-2));
    if (LEGACY) {
        reverted = revert();
        step(reverted.status === 0 && /rebase schema again/.test(reverted.stdout), "cora db schema-rename --revert, again: back on rebase", reverted.stdout.trim().split("\n").slice(-2));
    }
    const back = await runtime("old", oldPort);
    step(!back.refused, `${FROM} boots the reverted database`, back.refused);
    const backTokens = await signIn(oldPort);
    step(backTokens.every(Boolean), `${FROM}: every user signs in on its own data`);
    const backCounts = await counts();
    step(backCounts.users === 3 && backCounts.notes === 7, `${FROM}: every row is there`, backCounts);
    await stop(back.child);

    // ── 7. forward again ───────────────────────────────────────────────
    const again = await runtime("new", newPort);
    step(!again.refused, `this tree moves it forward again (${again.ms} ms)`, again.refused);
    step((await signIn(newPort)).every(Boolean), "this tree: every user signs in");
    await stop(again.child);
} finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    spawnSync("docker", ["rm", "-f", "-v", container], { stdio: "ignore" });
}
process.exit(failed ? 1 : 0);
