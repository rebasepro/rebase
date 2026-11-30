import React from "react";
import { render, renderHook } from "@testing-library/react";
import { Corabase, useBuildEffectiveRoleController } from "@corabase/app";
import { resetDeprecationWarningsForTests } from "@corabase/common";
import { fakeClient, fakeStorageSource } from "../helpers/fakes";

/**
 * `useBuildEffectiveRoleController` only changes which Studio views are
 * listed: it sends nothing to the server and evaluates no policy, yet its name
 * and its old docs read as a way to test what a role can do. "Simulate access"
 * is that. The hook is deprecated in favour of it, and says so once when an
 * app calls it — but not because `<Corabase>` builds its own fallback controller.
 */

const storageSource = fakeStorageSource();

const client = fakeClient({ fetchStorageSources: async () => [] });

const authController = {
    user: null,
    initialLoading: false,
    authLoading: false,
    loginSkipped: true,
    getAuthToken: async () => "t",
    signOut: async () => undefined,
    extra: null,
    setExtra: () => undefined
};

function deprecationLines(spy: jest.SpyInstance): string[] {
    return spy.mock.calls.map((call: unknown[]) => call.map(String).join(" "))
        .filter(line => line.includes("useBuildEffectiveRoleController"));
}

describe("useBuildEffectiveRoleController", () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
        resetDeprecationWarningsForTests();
        warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it("warns once that it is deprecated, naming Simulate access, and still works", () => {
        const first = renderHook(() => useBuildEffectiveRoleController());
        first.result.current.setEffectiveRole("editor");
        first.rerender();
        renderHook(() => useBuildEffectiveRoleController());

        const lines = deprecationLines(warn);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("Deprecated");
        expect(lines[0]).toContain("Simulate access");
        expect(first.result.current.effectiveRole).toBe("editor");
    });

    it("is not reported for <Corabase>'s own fallback controller", () => {
        render(
            <Corabase authController={authController} client={client} storageSource={storageSource}>
                <div/>
            </Corabase>
        );
        expect(deprecationLines(warn)).toEqual([]);
    });
});
