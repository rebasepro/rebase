/**
 * Corabase runs every request as one role, `cora_user` unless the project
 * names another (`rls.requestRole`). The scan has to know which, or a project
 * on a shared cluster that runs as `acme_prod_user` scans as though nothing
 * could reach its tables.
 */
import { describe, expect, it } from "vitest";

import { exposedRolesFor, resolveRequestRoles } from "./introspect";
import type { DbRole } from "./types";

const role = (name: string): DbRole => ({ name, canLogin: false, superuser: false, bypassRls: false, memberOf: [] });

describe("resolveRequestRoles", () => {
    it("prefers the roles named with --request-role", () => {
        expect(resolveRequestRoles(["acme_prod_user"], "other_role")).toEqual(["acme_prod_user"]);
    });

    it("reads the roles a Corabase boot recorded in corabase.schema_meta", () => {
        expect(resolveRequestRoles(undefined, "authenticated, anon")).toEqual(["authenticated", "anon"]);
        expect(resolveRequestRoles([], "acme_prod_user")).toEqual(["acme_prod_user"]);
    });

    it("falls back to cora_user and the pre-0.40 default rebase_user", () => {
        expect(resolveRequestRoles(undefined, null)).toEqual(["cora_user", "rebase_user"]);
        expect(resolveRequestRoles(undefined, " ")).toEqual(["cora_user", "rebase_user"]);
    });
});

describe("exposedRolesFor", () => {
    const roles = [role("anon"), role("cora_user"), role("acme_prod_user"), role("postgres")];

    it("adds the request role in place of cora_user", () => {
        expect(exposedRolesFor(roles, ["acme_prod_user"])).toEqual(["PUBLIC", "anon", "acme_prod_user"]);
    });

    it("keeps cora_user when it is the request role", () => {
        expect(exposedRolesFor(roles, ["cora_user"])).toEqual(["PUBLIC", "anon", "cora_user"]);
    });

    it("still adds the roles named with --role and the connecting role", () => {
        expect(exposedRolesFor(roles, ["cora_user"], ["postgres"])).toEqual(["PUBLIC", "anon", "cora_user", "postgres"]);
    });
});
