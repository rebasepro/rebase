/**
 * Auth tables for users declared in a schema of their own
 * (`defineAuthTable("users", { schema: "app" })`).
 *
 * `ensureAuthTablesExist` creates every auth table beside the users table, in
 * `app`. Refresh tokens, password resets and identities read them there; MFA
 * and magic links did not — `MfaService` defaulted to `cora` and
 * `MagicLinkTokenService` ignored the tables it was given — so every MFA call
 * and every magic-link sign-in failed with 42P01.
 *
 * Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { col, defineAuthTable } from "@corabase/types";
import { compileSchema } from "@corabase/common";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { ensureAuthTablesExist } from "../../src/auth/ensure-tables.js";
import { PostgresAuthRepository, type AuthSchemaTables } from "../../src/auth/services.js";
import { createAuthSchema } from "../../src/schema/auth-schema.js";
import { asCorabasePgTable } from "../../src/types.js";

describe("auth in a schema of its own (E2E)", () => {
    let container: PgContainer;
    let pool: pg.Pool;
    const quiet: Array<{ mockRestore(): void }> = [];

    beforeAll(async () => {
        quiet.push(vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "info").mockImplementation(() => undefined));
        container = await startPgContainer();
        pool = new pg.Pool({ connectionString: container.connectionString });
        const users = defineAuthTable("users", { schema: "app", columns: { id: col.uuid().primaryKey(), email: col.text() }, rls: "admin-only" });
        const [compiled] = compileSchema([users]);
        await ensureAuthTablesExist(drizzle(pool), compiled.descriptor);
    }, 180_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        await pool?.end().catch(() => undefined);
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("creates and reads MFA factors and magic-link tokens where it created them", async () => {
        const schema = createAuthSchema("app");
        // As the bootstrapper builds it.
        const tables: AuthSchemaTables = {
            users: asCorabasePgTable(schema.users),
            refreshTokens: asCorabasePgTable(schema.refreshTokens),
            passwordResetTokens: asCorabasePgTable(schema.passwordResetTokens),
            appConfig: asCorabasePgTable(schema.appConfig),
            userIdentities: asCorabasePgTable(schema.userIdentities),
            magicLinkTokens: asCorabasePgTable(schema.magicLinkTokens)
        };
        const repository = new PostgresAuthRepository(drizzle(pool), tables);
        const { rows } = await pool.query<{ id: string }>("INSERT INTO app.users (email) VALUES ('ada@example.com') RETURNING id");
        const uid = rows[0].id;

        const factor = await repository.createMfaFactor(uid, "totp", "encrypted-secret", "phone");
        expect(factor.uid).toBe(uid);
        await repository.createMagicLinkToken(uid, "token-hash", new Date(Date.now() + 60_000));
        const [stored] = (await pool.query("SELECT count(*)::int AS n FROM app.magic_link_tokens")).rows;
        expect(stored.n).toBe(1);
    });

    it("finds the magic-link table from the schema of the others when it is not passed", async () => {
        const schema = createAuthSchema("app");
        const repository = new PostgresAuthRepository(drizzle(pool), {
            users: asCorabasePgTable(schema.users),
            refreshTokens: asCorabasePgTable(schema.refreshTokens),
            passwordResetTokens: asCorabasePgTable(schema.passwordResetTokens),
            appConfig: asCorabasePgTable(schema.appConfig),
            userIdentities: asCorabasePgTable(schema.userIdentities)
        });
        const { rows } = await pool.query<{ id: string }>("INSERT INTO app.users (email) VALUES ('bob@example.com') RETURNING id");
        await expect(repository.createMagicLinkToken(rows[0].id, "other-hash", new Date(Date.now() + 60_000))).resolves.toBeUndefined();
    });
});
