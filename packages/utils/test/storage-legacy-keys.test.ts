import { describe, expect, it } from "@jest/globals";
import { adoptLegacyStoredValue, legacyStorageKeyOf, readStoredJson, readStoredString, type WebStorageLike } from "../src/storage";

function memoryStorage(entries: Record<string, string> = {}): WebStorageLike & { entries: Map<string, string> } {
    const map = new Map(Object.entries(entries));
    return {
        entries: map,
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => { map.set(key, value); },
        removeItem: (key) => { map.delete(key); }
    };
}

describe("a key renamed from rebase to corabase", () => {
    it("names the old key for corabase_, corabase-, corabase: and corabase. keys, and nothing for others", () => {
        expect(legacyStorageKeyOf("corabase_sql_tabs_x")).toBe("rebase_sql_tabs_x");
        expect(legacyStorageKeyOf("corabase-studio-home-collapsed")).toBe("rebase-studio-home-collapsed");
        expect(legacyStorageKeyOf("corabase::session_cache_owner")).toBe("rebase::session_cache_owner");
        expect(legacyStorageKeyOf("corabaseish")).toBeNull();
        expect(legacyStorageKeyOf("theme")).toBeNull();
    });

    it("reads the value stored under the old name once, moving it to the new one", () => {
        const storage = memoryStorage({ rebase_sql_active_tab_p: "3" });
        expect(readStoredString("corabase_sql_active_tab_p", { storage })).toBe("3");
        expect([...storage.entries]).toEqual([["corabase_sql_active_tab_p", "3"]]);
    });

    it("keeps the new key's value when both are set, and leaves the old one alone then", () => {
        const storage = memoryStorage({ corabase_sql_tabs_p: "[1]", rebase_sql_tabs_p: "[2]" });
        expect(readStoredJson("corabase_sql_tabs_p", { fallback: [] })).toEqual([]);
        expect(readStoredJson("corabase_sql_tabs_p", { fallback: [], storage })).toEqual([1]);
        expect(storage.entries.get("rebase_sql_tabs_p")).toBe("[2]");
    });

    it("does nothing where the storage throws", () => {
        const throwing: WebStorageLike = {
            getItem: () => { throw new Error("blocked"); },
            setItem: () => { throw new Error("blocked"); },
            removeItem: () => { throw new Error("blocked"); }
        };
        expect(() => adoptLegacyStoredValue("corabase_locale", throwing)).not.toThrow();
    });
});
