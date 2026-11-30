import React, { useContext } from "react";
import { render } from "@testing-library/react";
import type { DataDriver } from "@corabase/types";
import type { CollectionConfig, CorabaseData } from "@corabase/cms-types";
import { CollectionResolverRegistrationContext, Corabase, useData } from "@corabase/app";
import { fakeAuthController, fakeStorageSource, fakeUser } from "./helpers/fakes";

/**
 * Several layers can hand `<Corabase>` their collections at once.
 *
 * The data layer gives a row its address from its collection's primary key, and
 * learns the collections from whichever layer below `<Corabase>` owns them. There
 * was one slot for that: two standalone collection views on one page — each
 * owning its own collection — overwrote each other, and the rows of whichever
 * registered first came back with no id, so they could not be opened or saved.
 * Each layer now registers under its own owner key, and a lookup asks them all.
 */

const storageSource = fakeStorageSource();

const rows: Record<string, Record<string, unknown>[]> = {
    posts: [{ slug: "hello", title: "Hello" }],
    authors: [{ handle: "ada", name: "Ada" }]
};

const driver: DataDriver = {
    key: "memory",
    fetchCollection: async ({ path }) => rows[path] ?? [],
    fetchOne: async () => undefined,
    save: async ({ values }) => ({ ...values }),
    delete: async () => undefined,
    // Unique when no stored row holds the value. These rows are never edited
    // here, so there is no row of the caller's own to leave out.
    checkUniqueField: async (path, name, value) => !(rows[path] ?? []).some(row => row[name] === value)
};

const authController = fakeAuthController({
    user: fakeUser({ uid: "u1" }),
    initialLoading: false,
    authLoading: false,
    loginSkipped: true,
    getAuthToken: async () => "t"
});

function Owner({ owner, slug, idProperty }: { owner: string, slug: string, idProperty: string }) {
    const register = useContext(CollectionResolverRegistrationContext);
    const collection: CollectionConfig = { slug, name: slug, properties: { [idProperty]: { type: "string", isId: true } } };
    register((candidate) => candidate === slug ? collection : undefined, undefined, owner);
    return null;
}

describe("collection resolvers registered by several owners", () => {
    it("give the rows of every owner's collection their address", async () => {
        const captured: { data?: CorabaseData } = {};
        function Probe() {
            captured.data = useData();
            return null;
        }
        render(
            <Corabase authController={authController} storageSource={storageSource}
                dataSources={[{ key: "(default)", engine: "postgres", driver }]}>
                <Owner owner={"first"} slug={"posts"} idProperty={"slug"}/>
                <Owner owner={"second"} slug={"authors"} idProperty={"handle"}/>
                <Probe/>
            </Corabase>
        );

        const posts = await captured.data!.table("posts").find();
        const authors = await captured.data!.table("authors").find();

        expect(posts.data.map(entity => entity.id)).toEqual(["hello"]);
        expect(authors.data.map(entity => entity.id)).toEqual(["ada"]);
    });

    it("forget an owner that registers nothing", async () => {
        const captured: { data?: CorabaseData } = {};
        function Probe() {
            captured.data = useData();
            const register = useContext(CollectionResolverRegistrationContext);
            register(undefined, undefined, "first");
            return null;
        }
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            render(
                <Corabase authController={authController} storageSource={storageSource}
                    dataSources={[{ key: "(default)", engine: "postgres", driver }]}>
                    <Owner owner={"first"} slug={"posts"} idProperty={"slug"}/>
                    <Probe/>
                </Corabase>
            );
            const posts = await captured.data!.table("posts").find();
            expect(posts.data.map(entity => entity.id)).not.toEqual(["hello"]);
        } finally {
            warn.mockRestore();
        }
    });
});
