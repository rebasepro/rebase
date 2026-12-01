import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CorabaseBackendAppConfig } from "@corabase/types";
import {
    assessManagedCompatibility,
    buildableApps,
    cmsMountOf,
    compareMountOrder,
    CURRENT_RUNTIME_RANGE,
    entrypointRunner,
    findTablesIndex,
    formatAppAddress,
    loadManifest,
    manifestPath,
    ManifestError,
    resolveBackendPaths,
    selectDeployApp,
    staticAppAddress,
    synthesizeManifest,
    validateManifest,
    writeManifest
} from "./manifest";

const here = path.dirname(fileURLToPath(import.meta.url));

let scratch: string;

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-manifest-"));
});

afterEach(() => {
    fs.rmSync(scratch, { recursive: true,
force: true });
});

function touch(relative: string): void {
    const full = path.join(scratch, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "");
}

function mkdir(relative: string): void {
    fs.mkdirSync(path.join(scratch, relative), { recursive: true });
}

describe("validateManifest", () => {
    it("accepts a minimal manifest", () => {
        const { manifest, issues } = validateManifest({
            corabase: "^1",
            apps: { backend: { type: "backend",
runtime: "managed" } }
        });

        expect(issues).toEqual([]);
        expect(manifest?.apps.backend.type).toBe("backend");
    });

    it("requires the rebase range", () => {
        const { issues } = validateManifest({ apps: {} });
        expect(issues.some(i => i.path === "corabase")).toBe(true);
    });

    it("names the rename when the old top-level `runtime` key is used", () => {
        // `runtime` now means who owns the backend process, so a manifest using
        // it at the top level is naming the wrong thing, not missing a field.
        const { issues } = validateManifest({
            runtime: "^1",
            apps: { backend: { type: "backend",
runtime: "managed" } }
        });

        const issue = issues.find(i => i.path === "corabase");
        expect(issue?.message).toMatch(/renamed/);
    });

    it("reports every problem at once, with a path to each", () => {
        // A config file that surfaces its mistakes one run at a time is a bad
        // config file.
        const { issues } = validateManifest({
            corabase: "^1",
            apps: {
                web: { type: "static" },
                backend: { type: "backend" }
            }
        });

        const paths = issues.map(i => i.path);
        expect(paths).toContain("apps.web.root");
        expect(paths).toContain("apps.web.output");
        expect(paths).toContain("apps.backend.runtime");
    });

    it("rejects an unknown app type", () => {
        const { issues } = validateManifest({
            corabase: "^1",
            apps: { thing: { type: "wat" } }
        });
        expect(issues[0].path).toBe("apps.thing.type");
        expect(issues[0].message).toMatch(/backend, static/);
    });

    describe("removed app types name their replacement", () => {
        // A message that says only "must be one of: backend, static" tells a
        // reader what is wrong but not what to write instead.
        it.each([
            ["admin", /ordinary static app/],
            ["custom", /"runtime": "custom"/],
            ["mobile", /no longer declared/]
        ])("%s", (type, expected) => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { thing: { type } }
            });
            expect(issues[0].path).toBe("apps.thing.type");
            expect(issues[0].message).toMatch(expected);
        });
    });

    describe("a static app may not claim a path the backend owns", () => {
        // Mounting is longest-path-first, so an app at /api outranks the API
        // itself: every request to it is answered with that app's index.html —
        // a 200 of HTML where the caller wanted JSON, from a deployment that
        // looks perfectly healthy.
        it.each(["/api", "/api/v2", "/health", "/metrics"])("rejects %s", (appPath) => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    web: { type: "static",
root: "frontend",
output: "frontend/dist",
path: appPath }
                }
            });
            expect(issues[0].path).toBe("apps.web.path");
            expect(issues[0].message).toMatch(/the backend serves that path/);
        });

        it("complains about the trailing slash first, which is the fixable half", () => {
            // "/api/" is wrong twice over. The slash is the part the developer
            // can act on without rethinking their topology, so it is the one
            // reported — and reporting both would be two issues for one typo.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    web: { type: "static",
root: "frontend",
output: "frontend/dist",
path: "/api/" }
                }
            });
            expect(issues[0].message).toMatch(/must not end with a slash/);
        });

        it("allows a path that merely starts with the same letters", () => {
            // The router matches at segment boundaries, and a check stricter
            // than the router rejects paths that would have worked.
            const { manifest, issues } = validateManifest({
                corabase: "^1",
                apps: {
                    docs: { type: "static",
root: "docs",
output: "docs/dist",
path: "/apidocs" }
                }
            });
            expect(issues).toEqual([]);
            expect(manifest?.apps.docs).toBeDefined();
        });
    });

    it("rejects app names that would not survive being put in a URL", () => {
        const { issues } = validateManifest({
            corabase: "^1",
            apps: { "My App": { type: "backend",
runtime: "managed" } }
        });
        expect(issues[0].message).toMatch(/lowercase/);
    });

    it("rejects reserved app names", () => {
        const { issues } = validateManifest({
            corabase: "^1",
            apps: { api: { type: "backend",
runtime: "managed" } }
        });
        expect(issues[0].message).toMatch(/reserved/);
    });

    it("allows at most one backend per project", () => {
        const { issues } = validateManifest({
            corabase: "^1",
            apps: {
                one: { type: "backend",
runtime: "managed" },
                two: { type: "backend",
runtime: "managed" }
            }
        });
        expect(issues.some(i => i.message.includes("at most one backend"))).toBe(true);
    });

    it("refuses paths that escape the project directory", () => {
        const { issues } = validateManifest({
            corabase: "^1",
            apps: { web: { type: "static",
root: "../../etc",
output: "dist" } }
        });
        expect(issues.some(i => i.message.includes("inside the project"))).toBe(true);
    });

    it("refuses absolute paths", () => {
        const { issues } = validateManifest({
            corabase: "^1",
            apps: { web: { type: "static",
root: "/etc",
output: "dist" } }
        });
        expect(issues.some(i => i.message.includes("relative"))).toBe(true);
    });

    describe("backend.runtime", () => {
        it("is required", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { backend: { type: "backend" } }
            });
            expect(issues.find(i => i.path === "apps.backend.runtime")?.message)
                .toMatch(/"managed" or "custom"/);
        });

        it("rejects a value that is neither", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { backend: { type: "backend",
runtime: "hosted" } }
            });
            expect(issues.some(i => i.path === "apps.backend.runtime")).toBe(true);
        });

        it("accepts the image fields under a custom runtime", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    backend: {
                        type: "backend",
                        runtime: "custom",
                        dockerfile: "Dockerfile",
                        context: ".",
                        port: 8080
                    }
                }
            });
            expect(issues).toEqual([]);
        });

        it("refuses the image fields under a managed runtime", () => {
            // Accepting them silently would be accepting a Dockerfile that never
            // gets built.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    backend: { type: "backend",
runtime: "managed",
dockerfile: "Dockerfile" }
                }
            });
            expect(issues.find(i => i.path === "apps.backend.dockerfile")?.message)
                .toMatch(/only applies to a custom runtime/);
        });
    });

    describe("backend.registerDatabase", () => {
        it("is carried through the parse, so a rewrite keeps it", () => {
            const { manifest, issues } = validateManifest({
                corabase: "^1",
                apps: { backend: { type: "backend", runtime: "managed", registerDatabase: true } }
            });
            expect(issues).toEqual([]);
            expect(manifest?.apps.backend).toMatchObject({ registerDatabase: true });
        });

        it("must be a boolean", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { backend: { type: "backend", runtime: "managed", registerDatabase: "yes" } }
            });
            expect(issues.find(i => i.path === "apps.backend.registerDatabase")?.message).toBe("must be a boolean");
        });
    });

    it.each([
        ["config", "config", /tables are declared in backend\/schema/],
        ["config", "shared", /no config package/],
        ["usersCollection", "collections/users", /defineAuthTable in backend\/schema/]
    ])("refuses backend.%s (%j) with the codemod in the message", (field, value, why) => {
        const { manifest, issues } = validateManifest({
            corabase: "^2",
            apps: { backend: { type: "backend", runtime: "managed", [field]: value } }
        });
        expect(manifest).toBeUndefined();
        const message = issues.find(i => i.path === `apps.backend.${field}`)?.message;
        expect(message).toMatch(/^is gone — /);
        expect(message).toMatch(why);
        expect(message).toContain("migrate-collections-to-tables");
    });

    it("refuses a legacy key even beside the new one, rather than letting either win", () => {
        const { issues } = validateManifest({
            corabase: "^2",
            apps: { backend: { type: "backend", runtime: "managed", tables: "backend/schema", config: "config" } }
        });
        expect(issues.map(i => i.path)).toEqual(["apps.backend.config"]);
    });

    it("accepts tables and carries it through", () => {
        const { manifest, issues } = validateManifest({
            corabase: "^2",
            apps: { backend: { type: "backend", runtime: "managed", tables: "db/tables" } }
        });
        expect(issues).toEqual([]);
        expect(manifest?.apps.backend).toEqual({ type: "backend", runtime: "managed", tables: "db/tables" });
    });

    it("holds tables to the path rules", () => {
        const { issues } = validateManifest({
            corabase: "^2",
            apps: { backend: { type: "backend", runtime: "managed", tables: "../elsewhere" } }
        });
        expect(issues.find(i => i.path === "apps.backend.tables")?.message).toBe("must stay inside the project directory");
    });

    it("reports backend.mode as removed rather than ignoring it", () => {
        const { issues } = validateManifest({
            corabase: "^1",
            apps: { backend: { type: "backend",
runtime: "managed",
mode: "baas" } }
        });
        expect(issues.find(i => i.path === "apps.backend.mode")?.message)
            .toMatch(/no longer a field/);
    });

    describe("static.path", () => {
        it("accepts an absolute sub-path", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static",
root: "a",
output: "a/dist",
path: "/admin" } }
            });
            expect(issues).toEqual([]);
        });

        it.each(["admin", "../admin", "/admin/.."])("rejects %s", (bad) => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static",
root: "a",
output: "a/dist",
path: bad } }
            });
            expect(issues.find(i => i.path === "apps.admin.path")?.message)
                .toMatch(/absolute path/);
        });

        it("rejects a trailing slash, so mounting has one shape to reason about", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static",
root: "a",
output: "a/dist",
path: "/admin/" } }
            });
            expect(issues.find(i => i.path === "apps.admin.path")?.message)
                .toMatch(/must not end with a slash/);
        });

        it("refuses two apps at the same path", () => {
            // The first one mounted swallows the other's URLs, and the loser
            // looks like it deployed fine.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    site: { type: "static",
root: "s",
output: "s/dist" },
                    admin: { type: "static",
root: "a",
output: "a/dist",
path: "/" }
                }
            });
            expect(issues.find(i => i.path === "apps.admin.path")?.message)
                .toMatch(/cannot serve the same path/);
        });

        it("treats an omitted path as the root when checking uniqueness", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    site: { type: "static",
root: "s",
output: "s/dist" },
                    admin: { type: "static",
root: "a",
output: "a/dist",
path: "/admin" }
                }
            });
            expect(issues).toEqual([]);
        });

        it("rejects a value that is not a string, naming both forms", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static", root: "a", output: "a/dist", path: 42 } }
            });
            expect(issues.find(i => i.path === "apps.admin.path")?.message)
                .toMatch(/absolute path like "\/admin", or a URL like "https:\/\/admin\.example\.com"/);
        });

        it("refuses an empty segment, which no router serves as written", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static", root: "a", output: "a/dist", path: "/admin//panel" } }
            });
            expect(issues.find(i => i.path === "apps.admin.path")?.message).toMatch(/no empty segment/);
        });
    });

    /**
     * A static app on a hostname of its own: `path` written as an https URL.
     *
     * The split is `parseAppAddress` in `@corabase/types`, shared with the
     * control plane and the runtime. What the CLI adds is the path rules on the
     * path part, the (host, path) uniqueness rule, and errors that name the
     * field and give the fix in the form the author wrote it — the one place a
     * mistake here is cheap to hear about.
     */
    describe("static.path as a URL", () => {
        function pathIssue(value: unknown): string | undefined {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static", root: "a", output: "a/dist", path: value } }
            });
            return issues.find(i => i.path === "apps.admin.path")?.message;
        }

        it("accepts a site on the project host beside an admin on its own hostname", () => {
            // The shape the feature exists for: both at "/", told apart by host.
            const { manifest, issues } = validateManifest({
                corabase: "^1",
                apps: {
                    backend: { type: "backend", runtime: "managed" },
                    web: { type: "static", root: "frontend", output: "frontend/dist", path: "/", spa: true },
                    admin: { type: "static", root: "admin", output: "admin/dist", path: "https://admin.dadaki.com", cms: "/" }
                }
            });
            expect(issues).toEqual([]);
            expect(manifest?.apps.admin).toMatchObject({ path: "https://admin.dadaki.com", cms: "/" });
        });

        it("accepts a path under the hostname", () => {
            expect(pathIssue("https://admin.example.com/cms")).toBeUndefined();
        });

        it("accepts a trailing slash on a bare hostname, which is its root", () => {
            expect(pathIssue("https://admin.example.com/")).toBeUndefined();
        });

        it("accepts a hostname that happens to be named like a reserved path", () => {
            // Reserved prefixes are paths. `api.example.com` is somebody's
            // hostname, and refusing it would be a rule the router never applies.
            expect(pathIssue("https://api.example.com")).toBeUndefined();
        });

        it.each([
            ["http://admin.example.com", /must use https.*"https:\/\/admin\.example\.com"/],
            ["ftp://admin.example.com", /must use https/],
            ["https://user:secret@admin.example.com", /must not contain credentials/],
            ["https://admin.example.com:8443", /must not name a port/],
            ["https://admin.example.com/?preview=1", /must not have a query or fragment/],
            ["https://admin.example.com/#top", /must not have a query or fragment/],
            ["https://admin.example.com?", /must not have a query or fragment/],
            ["https://localhost", /"localhost", which is not a public hostname/],
            ["https://127.0.0.1", /not a public hostname/],
            ["https://[::1]", /not a public hostname/],
            ["https://admin", /"admin", which is not a public hostname/],
            ["https://", /is not a valid URL/],
            ["admin.example.com", /looks like a hostname — write it as a URL: "https:\/\/admin\.example\.com"/],
            ["//admin.example.com", /URL without its scheme — write "https:\/\/admin\.example\.com"/]
        ])("refuses %j, saying why", (value, reason) => {
            expect(pathIssue(value)).toMatch(reason);
        });

        it.each([
            ["https://admin.example.com/cms/", /must not end with a slash — write "https:\/\/admin\.example\.com\/cms", not "https:\/\/admin\.example\.com\/cms\/"/],
            ["https://admin.example.com/../x", /plain path after the hostname.*"https:\/\/admin\.example\.com\/admin"/],
            ["https://admin.example.com//cms", /no empty segment/]
        ])("holds the path part of %j to the path rules, with the fix in URL form", (value, reason) => {
            expect(pathIssue(value)).toMatch(reason);
        });

        it.each(["https://admin.example.com/api", "https://admin.example.com/health/live", "https://admin.example.com/metrics"])(
            "refuses a reserved path under a hostname: %s",
            (value) => {
                // The API's routes are registered before any app's on every
                // hostname, so an app here never answers — or, mounted first,
                // answers the API's requests with its own index.html.
                expect(pathIssue(value)).toMatch(/the backend serves that path on every hostname, this one included/);
            }
        );

        it("refuses two apps at one hostname and path, whatever case the hostname was written in", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    admin: { type: "static", root: "a", output: "a/dist", path: "https://admin.example.com" },
                    panel: { type: "static", root: "p", output: "p/dist", path: "https://Admin.Example.com/" }
                }
            });
            expect(issues.find(i => i.path === "apps.panel.path")?.message)
                .toMatch(/cannot serve the same path — "admin" is already at "https:\/\/admin\.example\.com"/);
        });

        it.each([
            ["the same path with and without a hostname", "/", "https://admin.example.com"],
            ["one hostname at two paths", "https://admin.example.com", "https://admin.example.com/docs"],
            ["two hostnames at one path", "https://admin.example.com", "https://docs.example.com"]
        ])("allows %s", (_label, first, second) => {
            // An app with no hostname is its own value, not a wildcard: at an
            // equal path, the one naming the request's hostname wins there and
            // the other answers everywhere else.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    one: { type: "static", root: "a", output: "a/dist", path: first },
                    two: { type: "static", root: "b", output: "b/dist", path: second }
                }
            });
            expect(issues).toEqual([]);
        });
    });

    describe("staticAppAddress", () => {
        it("splits a URL into its lowercased hostname and the path part", () => {
            expect(staticAppAddress("admin", { path: "https://Admin.Example.com/cms" }))
                .toEqual({ host: "admin.example.com", path: "/cms" });
        });

        it("reads a bare hostname as its root", () => {
            expect(staticAppAddress("admin", { path: "https://admin.example.com" }))
                .toEqual({ host: "admin.example.com", path: "/" });
        });

        it("leaves a path alone, and an absent one at the root", () => {
            expect(staticAppAddress("web", { path: "/admin" })).toEqual({ path: "/admin" });
            expect(staticAppAddress("web", {})).toEqual({ path: "/" });
        });

        it("throws, naming the field, on a value validation would have refused", () => {
            // Guessing an address for it would build or mount the app somewhere
            // it was never declared.
            expect(() => staticAppAddress("admin", { path: "http://admin.example.com" }))
                .toThrow(/apps\.admin\.path must use https/);
        });

        it("prints an address the way it is declared", () => {
            expect(formatAppAddress({ path: "/admin" })).toBe("/admin");
            expect(formatAppAddress({ host: "admin.example.com", path: "/" })).toBe("https://admin.example.com");
            expect(formatAppAddress({ host: "admin.example.com", path: "/cms" })).toBe("https://admin.example.com/cms");
        });
    });

    /**
     * Where the CMS is, which nothing else in the system can observe.
     *
     * It is a React component inside the developer's own app, so its address is
     * a client-side route: not a server route, not a file in the bundle, not
     * anything a probe can distinguish from the SPA fallback. This declaration
     * is the only place it is ever written down, which is why the rules on it
     * are worth enforcing rather than trusting.
     */
    describe("static.cms", () => {
        it("accepts a route inside the app that serves it", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { web: { type: "static",
root: "a",
output: "a/dist",
path: "/",
cms: "/admin" } }
            });
            expect(issues).toEqual([]);
        });

        it("accepts an app that is entirely the CMS", () => {
            // What `cora init` scaffolds: one frontend, at the root, and the
            // whole of it is the panel.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static",
root: "a",
output: "a/dist",
path: "/",
cms: "/" } }
            });
            expect(issues).toEqual([]);
        });

        it("accepts a CMS nested under a non-root app", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { app: { type: "static",
root: "a",
output: "a/dist",
path: "/app",
cms: "/app/admin" } }
            });
            expect(issues).toEqual([]);
        });

        it("rejects a CMS outside the app that declares it", () => {
            // Nothing serves that URL: the app's SPA fallback only answers
            // beneath its own path. The console would offer a confident link to
            // a 404, which is worse than the missing link it replaces.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { app: { type: "static",
root: "a",
output: "a/dist",
path: "/app",
cms: "/admin" } }
            });
            expect(issues.find(i => i.path === "apps.app.cms")?.message)
                .toMatch(/must be inside this app's path/);
        });

        it("does not read a sibling path as containment", () => {
            // `/adm` is not a prefix of `/admin` in any sense that matters — a
            // `startsWith` check would say it is.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { app: { type: "static",
root: "a",
output: "a/dist",
path: "/adm",
cms: "/admin" } }
            });
            expect(issues.find(i => i.path === "apps.app.cms")?.message)
                .toMatch(/must be inside this app's path/);
        });

        it("rejects a relative path with the same message `path` gets", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { web: { type: "static",
root: "a",
output: "a/dist",
cms: "admin" } }
            });
            expect(issues.find(i => i.path === "apps.web.cms")?.message)
                .toMatch(/absolute path/);
        });

        it("refuses a second CMS, naming the app that already has one", () => {
            // Everything downstream says "the project's CMS" — the console
            // button, the app row, `cora apps list`. Two would make each of
            // them pick one arbitrarily.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: {
                    site: { type: "static",
root: "s",
output: "s/dist",
path: "/",
cms: "/admin" },
                    staff: { type: "static",
root: "t",
output: "t/dist",
path: "/staff",
cms: "/staff/admin" }
                }
            });
            expect(issues.find(i => i.path === "apps.staff.cms")?.message)
                .toMatch(/one CMS.*"site"/);
        });

        it("accepts a CMS at the root of an app on its own hostname", () => {
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static", root: "a", output: "a/dist", path: "https://admin.example.com", cms: "/" } }
            });
            expect(issues).toEqual([]);
        });

        it("measures containment against the path part of a URL", () => {
            const accepted = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static", root: "a", output: "a/dist", path: "https://admin.example.com/cms", cms: "/cms/panel" } }
            });
            expect(accepted.issues).toEqual([]);

            // Nothing on admin.example.com answers "/other" for this app — it
            // mounts at "/cms" there — so a console link to it would be a 404.
            const refused = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static", root: "a", output: "a/dist", path: "https://admin.example.com/cms", cms: "/other" } }
            });
            expect(refused.issues.find(i => i.path === "apps.admin.cms")?.message)
                .toMatch(/must be inside this app's path — it is at "https:\/\/admin\.example\.com\/cms", so it cannot serve "\/other"/);
        });

        it.each([
            ["https://admin.example.com/cms", /must be a path, not a URL.*Write "\/cms"/],
            ["//admin.example.com/cms", /must be a path, not a URL.*Write "\/cms"/],
            ["http://admin.example.com", /must be a path, not a URL/]
        ])("refuses %j, which puts a hostname where only a path goes", (cms, reason) => {
            // The app's `path` already says which hostname it answers on; a
            // second one here could only disagree with it.
            const { issues } = validateManifest({
                corabase: "^1",
                apps: { admin: { type: "static", root: "a", output: "a/dist", path: "https://admin.example.com/cms", cms } }
            });
            expect(issues.find(i => i.path === "apps.admin.cms")?.message).toMatch(reason);
        });
    });
});

describe("static.routes", () => {
    const site = (over: Record<string, unknown> = {}) => ({ type: "static", root: "site", output: "site/dist", ...over });
    const validate = (apps: Record<string, unknown>) => validateManifest({ corabase: "^1", apps });

    it("accepts exact and wildcard routes, and carries them onto the app", () => {
        const routes = [{ path: "/sitemap.xml", function: "sitemap" }, { path: "/blog/*", function: "blog" }];
        const { manifest, issues } = validate({ site: site({ path: "https://www.example.com", routes }) });
        expect(issues).toEqual([]);
        expect(manifest?.apps.site).toMatchObject({ routes });
    });

    it("leaves an app without routes without the key, so it is written back as it was", () => {
        const { manifest } = validate({ site: site() });
        expect(manifest?.apps.site).not.toHaveProperty("routes");
        expect(manifest?.apps.site).not.toHaveProperty("frameAncestors");
    });

    it.each([
        [{ path: "/api/sitemap.xml", function: "s" }, "apps.site.routes[0].path", /backend serves that path/],
        [{ path: "/blog/*/x", function: "s" }, "apps.site.routes[0].path", /"\/\*"/],
        [{ path: "/.well-known/x", function: "s" }, "apps.site.routes[0].path", /\/\.well-known/],
        [{ path: "/feed.xml", function: "a/b" }, "apps.site.routes[0].function", /custom function/],
        [{ path: "/feed.xml" }, "apps.site.routes[0].function", /custom function/],
        ["/feed.xml", "apps.site.routes[0]", /must be an object/]
    ])("refuses %j at %s", (route, issuePath, message) => {
        const { issues } = validate({ site: site({ routes: [route] }) });
        expect(issues.find(i => i.path === issuePath)?.message).toMatch(message);
    });

    it("refuses routes that are not a list", () => {
        const { issues } = validate({ site: site({ routes: { path: "/feed.xml", function: "feed" } }) });
        expect(issues.find(i => i.path === "apps.site.routes")?.message).toMatch(/must be a list/);
    });

    it("refuses a route outside the app's path, and one covering all of it", () => {
        const outside = validate({ docs: site({ path: "/docs", routes: [{ path: "/sitemap.xml", function: "s" }] }) });
        expect(outside.issues[0]).toMatchObject({ path: "apps.docs.routes[0].path" });
        expect(outside.issues[0].message).toMatch(/inside this app's path, "\/docs"/);

        const whole = validate({ docs: site({ path: "/docs", routes: [{ path: "/docs/*", function: "s" }] }) });
        expect(whole.issues[0].message).toMatch(/nothing in its build would ever be served/);
    });

    it("refuses two routes at one path", () => {
        const { issues } = validate({
            site: site({ routes: [{ path: "/feed.xml", function: "a" }, { path: "/feed.xml", function: "b" }] })
        });
        expect(issues).toEqual([{
            path: "apps.site.routes[1].path",
            message: '"/feed.xml" is already routed by apps.site.routes[0] — one path has one function'
        }]);
    });

    it("refuses a route another app answers, and names it", () => {
        // `/docs` wins every request under it, on every hostname.
        const { issues } = validate({
            site: site({ routes: [{ path: "/docs/feed.xml", function: "feed" }] }),
            docs: site({ root: "docs", output: "docs/dist", path: "/docs" })
        });
        expect(issues).toEqual([{
            path: "apps.site.routes[0].path",
            message: '"/docs/feed.xml" is answered by "docs", at "/docs" — declare the route on that app instead'
        }]);
    });

    it("refuses a route on a hostname under an app on every hostname that wins there", () => {
        const { issues } = validate({
            site: site({ path: "https://www.example.com", routes: [{ path: "/docs/feed.xml", function: "feed" }] }),
            docs: site({ root: "docs", output: "docs/dist", path: "/docs" })
        });
        expect(issues[0]?.path).toBe("apps.site.routes[0].path");
    });

    it("accepts a route that another app only shadows on its own hostname", () => {
        // The site answers `/sitemap.xml` on every hostname but the admin's.
        const { issues } = validate({
            site: site({ routes: [{ path: "/sitemap.xml", function: "sitemap" }] }),
            admin: site({ root: "admin", output: "admin/dist", path: "https://admin.example.com" })
        });
        expect(issues).toEqual([]);
    });
});

describe("static.redirects and static.cleanUrls", () => {
    const site = (over: Record<string, unknown> = {}) => ({ type: "static", root: "site", output: "site", ...over });
    const validate = (apps: Record<string, unknown>) => validateManifest({ corabase: "^1", apps });

    it("accepts redirects and cleanUrls, and carries them onto the app", () => {
        const redirects = [
            { from: "/old", to: "/new" },
            { from: "/blog/:slug", to: "/posts/:slug", status: 301 },
            { from: "/", to: "/es", query: { lang: "es" }, status: 302 }
        ];
        const { manifest, issues } = validate({ site: site({ path: "https://www.example.com", redirects, cleanUrls: true }) });
        expect(issues).toEqual([]);
        expect(manifest?.apps.site).toMatchObject({ redirects, cleanUrls: true });
    });

    it("accepts the apex app whose only job is sending a domain to www", () => {
        const { issues } = validate({
            apex: site({
                root: "apex", output: "apex", path: "https://example.com",
                redirects: [{ from: "/:path*", to: "https://www.example.com/:path*" }]
            }),
            www: site({ path: "https://www.example.com", cleanUrls: true })
        });
        expect(issues).toEqual([]);
    });

    it("leaves an app without them without the keys, so it is written back as it was", () => {
        const { manifest } = validate({ site: site() });
        expect(manifest?.apps.site).not.toHaveProperty("redirects");
        expect(manifest?.apps.site).not.toHaveProperty("cleanUrls");
    });

    it("writes them back as declared", () => {
        const redirects = [{ from: "/old", to: "/new" }];
        const { manifest } = validate({ site: site({ redirects, cleanUrls: false }) });
        writeManifest(scratch, manifest!);
        const written = JSON.parse(fs.readFileSync(path.join(scratch, "corabase.json"), "utf8"));
        expect(written.apps.site).toMatchObject({ redirects, cleanUrls: false });
    });

    it.each([
        [{ from: "old", to: "/b" }, "apps.site.redirects[0].from", /absolute path/],
        [{ from: "/api/v1/:path*", to: "/b" }, "apps.site.redirects[0].from", /backend answers that path/],
        [{ from: "/a", to: "/b", status: 303 }, "apps.site.redirects[0].status", /301, 302, 307 or 308/],
        [{ from: "/blog/:slug", to: "/posts/:id" }, "apps.site.redirects[0].to", /":id", which "from" does not declare/],
        [{ from: "/a", to: "//evil.example" }, "apps.site.redirects[0].to", /without its scheme/],
        [{ from: "/:path*", to: "/new/:path*" }, "apps.site.redirects[0].to", /redirected forever/],
        [{ from: "/a", to: "/b", query: { lang: 1 } }, "apps.site.redirects[0].query", /exact string/],
        ["/old -> /new", "apps.site.redirects[0]", /must be an object/]
    ])("refuses %j at %s", (redirect, issuePath, message) => {
        const { issues } = validate({ site: site({ redirects: [redirect] }) });
        expect(issues.find(i => i.path === issuePath)?.message).toMatch(message);
    });

    it("refuses redirects that are not a list, and cleanUrls that is not a boolean", () => {
        const { issues } = validate({ site: site({ redirects: { from: "/a", to: "/b" }, cleanUrls: "true" }) });
        expect(issues.find(i => i.path === "apps.site.redirects")?.message).toMatch(/must be a list/);
        expect(issues.find(i => i.path === "apps.site.cleanUrls")?.message).toBe("must be a boolean");
    });

    it("refuses a host the app never answers on", () => {
        const { issues } = validate({
            site: site({ path: "https://www.example.com", redirects: [{ from: "/a", to: "/b", host: "example.com" }] })
        });
        expect(issues).toEqual([{ path: "apps.site.redirects[0].host", message: 'can never match: this app answers only on "www.example.com"' }]);
    });

    it("refuses a second redirect matching the same requests, which would never fire", () => {
        const { issues } = validate({
            site: site({
                redirects: [
                    { from: "/a", to: "/b", query: { x: "1", y: "2" } },
                    { from: "/a", to: "/c", query: { y: "2", x: "1" } },
                    { from: "/a", to: "/d", query: { x: "2" } }
                ]
            })
        });
        expect(issues).toEqual([{
            path: "apps.site.redirects[1].from",
            message: "matches the same requests as apps.site.redirects[0], which answers first — this one would never fire"
        }]);
    });

    it("carries a host and a notHost redirect on the same path, which match different requests", () => {
        const redirects = [
            { from: "/", to: "/app.html", host: "app.example.com", status: 307 },
            { from: "/", to: "/demo.html", notHost: "app.example.com", status: 307 }
        ];
        const { issues, manifest } = validate({ site: site({ redirects }) });
        expect(issues).toEqual([]);
        const app = manifest?.apps.site;
        expect(app?.type === "static" ? app.redirects : undefined).toEqual(redirects);
    });

    it("refuses a notHost beside a host", () => {
        const { issues } = validate({
            site: site({ redirects: [{ from: "/a", to: "/b", host: "example.com", notHost: "www.example.com" }] })
        });
        expect(issues.map(i => i.path)).toEqual(["apps.site.redirects[0].notHost"]);
    });

    it("refuses a redirect another app answers, and names it", () => {
        const { issues } = validate({
            site: site({ redirects: [{ from: "/docs/old", to: "/new" }] }),
            docs: site({ root: "docs", output: "docs/dist", path: "/docs" })
        });
        expect(issues).toEqual([{
            path: "apps.site.redirects[0].from",
            message: '"/docs/old" is answered by "docs", at "/docs" — declare the redirect on that app instead'
        }]);
    });

    it("warns about a field a redirect does not have, naming Vercel's spelling", () => {
        const warnings: string[] = [];
        const original = console.warn;
        console.warn = (message: string) => { warnings.push(message); };
        try {
            const { issues } = validate({ site: site({ redirects: [{ from: "/a", to: "/b", destination: "/c", permanent: true }] }) });
            expect(issues).toEqual([]);
        } finally {
            console.warn = original;
        }
        expect(warnings.join("\n")).toMatch(/redirects\[0\]\.destination is not a field of a redirect — it is ignored — write "to"/);
        expect(warnings.join("\n")).toMatch(/redirects\[0\]\.permanent .* "status": 308/);
        warnings.length = 0;
        console.warn = (message: string) => { warnings.push(message); };
        try {
            validate({ site: site({ redirects: [{ from: "/a", to: "/b", missing: [{ type: "host", value: "x.example.com" }] }] }) });
        } finally {
            console.warn = original;
        }
        expect(warnings.join("\n")).toMatch(/redirects\[0\]\.missing .* "notHost"/);
    });
});

describe("static.frameAncestors", () => {
    const site = (frameAncestors: unknown) => ({ type: "static", root: "site", output: "site/dist", frameAncestors });
    const validate = (frameAncestors: unknown) => validateManifest({ corabase: "^1", apps: { site: site(frameAncestors) } });

    it("accepts a list of origins and carries it onto the app", () => {
        const origins = ["https://admin.example.com", "http://localhost:5173"];
        const { manifest, issues } = validate(origins);
        expect(issues).toEqual([]);
        expect(manifest?.apps.site).toMatchObject({ frameAncestors: origins });
    });

    it.each([
        ["https://*.example.com", /wildcards are not accepted/],
        ["*", /wildcards are not accepted/],
        ["'self'", /keywords are not accepted/],
        ["http://admin.example.com", /must use https/],
        ["https://admin.example.com/", /"https:\/\/admin\.example\.com"/],
        ["https://admin.example.com; script-src *", /wildcards|public hostname|origin alone/]
    ])("refuses %j, with the fix", (origin, message) => {
        const { issues } = validate([origin]);
        expect(issues[0]).toMatchObject({ path: "apps.site.frameAncestors[0]" });
        expect(issues[0].message).toMatch(message);
    });

    it("refuses a value that is not a list", () => {
        const { issues } = validate("https://admin.example.com");
        expect(issues).toEqual([{ path: "apps.site.frameAncestors", message: 'must be a list of origins like ["https://admin.example.com"]' }]);
    });
});

/**
 * Unknown fields are warned about, never fatal.
 *
 * Both halves matter. A typo silently dropped is the blank-page class of bug —
 * `pathh` builds for `/`, mounts at `/`, and the only symptom is the app not
 * being where you put it. But an unknown field is also exactly what an older
 * CLI sees in a manifest written for a newer one, and failing there would make
 * every future field a breaking change.
 */
describe("unknown fields", () => {
    let warnings: string[];
    let warn: typeof console.warn;

    beforeEach(() => {
        warnings = [];
        warn = console.warn;
        console.warn = (msg?: unknown) => { warnings.push(String(msg)); };
    });
    afterEach(() => { console.warn = warn; });

    const validate = (app: Record<string, unknown>) =>
        validateManifest({ corabase: "^1",
apps: { admin: app } });

    it("does not also call a refused legacy field unknown", () => {
        // `config` and `usersCollection` are refused by name, with the codemod;
        // "not a field this CLI knows … your CLI may be older" beside that would
        // send the reader to upgrade a CLI that is newer than the manifest.
        const { issues } = validate({ type: "backend", runtime: "managed", config: "config", usersCollection: "collections/users" });
        expect(issues.map(i => i.path).sort()).toEqual(["apps.admin.config", "apps.admin.usersCollection"]);
        expect(warnings).toEqual([]);
    });

    it("names a typo and suggests the field it nearly is", () => {
        const { issues } = validate({ type: "static",
root: "a",
output: "a/dist",
pathh: "/admin" });

        expect(issues).toEqual([]); // not fatal
        expect(warnings.join(" ")).toMatch(/apps\.admin\.pathh/);
        expect(warnings.join(" ")).toMatch(/Did you mean "path"/);
    });

    it("still accepts a field from the future, saying it is ignored", () => {
        const { manifest, issues } = validate({
            type: "static",
            root: "a",
            output: "a/dist",
            edgeRegions: ["fra1"]
        });

        expect(issues).toEqual([]);
        expect(manifest?.apps.admin).toBeDefined();
        expect(warnings.join(" ")).toMatch(/older than this manifest/);
    });

    it("says nothing about a manifest that uses only known fields", () => {
        // A guard that cries wolf gets ignored, and then it is not a guard.
        validateManifest({
            corabase: "^1",
            apps: {
                backend: { type: "backend",
runtime: "custom",
dockerfile: "Dockerfile",
context: ".",
port: 8080 },
                admin: { type: "static",
root: "a",
build: "x",
output: "a/dist",
path: "/admin",
spa: true }
            }
        });

        expect(warnings).toEqual([]);
    });

    it("does not suggest a wildly different field", () => {
        validate({ type: "static",
root: "a",
output: "a/dist",
somethingElseEntirely: 1 });
        expect(warnings.join(" ")).not.toMatch(/Did you mean/);
    });

    it.each(["host", "hostname", "domain"])("answers a `%s` field with the URL form it was reaching for", (field) => {
        // "Your CLI may be older than this manifest" is false here, and sends
        // the reader off to upgrade a CLI that already does what they wanted.
        const { issues } = validate({ type: "static", root: "a", output: "a/dist", path: "/cms", [field]: "https://admin.example.com/" });

        expect(issues).toEqual([]);
        expect(warnings.join(" ")).toMatch(new RegExp(`apps\\.admin\\.${field} is not a field`));
        expect(warnings.join(" ")).toMatch(/"path": "https:\/\/admin\.example\.com\/cms"/);
        expect(warnings.join(" ")).not.toMatch(/older than this manifest/);
    });
});

describe("synthesizeManifest", () => {
    it("infers the stock template layout", () => {
        mkdir("backend/schema");
        mkdir("backend/functions");
        mkdir("frontend");

        const manifest = synthesizeManifest(scratch);

        expect(manifest.corabase).toBe(CURRENT_RUNTIME_RANGE);
        expect(manifest.apps.backend).toMatchObject({ type: "backend",
runtime: "managed" });
        expect(manifest.apps.web.type).toBe("static");
    });

    it("writes only what differs from a default, as the scaffold's corabase.json does", () => {
        mkdir("backend/schema");
        mkdir("backend/functions");
        mkdir("backend/crons");
        mkdir("frontend");

        const manifest = synthesizeManifest(scratch);

        expect(manifest.apps.backend).toEqual({ type: "backend", runtime: "managed" });
        expect(manifest.apps.web).not.toHaveProperty("spa");
    });

    it("builds the static app with the project's package manager, as init spells it", () => {
        mkdir("frontend");
        touch("pnpm-lock.yaml");
        expect(synthesizeManifest(scratch).apps.web).toMatchObject({ build: "pnpm --filter ./frontend run build" });

        fs.rmSync(path.join(scratch, "pnpm-lock.yaml"));
        touch("package-lock.json");
        expect(synthesizeManifest(scratch).apps.web).toMatchObject({ build: "npm run build -w frontend" });
    });

    it("does NOT infer a custom runtime from a stranded entrypoint", () => {
        // Every scaffolded project used to carry `backend/src/index.ts` whether
        // or not it wanted its own server, so inferring from it landed projects
        // on the custom runtime without anyone choosing it.
        mkdir("backend/schema");
        touch("backend/src/index.ts");

        const manifest = synthesizeManifest(scratch);

        expect(manifest.apps.backend).toMatchObject({ type: "backend",
runtime: "managed" });
        expect(assessManagedCompatibility(manifest).eligible).toBe(true);
    });

    describe("the warning about backend/src/index.ts", () => {
        let warnings: string[];
        const original = console.warn;
        beforeEach(() => {
            warnings = [];
            console.warn = (message: string) => { warnings.push(message); };
        });
        afterEach(() => { console.warn = original; });

        const write = (relative: string, text: string) => {
            touch(relative);
            fs.writeFileSync(path.join(scratch, relative), text);
        };

        it("never tells a self-hosted app with a Dockerfile of another name to delete its entrypoint", () => {
            mkdir("backend/schema");
            touch("backend/src/index.ts");
            write("Dockerfile.package", "FROM node:22\nCMD [\"node\", \"backend/dist/index.js\"]\n");

            synthesizeManifest(scratch);

            expect(warnings).toEqual([]);
            expect(entrypointRunner(scratch)).toBe("Dockerfile.package");
        });

        it.each([
            ["a compose file that builds the app", "docker-compose.yml", "services:\n  api:\n    build: .\n", "docker-compose.yml"],
            ["a backend start script", "backend/package.json", JSON.stringify({ scripts: { start: "node dist/index.js" } }), "backend/package.json (scripts.start)"],
            ["a root script naming the entrypoint", "package.json", JSON.stringify({ scripts: { dev: "tsx watch backend/src/index.ts" } }), "package.json (scripts.dev)"],
            ["a manifest declaring a custom runtime", "corabase.json", JSON.stringify({ corabase: "^1", apps: { api: { type: "backend", runtime: "custom", dockerfile: "ops/api.docker" } } }), "corabase.json"]
        ])("says nothing when %s runs it", (_label, file, text, runner) => {
            mkdir("backend/schema");
            touch("backend/src/index.ts");
            write(file, text);

            synthesizeManifest(scratch);

            expect(warnings).toEqual([]);
            expect(entrypointRunner(scratch)).toBe(runner);
        });

        it("still speaks up when nothing runs it, a compose file for Postgres alone included, and never says delete", () => {
            mkdir("backend/schema");
            touch("backend/src/index.ts");
            write("docker-compose.yml", "services:\n  db:\n    image: postgres:16\n");
            write("backend/package.json", JSON.stringify({ scripts: { build: "cora schema generate && tsc" } }));

            synthesizeManifest(scratch);

            expect(entrypointRunner(scratch)).toBeUndefined();
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toMatch(/nothing here runs it/);
            expect(warnings[0]).toMatch(/cora eject/);
            expect(warnings[0]).not.toMatch(/delete/i);
        });
    });

    it("infers a custom runtime from a Dockerfile, which does build an image", () => {
        mkdir("backend/schema");
        touch("Dockerfile");

        const manifest = synthesizeManifest(scratch);

        expect(manifest.apps.backend).toMatchObject({
            type: "backend",
            runtime: "custom",
            dockerfile: "Dockerfile"
        });
        expect(assessManagedCompatibility(manifest).eligible).toBe(false);
    });

    it("does not infer a backend from a config/ directory alone", () => {
        // The config package is gone; a lone `config/` is somebody else's
        // directory, not a backend.
        mkdir("config/collections");
        expect(synthesizeManifest(scratch).apps.backend).toBeUndefined();
    });

    it("still declares a backend when there is no schema directory", () => {
        // Tables are introspected from the live database at boot; that is
        // derived from the missing directory, not declared.
        mkdir("backend/functions");

        const manifest = synthesizeManifest(scratch);

        expect(manifest.apps.backend).toMatchObject({ type: "backend",
runtime: "managed" });
        expect(manifest.apps.backend).not.toHaveProperty("mode");
    });
});

describe("loadManifest", () => {
    it("synthesizes one when the file is absent, rather than failing", () => {
        mkdir("backend/schema");

        const loaded = loadManifest(scratch);

        expect(loaded.source).toBe("synthesized");
        expect(loaded.manifest.apps.backend).toBeDefined();
    });

    it("reads a real file when present", () => {
        writeManifest(scratch, {
            corabase: "^1",
            apps: { backend: { type: "backend",
runtime: "managed" } }
        });

        const loaded = loadManifest(scratch);

        expect(loaded.source).toBe("file");
        expect(loaded.filePath).toBe(path.join(scratch, "corabase.json"));
    });

    it("throws on a malformed manifest instead of silently building something else", () => {
        fs.writeFileSync(path.join(scratch, "corabase.json"), "{ nope");
        expect(() => loadManifest(scratch)).toThrow(ManifestError);
    });

    it("carries the validation issues on the error", () => {
        fs.writeFileSync(
            path.join(scratch, "corabase.json"),
            JSON.stringify({ apps: { web: { type: "static" } } })
        );

        try {
            loadManifest(scratch);
            expect.unreachable("should have thrown");
        } catch (err) {
            expect(err).toBeInstanceOf(ManifestError);
            expect((err as ManifestError).issues.length).toBeGreaterThan(0);
        }
    });

    it("round-trips through writeManifest", () => {
        const original = {
            corabase: "^1",
            apps: {
                backend: { type: "backend" as const,
runtime: "managed" as const },
                admin: {
                    type: "static" as const,
                    root: "frontend",
                    output: "frontend/dist",
                    path: "/admin"
                }
            }
        };
        writeManifest(scratch, original);

        expect(loadManifest(scratch).manifest.apps).toEqual(original.apps);
    });

    it("keeps a URL path as written through a rewrite", () => {
        // `cora eject` loads the manifest and writes it back. A load that
        // stored the split pieces would have that rewrite turn
        // "https://admin.example.com" into "/" — the app silently moved off
        // its hostname, in a commit about the backend's runtime.
        const original = {
            corabase: "^1",
            apps: {
                admin: {
                    type: "static" as const,
                    root: "admin",
                    output: "admin/dist",
                    path: "https://Admin.Example.com/cms",
                    cms: "/cms"
                }
            }
        };
        fs.writeFileSync(path.join(scratch, "corabase.json"), JSON.stringify(original));

        writeManifest(scratch, loadManifest(scratch).manifest);

        expect(JSON.parse(fs.readFileSync(path.join(scratch, "corabase.json"), "utf8")).apps).toEqual(original.apps);
    });
});

/**
 * A rewrite must not delete what it did not write.
 *
 * `writeManifest` emitted exactly `$schema`, `rebase` and `apps`, and two
 * commands with no visible relationship to either key rewrite this file:
 * `cora eject` (whose output announces `corabase.json … runtime: custom`) and
 * `cora apps init --force`. So an organisation's committed
 * `"telemetry": false` — the only repository-wide privacy control the CLI
 * honours, which overrides every developer's own opt-in — was silently deleted,
 * and with it a multi-bucket project's whole `storage` topology.
 *
 * `parseManifest` dropped `telemetry` too, so the loss survived a load as well
 * as a write.
 */
describe("writeManifest preserves the whole file", () => {
    /**
     * Every data key `CorabaseProjectManifest` declares, read out of the type
     * itself. A hand-listed set is exactly the mistake being fixed here: it
     * would lose the *next* key added the same way it lost these two.
     */
    function declaredManifestKeys(): string[] {
        const source = fs.readFileSync(
            path.resolve(here, "../../types/src/types/project_manifest.ts"),
            "utf8"
        );
        const body = /export interface CorabaseProjectManifest \{([\s\S]*?)\n\}/.exec(source)?.[1];
        expect(body, "CorabaseProjectManifest not found — did the interface move?").toBeTruthy();
        // Top-level members only: nested object literals are indented deeper.
        // `rebase` is the deprecated pre-0.39 spelling of `corabase`: read, never written.
        return [...(body as string).matchAll(/^ {4}(\$?[a-zA-Z]+)\??:/gm)].map(m => m[1]).filter(key => key !== "rebase");
    }

    const full = {
        $schema: "https://corabase.dev/schemas/corabase.json",
        corabase: "^1",
        apps: {
            backend: {
                type: "backend" as const,
                runtime: "managed" as const
            }
        },
        telemetry: false
    };

    it("round-trips every key the type declares", () => {
        // Guards the fixture: a key added to the type and not tested here would
        // otherwise be lost silently, which is how these two were lost.
        expect(Object.keys(full).sort()).toEqual(declaredManifestKeys().sort());

        writeManifest(scratch, full);

        expect(loadManifest(scratch).manifest).toEqual(full);
    });

    it("keeps the telemetry opt-out a rewrite did not model", () => {
        // `cora apps init --force` writes a *synthesized* manifest: it cannot
        // know either key, because both are authored rather than inferred.
        fs.writeFileSync(
            path.join(scratch, "corabase.json"),
            `${JSON.stringify(full, null, 4)}\n`
        );

        writeManifest(scratch, {
            corabase: "^1",
            apps: {
                backend: {
                    type: "backend",
                    runtime: "custom",
                    dockerfile: "Dockerfile",
                    port: 8080
                }
            }
        });

        const after = loadManifest(scratch).manifest;
        expect(after.telemetry).toBe(false);
        expect(after.apps.backend).toMatchObject({ runtime: "custom" });
    });

    it("carries a key it has never heard of", () => {
        fs.writeFileSync(
            path.join(scratch, "corabase.json"),
            `${JSON.stringify({
                ...full,
                someFutureKey: { kept: true }
            }, null, 4)}\n`
        );

        writeManifest(scratch, full);

        const raw = JSON.parse(fs.readFileSync(path.join(scratch, "corabase.json"), "utf8"));
        expect(raw.someFutureKey).toEqual({ kept: true });
    });

    it("carries an app field it does not model — a typo or a newer CLI's — through a rewrite", () => {
        // `generate-sdk --register` adds `registerDatabase` and writes the
        // validated manifest back, whose apps are constructed field by field:
        // `futureField` and the typo `pathh` used to vanish from the file.
        fs.writeFileSync(path.join(scratch, "corabase.json"), `${JSON.stringify({
            ...full,
            apps: {
                backend: { type: "backend", runtime: "managed", futureField: { on: true } },
                admin: { type: "static", root: "frontend", output: "frontend/dist", pathh: "/admin" }
            }
        }, null, 4)}\n`);
        const loaded = loadManifest(scratch).manifest;
        writeManifest(scratch, {
            ...loaded,
            apps: { ...loaded.apps, backend: { ...loaded.apps.backend, registerDatabase: true } as CorabaseBackendAppConfig }
        });

        const raw = JSON.parse(fs.readFileSync(path.join(scratch, "corabase.json"), "utf8"));
        expect(raw.apps.backend).toEqual({ type: "backend", runtime: "managed", registerDatabase: true, futureField: { on: true } });
        expect(raw.apps.admin.pathh).toBe("/admin");
    });

    it("does not carry an old app's fields onto an app of another type, or one the caller removed", () => {
        fs.writeFileSync(path.join(scratch, "corabase.json"), `${JSON.stringify({
            ...full,
            apps: { backend: { type: "backend", runtime: "managed", futureField: 1 }, gone: { type: "backend", runtime: "managed", x: 1 } }
        }, null, 4)}\n`);
        writeManifest(scratch, { corabase: "^1", apps: { backend: { type: "static", root: "web", output: "web/dist" } } });
        const raw = JSON.parse(fs.readFileSync(path.join(scratch, "corabase.json"), "utf8"));
        expect(raw.apps.backend).not.toHaveProperty("futureField");
        expect(raw.apps).not.toHaveProperty("gone");
    });

    it("rejects a telemetry value that is not a boolean, rather than ignoring it", () => {
        // `"telemetry": "false"` is the mistake that leaves sharing on while
        // looking like it is off.
        fs.writeFileSync(
            path.join(scratch, "corabase.json"),
            JSON.stringify({
                ...full,
                telemetry: "false"
            })
        );

        expect(() => loadManifest(scratch)).toThrow(ManifestError);
    });
});

describe("selectDeployApp", () => {
    const manifest = (apps: Record<string, unknown>) =>
        validateManifest({ corabase: "^1",
apps }).manifest!;

    const BACKEND = { type: "backend",
runtime: "managed" };
    const STATIC = (path: string) =>
        ({ type: "static",
root: "frontend",
output: "frontend/dist",
path });

    it("takes the backend when nothing is named", () => {
        const m = manifest({ backend: BACKEND,
web: STATIC("/") });
        expect(selectDeployApp(m).name).toBe("backend");
    });

    it("takes the only app in a repository that has no backend", () => {
        // The whole point: a repository holding just an admin panel is an
        // ordinary thing, not a repository with a missing backend.
        const m = manifest({ admin: STATIC("/admin") });
        expect(selectDeployApp(m).name).toBe("admin");
        expect(selectDeployApp(m).app.type).toBe("static");
    });

    it("takes the app that was named", () => {
        const m = manifest({ backend: BACKEND,
admin: STATIC("/admin") });
        expect(selectDeployApp(m, "admin").name).toBe("admin");
    });

    it("refuses a name this repository does not declare, and lists what it has", () => {
        // Guessing past a typo would deploy the wrong app to a live project.
        const m = manifest({ backend: BACKEND,
admin: STATIC("/admin") });
        expect(() => selectDeployApp(m, "adminn")).toThrow(/no app named "adminn"/);
        expect(() => selectDeployApp(m, "adminn")).toThrow(/backend, admin/);
    });

    it("refuses to guess between several static apps", () => {
        // Picking one would publish somebody's admin panel at their marketing
        // domain, and the failure would look like a build problem.
        const m = manifest({ web: STATIC("/"),
admin: STATIC("/admin") });
        expect(() => selectDeployApp(m)).toThrow(/no obvious one to deploy/);
        expect(() => selectDeployApp(m)).toThrow(/web, admin/);
    });

    it("says so when there is nothing to deploy at all", () => {
        expect(() => selectDeployApp({ corabase: "^1",
apps: {} })).toThrow(/no apps/);
    });
});

describe("cmsMountOf", () => {
    it("finds the app that mounts the CMS and where", () => {
        const mount = cmsMountOf({
            corabase: "^1",
            apps: {
                backend: { type: "backend", runtime: "managed" },
                web: { type: "static", root: "f", output: "f/dist", path: "/", cms: "/admin" }
            }
        });
        expect(mount).toMatchObject({ appName: "web", path: "/admin" });
        expect(mount).not.toHaveProperty("host");
    });

    it("keeps the CMS a path, and says which hostname it is on", () => {
        // A caller holding a local or project URL must not append the app's
        // `path` to it — that is how `http://localhost:5173https://…` happens.
        const mount = cmsMountOf({
            corabase: "^1",
            apps: {
                web: { type: "static", root: "frontend", output: "frontend/dist", path: "/" },
                admin: { type: "static", root: "admin", output: "admin/dist", path: "https://Admin.Dadaki.com", cms: "/" }
            }
        });
        expect(mount).toMatchObject({ appName: "admin", path: "/", host: "admin.dadaki.com" });
    });

    it("is undefined when no app declares one", () => {
        // Not "the CMS is at /" — the project has not said, and every caller
        // renders not-knowing as nothing rather than as a guess.
        expect(cmsMountOf({
            corabase: "^1",
            apps: { web: { type: "static", root: "f", output: "f/dist", path: "/" } }
        })).toBeUndefined();
    });
});

describe("compareMountOrder", () => {
    it("mounts the longest path first, and at an equal path the app with a hostname first", () => {
        // The runtime's matching rule, as a sort: on admin.example.com the app
        // naming it wins at "/", and the app on every hostname answers the rest.
        const order = [
            { path: "/" },
            { host: "admin.example.com", path: "/" },
            { path: "/docs" },
            { host: "admin.example.com", path: "/cms/panel" }
        ].sort(compareMountOrder);
        expect(order).toEqual([
            { host: "admin.example.com", path: "/cms/panel" },
            { path: "/docs" },
            { host: "admin.example.com", path: "/" },
            { path: "/" }
        ]);
    });
});

describe("buildableApps", () => {
    it("builds the backend before anything that might consume its SDK", () => {
        const order = buildableApps({
            corabase: "^1",
            apps: {
                site: { type: "static",
root: "site",
output: "site/dist" },
                backend: { type: "backend",
runtime: "managed" },
                admin: { type: "static",
root: "admin",
output: "admin/dist",
path: "/admin" }
            }
        }).map(a => a.name);

        expect(order[0]).toBe("backend");
        expect(order.slice(1).sort()).toEqual(["admin", "site"]);
    });
});

describe("assessManagedCompatibility", () => {
    it("accepts a backend that declares the managed runtime", () => {
        const result = assessManagedCompatibility({
            corabase: "^1",
            apps: {
                backend: { type: "backend",
runtime: "managed" },
                web: { type: "static",
root: "f",
output: "f/dist" }
            }
        });

        expect(result.eligible).toBe(true);
        expect(result.reasons).toEqual([]);
    });

    it("reads the declared value rather than deducing one", () => {
        const result = assessManagedCompatibility({
            corabase: "^1",
            apps: { backend: { type: "backend",
runtime: "custom",
dockerfile: "Dockerfile" } }
        });

        expect(result.eligible).toBe(false);
        expect(result.reasons.join(" ")).toMatch(/declares runtime: "custom"/);
    });

    it("says so when this repository declares no backend at all", () => {
        // A frontend-only repository is a normal thing in a multi-repo project;
        // it simply is not the repository that selects the runtime.
        const result = assessManagedCompatibility({
            corabase: "^1",
            apps: { web: { type: "static",
root: "f",
output: "f/dist" } }
        });

        expect(result.eligible).toBe(false);
        expect(result.reasons.join(" ")).toMatch(/No backend app/);
    });
});

describe("resolveBackendPaths", () => {
    it("fills in the conventional locations", () => {
        expect(resolveBackendPaths({ type: "backend",
runtime: "managed" }, scratch)).toEqual({
            tables: "backend/schema",
            functions: "backend/functions",
            crons: "backend/crons",
            schema: "backend/src/schema.generated.ts",
            resources: "backend/resources.ts",
            storage: "backend/storage.ts",
            hooks: "backend/hooks.ts",
            generated: "backend/generated",
            hasTables: false
        });
    });

    it("respects what the manifest states, and keeps schema meaning the generated module", () => {
        expect(resolveBackendPaths({
            type: "backend",
            runtime: "managed",
            tables: "db/tables",
            functions: "api/fns",
            schema: "backend/src/drizzle.ts"
        }, scratch)).toMatchObject({
            tables: "db/tables",
            functions: "api/fns",
            schema: "backend/src/drizzle.ts"
        });
    });

    it("derives hasTables from the directory's index, not from the directory", () => {
        // This replaces `mode: "cms" | "baas"`. Where tables come from was
        // never an independent choice — and an index is what the loader reads.
        const app: CorabaseBackendAppConfig = { type: "backend", runtime: "managed" };
        mkdir("backend/schema");
        touch("backend/schema/posts.ts");
        expect(resolveBackendPaths(app, scratch).hasTables).toBe(false);
        touch("backend/schema/index.ts");
        expect(resolveBackendPaths(app, scratch).hasTables).toBe(true);
    });

    it.each(["index.mts", "index.js", "index.mjs"])("finds a %s too, as a compiled tree has", (file) => {
        touch(`backend/schema/${file}`);
        expect(resolveBackendPaths({ type: "backend", runtime: "managed" }, scratch).hasTables).toBe(true);
    });

    it("looks for the index where tables points", () => {
        touch("backend/schema/index.ts");
        const moved: CorabaseBackendAppConfig = { type: "backend", runtime: "managed", tables: "db/tables" };
        expect(resolveBackendPaths(moved, scratch).hasTables).toBe(false);
        touch("db/tables/index.ts");
        expect(resolveBackendPaths(moved, scratch).hasTables).toBe(true);
    });

    it("does not read a legacy config/collections as declared tables", () => {
        mkdir("config/collections");
        touch("config/collections/index.ts");
        expect(resolveBackendPaths({ type: "backend", runtime: "managed" }, scratch).hasTables).toBe(false);
    });
});

describe("findTablesIndex", () => {
    it("prefers the TypeScript source over a compiled sibling", () => {
        touch("backend/schema/index.js");
        touch("backend/schema/index.ts");
        expect(findTablesIndex(path.join(scratch, "backend/schema"))).toBe(path.join(scratch, "backend/schema/index.ts"));
    });

    it("is undefined for a directory with no index, or no directory", () => {
        expect(findTablesIndex(path.join(scratch, "backend/schema"))).toBeUndefined();
    });
});

describe("a manifest from before the rename to Corabase", () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-manifest-")); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it("still loads from rebase.json, with its range under `rebase`", () => {
        fs.writeFileSync(path.join(dir, "rebase.json"), JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend", runtime: "managed" } } }));
        const loaded = loadManifest(dir);
        expect(loaded.manifest.corabase).toBe("^1");
        expect(manifestPath(dir)).toBe(path.join(dir, "rebase.json"));
    });

    it("prefers corabase.json when both are there", () => {
        fs.writeFileSync(path.join(dir, "rebase.json"), JSON.stringify({ corabase: "^1", apps: {} }));
        fs.writeFileSync(path.join(dir, "corabase.json"), JSON.stringify({ corabase: "^1", apps: { backend: { type: "backend", runtime: "managed" } } }));
        expect(manifestPath(dir)).toBe(path.join(dir, "corabase.json"));
        expect(Object.keys(loadManifest(dir).manifest.apps)).toEqual(["backend"]);
    });
});
