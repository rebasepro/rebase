/**
 * The first run `corabase init` prints — and nothing else.
 *
 * ## Why this file exists next to `templates.test.ts`
 *
 * Every other e2e here scaffolds with `--database-url` pointed at a throwaway
 * Postgres container and runs `corabase db push` before booting. That is a real
 * path, but it is not the one a new project takes: `corabase init` leaves
 * `DATABASE_URL` commented out on purpose, so `corabase dev` starts the managed
 * PGlite database, and the next steps it prints are `install` then `run dev` —
 * no container, no push.
 *
 * The gap between the tested path and the documented one hid a total failure of
 * the quickstart, in the worst shape a first run can have: **the database was
 * fine**. Boot created every table through the additive ensure, registration
 * worked, the admin panel loaded — and every `GET /api/data/*` answered 500,
 * because the driver looks a table up in `backend/src/schema.generated.ts`,
 * which the scaffold then shipped as `export const tables = {}`. On the container path
 * `db push` rewrote that file as step one of three. On this path nothing did.
 * Nothing in the suite noticed, because nothing in the suite took this path.
 *
 * So: no container, no push, no flags. This is the quickstart, executed.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { execa } from "execa";
import pg from "pg";
import {
    cliBin,
    getCleanEnv,
    assertPackagesBuilt,
    linkLocalPackages,
    startBackend,
    stopBackend,
    claimFirstAdmin,
    readEnvVar,
    writeRow,
    readRows,
    type RunningBackend
} from "./helpers.js";

const env = getCleanEnv();

let tempDir: string;
let projectDir: string;
let backend: RunningBackend | undefined;
let admin: { uid: string; roles: string[]; accessToken: string; needsSetupBefore: boolean };
/** `backend/src/schema.generated.ts` as the scaffold shipped it, before `dev` ran. */
let shippedSchema = "";

beforeAll(async () => {
    // The scaffold consumes these as built output; an unbuilt tree tests old code.
    assertPackagesBuilt();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-first-run-e2e-"));

    // No --database-url. That single omission is what puts this on the managed
    // path, and it is the whole point of the file — a `--database-url` added
    // here for any reason silently turns this back into a duplicate of
    // templates.test.ts.
    await execa("node", [cliBin, "init", "myapp", "--yes", "--template", "blog"], {
        cwd: tempDir,
        env
    });

    projectDir = path.join(tempDir, "myapp");
    shippedSchema = fs.readFileSync(path.join(projectDir, "backend", "src", "schema.generated.ts"), "utf8");

    linkLocalPackages(projectDir);
    await execa("pnpm", ["install"], { cwd: projectDir, env });

    // `corabase dev --backend-only`, exactly as the printed next steps say — and
    // nothing between it and the install.
    backend = await startBackend(projectDir, env);
    // Registered, exactly as the quickstart's "First Login" says — and with
    // `CORABASE_ADMIN_EMAIL`/`_PASSWORD` sitting in the `.env` `init` just wrote.
    // Both halves matter: this is the documented path, *and* it has to keep
    // working while the production seed's variables are present, because they
    // always are. For a while it did not — the seed ran in development too, the
    // table was no longer empty when the reader arrived, and step 3 of the
    // quickstart handed out an account with `roles: []`.
    admin = await claimFirstAdmin(backend.baseUrl);
}, 900_000);

afterAll(async () => {
    await stopBackend(backend);

    // The managed database is spawned detached and unref'd on purpose, so that
    // the next `corabase dev` reuses it — which means killing the dev server does
    // NOT reap it. Without this the suite leaves a PGlite daemon holding a port
    // and a data directory that the rm below then deletes underneath it.
    if (projectDir) {
        await execa("node", [cliBin, "db", "stop"], { cwd: projectDir, env, reject: false });
    }
    if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}, 120_000);

describe("the documented first run", () => {
    it("takes the managed database, with no Docker and no push", () => {
        // Pins the path under test. If the default ever becomes a container
        // again, this says so here rather than letting the rest of the file
        // quietly re-test what templates.test.ts already covers.
        expect(fs.existsSync(path.join(projectDir, ".rebase", "pgdata"))).toBe(true);
        expect(backend?.output()).toContain("managed development database");
    });

    it("regenerates exactly the schema the scaffold ships", () => {
        // The scaffold ships each preset's real generated schema, so the
        // regeneration `dev` runs before anything else must rewrite nothing.
        // When it did — a 13-line stub became the 127-line schema — the file
        // was dirty before the user had touched anything, and the Studio's
        // first schema edit was refused with SCHEMA_EDIT_DIRTY_TREE.
        expect(shippedSchema).not.toContain("export const tables = {}");

        const generated = fs.readFileSync(
            path.join(projectDir, "backend", "src", "schema.generated.ts"),
            "utf8"
        );
        expect(generated).toBe(shippedSchema);
        expect(generated).toContain("posts");
    });

    it("reads a collection", async () => {
        // The assertion the whole file is for. This was a 500 on a project that
        // had done nothing wrong, with a valid admin token and a healthy database.
        const read = await readRows(backend!.baseUrl, admin.accessToken, "posts");
        expect(read.status).toBe(200);
        expect(read.rows).toEqual([]);
    });

    it("writes a row and reads it back", async () => {
        // A 200 on an empty collection can be produced by a driver that knows
        // nothing about the table, so round-trip an actual row.
        const write = await writeRow(backend!.baseUrl, admin.accessToken, "posts", {
            title: "Hello from the first run",
            content: "Written by the e2e suite.",
            status: "published"
        });
        expect(write.status).toBe(201);

        const read = await readRows(backend!.baseUrl, admin.accessToken, "posts");
        expect(read.status).toBe(200);
        expect(read.rows.map(r => r.title)).toContain("Hello from the first run");
    });

    it("typechecks at the project root, and in backend/ and frontend/ on their own", async () => {
        // The root had no tsconfig, so `tsc --noEmit` there printed tsc's help
        // and exited 0 — a green check of nothing, while `scripts/` was in no
        // program at all. It now compiles `scripts/`, and fails on a type error
        // there. Each workspace compiles itself with its own tsconfig.
        for (const dir of [".", "backend", "frontend"]) {
            const tsc = await execa("pnpm", ["exec", "tsc", "--noEmit"], { cwd: path.join(projectDir, dir), env, reject: false });
            expect(tsc.exitCode, `${dir}: ${tsc.stdout}${tsc.stderr}`).toBe(0);
        }
        const listed = await execa("pnpm", ["exec", "tsc", "--noEmit", "--listFilesOnly"], { cwd: projectDir, env });
        expect(listed.stdout).toContain(path.join("scripts", "example.ts"));
    });

    it("hands the first registered account the admin role, as the quickstart says", () => {
        // The precondition the rule rests on: an empty user table when the
        // reader arrives. Asserting the role alone would still pass if some
        // other account had already claimed the window and this one was merely
        // second — which is precisely the failure that shipped.
        expect(admin.needsSetupBefore).toBe(true);
        expect(admin.roles).toContain("admin");
    });

    it("ignores the production admin seed here, with both variables set", () => {
        // `init` writes CORABASE_ADMIN_EMAIL and a generated password into `.env`
        // for the compose stack, which runs NODE_ENV=production. `corabase dev`
        // reads the same file. Asserting they are present is what makes the
        // test above mean something: the window stayed open *despite* them.
        expect(readEnvVar(projectDir, "CORABASE_ADMIN_EMAIL")).toBeTruthy();
        expect(readEnvVar(projectDir, "CORABASE_ADMIN_PASSWORD")).toBeTruthy();

        // And said so, rather than leaving the operator to wonder why the
        // account they named is not there.
        expect(backend?.output()).toContain("CORABASE_ADMIN_EMAIL");
    });
});

// Before `db push`, which edits the schema and so restarts the backend under
// these checks.
describe("the app's MCP server, on the first run", () => {
    // The server names itself `localhost`, its own loopback name; the suite
    // reaches it at 127.0.0.1. Same server, same port.
    const own = () => `http://localhost:${new URL(backend?.baseUrl ?? "http://x").port}`;

    it("is on under `corabase dev`, at the server's own address, with nothing configured", async () => {
        // `corabase dev` switches `/mcp` on and the server names its own loopback
        // address, so an AI client can connect without CORABASE_PUBLIC_URL. On
        // the managed database too: the OAuth tables have to be created there.
        const res = await fetch(`${backend?.baseUrl}/.well-known/oauth-protected-resource/mcp`);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            resource: `${own()}/mcp`,
            authorization_servers: [own()]
        });
        // The endpoint answers with the challenge a client follows to sign in.
        const mcp = await fetch(`${backend?.baseUrl}/mcp`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
        expect(mcp.status).toBe(401);
        expect(mcp.headers.get("www-authenticate")).toContain(`${own()}/.well-known/oauth-protected-resource/mcp`);
    });

    it("tells `corabase dev` it mounted, which is what puts it in the banner", () => {
        // `--backend-only` on a project with an admin app prints no summary
        // box, so the box itself is unit-tested (`mcpBannerLines`); this is
        // the line it is built from, arriving through the real child process.
        expect(backend?.output()).toContain("MCP endpoint mounted at /mcp");
    });

    it("`corabase mcp url` finds it from the project, and `connect --print` hands every client the same URL", async () => {
        const url = await execa("node", [cliBin, "mcp", "url", "--json"], { cwd: projectDir, env, reject: false });
        expect(url.exitCode).toBe(0);
        expect(JSON.parse(url.stdout)).toEqual({ url: `${own()}/mcp` });

        const printed = await execa("node", [cliBin, "mcp", "connect", "--print", "--json"], { cwd: projectDir, env, reject: false });
        expect(printed.exitCode).toBe(0);
        expect(JSON.parse(printed.stdout)).toMatchObject({
            name: "myapp-local",
            url: `${own()}/mcp`,
            clients: {
                "claude-code": { kind: "run", args: ["mcp", "add", "--transport", "http", "myapp-local", `${own()}/mcp`] },
                claude: { kind: "unreachable" }
            }
        });
    });
});

describe("corabase db push on the managed database", () => {
    it("plans against a throwaway second PGlite, and can drop what boot only adds", async () => {
        // Atlas plans a diff by replaying into a second empty database; PGlite
        // serves exactly one, so `CREATE DATABASE` succeeds without creating
        // anything and Atlas ended up comparing the database with itself. The
        // command was refused here — and with it every way to drop, rename or
        // narrow a column on the managed database. It now starts a throwaway
        // in-memory PGlite for Atlas, with the dev server still running.
        const first = await execa("node", [cliBin, "db", "push"], { cwd: projectDir, env, reject: false });
        const firstOutput = `${first.stdout}\n${first.stderr}`;
        expect(firstOutput).toContain("completed successfully");
        expect(first.exitCode).toBe(0);
        // The two errors it used to produce, and the refusal that replaced them.
        expect(firstOutput).not.toContain("SSL is not enabled");
        expect(firstOutput).not.toContain("not clean");
        expect(firstOutput).not.toContain("does not work on the managed development database");

        // A column no collection declares: boot leaves it, a push plans its
        // drop — and the destructive gate still stands in the way.
        const { stdout: url } = await execa("node", [cliBin, "db", "url"], { cwd: projectDir, env });
        const client = new pg.Client({ connectionString: url.trim() });
        await client.connect();
        try {
            await client.query("ALTER TABLE posts ADD COLUMN stray_note text");
        } finally {
            await client.end();
        }
        const gated = await execa("node", [cliBin, "db", "push"], { cwd: projectDir, env, reject: false });
        const gatedOutput = `${gated.stdout}\n${gated.stderr}`;
        expect(gatedOutput).toMatch(/DROP COLUMN "stray_note"/);
        expect(gated.exitCode).not.toBe(0);
    });
});
