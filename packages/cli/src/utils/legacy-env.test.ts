import { describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { legacyEnvName, withLegacyEnvNames } from "./legacy-env";
import { readEnvFile } from "./project";

/**
 * A project `.env` written before the rename to Corabase says `REBASE_*`. The
 * CLI reads that file itself (it does not load `@corabase/server`), so the copy
 * to `CORABASE_*` has to happen here too, with the server's rule: the old name
 * fills the new one when that is unset, and the new name wins when both are.
 */
describe("withLegacyEnvNames", () => {
    it("fills CORABASE_X from REBASE_X when it is unset", () => {
        expect(withLegacyEnvNames({ REBASE_SERVICE_KEY: "old" })).toEqual({
            REBASE_SERVICE_KEY: "old",
            CORABASE_SERVICE_KEY: "old"
        });
    });

    it("leaves a CORABASE_X that is set alone", () => {
        expect(withLegacyEnvNames({ REBASE_SERVICE_KEY: "old",
CORABASE_SERVICE_KEY: "new" }).CORABASE_SERVICE_KEY).toBe("new");
    });

    it("does not change the record it was given", () => {
        const env = { REBASE_BASE_URL: "http://x" };
        withLegacyEnvNames(env);
        expect(env).toEqual({ REBASE_BASE_URL: "http://x" });
    });
});

describe("legacyEnvName", () => {
    it("spells a CORABASE_ name the way it was spelled before the rename", () => {
        expect(legacyEnvName("CORABASE_MCP_ENABLED")).toBe("REBASE_MCP_ENABLED");
        expect(legacyEnvName("DATABASE_URL")).toBeUndefined();
    });
});

describe("readEnvFile and the pre-Corabase names", () => {
    function writeEnv(contents: string): string {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-legacy-env-"));
        fs.writeFileSync(path.join(root, ".env"), contents, "utf-8");
        return root;
    }

    it("reads REBASE_SERVICE_KEY and REBASE_BASE_URL under their CORABASE_ names", () => {
        const env = readEnvFile(writeEnv("REBASE_SERVICE_KEY=sk_old\nREBASE_BASE_URL=http://localhost:3001\n"));
        expect(env.CORABASE_SERVICE_KEY).toBe("sk_old");
        expect(env.CORABASE_BASE_URL).toBe("http://localhost:3001");
    });

    it("lets the CORABASE_ line win over the REBASE_ one", () => {
        const env = readEnvFile(writeEnv("REBASE_SERVICE_KEY=sk_old\nCORABASE_SERVICE_KEY=sk_new\n"));
        expect(env.CORABASE_SERVICE_KEY).toBe("sk_new");
    });
});
