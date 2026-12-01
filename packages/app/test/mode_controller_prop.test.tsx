import React from "react";
import { act, render } from "@testing-library/react";
import { Corabase, useModeController } from "@corabase/app";
import type { ModeController } from "@corabase/app";
import { fakeClient, fakeStorageSource } from "./helpers/fakes";

/**
 * `<Corabase>` always built its own theme controller: it put `dark` on `<html>`,
 * listened to `prefers-color-scheme`, wrote localStorage — and left the class
 * behind when it unmounted. A host app with a theme of its own had two writers
 * fighting over one class, and an app that mounted Corabase on one page kept its
 * dark mode on every other page after leaving it.
 *
 * Now the host can hand Corabase its own controller, and Corabase then touches none
 * of those; when Corabase owns the theme, it takes its class away with it.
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

const seen: { controller?: ModeController } = {};
function Probe() {
    seen.controller = useModeController();
    return null;
}

function renderCorabase(modeController?: ModeController) {
    return render(
        <Corabase authController={authController} client={client} storageSource={storageSource}
            modeController={modeController}>
            <Probe/>
        </Corabase>
    );
}

beforeEach(() => {
    document.documentElement.classList.remove("dark");
    window.localStorage.clear();
    seen.controller = undefined;
});

describe("<Corabase> owning the theme", () => {
    it("puts the dark class on <html>, and removes it on unmount", () => {
        window.localStorage.setItem("prefers-dark-mode", "true");
        const view = renderCorabase();
        expect(document.documentElement.classList.contains("dark")).toBe(true);
        expect(seen.controller?.mode).toBe("dark");

        view.unmount();
        expect(document.documentElement.classList.contains("dark")).toBe(false);
    });

    it("leaves a dark class the page already had", () => {
        document.documentElement.classList.add("dark");
        window.localStorage.setItem("prefers-dark-mode", "true");
        const view = renderCorabase();
        view.unmount();
        expect(document.documentElement.classList.contains("dark")).toBe(true);
    });
});

describe("<Corabase modeController>", () => {
    it("uses the host's controller and leaves <html>, the media query and storage alone", () => {
        const setMode = jest.fn();
        const hostController: ModeController = { mode: "dark", setMode };
        // A fresh recorder: the setup file's `matchMedia` is a mock shared by
        // every test in the file, and remembers their calls too.
        const originalMatchMedia = window.matchMedia;
        const matchMedia = jest.fn((query: string) => originalMatchMedia(query));
        window.matchMedia = matchMedia;
        const getItem = jest.spyOn(Storage.prototype, "getItem");
        const setItem = jest.spyOn(Storage.prototype, "setItem");
        try {
            const view = renderCorabase(hostController);

            expect(seen.controller).toBe(hostController);
            act(() => seen.controller!.setMode("light"));
            expect(setMode).toHaveBeenCalledWith("light");

            expect(document.documentElement.classList.contains("dark")).toBe(false);
            expect(matchMedia.mock.calls.filter(([query]) => query === "(prefers-color-scheme: dark)")).toEqual([]);
            expect(getItem.mock.calls.filter(([key]) => key === "prefers-dark-mode")).toEqual([]);
            expect(setItem.mock.calls.filter(([key]) => key === "prefers-dark-mode")).toEqual([]);
            view.unmount();
        } finally {
            window.matchMedia = originalMatchMedia;
            getItem.mockRestore();
            setItem.mockRestore();
        }
    });
});
