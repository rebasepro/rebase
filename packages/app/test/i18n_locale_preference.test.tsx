import React from "react";
import { act, render, waitFor } from "@testing-library/react";
import { useTranslation } from "react-i18next";
import { CORABASE_LOCALE_STORAGE_KEY, CorabaseI18nProvider } from "../src/i18n/CorabaseI18nProvider";

/**
 * The user's language choice is kept in localStorage and wins over the app's
 * `locale` prop. Every language change was stored as that choice, though,
 * including the ones the prop itself made: the first time an app switched its
 * `locale`, the provider recorded it as the user's preference and ignored every
 * later value of the prop, across reloads too.
 */

const seen: { current?: { language: string; changeLanguage: (lng: string) => Promise<unknown> } } = {};

function Probe() {
    const { t, i18n } = useTranslation("corabase_core");
    seen.current = i18n;
    return <span data-testid="probe">{`${i18n.language}:${t("save")}`}</span>;
}

function renderWithLocale(locale: string) {
    const view = render(<CorabaseI18nProvider locale={locale}><Probe/></CorabaseI18nProvider>);
    return {
        text: () => view.getByTestId("probe").textContent,
        find: async () => (await view.findByTestId("probe")).textContent,
        setLocale: (next: string) => act(async () => {
            view.rerender(<CorabaseI18nProvider locale={next}><Probe/></CorabaseI18nProvider>);
        }),
        unmount: view.unmount
    };
}

describe("CorabaseI18nProvider and the locale prop", () => {
    beforeEach(() => window.localStorage.clear());

    it("follows every change of the prop while the user has chosen nothing", async () => {
        const view = renderWithLocale("en");

        await view.setLocale("es");
        await waitFor(() => expect(view.text()).toBe("es:Guardar"));
        await view.setLocale("de");
        await waitFor(() => expect(view.text()).toBe("de:Speichern"));

        expect(window.localStorage.getItem(CORABASE_LOCALE_STORAGE_KEY)).toBeNull();
    });

    it("follows the prop from a first language that is not English", async () => {
        // The first language arrives asynchronously, so its `languageChanged`
        // reached the listener and was stored as the user's own choice: the
        // app's later `locale` was then ignored, across reloads too.
        const view = renderWithLocale("it");
        expect(await view.find()).toBe("it:Salva");
        expect(window.localStorage.getItem(CORABASE_LOCALE_STORAGE_KEY)).toBeNull();

        await view.setLocale("de");
        await waitFor(() => expect(view.text()).toBe("de:Speichern"));
        expect(window.localStorage.getItem(CORABASE_LOCALE_STORAGE_KEY)).toBeNull();
    });

    it("keeps a language the user picked, over the prop and across a reload", async () => {
        const view = renderWithLocale("en");
        await act(async () => {
            await seen.current!.changeLanguage("fr");
        });

        await view.setLocale("de");
        expect(view.text()).toBe("fr:Enregistrer");
        view.unmount();

        const reloaded = renderWithLocale("de");
        expect(await reloaded.find()).toBe("fr:Enregistrer");
    });

    it("keeps a language the user picked before the rename, stored as rebase_locale", async () => {
        window.localStorage.setItem("rebase_locale", "fr");
        const view = renderWithLocale("de");
        expect(await view.find()).toBe("fr:Enregistrer");
        expect(window.localStorage.getItem(CORABASE_LOCALE_STORAGE_KEY)).toBe("fr");
        expect(window.localStorage.getItem("rebase_locale")).toBeNull();
    });
});

/**
 * Only English is bundled; the other languages arrive by `import()` when asked
 * for. A language that is not English yet must never show its keys, nor flash
 * English first: nothing renders until its strings are in.
 */
describe("CorabaseI18nProvider loads a translation before it shows it", () => {
    beforeEach(() => window.localStorage.clear());

    it("renders English on the first render, with nothing to wait for", () => {
        const view = renderWithLocale("en");
        expect(view.text()).toBe("en:Save");
    });

    it("first paint of a stored language is already in that language", async () => {
        window.localStorage.setItem(CORABASE_LOCALE_STORAGE_KEY, "de");
        const painted: string[] = [];
        function Recorder() {
            const { t, i18n } = useTranslation("corabase_core");
            painted.push(`${i18n.language}:${t("save")}`);
            return null;
        }
        render(<CorabaseI18nProvider locale="en"><Recorder/></CorabaseI18nProvider>);
        await waitFor(() => expect(painted.length).toBeGreaterThan(0));
        expect(painted[0]).toBe("de:Speichern");
        expect(painted.every(text => text === "de:Speichern")).toBe(true);
    });

    it("the locale prop's language is in place on the first paint too", async () => {
        const view = renderWithLocale("pt");
        expect(await view.find()).toBe("pt:Guardar");
    });

    it("picking a language switches the mounted tree to it, without a remount", async () => {
        let mounts = 0;
        function Counter() {
            React.useEffect(() => { mounts++; }, []);
            return null;
        }
        const view = render(<CorabaseI18nProvider locale="en"><Counter/><Probe/></CorabaseI18nProvider>);
        expect(view.getByTestId("probe").textContent).toBe("en:Save");

        await act(async () => {
            await seen.current!.changeLanguage("it");
        });
        expect(view.getByTestId("probe").textContent).toBe("it:Salva");
        expect(mounts).toBe(1);
    });

    it("an override for a language that is not loaded yet survives its load", async () => {
        const view = render(<CorabaseI18nProvider locale="en" translations={{ hi: { save: "Publish (hi)" } }}><Probe/></CorabaseI18nProvider>);
        await act(async () => {
            await seen.current!.changeLanguage("hi");
        });
        expect(view.getByTestId("probe").textContent).toBe("hi:Publish (hi)");
    });

    it("a language Corabase does not ship falls back to English, overrides on top", async () => {
        const view = render(<CorabaseI18nProvider locale="nl" translations={{ nl: { save: "Opslaan" } }}><Probe/></CorabaseI18nProvider>);
        await waitFor(() => expect(view.getByTestId("probe").textContent).toBe("nl:Opslaan"));
        await act(async () => {
            await seen.current!.changeLanguage("sv");
        });
        expect(view.getByTestId("probe").textContent).toBe("sv:Save");
    });
});

/**
 * An app's own table for a language can be a loader, so the languages nobody
 * is looking at cost nothing before the first paint. It is called the first
 * time its language is shown — never for English-only sessions — and the
 * language switches only once both Corabase's table and the app's are in.
 */
describe("CorabaseI18nProvider and translations given as loaders", () => {
    beforeEach(() => window.localStorage.clear());

    it("does not call a loader for a language that is not shown", () => {
        const loader = jest.fn(async () => ({ save: "Guardar (app)" }));
        const view = render(<CorabaseI18nProvider locale="en" translations={{ es: loader }}><Probe/></CorabaseI18nProvider>);
        expect(view.getByTestId("probe").textContent).toBe("en:Save");
        expect(loader).not.toHaveBeenCalled();
    });

    it("merges a shipped language's loaded table over Corabase's when it is picked", async () => {
        const loader = jest.fn(async () => ({ save: "Guardar (app)" }));
        const view = render(<CorabaseI18nProvider locale="en" translations={{ es: loader }}><Probe/></CorabaseI18nProvider>);
        await act(async () => {
            await seen.current!.changeLanguage("es");
        });
        expect(view.getByTestId("probe").textContent).toBe("es:Guardar (app)");
        expect(loader).toHaveBeenCalledTimes(1);
    });

    it("first paint of a stored language waits for the app's table too", async () => {
        window.localStorage.setItem(CORABASE_LOCALE_STORAGE_KEY, "es");
        const painted: string[] = [];
        function Recorder() {
            const { t, i18n } = useTranslation("corabase_core");
            painted.push(`${i18n.language}:${t("save")}`);
            return null;
        }
        render(<CorabaseI18nProvider locale="en" translations={{ es: async () => ({ save: "Guardar (app)" }) }}><Recorder/></CorabaseI18nProvider>);
        await waitFor(() => expect(painted.length).toBeGreaterThan(0));
        expect(painted.every(text => text === "es:Guardar (app)")).toBe(true);
    });

    it("loads a language only the app has, falling back to English", async () => {
        const view = render(<CorabaseI18nProvider locale="en" translations={{ nl: async () => ({ save: "Opslaan" }) }}><Probe/></CorabaseI18nProvider>);
        await act(async () => {
            await seen.current!.changeLanguage("nl");
        });
        expect(view.getByTestId("probe").textContent).toBe("nl:Opslaan");
    });

    it("an English table given as a loader is merged in when it arrives", async () => {
        const view = render(<CorabaseI18nProvider locale="en" translations={{ en: async () => ({ save: "Publish" }) }}><Probe/></CorabaseI18nProvider>);
        await waitFor(() => expect(view.getByTestId("probe").textContent).toBe("en:Publish"));
    });

    it("a loader that fails leaves Corabase's own table for that language", async () => {
        const view = render(<CorabaseI18nProvider locale="en" translations={{ fr: async () => { throw new Error("offline"); } }}><Probe/></CorabaseI18nProvider>);
        await act(async () => {
            await seen.current!.changeLanguage("fr");
        });
        expect(view.getByTestId("probe").textContent).toBe("fr:Enregistrer");
    });
});
