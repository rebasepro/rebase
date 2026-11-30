/**
 * The MCP surface answers as each of the deployment's configured origins
 * (`CORABASE_PUBLIC_URL_ALIASES`), so a connector added under an old name keeps
 * seeing documents that name the URL it fetched them from.
 */
import { configureJwt, generateMcpAccessToken } from "../src/auth/jwt";
import { configuredPublicOrigins, parsePublicUrlAliases, publicUrlForRequest } from "../src/mcp/public-origins";
import { buildApp, stubDriver, rpc, PUBLIC_URL, RESOURCE, JWT_SECRET } from "./helpers/mcp-harness";

configureJwt({ secret: JWT_SECRET, accessExpiresIn: "1h" });

const ALIAS = "https://app.corabase.example";
const ALIAS_HOST = "app.corabase.example";

describe("publicUrlForRequest", () => {
    it("answers the configured origin the request named", () => {
        expect(publicUrlForRequest(PUBLIC_URL, [ALIAS], { url: "http://x/", host: ALIAS_HOST })).toBe(ALIAS);
        expect(publicUrlForRequest(PUBLIC_URL, [ALIAS], { url: `${ALIAS}/mcp` })).toBe(ALIAS);
    });

    it("never takes an origin from the request that is not configured", () => {
        expect(publicUrlForRequest(PUBLIC_URL, [ALIAS], { url: "http://x/", host: "evil.example" })).toBe(PUBLIC_URL);
    });

    it("is the primary when no alias is configured, whatever the Host", () => {
        expect(publicUrlForRequest(PUBLIC_URL, [], { url: "http://x/", host: ALIAS_HOST })).toBe(PUBLIC_URL);
        expect(publicUrlForRequest(PUBLIC_URL, undefined, { url: "http://x/", host: ALIAS_HOST })).toBe(PUBLIC_URL);
    });

    it("matches the host case-insensitively", () => {
        expect(publicUrlForRequest(PUBLIC_URL, [ALIAS], { url: "http://x/", host: "APP.Corabase.Example" })).toBe(ALIAS);
    });
});

describe("parsePublicUrlAliases", () => {
    it("keeps origins and drops what is not one, saying so", () => {
        const warnings: string[] = [];
        const parsed = parsePublicUrlAliases(` ${ALIAS}/ , not a url, https://x.example/path, ftp://y.example `, (m) => warnings.push(m));
        expect(parsed).toEqual([ALIAS]);
        expect(warnings).toHaveLength(3);
    });

    it("is empty when unset", () => {
        expect(parsePublicUrlAliases(undefined, () => undefined)).toEqual([]);
    });
});

describe("configuredPublicOrigins", () => {
    it("puts the primary first and drops a repeated host", () => {
        expect(configuredPublicOrigins(PUBLIC_URL, [ALIAS, `${PUBLIC_URL}/`])).toEqual([PUBLIC_URL, ALIAS]);
    });
});

describe("discovery under an alias origin", () => {
    const { app } = buildApp({ driver: stubDriver().driver, publicUrlAliases: [ALIAS] });

    it("serves protected-resource metadata naming the alias it was fetched from", async () => {
        const res = await app.request("/.well-known/oauth-protected-resource/mcp", { headers: { host: ALIAS_HOST } });
        expect(await res.json()).toMatchObject({ resource: `${ALIAS}/mcp`, authorization_servers: [ALIAS] });
    });

    it("serves authorization-server metadata with the alias as issuer", async () => {
        const res = await app.request("/.well-known/oauth-authorization-server", { headers: { host: ALIAS_HOST } });
        expect(await res.json()).toMatchObject({ issuer: ALIAS, token_endpoint: `${ALIAS}/api/oauth/token` });
    });

    it("still answers as the primary for the primary's host", async () => {
        const res = await app.request("/.well-known/oauth-protected-resource/mcp", { headers: { host: "talent.sustentalent.com" } });
        expect(await res.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [PUBLIC_URL] });
    });

    it("challenges with the alias's metadata URL", async () => {
        const res = await app.request("/mcp", { method: "POST", body: "{}", headers: { host: ALIAS_HOST } });
        expect(res.status).toBe(401);
        expect(res.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ALIAS}/.well-known/oauth-protected-resource/mcp"`);
    });
});

describe("tokens across the deployment's origins", () => {
    const mint = (aud: string, iss: string) => generateMcpAccessToken({ uid: "user-1", roles: [], scope: "data:read", clientId: "c", aud, iss }, 3600);

    it("accepts a token minted under any configured origin", async () => {
        const { app } = buildApp({ driver: stubDriver().driver, publicUrlAliases: [ALIAS] });
        for (const token of [await mint(RESOURCE, PUBLIC_URL), await mint(`${ALIAS}/mcp`, ALIAS)]) {
            const res = await rpc(app, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
            expect(res.status).toBe(200);
        }
    });

    it("refuses a token minted for an origin that is not configured", async () => {
        const { app } = buildApp({ driver: stubDriver().driver, publicUrlAliases: [ALIAS] });
        const res = await rpc(app, await mint("https://app.medicalmotion.com/mcp", "https://app.medicalmotion.com"), { jsonrpc: "2.0", id: 1, method: "tools/list" });
        expect(res.status).toBe(401);
    });

    it("refuses an alias's token where the alias is not configured", async () => {
        const { app } = buildApp({ driver: stubDriver().driver });
        const res = await rpc(app, await mint(`${ALIAS}/mcp`, ALIAS), { jsonrpc: "2.0", id: 1, method: "tools/list" });
        expect(res.status).toBe(401);
    });
});
