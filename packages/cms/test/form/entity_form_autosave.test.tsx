/**
 * @jest-environment jsdom
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, render } from "@testing-library/react";
import { CorabaseApiError } from "@corabase/types";
import { type Entity } from "@corabase/cms-types";
import type { AdminCollection, EntityCustomViewParams, FormContext } from "@corabase/cms-types";
import type { OnSavedParams } from "../../src/types/components/EntityFormProps";

class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}
Object.assign(global, { ResizeObserver: ResizeObserverStub });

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

import { EntityForm } from "../../src/form/EntityForm";
import { rowOf, saving } from "../helpers/form_rows";

/**
 * `formAutoSave`: what reaches the data layer, and when.
 *
 * Opening a New form and doing nothing created a record of defaults two
 * seconds later — a required `title` sent as `null` — because the autosave
 * compared the form against "last saved", which a new record does not have.
 * And no autosave was ever validated: every later edit was written without
 * the checks a Save runs.
 */

type Post = Record<string, unknown>;
const collection: AdminCollection = {
    slug: "posts",
    name: "Posts",
    formAutoSave: true,
    properties: {
        title: { type: "string", name: "Title", validation: { required: true } },
        price: { type: "number", name: "Price", validation: { min: 0 } }
    }
};

let context: FormContext<Post>;
function Capture({ formContext }: EntityCustomViewParams<Post>) {
    context = formContext;
    return null;
}

const optional: AdminCollection = {
    slug: "notes",
    name: "Notes",
    formAutoSave: true,
    properties: { body: { type: "string", name: "Body" } }
};

function open(
    status: "new" | "existing",
    onSubmit: (values: Post) => Promise<Entity<Post>>,
    of = collection,
    onSaved?: (params: OnSavedParams) => void
) {
    const entity = status === "existing" ? { id: "1", path: "posts", values: { title: "Stored", price: 1 } } : undefined;
    return render(<EntityForm<Post>
        path="posts"
        id={entity?.id}
        collection={of}
        row={rowOf(entity)}
        initialStatus={status}
        Builder={Capture}
        onSubmit={saving(onSubmit)}
        onSaved={onSaved}
        computedInitialValues={entity?.values}/>);
}

const wait = (ms: number) => act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
});

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

describe("autosave", () => {
    const recording = () => {
        const payloads: Post[] = [];
        const onSubmit = jest.fn(async (values: Post) => {
            payloads.push(values);
            return { id: "1", path: "posts", values } as Entity<Post>;
        });
        return { payloads, onSubmit };
    };

    it("writes nothing for a New form nobody touched", async () => {
        const { payloads, onSubmit } = recording();
        open("new", onSubmit);
        await wait(5000);
        expect(payloads).toEqual([]);
    });

    it("writes nothing for a New form nobody touched, even one that would validate", async () => {
        const { payloads, onSubmit } = recording();
        open("new", onSubmit, optional);
        await wait(5000);
        expect(payloads).toEqual([]);
    });

    it("writes nothing while the form does not validate, and writes it once it does", async () => {
        const { payloads, onSubmit } = recording();
        open("new", onSubmit);

        await act(async () => context.setFieldValue("price", 5));
        await wait(5000);
        expect(payloads).toEqual([]);

        await act(async () => context.setFieldValue("title", "Hello"));
        await wait(5000);
        expect(payloads).toHaveLength(1);
        expect(payloads[0]).toMatchObject({ title: "Hello", price: 5 });
    });

    it("does not write an edit that breaks a rule", async () => {
        const { payloads, onSubmit } = recording();
        open("existing", onSubmit);

        await act(async () => context.setFieldValue("price", -3));
        await wait(5000);
        expect(payloads).toEqual([]);

        await act(async () => context.setFieldValue("price", 3));
        await wait(5000);
        expect(payloads).toEqual([{ price: 3 }]);
    });

    it("marks the fields a server refusal names, as Save does", async () => {
        const onSubmit = jest.fn(async (): Promise<Entity<Post>> => {
            throw new CorabaseApiError("'price' must be at most 100 (received 300).", {
                status: 400,
                details: { violations: [{ field: "price", code: "max", message: "'price' must be at most 100 (received 300)." }] }
            });
        });
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        open("existing", onSubmit);

        await act(async () => context.setFieldValue("price", 300));
        await wait(5000);
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(context.formex.errors.price).toBeTruthy();
        expect(context.formex.submitCount).toBeGreaterThan(0);
    });
});

/**
 * An autosave is a save: the form learns the record it wrote. It used to
 * throw the result away, so a New form stayed "new" after its first autosave
 * and every later one created the record again — and the binding, which did
 * learn of it, ran the layout's `onSaved` each time: the side panel and the
 * route took every autosave for a Save and left the editor.
 */
describe("an autosave is a save", () => {
    function numbering() {
        const writes: { values: Post, id: string }[] = [];
        let created = 0;
        const onSubmit = jest.fn(async (values: Post) => {
            // A create when the form holds no record yet; the form's own id
            // is what an update writes to.
            const id = context.status === "existing" ? String(context.id) : String(++created);
            writes.push({ values, id });
            return { id, path: "notes", values: { body: values.body } } as Entity<Post>;
        });
        return { writes, onSubmit, created: () => created };
    }

    it("creates a New record once, then updates it", async () => {
        const { writes, onSubmit, created } = numbering();
        open("new", onSubmit, optional);

        await act(async () => context.setFieldValue("body", "A"));
        await wait(5000);
        expect(context.status).toBe("existing");
        expect(context.id).toBe("1");
        expect(context.formex.dirty).toBe(false);

        await act(async () => context.setFieldValue("body", "AB"));
        await wait(5000);

        expect(created()).toBe(1);
        expect(writes).toEqual([
            { values: { body: "A" }, id: "1" },
            { values: { body: "AB" }, id: "1" }
        ]);
        expect(context.formex.dirty).toBe(false);
    });

    it("keeps what was typed while the write was in flight, and writes it next", async () => {
        let release: (() => void) | undefined;
        const writes: Post[] = [];
        const onSubmit = jest.fn(async (values: Post) => {
            writes.push(values);
            if (writes.length === 1) await new Promise<void>((resolve) => { release = resolve; });
            return { id: "1", path: "notes", values: { body: values.body } } as Entity<Post>;
        });
        open("new", onSubmit, optional);

        await act(async () => context.setFieldValue("body", "A"));
        await wait(2500);
        expect(writes).toHaveLength(1);
        await act(async () => context.setFieldValue("body", "AB"));
        await act(async () => release?.());
        expect(context.formex.values.body).toBe("AB");
        expect(context.formex.dirty).toBe(true);

        await wait(5000);
        expect(writes).toEqual([{ body: "A" }, { body: "AB" }]);
        expect(context.formex.values.body).toBe("AB");
        expect(context.formex.dirty).toBe(false);
    });

    it("does not report an autosave as a Save: onSaved is the user's Save", async () => {
        const { onSubmit } = numbering();
        const saved: OnSavedParams[] = [];
        open("new", onSubmit, optional, (params) => saved.push(params));

        await act(async () => context.setFieldValue("body", "A"));
        await wait(5000);
        await act(async () => context.setFieldValue("body", "AB"));
        await wait(5000);

        expect(onSubmit).toHaveBeenCalledTimes(2);
        expect(saved).toEqual([]);
    });

    it("writes an explicit Save at once, and reports it", async () => {
        const { writes, onSubmit } = numbering();
        const saved: OnSavedParams[] = [];
        open("new", onSubmit, optional, (params) => saved.push(params));

        await act(async () => context.setFieldValue("body", "A"));
        await act(async () => context.formex.handleSubmit());
        await wait(10);

        expect(writes).toEqual([{ values: { body: "A" }, id: "1" }]);
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ id: "1" });

        // The autosave that was due has nothing left to write.
        await wait(5000);
        expect(writes).toHaveLength(1);
    });

    it("waits for the autosave creating the record, then updates that record", async () => {
        let release: (() => void) | undefined;
        const writes: { values: Post, id: string }[] = [];
        let created = 0;
        const onSubmit = jest.fn(async (values: Post) => {
            const id = context.status === "existing" ? String(context.id) : String(++created);
            writes.push({ values, id });
            if (writes.length === 1) await new Promise<void>((resolve) => { release = resolve; });
            return { id, path: "notes", values: { body: values.body } } as Entity<Post>;
        });
        const saved: OnSavedParams[] = [];
        open("new", onSubmit, optional, (params) => saved.push(params));

        await act(async () => context.setFieldValue("body", "A"));
        await wait(2500);
        expect(writes).toHaveLength(1);
        // Save, while the autosave's create is still on its way.
        await act(async () => context.setFieldValue("body", "AB"));
        // Not awaited: the Save is waiting for the write.
        await act(async () => { context.formex.handleSubmit(); });
        await wait(10);
        expect(writes).toHaveLength(1);

        await act(async () => release?.());
        await wait(10);
        expect(created).toBe(1);
        expect(writes).toEqual([
            { values: { body: "A" }, id: "1" },
            { values: { body: "AB" }, id: "1" }
        ]);
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ id: "1" });

        await wait(5000);
        expect(writes).toHaveLength(2);
    });

    it("reports a Save the in-flight autosave already wrote", async () => {
        let release: (() => void) | undefined;
        const writes: Post[] = [];
        const onSubmit = jest.fn(async (values: Post) => {
            writes.push(values);
            if (writes.length === 1) await new Promise<void>((resolve) => { release = resolve; });
            return { id: "1", path: "notes", values: { body: values.body } } as Entity<Post>;
        });
        const saved: OnSavedParams[] = [];
        open("new", onSubmit, optional, (params) => saved.push(params));

        await act(async () => context.setFieldValue("body", "A"));
        await wait(2500);
        await act(async () => { context.formex.handleSubmit(); });
        await act(async () => release?.());
        await wait(10);

        expect(writes).toEqual([{ body: "A" }]);
        // "Save & close" closes on this.
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ id: "1" });
    });
});
