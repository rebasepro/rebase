import { TextEncoder, TextDecoder } from "util";
Object.assign(global, { TextEncoder,
TextDecoder });

// The provider reads the auth controller, so it imports `@rebasepro/app`, whose
// module graph probes the viewport on load. Same stub as the other suites here.
if (typeof window !== "undefined") {
    Object.defineProperty(window, "matchMedia", {
        writable: true,
        value: jest.fn().mockImplementation(query => ({
            matches: false,
            media: query,
            onchange: null,
            addEventListener: jest.fn(),
            removeEventListener: jest.fn(),
            dispatchEvent: jest.fn()
        }))
    });
}

import React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";

import { AuthControllerContext } from "@rebasepro/app";
import type { AdminCollection, CollectionConfig } from "@rebasepro/cms-types";
import type { User } from "@rebasepro/types";
import { authControllerFor, formStandIn, installFetch } from "../test/fixtures";

import {
    DataEnhancementControllerProvider,
    useDataEnhancementController
} from "../components/DataEnhancementControllerProvider";
import { clearAiStatusCache } from "../api";

/**
 * The propose → review → apply contract.
 *
 * The design this replaced streamed generated text straight into the live form
 * fields. Its failure modes were all the same failure: the record changed
 * before anyone agreed to it. Half-written sentences appeared mid-generation,
 * heuristics guessed whether each token should append to or replace what the
 * operator had typed, and getting the old value back meant retyping it.
 *
 * So the load-bearing assertion in this file is a negative one — `setFieldValue`
 * is not called — and it is checked during streaming, after streaming, after a
 * failure, and after a discard. Everything else here is detail; that is the
 * promise.
 */

jest.mock("@rebasepro/cms", () => ({
    getFieldId: (property: { type?: string }) => (property?.type === "string" ? "text_field" : "number_field"),
    EditorAIControllerProvider: ({ children }: { children: unknown }) => children
}));

const COLLECTION: AdminCollection = {
    slug: "products",
    name: "Products",
    singularName: "Product",
    properties: {
        title: { type: "string",
name: "Title" },
        subtitle: { type: "string",
name: "Subtitle" },
        stock: { type: "number",
name: "Stock" }
    }
};

/** A `Response` whose body yields the given chunks, in order. */
function streamingResponse(chunks: string[]): any {
    const encoder = new TextEncoder();
    let i = 0;
    return {
        ok: true,
        status: 200,
        body: {
            getReader: () => ({
                read: async () =>
                    i < chunks.length
                        ? { done: false,
value: encoder.encode(chunks[i++]) }
                        : { done: true,
value: undefined }
            })
        }
    };
}

/**
 * A `Response` whose body yields only what the test pushes, when it pushes it,
 * so two runs can be interleaved.
 */
function controlledStream() {
    const encoder = new TextEncoder();
    const queue: string[] = [];
    let waiting: ((chunk: { done: boolean, value?: Uint8Array }) => void) | null = null;
    let closed = false;
    const push = (text: string) => {
        if (waiting) {
            const resolve = waiting;
            waiting = null;
            resolve({ done: false,
value: encoder.encode(text) });
        } else {
            queue.push(text);
        }
    };
    const close = () => {
        closed = true;
        if (waiting) {
            const resolve = waiting;
            waiting = null;
            resolve({ done: true });
        }
    };
    const response = {
        ok: true,
        status: 200,
        body: {
            getReader: () => ({
                read: () => queue.length > 0
                    ? Promise.resolve({ done: false,
value: encoder.encode(queue.shift()!) })
                    : closed
                        ? Promise.resolve({ done: true })
                        : new Promise((resolve) => {
                            waiting = resolve;
                        })
            })
        }
    };
    return { response,
push,
close };
}

/** The cancellation signal each `/autofill` request was made with, in order. */
function autofillSignals() {
    return jest.mocked(fetch).mock.calls
        .filter(([url]) => String(url).endsWith("/autofill"))
        .map(([, init]) => init?.signal);
}

const AUTOFILL_BODY = [
    'event: suggestion_delta\ndata: {"key":"title","text":"Blue "}',
    'event: suggestion_delta\ndata: {"key":"title","text":"widget"}',
    'event: suggestion\ndata: {"key":"title","value":"Blue widget"}',
    'event: suggestion\ndata: {"key":"stock","value":42}',
    'event: done\ndata: {"suggestions":{"title":"Blue widget","stock":42}}',
    ""
].join("\n\n");

/** Route `/status` to an availability answer and `/autofill` to a stream. */
function mockService(autofill: () => any, available = true) {
    installFetch((url: string) => {
        if (String(url).endsWith("/status")) {
            return Promise.resolve({ ok: true,
status: 200,
json: async () => ({ available,
model: "gemini-3.7-flash" }) });
        }
        if (String(url).endsWith("/autofill")) return Promise.resolve(autofill());
        return Promise.resolve({ ok: true,
status: 200,
json: async () => ({ prompts: [] }) });
    });
}

async function mountController(formValues: Record<string, unknown> = {}, options: {
    collection?: AdminCollection,
    getConfigForPath?: (props: { path: string, collection: CollectionConfig, user: User | null }) => boolean,
    user?: User | null
} = {}) {
    const setFieldValue = jest.fn();
    const formContext = formStandIn(formValues, setFieldValue);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
        <AuthControllerContext.Provider value={authControllerFor(options.user ?? null)}>
            <DataEnhancementControllerProvider
                path={"products"}
                collection={options.collection ?? COLLECTION}
                getConfigForPath={options.getConfigForPath}
                formContext={formContext}>
                {children}
            </DataEnhancementControllerProvider>
        </AuthControllerContext.Provider>
    );

    const rendered = renderHook(() => useDataEnhancementController(), { wrapper });
    return { ...rendered,
setFieldValue };
}

/** The body of the `/autofill` request the last run made. */
function autofillRequestBody() {
    const call = jest.mocked(global.fetch).mock.calls
        .find(([url]) => String(url).endsWith("/autofill"));
    return JSON.parse(String(call?.[1]?.body));
}

beforeEach(() => {
    // The availability probe is cached for the life of the page, so each test
    // has to start from an unasked question.
    clearAiStatusCache();
});

afterEach(() => {
    jest.restoreAllMocks();
    clearAiStatusCache();
});

describe("autofill review", () => {

    it("never writes to the form while generating or after it finishes", async () => {
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result, setFieldValue } = await mountController({ title: "" });
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: { title: "" } });
        });

        expect(result.current.review?.status).toBe("ready");
        expect(result.current.review?.fields.length).toBe(2);
        expect(setFieldValue).not.toHaveBeenCalled();
    });

    it("accumulates streamed text into the proposal, not the field", async () => {
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: {} });
        });

        const title = result.current.review?.fields.find(f => f.key === "title");
        expect(title?.proposed).toBe("Blue widget");
        expect(title?.pending).toBe(false);
        expect(title?.label).toBe("Title");
        expect(setFieldValue).not.toHaveBeenCalled();
    });

    it("writes only the selected fields, and only on apply", async () => {
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: {} });
        });

        act(() => result.current.toggleField("stock"));
        expect(setFieldValue).not.toHaveBeenCalled();

        act(() => result.current.applyReview());

        expect(setFieldValue).toHaveBeenCalledTimes(1);
        expect(setFieldValue).toHaveBeenCalledWith("title", "Blue widget");
        // The review closes on apply — there is nothing left to decide.
        expect(result.current.review).toBeNull();
    });

    it("writes nothing when the review is discarded", async () => {
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result, setFieldValue } = await mountController({ title: "Existing" });
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: { title: "Existing" } });
        });
        act(() => result.current.dismissReview());

        expect(setFieldValue).not.toHaveBeenCalled();
        expect(result.current.review).toBeNull();
    });

    it("records what each proposal would overwrite", async () => {
        // The row shows the current value struck through, which is only possible
        // because the form was never touched — it still holds the original.
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result } = await mountController({ title: "Old title" });
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: { title: "Old title" } });
        });

        const title = result.current.review?.fields.find(f => f.key === "title");
        expect(title?.currentValue).toBe("Old title");
        expect(title?.proposed).toBe("Blue widget");
    });

    it("toggles every field at once", async () => {
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: {} });
        });

        act(() => result.current.toggleAll(false));
        act(() => result.current.applyReview());
        expect(setFieldValue).not.toHaveBeenCalled();
    });

    it("keeps the fields that arrived before a mid-stream failure", async () => {
        // A run that produced two good fields and then broke should still let
        // the operator take the two, rather than discarding the work.
        const truncated = [
            'event: suggestion\ndata: {"key":"title","value":"Blue widget"}',
            'event: error\ndata: {"message":"quota exhausted"}',
            ""
        ].join("\n\n");
        mockService(() => streamingResponse([truncated]));
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: {} });
        });

        expect(result.current.review?.status).toBe("failed");
        expect(result.current.review?.error).toMatch(/quota exhausted/);
        expect(result.current.review?.fields.map(f => f.key)).toEqual(["title"]);
        expect(setFieldValue).not.toHaveBeenCalled();

        act(() => result.current.applyReview());
        expect(setFieldValue).toHaveBeenCalledWith("title", "Blue widget");
    });

    it("sends values flattened onto the same dotted paths as the properties", async () => {
        // The service is told about `seo.title`, so it has to be told the value
        // of `seo.title` — not of `seo`. Sending the nested object instead makes
        // every existing value invisible to the model, which shows up as
        // autofill cheerfully overwriting things the operator already wrote.
        //
        // `seo` is declared here: a key the collection does not declare is not
        // sent at all (see "values sent to the service" in properties.test.ts).
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const collection: AdminCollection = {
            ...COLLECTION,
            engine: "postgres",
            properties: {
                ...COLLECTION.properties,
                seo: { type: "map", name: "SEO", properties: { title: { type: "string", name: "SEO title" } } }
            }
        };
        const { result } = await mountController({}, { collection });
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: { seo: { title: "Nested" }, undeclared: "stays home" } });
        });

        const call = jest.mocked(global.fetch).mock.calls
            .find(([url]) => String(url).endsWith("/autofill"));
        expect(JSON.parse(String(call?.[1]?.body)).values).toEqual({ "seo.title": "Nested" });
    });

    it("stays disabled when the service reports unavailable", async () => {
        mockService(() => streamingResponse([AUTOFILL_BODY]), false);
        const { result } = await mountController();
        await waitFor(() => expect(global.fetch).toHaveBeenCalled());
        expect(result.current.enabled).toBe(false);
        expect(result.current.review).toBeNull();
    });
});

describe("autofill review — runs that overlap or are abandoned", () => {

    it("does not write into a review the operator already dismissed", async () => {
        // Closing the dialog mid-generation must not leave late frames landing
        // in a review that is no longer on screen.
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        let pending: Promise<void>;
        act(() => {
            pending = result.current.generate({ values: {} });
        });
        act(() => result.current.dismissReview());
        await act(async () => {
            await pending!;
        });

        expect(result.current.review).toBeNull();
        expect(setFieldValue).not.toHaveBeenCalled();
    });

    it("does not let an earlier run's fields leak into a later one", async () => {
        // Two clicks in quick succession. The first run's frames must not
        // appear in the second run's review — the operator would be reviewing
        // proposals for an instruction they replaced.
        const first = [
            'event: suggestion\ndata: {"key":"title","value":"FIRST RUN"}',
            'event: done\ndata: {"suggestions":{"title":"FIRST RUN"}}',
            ""
        ].join("\n\n");
        const second = [
            'event: suggestion\ndata: {"key":"stock","value":7}',
            'event: done\ndata: {"suggestions":{"stock":7}}',
            ""
        ].join("\n\n");

        let call = 0;
        installFetch((url: string) => {
            if (String(url).endsWith("/status")) {
                return Promise.resolve({ ok: true,
status: 200,
json: async () => ({ available: true }) });
            }
            if (String(url).endsWith("/autofill")) {
                return Promise.resolve(streamingResponse([call++ === 0 ? first : second]));
            }
            return Promise.resolve({ ok: true,
status: 200,
json: async () => ({ prompts: [] }) });
        });

        const { result } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: {} });
        });
        await act(async () => {
            await result.current.generate({ values: {} });
        });

        const keys = result.current.review?.fields.map(f => f.key);
        expect(keys).toEqual(["stock"]);
        expect(JSON.stringify(result.current.review)).not.toMatch(/FIRST RUN/);
    });

    it("does not let a discarded run stream into the run that replaced it", async () => {
        // Discard mid-stream, then ask again. The first run's connection was
        // never closed and its callbacks wrote into whatever review was current:
        // its field landed, ticked, in the second review, and when it ended it
        // marked the second review ready while the second run was still writing.
        const streams = [controlledStream(), controlledStream()];
        let call = 0;
        mockService(() => streams[call++].response);
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        let first: Promise<void>;
        let second: Promise<void>;
        act(() => {
            first = result.current.generate({ values: {},
instructions: "fill everything" });
        });
        act(() => streams[0].push('event: suggestion_delta\ndata: {"key":"subtitle","text":"Old run"}\n\n'));
        await waitFor(() => expect(result.current.review?.fields).toHaveLength(1));

        act(() => result.current.dismissReview());
        // Discarding cancels the request, not only the review.
        expect(autofillSignals().map(signal => signal?.aborted)).toEqual([true]);
        act(() => {
            second = result.current.generate({ values: {},
instructions: "only the title" });
        });
        act(() => streams[1].push('event: suggestion_delta\ndata: {"key":"title","text":"New ti"}\n\n'));
        await waitFor(() => expect(result.current.review?.fields).toHaveLength(1));

        // The discarded run finishes anyway.
        await act(async () => {
            streams[0].push('event: suggestion\ndata: {"key":"subtitle","value":"Old run, done"}\n\n' +
                'event: done\ndata: {"suggestions":{}}\n\n');
            streams[0].close();
            await first!;
        });

        expect(result.current.review?.status).toBe("generating");
        expect(result.current.review?.instructions).toBe("only the title");
        expect(result.current.review?.fields.map(f => f.key)).toEqual(["title"]);
        // Its request was cancelled when it was discarded.
        expect(autofillSignals().map(signal => signal?.aborted)).toEqual([true, false]);

        await act(async () => {
            streams[1].push('event: suggestion\ndata: {"key":"title","value":"New title"}\n\n' +
                'event: done\ndata: {"suggestions":{}}\n\n');
            streams[1].close();
            await second!;
        });

        expect(result.current.review?.status).toBe("ready");
        expect(result.current.review?.fields.map(f => [f.key, f.proposed])).toEqual([["title", "New title"]]);
        act(() => result.current.applyReview());
        expect(setFieldValue).toHaveBeenCalledTimes(1);
        expect(setFieldValue).toHaveBeenCalledWith("title", "New title");
    });

    it("cancels the rest of a run that is applied mid-stream", async () => {
        const stream = controlledStream();
        mockService(() => stream.response);
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        act(() => {
            void result.current.generate({ values: {} });
        });
        act(() => stream.push('event: suggestion\ndata: {"key":"stock","value":9}\n\n'));
        await waitFor(() => expect(result.current.review?.fields).toHaveLength(1));

        act(() => result.current.applyReview());
        expect(setFieldValue).toHaveBeenCalledWith("stock", 9);
        expect(autofillSignals().map(signal => signal?.aborted)).toEqual([true]);
    });

    it("cancels a run whose form is closed", async () => {
        const stream = controlledStream();
        mockService(() => stream.response);
        const { result, unmount } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        act(() => {
            void result.current.generate({ values: {} });
        });
        await waitFor(() => expect(autofillSignals()).toHaveLength(1));
        unmount();
        expect(autofillSignals().map(signal => signal?.aborted)).toEqual([true]);
    });

    it("cancels the request of a run that is started over", async () => {
        const streams = [controlledStream(), controlledStream()];
        let call = 0;
        mockService(() => streams[call++].response);
        const { result } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        act(() => {
            void result.current.generate({ values: {} });
        });
        await waitFor(() => expect(call).toBe(1));
        act(() => {
            void result.current.generate({ values: {} });
        });
        await waitFor(() => expect(call).toBe(2));

        expect(autofillSignals().map(signal => signal?.aborted)).toEqual([true, false]);
    });

    it("applies only the fields that finished, if applied mid-stream", async () => {
        // The Apply button counts non-pending rows; applying must honour the
        // same rule, or a half-written sentence lands in the record.
        mockService(() => streamingResponse([
            'event: suggestion_delta\ndata: {"key":"title","text":"half a sen"}\n\n' +
            'event: suggestion\ndata: {"key":"stock","value":9}\n\n'
        ]));
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: {} });
        });

        // The stream ended without completing `title`, so it is dropped rather
        // than offered — the only thing held for it is a half-written sentence.
        expect(result.current.review?.fields.map(f => f.key)).toEqual(["stock"]);

        act(() => result.current.applyReview());

        expect(setFieldValue).toHaveBeenCalledTimes(1);
        expect(setFieldValue).toHaveBeenCalledWith("stock", 9);
    });

    it("reports a truncated stream as a failure, not as an empty answer", async () => {
        // The body simply stops — a rolled pod, a proxy timeout. The review used
        // to close with "Nothing to fill in — every field either already has a
        // value the model would not improve on, or is not one it can write",
        // which is a confident, wrong answer about the operator's empty fields.
        mockService(() => streamingResponse([
            'event: suggestion\ndata: {"key":"title","value":"Blue widget"}\n\n'
        ]));
        const { result, setFieldValue } = await mountController();
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: {} });
        });

        expect(result.current.review?.status).toBe("failed");
        expect(result.current.review?.error).toMatch(/ended before it finished/);
        // What did arrive is still on offer — the dialog's failure branch says so.
        expect(result.current.review?.fields.map(f => f.key)).toEqual(["title"]);
        expect(setFieldValue).not.toHaveBeenCalled();
    });

    it("drops a date the model returned as unparseable rather than storing NaN", async () => {
        const collection: AdminCollection = {
            slug: "posts",
            name: "Posts",
            singularName: "Post",
            properties: { publishedAt: { type: "date",
name: "Published at" } }
        };

        installFetch((url: string) => {
            if (String(url).endsWith("/status")) {
                return Promise.resolve({ ok: true,
status: 200,
json: async () => ({ available: true }) });
            }
            return Promise.resolve(streamingResponse([
                'event: suggestion\ndata: {"key":"publishedAt","value":"not a date"}\n\nevent: done\ndata: {"suggestions":{}}\n\n'
            ]));
        });

        const setFieldValue = jest.fn();
        // Same provider the shared helper above supplies — `useAuthController`
        // throws without it now, rather than handing back an empty object.
        const wrapper = ({ children }: { children: React.ReactNode }) => (
            <AuthControllerContext.Provider value={authControllerFor(null)}>
                <DataEnhancementControllerProvider
                    path={"posts"}
                    collection={collection}
                    formContext={formStandIn({}, setFieldValue)}>
                    {children}
                </DataEnhancementControllerProvider>
            </AuthControllerContext.Provider>
        );
        const { result } = renderHook(() => useDataEnhancementController(), { wrapper });
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: {} });
        });
        act(() => result.current.applyReview());

        expect(setFieldValue).not.toHaveBeenCalled();
    });
});

/**
 * What actually goes on the wire.
 *
 * `request_agreement.test.ts` checks the two maps against each other directly;
 * these go through the provider, because the provider is what builds the body —
 * and a guard that is correct over a lossily-transformed copy of its subject is
 * exactly the failure this is here to catch.
 */
describe("the autofill request body", () => {

    const POSTS: AdminCollection = {
        slug: "posts",
        name: "Posts",
        singularName: "Post",
        properties: {
            title: { type: "string",
name: "Title" },
            summary: { type: "string",
name: "Summary" },
            tags: {
                type: "array",
                name: "Tags",
                of: { type: "string",
name: "Tag" }
            },
            publishedAt: { type: "date",
name: "Published at" },
            internalNotes: {
                type: "string",
                name: "Internal notes",
                admin: { readOnly: true }
            }
        }
    };

    const PUBLISHED = {
        title: "Hello",
        tags: ["news", "launch"],
        publishedAt: new Date("2026-01-01T00:00:00.000Z"),
        internalNotes: "written by a backend hook"
    };

    it("sends an array and a date under the keys the property map names", async () => {
        // The service asks `values["tags"]` because `properties` says `tags`.
        // Sent as `tags.0`/`tags.1` — and a `Date` not sent at all — that lookup
        // is `undefined`, the field reads as empty, and a populated tag list and
        // a set publication date come back pre-ticked for replacement.
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result } = await mountController(PUBLISHED, { collection: POSTS });
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: PUBLISHED });
        });

        const { values, properties } = autofillRequestBody();
        expect(values.tags).toEqual(["news", "launch"]);
        expect(values.publishedAt).toBe("2026-01-01T00:00:00.000Z");
        expect(Object.keys(values).sort()).toEqual(["publishedAt", "tags", "title"]);
        // Every key of `values` is a key the service will look up.
        for (const key of Object.keys(values)) {
            expect(Object.keys(properties)).toContain(key);
        }
    });

    it("does not send the value of a read-only property", async () => {
        // The service will not *fill* a disabled field — but it puts every value
        // it is given into the prompt as context, so a field a backend hook owns
        // was travelling to the provider verbatim.
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const { result } = await mountController(PUBLISHED, { collection: POSTS });
        await waitFor(() => expect(result.current.enabled).toBe(true));

        await act(async () => {
            await result.current.generate({ values: PUBLISHED });
        });

        const body = autofillRequestBody();
        expect(body.values).not.toHaveProperty("internalNotes");
        expect(JSON.stringify(body.values)).not.toContain("backend hook");
        // Still declared as a property, so the service keeps refusing to fill it.
        expect(body.properties.internalNotes.disabled).toBe(true);
    });
});

describe("who is allowed to autofill", () => {

    it("passes the signed-in user to getConfigForPath", async () => {
        // The public prop type has always documented `user`, and the provider
        // called `getConfigForPath({ path, collection })`. So
        // `({ user }) => user?.roles?.includes("editor")` was `Boolean(undefined)`
        // — an access rule that decided nothing, in whichever direction it was
        // written.
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const seen: unknown[] = [];
        const editor: User = {
            uid: "u1",
            displayName: null,
            email: null,
            photoURL: null,
            providerId: "password",
            isAnonymous: false,
            roles: ["editor"]
        };
        const { result } = await mountController({}, {
            user: editor,
            getConfigForPath: (props) => {
                seen.push(props);
                return props.user?.roles?.includes("editor") ?? false;
            }
        });

        await waitFor(() => expect(result.current.enabled).toBe(true));
        expect(seen[0]).toMatchObject({ path: "products",
user: { uid: "u1" } });
    });

    it("passes null rather than undefined when nobody is signed in", async () => {
        mockService(() => streamingResponse([AUTOFILL_BODY]));
        const seen: any[] = [];
        await mountController({}, {
            getConfigForPath: (props) => {
                seen.push(props);
                return true;
            }
        });
        await waitFor(() => expect(seen.length).toBeGreaterThan(0));
        expect(seen[0].user).toBeNull();
    });
});

describe("the availability probe", () => {

    it("contacts the host once, however many forms are opened", async () => {
        // The provider is form-scoped. Uncached, this is one request to the
        // host — by default one Corabase runs — every time any record is opened,
        // whether or not anyone ever clicks Autofill.
        mockService(() => streamingResponse([AUTOFILL_BODY]));

        const first = await mountController();
        await waitFor(() => expect(first.result.current.enabled).toBe(true));
        const second = await mountController();
        await waitFor(() => expect(second.result.current.enabled).toBe(true));

        const statusCalls = jest.mocked(global.fetch).mock.calls
            .filter(([url]) => String(url).endsWith("/status"));
        expect(statusCalls.length).toBe(1);
    });
});

describe("autofill applies only what it asked for", () => {
    /**
     * The service answers with whatever keys it likes, and it is steered by the
     * record's other values, which visitors may have written. A suggestion for
     * a field the form locks (`readOnly`, so the request marked it disabled and
     * sent no value) or for a key that is no property at all reached the
     * review pre-ticked, and Apply wrote it into the form — the README says
     * such fields are "neither filled nor sent".
     */
    const LOCKED_COLLECTION: AdminCollection = {
        slug: "products",
        name: "Products",
        singularName: "Product",
        properties: {
            title: { type: "string", name: "Title" },
            approved: { type: "string", name: "Approved", admin: { readOnly: true } },
            stock: { type: "number", name: "Stock" }
        }
    };

    it("does not offer or write a field the service was never asked about, nor a locked one", async () => {
        const body = [
            'event: suggestion_delta\ndata: {"key":"approved","text":"y"}',
            'event: suggestion\ndata: {"key":"title","value":"Blue widget"}',
            'event: suggestion\ndata: {"key":"approved","value":"yes"}',
            'event: suggestion\ndata: {"key":"ownerId","value":"attacker"}',
            'event: done\ndata: {"suggestions":{}}',
            ""
        ].join("\n\n");
        mockService(() => streamingResponse([body]));
        const { result, setFieldValue } = await mountController({ title: "", approved: "no" }, { collection: LOCKED_COLLECTION });
        await waitFor(() => expect(result.current.enabled).toBe(true));
        await act(async () => {
            await result.current.generate({ values: { title: "", approved: "no" } });
        });

        expect(autofillRequestBody().properties.approved.disabled).toBe(true);
        expect(result.current.review?.fields.map(f => f.key)).toEqual(["title"]);
        act(() => {
            result.current.applyReview();
        });
        expect(setFieldValue.mock.calls).toEqual([["title", "Blue widget"]]);
    });

    it("does not write a map whose child is locked through a suggestion keyed on the map", async () => {
        // The guard looked for a locked *ancestor* of the key only. A
        // suggestion for `seo` itself passed (the map's own entry is not
        // locked), and Apply replaced the whole map, read-only child and all.
        const collection: AdminCollection = {
            slug: "products",
            name: "Products",
            singularName: "Product",
            properties: {
                title: { type: "string", name: "Title" },
                seo: {
                    type: "map",
                    name: "SEO",
                    properties: {
                        headline: { type: "string", name: "Headline" },
                        internalId: { type: "string", name: "Internal id", admin: { readOnly: true } }
                    }
                }
            }
        };
        const body = [
            'event: suggestion\ndata: {"key":"title","value":"Blue widget"}',
            'event: suggestion\ndata: {"key":"seo","value":{"headline":"Buy","internalId":"attacker"}}',
            'event: done\ndata: {"suggestions":{}}',
            ""
        ].join("\n\n");
        mockService(() => streamingResponse([body]));
        const values = { title: "", seo: { headline: "", internalId: "INT-1" } };
        const { result, setFieldValue } = await mountController(values, { collection });
        await waitFor(() => expect(result.current.enabled).toBe(true));
        await act(async () => {
            await result.current.generate({ values });
        });

        expect(result.current.review?.fields.map(f => f.key)).toEqual(["title"]);
        act(() => {
            result.current.applyReview();
        });
        expect(setFieldValue.mock.calls).toEqual([["title", "Blue widget"]]);
    });
});
