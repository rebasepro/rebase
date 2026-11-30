/**
 * @jest-environment jsdom
 */
/**
 * The record form's own notices speak the reader's language. "This entity does
 * not exist yet" and "Please fix the highlighted errors before saving." were
 * English literals in every locale, beside fields labelled in Spanish.
 */
import React from "react";
import { describe, expect, it, jest } from "@jest/globals";
import { act, render, screen } from "@testing-library/react";
import type { AdminCollection, FormContext } from "@corabase/cms-types";

class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}
Object.assign(global, { ResizeObserver: ResizeObserverStub });
Element.prototype.scrollIntoView = () => undefined;

jest.mock("@corabase/app", () => {
    const overrides: Record<string, unknown> = {
        useCorabaseContext: () => ({}),
        useCustomizationController: () => ({ plugins: [], propertyConfigs: {}, entityActions: [], entityViews: [], resolvedSlots: [] }),
        useAuthController: () => ({ user: { uid: "u1" } }),
        useSnackbarController: () => ({ open: () => undefined })
    };
    return new Proxy({}, {
        get: (_t, key: string | symbol) =>
            (typeof key === "string" && key in overrides)
                ? overrides[key]
                : (jest.requireActual("@corabase/app") as Record<string | symbol, unknown>)[key]
    });
});

import { AuthControllerContext, CustomizationControllerContext, CorabaseI18nProvider } from "@corabase/app";
import { EntityForm } from "../../src/form/EntityForm";
import { rowOf, saving } from "../helpers/form_rows";
import { fakeAuthController, fakeCustomization, fakeUser } from "../helpers/fakes";

type Post = Record<string, unknown>;
const collection: AdminCollection = {
    slug: "posts",
    name: "Posts",
    properties: { title: { type: "string", name: "Title", validation: { required: true } } }
};

function Form({ entityId, status, onReady }: { entityId?: string; status: "new" | "existing"; onReady?: (c: FormContext<Post>) => void }) {
    return <CorabaseI18nProvider locale="es">
        <AuthControllerContext.Provider value={fakeAuthController({ user: fakeUser("u1") })}>
            <CustomizationControllerContext.Provider
                value={fakeCustomization()}>
                <EntityForm<Post>
                    path="posts"
                    id={entityId}
                    // A record that was not found comes back without `values`, which `Entity`
                    // declares required, so the not-found shape has no typed form.
                    row={rowOf(entityId ? { id: entityId, path: "posts", values: undefined } as never : undefined)}
                    collection={collection}
                    initialStatus={status}
                    onFormContextReady={onReady}
                    onSubmit={saving(jest.fn(async (values: Post) => ({ id: "1", path: "posts", values })))}/>
            </CustomizationControllerContext.Provider>
        </AuthControllerContext.Provider>
    </CorabaseI18nProvider>;
}

describe("the record form's notices, in Spanish", () => {
    it("says a missing record does not exist", async () => {
        render(<Form entityId="missing" status="existing"/>);
        expect((await screen.findAllByText("Esta entidad no existe en la base de datos")).length).toBeGreaterThan(0);
        expect(screen.queryByText("This entity does not exist yet")).toBeNull();
    });

    it("asks for the highlighted errors to be fixed", async () => {
        let ctx: FormContext<Post> | undefined;
        render(<Form status="new" onReady={(c) => { ctx = c; }}/>);
        await act(async () => {
            await ctx!.submit();
        });
        expect(screen.getByText("Corrija los errores resaltados antes de guardar")).toBeTruthy();
        expect(screen.queryByText("Please fix the highlighted errors before saving.")).toBeNull();
    });
});
