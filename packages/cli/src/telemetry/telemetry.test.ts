import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";

/**
 * The promises this subsystem makes.
 *
 * Almost every assertion here is negative — nothing is sent, nothing is
 * written, this field does not appear — because that is what opt-in telemetry
 * actually promises. A test that only proves events reach the collector would
 * pass just as happily on a build that sent them without asking.
 *
 * The two that matter most:
 *
 *  - **Silence until consent.** No id file, no network call, nothing on disk,
 *    from a machine that has never answered the prompt.
 *  - **No free text escapes.** The payload builder drops anything that could
 *    carry a path, a hostname or a sentence — which is how a developer's home
 *    directory, and therefore their real name, would otherwise end up on our
 *    servers.
 */

/** Point HOME at a scratch dir so a test never reads or writes the real config. */
let home: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-telemetry-"));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.resetModules();
    delete process.env.DO_NOT_TRACK;
    delete process.env.CORABASE_TELEMETRY_DISABLED;
    delete process.env.CI;
});

afterEach(() => {
    vi.restoreAllMocks();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    fs.rmSync(home, { recursive: true,
force: true });
});

async function load() {
    return import("./index");
}

describe("consent gate", () => {

    it("sends nothing, and writes nothing, before anyone has been asked", async () => {
        const telemetry = await load();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        expect(telemetry.isEnabled()).toBe(false);
        expect(telemetry.suppressionReason()).toBe("not_asked");

        await telemetry.recordEvent("cli.dev", { first_run: true });

        expect(fetchMock).not.toHaveBeenCalled();
        // Nothing on disk either — an id minted before consent is a record we
        // had no right to create, even unsent.
        expect(fs.existsSync(telemetry.configPath())).toBe(false);
    });

    it("mints no machine id when the answer is no", async () => {
        const telemetry = await load();
        telemetry.setConsent(false);
        expect(telemetry.readConfig().machineId).toBeUndefined();
        expect(telemetry.isEnabled()).toBe(false);
        expect(telemetry.suppressionReason()).toBe("declined");
    });

    it("sends only after an explicit yes", async () => {
        const telemetry = await load();
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);

        telemetry.setConsent(true);
        await telemetry.recordEvent("cli.dev", { first_run: true });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.event).toBe("cli.dev");
        expect(body.machineId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("keeps the same machine id across events", async () => {
        const telemetry = await load();
        telemetry.setConsent(true);
        const first = telemetry.readConfig().machineId;
        await telemetry.recordEvent("cli.dev", {});
        expect(telemetry.readConfig().machineId).toBe(first);
    });

    it("honours DO_NOT_TRACK even when the user previously said yes", async () => {
        // The cross-tool convention. Someone who set it globally has already
        // answered this question and should not have to answer it per tool.
        const telemetry = await load();
        telemetry.setConsent(true);
        process.env.DO_NOT_TRACK = "1";
        expect(telemetry.suppressionReason()).toBe("do_not_track");
        expect(telemetry.isEnabled()).toBe(false);
    });

    it.each(["please", "yes", "TRUE"])("reads DO_NOT_TRACK=%s as an answer, not only 1", async (value) => {
        // Presence is the convention's signal, so a value the parser does not
        // recognise still refuses.
        const telemetry = await load();
        telemetry.setConsent(true);
        process.env.DO_NOT_TRACK = value;
        expect(telemetry.suppressionReason()).toBe("do_not_track");
    });

    it.each(["0", "false", "no", "off"])("lets a spelled no withdraw DO_NOT_TRACK=%s", async (value) => {
        // Only "0" counted as a no before; `=false` read as a refusal. Consent
        // still decides after this — the user here said yes explicitly.
        const telemetry = await load();
        telemetry.setConsent(true);
        process.env.DO_NOT_TRACK = value;
        expect(telemetry.suppressionReason()).not.toBe("do_not_track");
    });

    it("counts any CI value as a runner except a spelled no", async () => {
        // `CI=woodpecker` is how one CI system says it; `CI=0` read as a
        // runner, because the only no this check knew was "false".
        const telemetry = await load();
        telemetry.setConsent(true);
        process.env.CI = "woodpecker";
        expect(telemetry.suppressionReason()).toBe("ci");
        process.env.CI = "0";
        expect(telemetry.suppressionReason()).not.toBe("ci");
    });

    it("honours CORABASE_TELEMETRY_DISABLED", async () => {
        const telemetry = await load();
        telemetry.setConsent(true);
        process.env.CORABASE_TELEMETRY_DISABLED = "1";
        expect(telemetry.suppressionReason()).toBe("corabase_telemetry_disabled");
    });

    it("never counts CI", async () => {
        // A build runner is not a person. One pipeline re-running on every push
        // would otherwise outweigh every real developer in the data.
        const telemetry = await load();
        telemetry.setConsent(true);
        process.env.CI = "true";
        expect(telemetry.suppressionReason()).toBe("ci");

        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        await telemetry.recordEvent("cli.init", {});
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("treats an unreadable config as no consent", async () => {
        const telemetry = await load();
        fs.mkdirSync(path.join(home, ".corabase"), { recursive: true });
        fs.writeFileSync(telemetry.configPath(), "{ not json", "utf-8");
        expect(telemetry.suppressionReason()).toBe("not_asked");
    });
});

describe("payload redaction", () => {

    it("drops anything that could carry a path, a host or a sentence", async () => {
        const { sanitize } = await load();
        const out = sanitize({
            preset: "blog", // kept
            count: 12, // kept
            headless: false, // kept
            project_path: "/Users/francesco/clients/acme", // path
            db: "postgresql://user:pw@host/db", // URL with a password
            email: "francesco@firecms.co", // address
            message: "could not write file", // prose
            collection_name: "Customer Invoices" // customer vocabulary
        });

        expect(out).toEqual({ preset: "blog",
count: 12,
headless: false });
    });

    it("drops over-long strings, which are never enumerated tokens", async () => {
        const { sanitize } = await load();
        expect(sanitize({ tok: "x".repeat(65) })).toEqual({});
        expect(sanitize({ tok: "x".repeat(64) })).toEqual({ tok: "x".repeat(64) });
    });

    it("drops keys that are not plain snake_case identifiers", async () => {
        const { sanitize } = await load();
        expect(sanitize({ "Weird-Key": "a",
"__proto__": "b",
ok_key: "c" })).toEqual({ ok_key: "c" });
    });

    it("reduces an error to a class, never a message or a stack", async () => {
        const { errorClass } = await load();
        const err = new Error("ENOENT: no such file or directory, open '/Users/francesco/secret.env'");
        (err as NodeJS.ErrnoException).code = "ENOENT";

        expect(errorClass(err)).toBe("ENOENT");
        expect(errorClass(new TypeError("cannot read /Users/francesco/x"))).toBe("TypeError");
        expect(errorClass("a raw string")).toBe("Unknown");
    });

    it("buckets counts rather than reporting them exactly", async () => {
        // An exact figure is a good fingerprint: "37 collections" plus a version
        // and a driver narrows the field a great deal.
        const { bucket } = await load();
        expect(bucket(0)).toBe("0");
        expect(bucket(37)).toBe("21-50");
        expect(bucket(5000)).toBe("200+");
    });

    it("carries no field that was not asked for", async () => {
        const telemetry = await load();
        telemetry.setConsent(true);
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);

        await telemetry.recordEvent("cli.init", { preset: "blog" });
        const body = JSON.parse(fetchMock.mock.calls[0][1].body);

        expect(Object.keys(body).sort()).toEqual([
            "arch", "at", "cliVersion", "event", "machineId", "nodeMajor", "platform", "properties", "schema"
        ]);
        // Nothing anywhere in the serialised payload looks like a home directory.
        expect(JSON.stringify(body)).not.toMatch(/\/Users\/|\/home\/|C:\\/);
    });
});

describe("failure behaviour", () => {

    it("never throws when the collector is unreachable", async () => {
        // Telemetry failing is not a reason for `cora dev` to fail.
        const telemetry = await load();
        telemetry.setConsent(true);
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
        await expect(telemetry.recordEvent("cli.dev", {})).resolves.toBeUndefined();
    });

    it("gives up rather than hanging the command", async () => {
        const telemetry = await load();
        telemetry.setConsent(true);
        vi.stubGlobal("fetch", vi.fn<typeof fetch>((_url, init) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            })));

        const started = Date.now();
        await telemetry.recordEvent("cli.dev", {}, { timeoutMs: 50 });
        expect(Date.now() - started).toBeLessThan(2000);
    });
});

describe("endpoint", () => {
    it("is overridable, so an install can point at its own collector", async () => {
        const telemetry = await load();
        expect(telemetry.endpoint()).toBe(telemetry.DEFAULT_TELEMETRY_ENDPOINT);
        process.env.CORABASE_TELEMETRY_ENDPOINT = "https://collector.internal.example.com";
        expect(telemetry.endpoint()).toBe("https://collector.internal.example.com");
        delete process.env.CORABASE_TELEMETRY_ENDPOINT;
    });
});

describe("project-level policy", () => {

    /** A scratch project with a corabase.json carrying the given telemetry value. */
    function project(value: boolean | undefined): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-project-"));
        const manifest: Record<string, unknown> = { corabase: "^1",
apps: {} };
        if (value !== undefined) manifest.telemetry = value;
        fs.writeFileSync(path.join(dir, "corabase.json"), JSON.stringify(manifest, null, 2), "utf-8");
        return dir;
    }

    it("lets a repository switch sharing off for everyone who clones it", async () => {
        // An organisation setting policy for work done on its behalf. This has
        // to beat an individual's opt-in or it is worth nothing.
        const telemetry = await load();
        telemetry.setConsent(true);
        const dir = project(false);

        expect(telemetry.suppressionReason(process.env, dir)).toBe("project_opt_out");
        expect(telemetry.isEnabled(process.env, dir)).toBe(false);

        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        await telemetry.recordEvent("cli.dev", {}, { projectRoot: dir });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses to let a repository switch sharing ON for anyone", async () => {
        // The asymmetry, and the reason this is not just a per-project mirror of
        // the machine setting: corabase.json is committed, so a `true` would be one
        // developer consenting for every colleague who later clones it.
        const telemetry = await load();
        const dir = project(true);

        expect(telemetry.readProjectPolicy(dir)).toBe("ignored_opt_in");
        // Still "not asked" — the file did not answer on the developer's behalf.
        expect(telemetry.suppressionReason(process.env, dir)).toBe("not_asked");
        expect(telemetry.isEnabled(process.env, dir)).toBe(false);
    });

    it("leaves an individual's own decision intact when the project says nothing", async () => {
        const telemetry = await load();
        telemetry.setConsent(true);
        const dir = project(undefined);
        expect(telemetry.isEnabled(process.env, dir)).toBe(true);
    });

    it("still honours an opt-out in a manifest too malformed to parse", async () => {
        // A repository that says no should be obeyed even when it is broken —
        // "your JSON has a trailing comma" is not a reason to start sending.
        const telemetry = await load();
        telemetry.setConsent(true);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-project-"));
        fs.writeFileSync(path.join(dir, "corabase.json"), '{ "corabase": "^1", "telemetry": false, }', "utf-8");
        expect(telemetry.suppressionReason(process.env, dir)).toBe("project_opt_out");
    });

    it("finds the policy from a subdirectory of the project", async () => {
        // `cora dev` run from `backend/` must still see its own repo's opt-out.
        const telemetry = await load();
        telemetry.setConsent(true);
        const dir = project(false);
        const nested = path.join(dir, "backend", "src");
        fs.mkdirSync(nested, { recursive: true });
        expect(telemetry.suppressionReason(process.env, nested)).toBe("project_opt_out");
    });

    it("reports no policy outside a project", async () => {
        const telemetry = await load();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-not-a-project-"));
        expect(telemetry.readProjectPolicy(dir)).toBe("unset");
    });
});

describe("ensureProjectId", () => {

    /** A real project root: what makes it one is the manifest, not `.corabase/`. */
    function projectDir(files: Record<string, string> = {}): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-pid-"));
        fs.writeFileSync(path.join(dir, "corabase.json"), '{"corabase":"^1","apps":{}}', "utf-8");
        for (const [name, content] of Object.entries(files)) {
            fs.mkdirSync(path.join(dir, ".corabase"), { recursive: true });
            fs.writeFileSync(path.join(dir, ".corabase", name), content, "utf-8");
        }
        return dir;
    }

    const sentProjectId = (fetchMock: ReturnType<typeof vi.fn>, call = 0): unknown =>
        JSON.parse(fetchMock.mock.calls[call][1].body).projectId;

    it("creates .corabase/ in a project that has none yet", async () => {
        // `cora init` does not create it — that only happens when a scaffold
        // is linked to Corabase Cloud. Requiring it meant every self-hosted
        // project reported no projectId for ever, which broke the funnel this
        // id exists for.
        const telemetry = await load();
        telemetry.setConsent(true);
        const dir = projectDir();
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);

        await telemetry.recordEvent("cli.init", {}, { projectRoot: dir });

        expect(fs.existsSync(path.join(dir, ".corabase", "telemetry-project.json"))).toBe(true);
        expect(sentProjectId(fetchMock)).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("keeps one id across dev-server restarts", async () => {
        // The id lived in `.corabase/state.json`, which is the dev server's
        // runtime file: it is rewritten on every start and deleted on every
        // shutdown. So each restart minted a new id, and one checkout read as
        // a new project every time `cora dev` came back up.
        const telemetry = await load();
        const { cleanupDevPortFile } = await import("@corabase/server");
        telemetry.setConsent(true);
        const dir = projectDir();
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);

        await telemetry.recordEvent("cli.dev", {}, { projectRoot: dir });
        // What a stop and a start do to the dev server's own state.
        cleanupDevPortFile(dir);
        fs.writeFileSync(path.join(dir, ".corabase", "state.json"), '{"port":3101}', "utf-8");
        await telemetry.recordEvent("cli.dev", {}, { projectRoot: dir });

        expect(sentProjectId(fetchMock, 1)).toBe(sentProjectId(fetchMock, 0));
    });

    it("never writes the dev server's state.json", async () => {
        const telemetry = await load();
        telemetry.setConsent(true);
        const state = '{"port":3101,"baseUrl":"http://localhost:3101"}';
        const dir = projectDir({ "state.json": state });
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));

        await telemetry.recordEvent("cli.dev", {}, { projectRoot: dir });

        expect(fs.readFileSync(path.join(dir, ".corabase", "state.json"), "utf-8")).toBe(state);
    });

    it("reuses the id it already stored", async () => {
        const telemetry = await load();
        telemetry.setConsent(true);
        const dir = projectDir({ "telemetry-project.json": '{"projectId":"11111111-2222-3333-4444-555555555555"}' });
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);

        await telemetry.recordEvent("cli.dev", {}, { projectRoot: dir });

        expect(sentProjectId(fetchMock)).toBe("11111111-2222-3333-4444-555555555555");
    });

    it("does not overwrite an id file it cannot parse", async () => {
        // Better to report no project than to silently start a second id.
        const telemetry = await load();
        telemetry.setConsent(true);
        const dir = projectDir({ "telemetry-project.json": "{ this is not json" });
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);

        await telemetry.recordEvent("cli.dev", {}, { projectRoot: dir });

        expect(fs.readFileSync(path.join(dir, ".corabase", "telemetry-project.json"), "utf-8")).toBe("{ this is not json");
        expect(sentProjectId(fetchMock)).toBeUndefined();
    });

    it("reports no project, and creates nothing, outside a project", async () => {
        // The manifest is what proves this is a project root. Without it a
        // command run anywhere would scatter `.corabase/` across the filesystem
        // just to have something to count.
        const telemetry = await load();
        telemetry.setConsent(true);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-bare-"));
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);

        await telemetry.recordEvent("cli.dev", {}, { projectRoot: dir });

        expect(fs.existsSync(path.join(dir, ".corabase"))).toBe(false);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).projectId).toBeUndefined();
    });
});

describe("when the disk will not cooperate", () => {

    it("reports a failed opt-out instead of leaving the user believing it worked", async () => {
        // The failure direction that matters. Someone turning sharing off who
        // sees nothing is left sharing — the one outcome this whole subsystem
        // exists to make impossible.
        const telemetry = await load();
        telemetry.setConsent(true);

        vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
            throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
        });

        expect(telemetry.setConsent(false)).toBe(false);
    });

    it("reports a failed opt-in rather than pretending to have recorded it", async () => {
        const telemetry = await load();
        vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
            throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        });
        expect(telemetry.setConsent(true)).toBe(false);
    });

    it("says it worked when it did", async () => {
        const telemetry = await load();
        expect(telemetry.setConsent(true)).toBe(true);
        expect(telemetry.setConsent(false)).toBe(true);
    });

    it("keeps the config unreadable to other users on a shared machine", async () => {
        // It sits beside credentials.json, and a world-readable identifier is a
        // way to link one developer's activity to another's.
        const telemetry = await load();
        telemetry.setConsent(true);
        const mode = fs.statSync(telemetry.configPath()).mode & 0o777;
        expect(mode).toBe(0o600);
    });
});

describe("the version stamped on every event", () => {
    it("is the CLI's real version, not 'unknown'", async () => {
        /*
         * It was `unknown` on every install path that has ever existed.
         * `require("../../package.json")` is resolved relative to the *bundled*
         * `dist/index.es.js`, so it landed on `<parent-of-package>/package.json`
         * — absent under npm, pnpm and the monorepo alike. The field that tells
         * one release from another, and the one shown on the screen asking for
         * data-sharing consent, never carried a value.
         */
        const { buildEvent } = await import("./payload.js");
        const event = buildEvent("cli.init", {}, { machineId: "m" });

        expect(event.cliVersion).not.toBe("unknown");
        expect(event.cliVersion).toMatch(/^\d+\.\d+\.\d+/);

        // And it is *this* package's version, not some dependency's — the
        // failure mode of counting directory levels is finding the nearest
        // package.json under a hoisted layout.
        const require = createRequire(import.meta.url);
        const self = require("../../package.json");
        expect(event.cliVersion).toBe(self.version);
    });
});
