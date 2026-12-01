import { describe, expect, it, beforeEach, afterEach } from "@jest/globals";
import { z } from "zod";
import { loadEnv } from "../src/env";

/**
 * `REBASE_*` set after `@corabase/server` was imported — the ordinary shape of
 * an app's entry: `import { loadEnv } from "@corabase/server"; dotenv.config();
 * loadEnv()`. Imports are hoisted, so the import-time copy ran before dotenv
 * put anything in `process.env`, and `loadEnv` is the first thing that can see
 * the values.
 */
describe("loadEnv and the pre-Corabase variable names", () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
        process.env = {
            DATABASE_URL: "postgresql://localhost:5432/app",
            JWT_SECRET: "super-secret-jwt-key-must-be-long-long-long",
            // No dev-secrets file written by this suite.
            NODE_ENV: "test"
        };
    });

    afterEach(() => {
        process.env = { ...originalEnv };
    });

    it("reads REBASE_SERVICE_KEY loaded by dotenv after import as CORABASE_SERVICE_KEY", () => {
        process.env.REBASE_SERVICE_KEY = "legacy-service-key";
        const env = loadEnv();
        expect(env.CORABASE_SERVICE_KEY).toBe("legacy-service-key");
    });

    it("lets CORABASE_SERVICE_KEY win when both names are set", () => {
        process.env.REBASE_SERVICE_KEY = "legacy-service-key";
        process.env.CORABASE_SERVICE_KEY = "current-service-key";
        expect(loadEnv().CORABASE_SERVICE_KEY).toBe("current-service-key");
    });

    it("reads a REBASE_ numeric variable under its CORABASE_ name", () => {
        process.env.REBASE_READ_STICKY_MS = "1234";
        expect(loadEnv().CORABASE_READ_STICKY_MS).toBe(1234);
    });

    it("answers env.REBASE_SERVICE_KEY, as a backend ejected on 0.38 reads it, with the CORABASE_ value", () => {
        process.env.CORABASE_SERVICE_KEY = "current-service-key";
        const env = loadEnv();
        expect(env.REBASE_SERVICE_KEY).toBe("current-service-key");
        // Read-only, and not enumerated: spreading or listing the env shows each value once.
        expect(Object.keys(env)).not.toContain("REBASE_SERVICE_KEY");
        expect(Reflect.set(env, "REBASE_SERVICE_KEY", "x")).toBe(false);
        expect(env.REBASE_SERVICE_KEY).toBe("current-service-key");
    });

    it("keeps the deprecated twin with an extended schema", () => {
        process.env.REBASE_SERVICE_KEY = "legacy-service-key";
        process.env.STRIPE_KEY = "sk";
        const env = loadEnv({ extend: z.object({ STRIPE_KEY: z.string() }) });
        expect(env.STRIPE_KEY).toBe("sk");
        expect(env.REBASE_SERVICE_KEY).toBe("legacy-service-key");
    });
});
