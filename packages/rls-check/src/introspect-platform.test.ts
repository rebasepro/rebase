/**
 * Roles are cluster-wide; schemas belong to one database. Keyed on the
 * `cora_user` role, any database on a server that also hosted a Corabase app
 * was labelled Corabase: fixes printed `cora.uid()`, which does not exist
 * there, and uid tautologies were graded critical.
 */
import { describe, expect, it } from "vitest";

import { detectPlatform } from "./introspect";
import type { DbRole } from "./types";

const role = (name: string): DbRole => ({ name, canLogin: false, superuser: false, bypassRls: false, memberOf: [] });

describe("detectPlatform", () => {
    it("does not call a database Corabase because the cluster has a cora_user role", () => {
        expect(detectPlatform(["public"], [role("cora_user"), role("postgres")])).toBe("unknown");
    });

    it("calls a database with the rebase schema Corabase", () => {
        expect(detectPlatform(["public", "cora"], [role("cora_user")])).toBe("rebase");
    });

    it("still reads Supabase first", () => {
        expect(detectPlatform(["public", "auth", "storage"], [role("anon"), role("cora_user")])).toBe("supabase");
    });
});
