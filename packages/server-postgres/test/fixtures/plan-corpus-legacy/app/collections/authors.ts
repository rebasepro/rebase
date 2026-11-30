// @ts-nocheck — a frozen legacy input of the plan-golden corpus: see plan-corpus-legacy/legacy-model.ts.
// Mutually recursive by design: an author has posts, a post has an author. The
// reference is only dereferenced inside the `target: () =>` thunk below, which is
// the framework contract for exactly this, so module init order never matters.
// fallow-ignore-next-line circular-dependency
import postsCollection from "./posts";
import type { PostgresCollectionConfig } from "../../legacy-model";
import { joinParts } from "../display";
import { openInNewTab, text } from "../actions";

const authorsCollection: PostgresCollectionConfig = {
    name: "Authors",
    singularName: "Author",
    slug: "authors",
    table: "authors",
    history: true,
    properties: {
        id: {
            name: "ID",
            type: "string",
            isId: "uuid"
        },
        name: {
            name: "Name",
            type: "string",
            validation: {
                required: true
            },
            callbacks: {
                beforeSave: ({ value }) => {
                    return typeof value === "string" ? value.trim() : value;
                }
            }
        },
        email: {
            name: "Email",
            type: "string",
            validation: {
                required: true
            },
            callbacks: {
                beforeSave: ({ value }) => {
                    return typeof value === "string" ? value.trim() : value;
                }
            }
        },
        picture: {
            name: "Picture",
            type: "string",
            validation: {
                required: false
            },
            storage: {
                storagePath: "author_pictures/"
            }
        },
        bio: {
            name: "Bio",
            type: "string",
            admin: { markdown: true },
            description: "Author biography in Markdown format"
        },
        twitter: {
            name: "Twitter / X",
            type: "string",
            description: "Twitter/X handle (e.g. @username)"
        },
        github: {
            name: "GitHub",
            type: "string",
            description: "GitHub username"
        },
        website: {
            name: "Website",
            type: "string",
            description: "Personal website URL"
        },
        userId: {
            name: "Linked User",
            type: "string",
            userSelect: true,
            description: "Link to a Corabase user"
        }
    },
    // Headless relation: no property for "posts", only used for subcollection tab
    relations: [
        {
            kind: "hasMany",
            relationName: "posts",
            target: () => postsCollection,
            }
    ],
    admin: {
        // Sample record actions — see ../actions.ts.
        entityActions: [
            {
                key: "email",
                name: "Email author",
                icon: "Mail",
                collapsed: false,
                isEnabled: ({ row }) => Boolean(text(row?.email)),
                disabledReason: () => "No email on file",
                onClick: ({ row }) => {
                    if (row) openInNewTab(`mailto:${String(row.email)}`);
                }
            },
            {
                key: "open_website",
                name: "Open website",
                icon: "Globe",
                isEnabled: ({ row }) => Boolean(text(row?.website)),
                disabledReason: () => "No website on this author",
                onClick: ({ row }) => {
                    if (row) openInNewTab(String(row.website));
                }
            },
            {
                key: "open_github",
                name: "Open GitHub profile",
                icon: "ExternalLink",
                isEnabled: ({ row }) => Boolean(text(row?.github)),
                disabledReason: () => "No GitHub profile on this author",
                onClick: ({ row }) => {
                    if (!row) return;
                    const handle = String(row.github);
                    openInNewTab(handle.startsWith("http") ? handle : `https://github.com/${handle.replace(/^@/, "")}`);
                }
            }
        ],
        icon: "User",
        group: "Content",
        // An author is the target of every post's `author` relation, so this
        // block is what labels the chip on 200 post rows, not just this
        // collection's own cards.
        display: {
            title: "name",
            subtitle: ({ row }) => joinParts(row.email, row.twitter),
            image: "picture"
        },
        form: {
            sections: [
                { key: "author", properties: ["picture", "name", "email", "bio"] },
                {
                    key: "links",
                    title: "Links",
                    properties: ["twitter", "github", "website"]
                }
            ]
        },
        propertiesOrder: [
            "id",
            "name",
            "email",
            "picture",
            "bio",
            "twitter",
            "github",
            "website",
            "userId"
        ],
        defaultFilter: undefined,
        // By name. Sorting a list of people by their email address orders them
        // by whatever their address happens to start with, which is neither the
        // order they are listed under nor one a reader can scan.
        sort: ["name", "asc"]
    }
};


export default authorsCollection;
