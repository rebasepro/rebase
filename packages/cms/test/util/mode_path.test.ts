import { describe, expect, it } from "@jest/globals";
import { modePath } from "../../src/util/mode_path";

/**
 * Where each panel mode lives, under the app's base path.
 *
 * The drawer's logo, its CMS / Studio switch, the command palette and the
 * route syncer each spelled this out for themselves, and the logo forgot the
 * base path: an admin mounted at /admin sent its logo to the host's root.
 */
describe("modePath", () => {

    it("puts the CMS at the base path and the Studio under it", () => {
        expect(modePath("cms", "/admin")).toBe("/admin");
        expect(modePath("studio", "/admin")).toBe("/admin/s");
    });

    it("uses / and /s at the root", () => {
        expect(modePath("cms", "/")).toBe("/");
        expect(modePath("studio", "/")).toBe("/s");
        expect(modePath("cms", undefined)).toBe("/");
        expect(modePath("studio", undefined)).toBe("/s");
        expect(modePath("cms", "")).toBe("/");
        expect(modePath("studio", "")).toBe("/s");
    });

    it("writes one slash between the parts, however the base path is spelled", () => {
        expect(modePath("cms", "/admin/")).toBe("/admin");
        expect(modePath("studio", "/admin/")).toBe("/admin/s");
        expect(modePath("studio", "admin")).toBe("/admin/s");
        expect(modePath("studio", "/tools/admin")).toBe("/tools/admin/s");
    });
});
