/**
 * The preflight's whole value is in what it *declines* to do, so that is what
 * these assert. A test that only proved it can start a container would pass
 * just as happily on a version that also started one against production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { stripVTControlCharacters } from "util";
import {
    classifyPortPublishers,
    composeDatabaseUrl,
    composeDeclaresDbService,
    composeHostPort,
    composeProjectName,
    ensureDevDatabase,
    parseLoopbackDsn,
    parsePortBindings,
    probeTcp,
    waitForPort,
    waitForQueryable,
    type PortHolder
} from "./dev-preflight";

/**
 * A loopback server that resets the first `resets` connections — what Docker's
 * port proxy does while the container's Postgres is still running initdb — and
 * then speaks just enough of the PostgreSQL wire protocol to answer a query.
 *
 * `resets: Infinity` is a container that never gets there.
 */
async function fakePostgres(options: { resets: number; port?: number; closed?: { open: boolean } }): Promise<{
    port: number;
    connections: () => number;
    close: () => Promise<void>;
}> {
    let connections = 0;
    const sockets = new Set<net.Socket>();
    const int32 = (value: number): Buffer => {
        const buffer = Buffer.alloc(4);
        buffer.writeInt32BE(value);
        return buffer;
    };
    const message = (type: string, body: Buffer): Buffer =>
        Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
    const readyForQuery = message("Z", Buffer.from("I"));

    const server = net.createServer((socket) => {
        connections++;
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => undefined);
        if (connections <= options.resets) {
            socket.resetAndDestroy();
            return;
        }

        let buffered = Buffer.alloc(0);
        let started = false;
        socket.on("data", (chunk: Buffer) => {
            buffered = Buffer.concat([buffered, chunk]);
            for (;;) {
                if (!started) {
                    if (buffered.length < 8) return;
                    const length = buffered.readInt32BE(0);
                    if (buffered.length < length) return;
                    const code = buffered.readInt32BE(4);
                    buffered = buffered.subarray(length);
                    // SSLRequest: "no", and the real startup message follows.
                    if (code === 80877103) {
                        socket.write("N");
                        continue;
                    }
                    // What Postgres answers for a database set to
                    // ALLOW_CONNECTIONS false: FATAL 55000, before any auth.
                    if (options.closed && !options.closed.open) {
                        const field = (code: string, value: string) => Buffer.from(`${code}${value}\0`);
                        socket.end(message("E", Buffer.concat([
                            field("S", "FATAL"),
                            field("V", "FATAL"),
                            field("C", "55000"),
                            field("M", 'database "db" is not currently accepting connections'),
                            Buffer.from("\0")
                        ])));
                        return;
                    }
                    started = true;
                    socket.write(Buffer.concat([message("R", int32(0)), readyForQuery]));
                    continue;
                }
                if (buffered.length < 5) return;
                const type = String.fromCharCode(buffered[0]);
                const length = buffered.readInt32BE(1);
                if (buffered.length < length + 1) return;
                buffered = buffered.subarray(length + 1);
                if (type === "Q") {
                    socket.write(Buffer.concat([message("C", Buffer.from("SELECT 1\0")), readyForQuery]));
                } else if (type === "X") {
                    socket.end();
                    return;
                }
            }
        });
    });
    await new Promise<void>(resolve => server.listen(options.port ?? 0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    return {
        port,
        connections: () => connections,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    };
}

/** A loopback port nothing is listening on, at the moment it is returned. */
async function freePort(): Promise<number> {
    const free = net.createServer();
    await new Promise<void>(resolve => free.listen(0, "127.0.0.1", resolve));
    const port = (free.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => free.close(() => resolve()));
    return port;
}

describe("parseLoopbackDsn", () => {
    it.each([
        ["postgres://u:p@localhost:5432/db", "localhost", 5432],
        ["postgresql://u:p@127.0.0.1:5544/db", "127.0.0.1", 5544],
        ["postgres://u:p@[::1]:5432/db", "::1", 5432],
        ["postgres://u@localhost/db", "localhost", 5432]
    ])("accepts the local DSN %s", (dsn, host, port) => {
        expect(parseLoopbackDsn(dsn)).toEqual({ host, port });
    });

    it.each([
        ["a remote host", "postgres://u:p@db.example.com:5432/app"],
        ["a cloud provider", "postgres://u:p@ep-cool-1.eu-central-1.aws.neon.tech/main"],
        ["a private network address", "postgres://u:p@10.0.0.5:5432/app"],
        ["a non-postgres scheme", "mysql://u:p@localhost:3306/app"],
        ["an unparseable string", "not a url at all"],
        ["nothing", undefined]
    ])("refuses %s", (_label, dsn) => {
        expect(parseLoopbackDsn(dsn as string | undefined)).toBeNull();
    });

    it("refuses a host that merely starts with a loopback name", () => {
        // `localhost.attacker.com` resolves wherever its owner wants it to.
        expect(parseLoopbackDsn("postgres://u@localhost.example.com:5432/db")).toBeNull();
    });

    it("refuses a port outside the valid range", () => {
        expect(parseLoopbackDsn("postgres://u@localhost:99999/db")).toBeNull();
    });
});

describe("composeDeclaresDbService", () => {
    it("finds a db service", () => {
        expect(composeDeclaresDbService([
            "name: myapp",
            "services:",
            "  db:",
            "    image: postgres:18-alpine"
        ].join("\n"))).toBe(true);
    });

    it("does not mistake a commented-out service for a real one", () => {
        expect(composeDeclaresDbService([
            "services:",
            "  # db:",
            "  api:",
            "    image: rebasepro/server"
        ].join("\n"))).toBe(false);
    });

    it("does not match a `db:` key outside the services block", () => {
        expect(composeDeclaresDbService([
            "volumes:",
            "  db:",
            "services:",
            "  api:",
            "    image: rebasepro/server"
        ].join("\n"))).toBe(false);
    });

    it("is false for a compose file with no services at all", () => {
        expect(composeDeclaresDbService("name: myapp\n")).toBe(false);
    });
});

describe("composeDatabaseUrl", () => {
    /** The `db` service `corabase init` writes, in the shape the scan reads. */
    const SCAFFOLD = [
        "name: myapp",
        "",
        "services:",
        "  db:",
        "    image: pgvector/pgvector:pg18",
        "    restart: unless-stopped",
        "    environment:",
        "      POSTGRES_USER: rebase_app",
        "      POSTGRES_PASSWORD: ${DATABASE_PASSWORD:-changeme}",
        "      POSTGRES_DB: rebase",
        "    # Published so `corabase db push` can reach it from the host.",
        "    ports:",
        '      - "5435:5432"',
        "    volumes:",
        "      - postgres_data:/var/lib/postgresql",
        "",
        "  api:",
        "    image: rebasepro/server",
        "    ports:",
        '      - "3001:3001"',
        "",
        "volumes:",
        "  postgres_data:"
    ].join("\n");

    it("derives the URL `corabase init` writes as the commented-out DATABASE_URL", () => {
        // The two must agree, or uncommenting that line and passing --docker
        // reach two different databases.
        expect(composeDatabaseUrl(SCAFFOLD, { DATABASE_PASSWORD: "s3cret" })).toBe(
            "postgresql://rebase_app:s3cret@127.0.0.1:5435/rebase?options=-c%20search_path%3Dpublic&sslmode=disable"
        );
    });

    it("connects as the app role in the template's compose file, never its superuser", () => {
        // The template's `POSTGRES_USER` is `postgres`, a superuser its init
        // script leaves with no network password. The runtime's role is the
        // non-superuser in CORABASE_DB_USER — read the real file, so the scan and
        // the template cannot drift apart again.
        const template = fs.readFileSync(
            path.join(import.meta.dirname, "../../templates/template/docker-compose.yml"),
            "utf8"
        );
        expect(composeDatabaseUrl(template, { DATABASE_PASSWORD: "s3cret" })).toBe(
            "postgresql://rebase_app:s3cret@127.0.0.1:5432/rebase?options=-c%20search_path%3Dpublic&sslmode=disable"
        );
    });

    it("still reads POSTGRES_* from a compose file written before the app role was split out", () => {
        expect(composeDatabaseUrl(SCAFFOLD, {})).toContain("rebase_app:changeme@");
    });

    it("uses compose's own ${VAR:-default} when .env sets no password", () => {
        expect(composeDatabaseUrl(SCAFFOLD, {})).toContain("rebase_app:changeme@127.0.0.1:5435");
    });

    it("takes the db service's published port, not another service's", () => {
        // `api` publishes 3001 in the same file. Reading the wrong `ports:`
        // block would point the backend at itself.
        expect(composeDatabaseUrl(SCAFFOLD, {})).toContain(":5435/rebase");
    });

    it("percent-encodes a password with URL metacharacters in it", () => {
        expect(composeDatabaseUrl(SCAFFOLD, { DATABASE_PASSWORD: "p@ss/word" }))
            .toContain("rebase_app:p%40ss%2Fword@");
    });

    it("is null when the file declares no db service", () => {
        expect(composeDatabaseUrl([
            "services:",
            "  api:",
            "    image: rebasepro/server"
        ].join("\n"), {})).toBeNull();
    });

    it("is null when the db service publishes no host port", () => {
        // Unreachable from the host, so there is no URL to hand anyone —
        // and guessing 5432 would name somebody else's Postgres.
        expect(composeDatabaseUrl([
            "services:",
            "  db:",
            "    environment:",
            "      POSTGRES_USER: rebase_app",
            "      POSTGRES_PASSWORD: pw",
            "      POSTGRES_DB: rebase"
        ].join("\n"), {})).toBeNull();
    });
});

describe("composeHostPort", () => {
    it("reads the db service's published port", () => {
        expect(composeHostPort([
            "services:",
            "  db:",
            "    ports:",
            '      - "5435:5432"',
            "  api:",
            "    ports:",
            '      - "3001:3001"'
        ].join("\n"))).toBe(5435);
    });

    it("answers even when the file names no user or password", () => {
        // The whole reason it is not `composeDatabaseUrl`: the question "would
        // starting this container answer that DSN?" needs only the port.
        expect(composeHostPort("services:\n  db:\n    ports:\n      - \"5436:5432\"\n")).toBe(5436);
    });

    it("is null when nothing is published", () => {
        expect(composeHostPort("services:\n  db:\n    image: postgres:18-alpine\n")).toBeNull();
    });
});

describe("probeTcp", () => {
    it("is true for a port that is listening, false once it closes", async () => {
        const server = net.createServer();
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as net.AddressInfo).port;

        expect(await probeTcp("127.0.0.1", port)).toBe(true);

        await new Promise<void>(resolve => server.close(() => resolve()));
        expect(await probeTcp("127.0.0.1", port)).toBe(false);
    });

    it("is true for a port that accepts and resets every connection, as Docker's proxy does", async () => {
        // Something is listening; a refusal would be the "nothing there" answer.
        // On Linux the reset can reach the client instead of `connect`, which
        // read as closed and kept the port wait spinning for its whole minute.
        const server = net.createServer(socket => { socket.resetAndDestroy(); });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as net.AddressInfo).port;
        try {
            expect(await probeTcp("127.0.0.1", port)).toBe(true);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it("gives up rather than hanging on an unroutable address", async () => {
        // 203.0.113.0/24 is TEST-NET-3 and is guaranteed not to be routed.
        expect(await probeTcp("203.0.113.1", 5432, 300)).toBe(false);
    });
});

describe("waitForPort", () => {
    it("returns false once the timeout elapses", async () => {
        const started = Date.now();
        expect(await waitForPort("127.0.0.1", 1, 900, 200)).toBe(false);
        expect(Date.now() - started).toBeGreaterThanOrEqual(800);
    });
});

describe("waitForQueryable", () => {
    it("keeps trying through connections the server resets, and answers once a query succeeds", async () => {
        // Docker's port proxy accepts on the host port before Postgres inside the
        // container is serving, then resets every connection it cannot forward.
        // A TCP probe calls that ready; a query does not.
        const db = await fakePostgres({ resets: 2 });
        try {
            const ready = await waitForQueryable(`postgres://u@127.0.0.1:${db.port}/db`, { timeoutMs: 10_000, intervalMs: 50 });
            expect(ready).toEqual({ ready: true });
            expect(db.connections()).toBe(3);
        } finally {
            await db.close();
        }
    });

    it("gives up after its bound, naming the reset as the reason", async () => {
        const db = await fakePostgres({ resets: Infinity });
        try {
            const started = Date.now();
            const ready = await waitForQueryable(`postgres://u@127.0.0.1:${db.port}/db`, { timeoutMs: 1_000, intervalMs: 50 });
            expect(ready.ready).toBe(false);
            if (ready.ready) throw new Error("narrowing");
            expect(ready.error).toMatch(/ECONNRESET|Connection terminated/);
            // Bounded, and it retried within the bound rather than trying once.
            expect(Date.now() - started).toBeLessThan(5_000);
            expect(db.connections()).toBeGreaterThan(1);
        } finally {
            await db.close();
        }
    });
});

/**
 * A database closed to new connections (`ALLOW_CONNECTIONS false`), which is
 * what a `corabase db branch create --force` killed mid-copy leaves its source
 * as. Postgres refuses every connection with SQLSTATE 55000, the wait retried
 * it like a database still starting, and `corabase dev` sat a full minute before
 * saying "did not answer a query".
 */
describe("waitForQueryable on a database closed to new connections", () => {
    const url = (port: number) => `postgres://u@127.0.0.1:${port}/db`;

    it("opens it again with the driver's reopenClosedDatabases, then answers, without waiting out its bound", async () => {
        const closed = { open: false };
        const db = await fakePostgres({ resets: 0, closed });
        const notices: string[] = [];
        const reopenClosed = vi.fn(async () => {
            closed.open = true;
            return { reopened: true, notice: ['⚠ "db" was refusing every connection — it is open again.'] };
        });
        try {
            const started = Date.now();
            const ready = await waitForQueryable(url(db.port), {
                timeoutMs: 60_000,
                intervalMs: 10_000,
                reopenClosed,
                onNotice: line => notices.push(line)
            });

            expect(ready).toEqual({ ready: true });
            expect(reopenClosed).toHaveBeenCalledWith(url(db.port));
            expect(notices.join("\n")).toContain("open again");
            expect(Date.now() - started).toBeLessThan(5_000);
        } finally {
            await db.close();
        }
    });

    it("stops waiting at once when it cannot be opened, and names the database", async () => {
        const db = await fakePostgres({ resets: 0, closed: { open: false } });
        const reopenClosed = vi.fn(async () => ({ reopened: false, notice: [] }));
        try {
            const started = Date.now();
            const ready = await waitForQueryable(url(db.port), { timeoutMs: 60_000, intervalMs: 50, reopenClosed });

            expect(ready).toMatchObject({ ready: false, closedDatabase: "db" });
            expect(Date.now() - started).toBeLessThan(5_000);
            // Asked once, healed once, and no more: a closed database does not open by waiting.
            expect(db.connections()).toBe(1);
            expect(reopenClosed).toHaveBeenCalledTimes(1);
        } finally {
            await db.close();
        }
    });
});

describe("ensureDevDatabase", () => {
    let projectRoot: string;
    const silent = (): void => { /* the outcome is what is asserted */ };

    beforeEach(() => {
        projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-preflight-"));
    });

    afterEach(() => {
        fs.rmSync(projectRoot, { recursive: true, force: true });
    });

    const base = {
        disabled: false,
        hasTables: true,
        log: silent
    };

    it("does nothing when disabled", async () => {
        const pushSchema = vi.fn();
        const outcome = await ensureDevDatabase({
            ...base,
            projectRoot,
            databaseUrl: "postgres://u@localhost:5432/db",
            disabled: true,
            pushSchema
        });
        expect(outcome).toEqual({ action: "disabled" });
        expect(pushSchema).not.toHaveBeenCalled();
    });

    it("does nothing when there is no DATABASE_URL", async () => {
        const pushSchema = vi.fn();
        const outcome = await ensureDevDatabase({ ...base, projectRoot, databaseUrl: undefined, pushSchema });
        expect(outcome).toEqual({ action: "no-dsn" });
        expect(pushSchema).not.toHaveBeenCalled();
    });

    it("REFUSES to touch a remote database, even with a compose file present", async () => {
        // The failure this prevents: `corabase dev` against a staging DSN starting
        // a local container and pushing a schema into whatever answers.
        fs.writeFileSync(
            path.join(projectRoot, "docker-compose.yml"),
            "services:\n  db:\n    image: postgres:18-alpine\n"
        );
        const pushSchema = vi.fn();
        const outcome = await ensureDevDatabase({
            ...base,
            projectRoot,
            databaseUrl: "postgres://u:p@db.production.example.com:5432/app",
            pushSchema
        });
        expect(outcome).toEqual({ action: "remote-dsn", host: "db.production.example.com" });
        expect(pushSchema).not.toHaveBeenCalled();
    });

    it("leaves a database that is already running completely alone", async () => {
        const server = net.createServer();
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as net.AddressInfo).port;
        try {
            fs.writeFileSync(
                path.join(projectRoot, "docker-compose.yml"),
                "services:\n  db:\n    image: postgres:18-alpine\n"
            );
            const pushSchema = vi.fn();
            const outcome = await ensureDevDatabase({
                ...base,
                projectRoot,
                databaseUrl: `postgres://u@127.0.0.1:${port}/db`,
                pushSchema
            });
            expect(outcome).toEqual({ action: "already-running", host: "127.0.0.1", port });
            // The point of the assertion: no schema push against a database
            // that was already there, whatever state it is in.
            expect(pushSchema).not.toHaveBeenCalled();
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it("declines when the project has no compose file to start", async () => {
        const pushSchema = vi.fn();
        const outcome = await ensureDevDatabase({
            ...base,
            projectRoot,
            // Port 1 is privileged and nothing will be listening on it.
            databaseUrl: "postgres://u@127.0.0.1:1/db",
            pushSchema
        });
        expect(outcome).toEqual({ action: "no-compose" });
        expect(pushSchema).not.toHaveBeenCalled();
    });

    it("declines when the compose file has no db service", async () => {
        fs.writeFileSync(
            path.join(projectRoot, "docker-compose.yml"),
            "services:\n  api:\n    image: rebasepro/server\n"
        );
        const outcome = await ensureDevDatabase({
            ...base,
            projectRoot,
            databaseUrl: "postgres://u@127.0.0.1:1/db",
            pushSchema: vi.fn()
        });
        expect(outcome).toEqual({ action: "no-compose" });
    });

    it("starts nothing when .env names a port the compose file does not publish", async () => {
        /**
         * The failure this is the guard for: `DATABASE_URL=…@127.0.0.1:3139`
         * in `.env`, a compose file publishing 5436. `corabase dev` said
         * `Database not running — starting it…`, started `app1-db-1` on 5436,
         * waited on 3139, and then reported `⚠ The database container did not
         * begin listening on port 3139. Run docker compose up -d db then rebase
         * db push to see why.` The container was up and healthy; the port in
         * `.env` was what was wrong, and the remedy said the opposite. A
         * container nobody had asked for was left running.
         */
        fs.writeFileSync(
            path.join(projectRoot, "docker-compose.yml"),
            [
                "services:",
                "  db:",
                "    image: postgres:18-alpine",
                "    ports:",
                '      - "5436:5432"'
            ].join("\n")
        );
        const started = vi.fn();

        const outcome = await ensureDevDatabase({
            ...base,
            projectRoot,
            databaseUrl: "postgres://u@127.0.0.1:3139/db",
            startDatabase: started,
            pushSchema: vi.fn()
        });

        expect(started).not.toHaveBeenCalled();
        expect(outcome.action).toBe("wrong-port");
        expect(outcome).toMatchObject({ port: 3139, composePort: 5436 });
        if (outcome.action !== "wrong-port") throw new Error("narrowing");
        expect(outcome.hint).toContain("127.0.0.1:3139");
        expect(outcome.hint).toContain("publishes 5436");
        expect(outcome.hint).toContain("nothing was started");
    });

    it("starts it when the ports do agree", async () => {
        // The counter-check: the guard must not stop the case it was written
        // around, which is a `.env` that matches the compose file.
        const port = await freePort();
        // A holder, not a `let`: assigned inside callbacks, a `let` reads as
        // never-assigned to the control-flow analysis at the `finally`.
        const pg: { db?: Awaited<ReturnType<typeof fakePostgres>> } = {};
        fs.writeFileSync(
            path.join(projectRoot, "docker-compose.yml"),
            ["services:", "  db:", "    image: postgres:18-alpine", "    ports:", `      - "${port}:5432"`].join("\n")
        );

        try {
            const outcome = await ensureDevDatabase({
                ...base,
                hasTables: false,
                projectRoot,
                databaseUrl: `postgres://u@127.0.0.1:${port}/db`,
                startDatabase: async () => {
                    pg.db = await fakePostgres({ resets: 0, port });
                },
                pushSchema: vi.fn()
            });

            expect(outcome).toEqual({ action: "started", port, pushed: false });
        } finally {
            await pg.db?.close();
        }
    });

    it("survives a schema push that fails, and says the database is up anyway", async () => {
        /**
         * The failure this is the guard for: the push runs *in this process*,
         * and `refuseAtlasOnManagedDatabase` used to answer it with
         * `process.exit(1)`. So the first `corabase dev --docker` of a fresh
         * scaffold started the container, hit the refusal inside the push, and
         * exited — past the `catch` written expressly to prevent that, because
         * an exit is not catchable. The container was left running with no
         * server in front of it.
         *
         * `pushSchema` throwing is the whole test: the outcome must still be
         * `started`, and the process must still be here to report it.
         */
        const exit = vi.spyOn(process, "exit").mockImplementation(() => {
            throw new Error("the preflight must not exit the process");
        });

        // A port that is closed when the preflight probes it and open by the
        // time it waits for it — which is what starting a container looks like.
        const port = await freePort();
        // A holder, not a `let`: assigned inside callbacks, a `let` reads as
        // never-assigned to the control-flow analysis at the `finally`.
        const pg: { db?: Awaited<ReturnType<typeof fakePostgres>> } = {};

        const started = vi.fn(async () => {
            pg.db = await fakePostgres({ resets: 0, port });
        });

        fs.writeFileSync(
            path.join(projectRoot, "docker-compose.yml"),
            "services:\n  db:\n    image: postgres:18-alpine\n"
        );

        try {
            const outcome = await ensureDevDatabase({
                ...base,
                projectRoot,
                databaseUrl: `postgres://u@127.0.0.1:${port}/db`,
                startDatabase: started,
                pushSchema: async () => {
                    throw new Error("corabase db push does not work on the managed development database.");
                }
            });

            expect(started).toHaveBeenCalledOnce();
            expect(outcome).toEqual({ action: "started", port, pushed: false });
            expect(exit).not.toHaveBeenCalled();
        } finally {
            exit.mockRestore();
            await pg.db?.close();
        }
    });

    /** A compose file publishing `port`, and a start that brings `fake` up on it. */
    function composeOn(port: number): void {
        fs.writeFileSync(
            path.join(projectRoot, "docker-compose.yml"),
            ["services:", "  db:", "    image: postgres:18-alpine", "    ports:", `      - "${port}:5432"`].join("\n")
        );
    }

    it("does not push into a database whose port accepts and then resets every connection", async () => {
        /**
         * The failure this is the guard for, 3 runs out of 3 on a fresh compose
         * volume: `✓ Database ready on port 5436`, then `⚠ Schema push failed …
         * fix the error above` with nothing above it. The port check passed
         * because Docker's proxy accepts on the host port while Postgres inside
         * is still in initdb; every query then died on `read ECONNRESET`.
         */
        const port = await freePort();
        composeOn(port);
        // A holder, not a `let`: assigned inside callbacks, a `let` reads as
        // never-assigned to the control-flow analysis at the `finally`.
        const pg: { db?: Awaited<ReturnType<typeof fakePostgres>> } = {};
        const pushSchema = vi.fn();
        const logged: string[] = [];

        try {
            const outcome = await ensureDevDatabase({
                ...base,
                projectRoot,
                databaseUrl: `postgres://u@127.0.0.1:${port}/db`,
                startDatabase: async () => { pg.db = await fakePostgres({ resets: Infinity, port }); },
                readyTimeoutMs: 1_000,
                pushSchema,
                log: line => logged.push(line)
            });

            expect(pushSchema).not.toHaveBeenCalled();
            expect(outcome.action).toBe("start-failed");
            if (outcome.action !== "start-failed") throw new Error("narrowing");
            expect(outcome.hint).toMatch(/ECONNRESET|Connection terminated/);
            expect(outcome.hint).toContain("docker compose logs db");
            expect(logged.join("\n")).not.toContain("Database ready");
        } finally {
            await pg.db?.close();
        }
    });

    it("names a database closed to new connections, and how to open it, rather than waiting a minute", async () => {
        const port = await freePort();
        composeOn(port);
        const pg: { db?: Awaited<ReturnType<typeof fakePostgres>> } = {};
        const pushSchema = vi.fn();

        try {
            const started = Date.now();
            const outcome = await ensureDevDatabase({
                ...base,
                projectRoot,
                databaseUrl: `postgres://u@127.0.0.1:${port}/db`,
                startDatabase: async () => { pg.db = await fakePostgres({ resets: 0, port, closed: { open: false } }); },
                reopenClosed: async () => ({ reopened: false, notice: [] }),
                pushSchema
            });

            expect(Date.now() - started).toBeLessThan(5_000);
            expect(pushSchema).not.toHaveBeenCalled();
            expect(outcome.action).toBe("start-failed");
            if (outcome.action !== "start-failed") throw new Error("narrowing");
            expect(outcome.hint).toContain('"db"');
            expect(outcome.hint).toContain("closed to new connections");
            expect(outcome.hint).toContain("corabase db branch list");
            expect(outcome.hint).toContain('ALTER DATABASE "db" ALLOW_CONNECTIONS true;');
        } finally {
            await pg.db?.close();
        }
    });

    it("pushes once the database answers a query, not when its port first opens", async () => {
        const port = await freePort();
        composeOn(port);
        // A holder, not a `let`: assigned inside callbacks, a `let` reads as
        // never-assigned to the control-flow analysis at the `finally`.
        const pg: { db?: Awaited<ReturnType<typeof fakePostgres>> } = {};
        let connectionsAtPush = 0;

        try {
            const outcome = await ensureDevDatabase({
                ...base,
                projectRoot,
                databaseUrl: `postgres://u@127.0.0.1:${port}/db`,
                startDatabase: async () => { pg.db = await fakePostgres({ resets: 3, port }); },
                pushSchema: async () => { connectionsAtPush = pg.db?.connections() ?? 0; }
            });

            expect(outcome).toEqual({ action: "started", port, pushed: true });
            // Past the three resets, to the query that succeeded, before the push.
            expect(connectionsAtPush).toBeGreaterThan(3);
        } finally {
            await pg.db?.close();
        }
    });

    it("shows the push's own output when the push fails", async () => {
        /**
         * The push runs quietly — its output is captured, not inherited — so the
         * message that pointed at "the error above" pointed at nothing. A failed
         * push now prints what it captured.
         */
        const port = await freePort();
        composeOn(port);
        // A holder, not a `let`: assigned inside callbacks, a `let` reads as
        // never-assigned to the control-flow analysis at the `finally`.
        const pg: { db?: Awaited<ReturnType<typeof fakePostgres>> } = {};
        const logged: string[] = [];

        try {
            const outcome = await ensureDevDatabase({
                ...base,
                projectRoot,
                databaseUrl: `postgres://u@127.0.0.1:${port}/db`,
                startDatabase: async () => { pg.db = await fakePostgres({ resets: 0, port }); },
                pushSchema: async () => {
                    // A real child failing the way the driver's push does, so the
                    // error is execa's own and not a stand-in for it.
                    await execa(process.execPath, ["-e",
                        "console.log('Applying RLS policies…'); "
                        + "console.error('Failed to introspect the database for unmapped tables: read ECONNRESET'); "
                        + "process.exit(1)"
                    ], { stdio: "pipe" });
                },
                log: line => logged.push(line)
            });

            expect(outcome).toEqual({ action: "started", port, pushed: false });
            const output = logged.join("\n");
            expect(output).toContain("Failed to introspect the database for unmapped tables: read ECONNRESET");
            expect(output).toContain("Applying RLS policies");
            // The output comes first, so "above" is true.
            expect(output.indexOf("read ECONNRESET")).toBeLessThan(output.indexOf("Schema push failed"));
            // The command line, which carries the database password, is not repeated.
            expect(output).not.toContain(process.execPath);
        } finally {
            await pg.db?.close();
        }
    });
});

/**
 * Two projects scaffolded at the same time were both given 5433, and another
 * project's `u3-ops-db-1` held it. `corabase dev --docker` saw the port answer,
 * took it for its own db service, connected with its own password, and printed
 * the auth banner's "Reset the password: ALTER USER rebase_app …" — advice that,
 * followed, breaks the other project's database. A listener on the compose
 * port is this project's only when Docker says so.
 */
describe("the compose port, held by someone else", () => {
    let projectRoot: string;
    let server: net.Server;
    let port: number;
    const logged: string[] = [];

    beforeEach(async () => {
        projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rebase-preflight-holder-")));
        server = net.createServer();
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        port = (server.address() as net.AddressInfo).port;
        fs.writeFileSync(path.join(projectRoot, "docker-compose.yml"), [
            "name: blank-app",
            "services:",
            "  db:",
            "    image: postgres:18-alpine",
            "    environment:",
            "      POSTGRES_USER: rebase_app",
            "      POSTGRES_PASSWORD: ${DATABASE_PASSWORD:-changeme}",
            "      POSTGRES_DB: rebase",
            "    ports:",
            `      - "${port}:5432"`
        ].join("\n"));
        fs.writeFileSync(path.join(projectRoot, ".env"), "DATABASE_PASSWORD=ours\n");
        logged.length = 0;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(projectRoot, { recursive: true, force: true });
    });

    /** The URL `--docker` derives, and `init` writes commented out. */
    const composeUrl = (): string => composeDatabaseUrl(
        fs.readFileSync(path.join(projectRoot, "docker-compose.yml"), "utf8"),
        { DATABASE_PASSWORD: "ours" }
    )!;

    const run = (databaseUrl: string, holder: PortHolder) => {
        const whoHoldsPort = vi.fn(async () => holder);
        const pushSchema = vi.fn();
        const startDatabase = vi.fn();
        const outcome = ensureDevDatabase({
            projectRoot,
            databaseUrl,
            disabled: false,
            hasTables: true,
            pushSchema,
            startDatabase,
            whoHoldsPort,
            log: line => logged.push(stripVTControlCharacters(line))
        });
        return { outcome, whoHoldsPort, pushSchema, startDatabase };
    };

    it("refuses another project's container, names it, and says how to move", async () => {
        const { outcome, whoHoldsPort, pushSchema, startDatabase } = run(composeUrl(), {
            kind: "container", name: "u3-ops-db-1", project: "u3-ops", directory: "/work/u3-ops"
        });

        await expect(outcome).rejects.toThrow(/u3-ops-db-1/);
        // Said in full above it, so `bin/rebase.js` adds no "Re-run with
        // --debug for the stack trace." — there is no stack worth reading.
        await expect(outcome).rejects.toMatchObject({ isRefusal: true });
        expect(whoHoldsPort).toHaveBeenCalledWith(port);
        expect(pushSchema).not.toHaveBeenCalled();
        expect(startDatabase).not.toHaveBeenCalled();
        const text = logged.join("\n");
        expect(text).toContain(`Port ${port} is not this project's database`);
        expect(text).toContain("u3-ops-db-1 (compose project u3-ops, in /work/u3-ops)");
        expect(text).toContain(`"${port}:5432"`);
        expect(text).toContain("docker-compose.yml");
        expect(text).not.toMatch(/ALTER USER/);
    });

    it("refuses a server outside Docker on that port too", async () => {
        const { outcome } = run(composeUrl(), { kind: "outside-docker" });
        await expect(outcome).rejects.toThrow(`Port ${port}`);
        await expect(outcome).rejects.toMatchObject({ isRefusal: true });
        expect(logged.join("\n")).toMatch(/outside Docker/);
    });

    it("uses its own container, as before", async () => {
        const { outcome, pushSchema } = run(composeUrl(), { kind: "this-project" });
        await expect(outcome).resolves.toEqual({ action: "already-running", host: "127.0.0.1", port });
        expect(pushSchema).not.toHaveBeenCalled();
    });

    it("trusts the listener when Docker cannot be asked", async () => {
        const { outcome } = run(composeUrl(), { kind: "unknown" });
        await expect(outcome).resolves.toMatchObject({ action: "already-running" });
    });

    it("does not ask about a URL with other credentials: that is a database somebody chose", async () => {
        // One Postgres container shared by several projects is an ordinary
        // setup; its URL carries that container's password, not this project's.
        const { outcome, whoHoldsPort } = run(`postgresql://rebase_app:theirs@127.0.0.1:${port}/rebase`, { kind: "container", name: "shared-db-1" });
        await expect(outcome).resolves.toMatchObject({ action: "already-running" });
        expect(whoHoldsPort).not.toHaveBeenCalled();
    });
});

describe("classifyPortPublishers", () => {
    const root = "/work/blank-app";

    it("is this project's when the db container comes from this directory", () => {
        expect(classifyPortPublishers(`blank-app-db-1\tblank-app\t${root}\tdb\n`, root, "blank-app"))
            .toEqual({ kind: "this-project" });
    });

    it("is this project's when the compose project name matches, from wherever it was started", () => {
        expect(classifyPortPublishers("blank-app-db-1\tblank-app\t/old/place\tdb\n", root, "blank-app"))
            .toEqual({ kind: "this-project" });
    });

    it("names any other container", () => {
        expect(classifyPortPublishers("u3-ops-db-1\tu3-ops\t/work/u3-ops\tdb\n", root, "blank-app"))
            .toEqual({ kind: "container", name: "u3-ops-db-1", project: "u3-ops", directory: "/work/u3-ops" });
        // A plain `docker run`, with no compose labels.
        expect(classifyPortPublishers("r2a-pg\t\t\t\n", root, "blank-app"))
            .toEqual({ kind: "container", name: "r2a-pg" });
        // This project, but not its db service.
        expect(classifyPortPublishers(`blank-app-api-1\tblank-app\t${root}\tapi\n`, root, "blank-app").kind)
            .toBe("container");
    });

    it("is outside Docker when no container publishes the port", () => {
        expect(classifyPortPublishers("\n", root, "blank-app")).toEqual({ kind: "outside-docker" });
    });
});

describe("composeProjectName", () => {
    it("reads the file's top-level name", () => {
        expect(composeProjectName("name: blank-app\nservices:\n  db:\n", "/work/x")).toBe("blank-app");
    });

    it("falls back to the directory, normalised the way compose normalises it", () => {
        expect(composeProjectName("services:\n", "/work/My App.v2")).toBe("myappv2");
    });
});

describe("parsePortBindings", () => {
    it("reads every host port a container is bound to, running or not", () => {
        const output = [
            '{"5432/tcp":[{"HostIp":"","HostPort":"5433"}]}',
            '{"5432/tcp":[{"HostIp":"0.0.0.0","HostPort":"5434"},{"HostIp":"::","HostPort":"5434"}],"80/tcp":[{"HostIp":"","HostPort":"8080"}]}',
            "{}",
            "null",
            // `0` asks Docker for any free port: it claims nothing.
            '{"5432/tcp":[{"HostIp":"0.0.0.0","HostPort":"0"}]}'
        ].join("\n");
        expect([...parsePortBindings(output)].sort()).toEqual([5433, 5434, 8080]);
    });
});
