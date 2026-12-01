import { corabase, _initCorabase, _setCorabaseMock, _resetCorabaseMock } from "../src/singleton";
import type { CorabaseClient } from "@corabase/types";

describe("corabase singleton", () => {
    afterEach(() => {
        // Reset after each test to avoid interference
        process.env.NODE_ENV = "test";
        _resetCorabaseMock();
    });

    it("should throw when accessing properties before initialization", () => {
        expect(() => corabase.dataAsAdmin).toThrow(/server not initialized yet/);
    });

    it("should allow property access after initialization", () => {
        const mockData = { find: jest.fn() };
        _setCorabaseMock({ dataAsAdmin: mockData } as Partial<CorabaseClient>);

        expect(corabase.dataAsAdmin).toBe(mockData);
    });

    it("should throw on property assignment (set trap)", () => {
        _setCorabaseMock({ dataAsAdmin: {} } as Partial<CorabaseClient>);

        expect(() => {
            (corabase as Record<string, unknown>).dataAsAdmin = "overwritten";
        }).toThrow(/Cannot set corabase\.dataAsAdmin directly/);
    });

    it("should reset properly with _resetCorabaseMock", () => {
        _setCorabaseMock({ dataAsAdmin: {} } as Partial<CorabaseClient>);
        expect(() => corabase.dataAsAdmin).not.toThrow();

        _resetCorabaseMock();
        expect(() => corabase.dataAsAdmin).toThrow(/server not initialized yet/);
    });

    it("should throw if _setCorabaseMock is called outside test env", () => {
        const originalEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";

        expect(() => _setCorabaseMock({} as Partial<CorabaseClient>)).toThrow(
            /can only be called in a test environment/
        );

        process.env.NODE_ENV = originalEnv;
    });

    it("should throw if _resetCorabaseMock is called outside test env", () => {
        const originalEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";

        expect(() => _resetCorabaseMock()).toThrow(
            /can only be called in a test environment/
        );

        process.env.NODE_ENV = originalEnv;
    });
});
