/**
 * Compile-time tests for `CorabaseAuthConfig`.
 *
 * The Jest assertions are trivial (always true) — the real value is that
 * `tsc` validates the `@ts-expect-error` annotations: if a line compiles
 * when it shouldn't, tsc reports an error. This guards against a
 * regression of the `[key: string]: unknown` catch-all that used to make
 * every key (including typos) compile silently.
 */
import type { CorabaseAuthConfig } from "../src/backend/options";

describe("CorabaseAuthConfig", () => {

    it("accepts known top-level keys", () => {
        const config: CorabaseAuthConfig = {
            jwtSecret: "secret",
            allowRegistration: true,
            defaultRole: "viewer",
            google: { clientId: "id" }
        };
        expect(config.jwtSecret).toBe("secret");
    });

    it("rejects a misspelled top-level key (compile-time)", () => {
        const config: CorabaseAuthConfig = {
            jwtSecret: "secret",
            // @ts-expect-error — "jwtSecrt" is a typo, not a real CorabaseAuthConfig key
            jwtSecrt: "secret"
        };
        expect(config).toBeDefined();
    });

    it("rejects an unknown provider-shaped key (compile-time)", () => {
        const config: CorabaseAuthConfig = {
            // @ts-expect-error — "seedDefaultRoles" is not a supported option
            seedDefaultRoles: true
        };
        expect(config).toBeDefined();
    });
});
