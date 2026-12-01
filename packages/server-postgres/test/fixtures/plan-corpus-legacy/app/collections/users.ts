// @ts-nocheck — a frozen legacy input of the plan-golden corpus: see plan-corpus-legacy/legacy-model.ts.
import { maskEmail, maskName, maskValues } from "../masking";
import type { PostgresCollectionConfig } from "../../legacy-model";
import { copyToClipboard, text } from "../actions";

const usersCollection: PostgresCollectionConfig = {
    name: "Users",
    singularName: "User",
    slug: "users",
    auth: true,
    table: "users",
    schema: "rebase",
    properties: {
        id: {
            name: "ID",
            type: "string",
            isId: "uuid",
            admin: { readOnly: true }
        },
        email: {
            name: "Email",
            type: "string",
            validation: {
                required: true,
                unique: true
            }
        },
        displayName: {
            name: "Name",
            type: "string",
            columnName: "display_name"
        },
        photoURL: {
            name: "Photo URL",
            type: "string",
            columnName: "photo_url",
            url: true,
            admin: { urlPreview: "image" }
        },
        roles: {
            name: "Roles",
            type: "array",
            columnType: "text[]",
            of: {
                name: "Role",
                type: "string",
                enum: {
                    admin: "Admin",
                    editor: "Editor",
                    viewer: "Viewer"
                }
            }
        },
        passwordHash: {
            name: "Password Hash",
            type: "string",
            columnName: "password_hash",
            // Not `hideFromCollection` — that hides the field from this panel
            // and serves the hash to every caller a read policy admits, which
            // here is every co-member. Only `excludeFromApi` takes the column
            // off the wire. The framework now forces the flag onto a redeclared
            // auth collection and says so at boot; this is the same statement,
            // made where a reader of the file can see it.
            excludeFromApi: true,
            admin: {
                hideFromCollection: true,
                disabled: { hidden: true }
            }
        },
        emailVerified: {
            name: "Email Verified",
            type: "boolean",
            columnName: "email_verified",
            defaultValue: false,
            admin: {
                hideFromCollection: true,
                disabled: { hidden: true }
            }
        },
        emailVerificationToken: {
            name: "Email Verification Token",
            type: "string",
            columnName: "email_verification_token",
            // A pending token is a one-click account takeover. See passwordHash.
            excludeFromApi: true,
            admin: {
                hideFromCollection: true,
                disabled: { hidden: true }
            }
        },
        emailVerificationSentAt: {
            name: "Email Verification Sent At",
            type: "date",
            columnName: "email_verification_sent_at",
            admin: {
                hideFromCollection: true,
                disabled: { hidden: true }
            }
        },
        metadata: {
            name: "Metadata",
            type: "map",
            keyValue: true,
            defaultValue: {},
            admin: {
                hideFromCollection: true,
                disabled: { hidden: true }
            }
        },
        createdAt: {
            name: "Created At",
            type: "date",
            columnName: "created_at",
            admin: { readOnly: true }
        },
        updatedAt: {
            name: "Updated At",
            type: "date",
            columnName: "updated_at",
            autoValue: "on_update",
            admin: {
                hideFromCollection: true,
                disabled: { hidden: true }
            }
        }
    },
    // Redact PII at the driver level (runs on REST, realtime, and `corabase.data`).
    callbacks: {
        afterRead: ({ row }) => maskValues(row, {
            email: maskEmail,
            displayName: maskName,
            photoURL: null
        })
    },
    securityRules: [
        {
            name: "users_read_policy",
            operation: "select",
            using: "rebase.uid() IS NULL OR id = rebase.uid()::uuid OR string_to_array(rebase.roles(), ',') && ARRAY['admin']"
        },
        {
            name: "users_write_policy",
            operations: ["insert", "update", "delete"],
            using: "rebase.uid() IS NULL OR string_to_array(rebase.roles(), ',') && ARRAY['admin']",
            withCheck: "rebase.uid() IS NULL OR string_to_array(rebase.roles(), ',') && ARRAY['admin']"
        }
    ],
    admin: {
        // Sample record action — see ../actions.ts. The built-in account
        // actions (reset password, two-step verification, disable) are added
        // to every auth collection by the panel itself.
        entityActions: [
            {
                key: "copy_email",
                name: "Copy email address",
                icon: "ClipboardCopy",
                isEnabled: ({ row }) => Boolean(text(row?.email)),
                disabledReason: () => "No email on file",
                onClick: ({ row, context }) => row &&
                    copyToClipboard(context, String(row.email), "Email address copied")
            }
        ],
        icon: "Users",
        group: "Settings",
        openEntityMode: "dialog",
        disableDefaultActions: ["copy"],
        // The people with access first, then everybody else, each group newest
        // first. Sorting by `createdAt` alone buried the handful of accounts
        // that can do anything under every account that has ever signed up.
        // `roles` is a `text[]` and Postgres compares arrays element by
        // element, so the empty one sorts lowest and `desc` floats every
        // account that has a role. No nulls placement: the column is
        // `NOT NULL DEFAULT '{}'`, so "no role" is the empty array.
        sort: [["roles", "desc"], ["createdAt", "desc"]],
        // A user is called by their name. Without this the title is derived,
        // and `propertiesOrder` starting `["id", "email", …]` makes the
        // derivation take the email address — so every record was titled by
        // the address with the person's name sitting in the next field.
        //
        // No `image` role: `photoURL` is redacted to null by the `afterRead`
        // callback above, so pointing the thumbnail at it would name a column
        // that is empty by the time the panel sees it.
        display: {
            title: "displayName",
            subtitle: "email",
            date: "createdAt",
            tags: "roles"
        },
        listProperties: ["displayName", "email", "roles", "createdAt"],
        propertiesOrder: ["id", "email", "displayName", "roles", "createdAt"]
    }
};

export default usersCollection;
