/**
 * `corabase cloud domains`, against the control plane's per-host model.
 *
 * A project's hostnames are rows of `project_domains`, served by the `domains`
 * function the console uses. The Ingress is built from those rows, and reads
 * the single `projects.customDomain` column only for a project that has none.
 * The CLI wrote that column: on any project with a row, `domains remove`
 * reported the domain removed while the host stayed served, and `domains add`
 * followed by `verify` said "verified and live" for a host that was never
 * served — until the next console change overwrote the column and it vanished
 * from `domains list` as well.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("./context", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./context")>();
    return {
        ...actual,
        requireClient: vi.fn(),
        requireProject: vi.fn(async () => "proj_1"),
        displayProjectRef: vi.fn(() => "shop")
    };
});

import * as context from "./context";
import { fakeCloudClient } from "../../../test/helpers/cloud-client";
import { domainsCommand } from "./domains";
import { setCertificateCheckerForTest, type CertificateCheck } from "./certificate";

class Exited extends Error {
    constructor(readonly code: number) {
        super(`process.exit(${code})`);
    }
}

type Invoke = (name: string, body: unknown, opts?: { method?: string; path?: string }) => Promise<unknown>;

const instructions = {
    pointing: { type: "CNAME", name: "www.example.com", values: ["shop.rebase.website"] },
    ownership: { type: "TXT", name: "_rebase-challenge.www.example.com", values: ["rebase-verify=abc"] }
};

const shop = {
    id: "dom-1",
    host: "shop.example.com",
    primary: true,
    status: "verified",
    verifiedAt: "2026-09-12T10:00:00.000Z",
    isApex: false,
    tenantHost: "shop.rebase.website",
    instructions
};

const www = { ...shop, id: "dom-2", host: "www.example.com", primary: false, status: "pending", verifiedAt: null };

let invoke: ReturnType<typeof vi.fn<Invoke>>;
/** What each verified host's HTTPS answers; a test sets the ones it is about. Never a real socket. */
let certificates: Map<string, CertificateCheck>;
let certificateChecks: string[];
let update: Mock<(id: string, values: Record<string, unknown>) => Promise<unknown>>;
let stdout: string[];
let said: string[];

/** A control plane answering `domains` with these rows, and `verify-domain` with this column. */
function controlPlane(opts: {
    rows?: unknown[] | "no-function";
    column?: { domain: string | null; status: string };
    handle?: Invoke;
}): void {
    // The column as the control plane holds it, so a write to it reads back.
    let column = opts.column ?? { domain: null, status: "none" };
    invoke = vi.fn<Invoke>(async (name, body, o) => {
        const answered = await opts.handle?.(name, body, o);
        if (answered !== undefined) return answered;
        if (name === "domains" && o?.method === "GET") {
            if (opts.rows === "no-function") {
                throw Object.assign(new Error("No function named 'domains'."), { status: 404, code: "FUNCTION_NOT_FOUND" });
            }
            return { tenantHost: "shop.rebase.website", domains: opts.rows ?? [] };
        }
        if (name === "verify-domain" && o?.method === "GET") return column;
        throw new Error(`unexpected call ${name} ${o?.method ?? "POST"} ${o?.path ?? ""}`);
    });
    update = vi.fn(async (_id: string, values: Record<string, unknown>) => {
        const customDomain = values.customDomain;
        if (customDomain !== undefined) {
            column = typeof customDomain === "string" && customDomain
                ? { domain: customDomain, status: "pending" }
                : { domain: null, status: "none" };
        }
        return {};
    });
    vi.mocked(context.requireClient).mockResolvedValue({
        client: fakeCloudClient({
            invoke,
            collection: () => ({ update })
        }),
        url: "https://cp.example"
    });
}

/** The calls that were not reads. */
function writes(): Array<Parameters<Invoke>> {
    return invoke.mock.calls.filter(([, , o]) => o?.method !== "GET");
}

beforeEach(() => {
    certificates = new Map();
    certificateChecks = [];
    setCertificateCheckerForTest(async (host) => {
        certificateChecks.push(host);
        return certificates.get(host) ?? { state: "ready" };
    });
    stdout = [];
    said = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
        stdout.push(String(chunk));
        return true;
    }) as typeof process.stdout.write);
    const capture = (...args: unknown[]) => { said.push(args.map(String).join(" ")); };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.spyOn(process, "exit").mockImplementation((code) => {
        throw new Exited(Number(code ?? 0));
    });
    context.setJsonModeForTest(true);
});

afterEach(() => {
    context.setJsonModeForTest(false);
    setCertificateCheckerForTest();
    vi.restoreAllMocks();
});

const argv = (...words: string[]) => ["node", "corabase", "cloud", "domains", ...words];
const json = () => JSON.parse(stdout.join(""));

describe("domains on a project with host rows", () => {
    it("remove deletes that host's row, and never writes the project's domain column", async () => {
        controlPlane({
            rows: [shop, www],
            handle: async (name, _b, o) =>
                name === "domains" && o?.method === "DELETE" ? { removed: true, host: "shop.example.com" } : undefined
        });

        await domainsCommand("remove", argv("remove", "shop.example.com", "--yes"));

        expect(writes()).toEqual([["domains", undefined, { method: "DELETE", path: "proj_1/dom-1" }]]);
        expect(update).not.toHaveBeenCalled();
        expect(json()).toMatchObject({ success: true, projectId: "proj_1", host: "shop.example.com", removed: true });
    });

    it("add registers a new host row", async () => {
        controlPlane({
            rows: [shop],
            handle: async (name, body, o) =>
                name === "domains" && o?.method === undefined && o?.path === "proj_1" ? { ...www, ...(body as object) } : undefined
        });

        await domainsCommand("add", argv("add", "www.example.com"));

        expect(writes()).toEqual([["domains", { host: "www.example.com" }, { path: "proj_1" }]]);
        expect(update).not.toHaveBeenCalled();
        expect(json()).toMatchObject({ success: true, projectId: "proj_1", host: "www.example.com", status: "pending" });
    });

    it("verify checks the named host's row", async () => {
        controlPlane({
            rows: [shop, www],
            handle: async (name, _b, o) =>
                name === "domains" && o?.path === "proj_1/dom-2/verify"
                    ? {
                        ...www,
                        status: "verified",
                        verified: true,
                        checks: {
                            ownership: { ok: true, expected: ["rebase-verify=abc"], observed: ["rebase-verify=abc"] },
                            pointing: { ok: true, expected: ["shop.rebase.website"], observed: ["shop.rebase.website"] }
                        }
                    }
                    : undefined
        });

        await domainsCommand("verify", argv("verify", "www.example.com"));

        expect(writes()).toEqual([["domains", {}, { path: "proj_1/dom-2/verify" }]]);
        expect(json()).toMatchObject({ projectId: "proj_1", host: "www.example.com", verified: true, status: "verified" });
    });

    it("list shows every host", async () => {
        controlPlane({ rows: [shop, www] });

        await domainsCommand("list", argv("list"));

        expect(json()).toMatchObject({
            projectId: "proj_1",
            tenantHost: "shop.rebase.website",
            domains: [
                { host: "shop.example.com", status: "verified", primary: true },
                { host: "www.example.com", status: "pending", primary: false }
            ]
        });
    });

    it("refuses to guess which host to remove when there are several", async () => {
        controlPlane({ rows: [shop, www] });

        await expect(domainsCommand("remove", argv("remove", "--yes"))).rejects.toMatchObject({ code: 1 });

        expect(writes()).toEqual([]);
        expect(json()).toMatchObject({ error: { code: "usage" } });
    });

    it("refuses a host the project does not have", async () => {
        controlPlane({ rows: [shop] });

        await expect(domainsCommand("remove", argv("remove", "other.example.com", "--yes")))
            .rejects.toMatchObject({ code: 1 });

        expect(writes()).toEqual([]);
        expect(json()).toMatchObject({ error: { code: "not_found" } });
    });
});

/**
 * A project with no rows is served from its single domain column, which the
 * control plane still honours — so that domain is shown, verified and removed
 * the way it was set.
 */
describe("domains on a project whose one domain predates host rows", () => {
    const column = { domain: "legacy.example.com", status: "verified", tenantHost: "shop.rebase.website", instructions };

    it("list shows the column's domain", async () => {
        controlPlane({ rows: [], column });

        await domainsCommand("list", argv("list"));

        expect(json()).toMatchObject({ domains: [{ host: "legacy.example.com", status: "verified" }] });
    });

    it("remove clears the column", async () => {
        controlPlane({ rows: [], column });

        await domainsCommand("remove", argv("remove", "legacy.example.com", "--yes"));

        expect(update).toHaveBeenCalledWith("proj_1", { customDomain: "" });
        expect(writes()).toEqual([]);
    });
});

describe("domains on a control plane without the domains function", () => {
    it("registers the domain in the single column", async () => {
        controlPlane({ rows: "no-function", column: { domain: null, status: "none" } });

        await domainsCommand("add", argv("add", "www.example.com"));

        expect(update).toHaveBeenCalledWith("proj_1", { customDomain: "www.example.com" });
        expect(writes()).toEqual([]);
        expect(json()).toMatchObject({ success: true, host: "www.example.com", status: "pending" });
    });

    it("lists the column's domain", async () => {
        controlPlane({ rows: "no-function", column: { domain: "www.example.com", status: "verified" } });

        await domainsCommand("list", argv("list"));

        expect(json()).toMatchObject({ domains: [{ id: null, host: "www.example.com", status: "verified" }] });
    });
});

/**
 * A host already on the project — a deploy registers the hosts `corabase.json`
 * names — answers `add` with its records and state, as a fresh add does, and a
 * flag. It used to be refused with a bare conflict, and the records were only
 * in the deploy's log.
 */
describe("domains add for a host the project already has", () => {
    it("prints a pending host's DNS records and sends no write", async () => {
        controlPlane({ rows: [shop, www] });

        await domainsCommand("add", argv("add", "WWW.example.com"));

        expect(writes()).toEqual([]);
        expect(json()).toMatchObject({
            success: true,
            projectId: "proj_1",
            host: "www.example.com",
            status: "pending",
            instructions,
            certificate: null,
            alreadyRegistered: true
        });
    });

    it("says so in words, with the records to publish", async () => {
        context.setJsonModeForTest(false);
        controlPlane({ rows: [shop, www] });

        await domainsCommand("add", argv("add", "www.example.com"));

        const text = said.join("\n");
        expect(text).toContain("www.example.com is already on this project — not yet verified");
        expect(text).toContain("_rebase-challenge.www.example.com");
        expect(text).toContain("corabase cloud domains verify www.example.com");
    });

    it("reports a verified host with whether its certificate is issued", async () => {
        certificates.set("shop.example.com", { state: "pending", reason: "the ingress still serves its placeholder certificate" });
        controlPlane({ rows: [shop] });

        await domainsCommand("add", argv("add", "shop.example.com"));

        expect(writes()).toEqual([]);
        expect(json()).toMatchObject({
            host: "shop.example.com",
            status: "verified",
            alreadyRegistered: true,
            certificate: { state: "pending" }
        });
    });

    it("reports the host a deploy registered between the read and the write", async () => {
        let rows: unknown[] = [shop];
        controlPlane({
            handle: async (name, _body, o) => {
                if (name === "domains" && o?.method === "GET") return { tenantHost: "shop.rebase.website", domains: rows };
                if (name === "domains" && o?.path === "proj_1") {
                    rows = [shop, www];
                    throw Object.assign(new Error("www.example.com is already on this project."), { status: 409, code: "conflict" });
                }
                return undefined;
            }
        });

        await domainsCommand("add", argv("add", "www.example.com"));

        expect(json()).toMatchObject({ host: "www.example.com", status: "pending", instructions, alreadyRegistered: true });
    });

    it("still refuses a host another project holds", async () => {
        controlPlane({
            rows: [shop],
            handle: async (name, _body, o) => {
                if (name === "domains" && o?.method === undefined && o?.path === "proj_1") {
                    throw Object.assign(new Error("www.example.com is claimed by another project."), { status: 409, code: "conflict" });
                }
                return undefined;
            }
        });

        await expect(domainsCommand("add", argv("add", "www.example.com"))).rejects.toMatchObject({ code: 1 });

        expect(json().error.message).toContain("claimed by another project");
    });

    it("marks a fresh add as not already registered", async () => {
        controlPlane({
            rows: [shop],
            handle: async (name, body, o) =>
                name === "domains" && o?.method === undefined && o?.path === "proj_1" ? { ...www, ...(body as object) } : undefined
        });

        await domainsCommand("add", argv("add", "www.example.com"));

        expect(json()).toMatchObject({ host: "www.example.com", alreadyRegistered: false });
    });
});

/**
 * Verified is the DNS; the certificate is issued after it, and for those
 * minutes the ingress answers with its placeholder. The rows carry no
 * certificate state, so the CLI asks each verified host over TLS.
 */
describe("domains and their certificates", () => {
    it("list says `verified, certificate pending` for a verified host without its certificate", async () => {
        context.setJsonModeForTest(false);
        certificates.set("shop.example.com", { state: "pending", reason: "the ingress still serves its placeholder certificate" });
        controlPlane({ rows: [shop, www] });

        await domainsCommand("list", argv("list"));

        const text = said.join("\n");
        expect(text).toContain("shop.example.com  verified, certificate pending");
        expect(text).toContain("placeholder certificate");
        // A pending host is not on the Ingress: nothing to ask.
        expect(certificateChecks).toEqual(["shop.example.com"]);
    });

    it("list carries each verified host's certificate in --json, and null for a pending one", async () => {
        certificates.set("shop.example.com", { state: "pending", reason: "placeholder" });
        controlPlane({ rows: [shop, www] });

        await domainsCommand("list", argv("list"));

        expect(json().domains).toEqual([
            expect.objectContaining({ host: "shop.example.com", status: "verified", certificate: { state: "pending", reason: "placeholder" } }),
            expect.objectContaining({ host: "www.example.com", status: "pending", certificate: null })
        ]);
    });

    it("verify does not call a host live until its certificate is", async () => {
        context.setJsonModeForTest(false);
        certificates.set("www.example.com", { state: "pending", reason: "the ingress still serves its placeholder certificate" });
        controlPlane({
            rows: [shop, www],
            handle: async (name, _b, o) =>
                name === "domains" && o?.path === "proj_1/dom-2/verify"
                    ? { ...www, status: "verified", verified: true, checks: { ownership: { ok: true, expected: [], observed: [] }, pointing: { ok: true, expected: [], observed: [] } } }
                    : undefined
        });

        await domainsCommand("verify", argv("verify", "www.example.com"));

        const text = said.join("\n");
        expect(text).not.toContain("verified and live");
        expect(text).toContain("www.example.com is verified, certificate pending — not live until HTTPS works");
    });

    it("verify says live once the certificate is issued", async () => {
        context.setJsonModeForTest(false);
        controlPlane({
            rows: [shop, www],
            handle: async (name, _b, o) =>
                name === "domains" && o?.path === "proj_1/dom-2/verify"
                    ? { ...www, status: "verified", verified: true, checks: { ownership: { ok: true, expected: [], observed: [] }, pointing: { ok: true, expected: [], observed: [] } } }
                    : undefined
        });

        await domainsCommand("verify", argv("verify", "www.example.com"));

        expect(said.join("\n")).toContain("www.example.com is verified and live");
    });
});
