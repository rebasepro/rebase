/**
 * The project `record-boot-baseline.mts` boots, and what it writes by hand
 * around it. Kept beside the recorder, not in a package, because it is run
 * from an OLDER tree as well (a detached worktree of a release commit), and
 * must say only what that tree also understands.
 *
 * The SQL spells the names the recorded release used (`rebase.*`,
 * `rebase_user`, ...), on purpose: they are what a database of that age holds.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { defineAuthTable, defineTable, col } = await import(`${ROOT}/packages/server/src/schema/index.ts`);

/** The users table, in the old schema, with raw-SQL policies that call the old helpers — the scaffold's shape. */
const users = defineAuthTable("users", {
    schema: "rebase",
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        email: col.text().notNull().unique(),
        displayName: col.text(),
        roles: col.text().array(),
        passwordHash: col.text().private(),
        emailVerified: col.boolean().default(false),
        createdAt: col.timestamp({ withTimezone: true }),
        updatedAt: col.timestamp({ withTimezone: true }).onUpdateNow()
    },
    rls: [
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
    ]
});

/** Owner-scoped, with history: unnamed structured rules, so policy names are hash-derived. */
const songs = defineTable("songs", {
    columns: {
        id: col.serial().primaryKey(),
        owner_id: col.text().notNull(),
        title: col.text().notNull()
    },
    history: true,
    rls: [
        { operation: "select", ownerField: "owner_id" },
        { operations: ["insert", "update", "delete"], ownerField: "owner_id" }
    ]
});

/** Public read, admin write. */
const notes = defineTable("notes", {
    columns: {
        id: col.serial().primaryKey(),
        body: col.text().notNull(),
        updated_at: col.timestamp({ withTimezone: true })
    },
    rls: [
        { operation: "select", access: "public" },
        { operations: ["insert", "update", "delete"], roles: ["admin"] }
    ]
});

export const BASELINE_TABLES = [users, songs, notes];

/**
 * What Corabase Cloud's control plane runs as the superuser at initdb, for an
 * owner `app` without CREATEROLE: the request role and the admin roles, with
 * the memberships the runtime itself would grant.
 */
export const BASELINE_ROLES_SQL: readonly string[] = [
    "CREATE ROLE rebase_user NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT",
    "GRANT rebase_user TO app",
    "CREATE ROLE rebase_admin NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT",
    "GRANT rebase_admin TO app WITH INHERIT TRUE, SET FALSE",
    "CREATE ROLE rebase_user_admin NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT",
    "CREATE ROLE rebase_admin_request NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT",
    "GRANT rebase_user_admin TO app WITH SET TRUE, INHERIT FALSE",
    "GRANT rebase_user TO rebase_user_admin WITH INHERIT TRUE, SET FALSE",
    "GRANT rebase_admin TO rebase_user_admin WITH INHERIT TRUE, SET FALSE",
    "GRANT rebase_admin_request TO rebase_user_admin WITH INHERIT TRUE, SET FALSE"
];

/** Rows: users with a live refresh token, and songs owned by two of them. */
export const BASELINE_SEED_SQL: readonly string[] = [
    `INSERT INTO rebase.users (id, email, display_name, roles) VALUES
        ('00000000-0000-4000-8000-00000000000a', 'ada@example.com', 'Ada', ARRAY['user']),
        ('00000000-0000-4000-8000-00000000000b', 'bob@example.com', 'Bob', ARRAY['user']),
        ('00000000-0000-4000-8000-0000000000ad', 'root@example.com', 'Root', ARRAY['admin'])`,
    `INSERT INTO rebase.refresh_tokens (uid, token_hash, expires_at, session_id, session_started_at)
        VALUES ('00000000-0000-4000-8000-00000000000a', 'baseline-token-hash', now() + interval '30 days',
                '00000000-0000-4000-8000-0000000000f1', now())`,
    `INSERT INTO public.songs (owner_id, title) VALUES
        ('00000000-0000-4000-8000-00000000000a', 'Ada one'),
        ('00000000-0000-4000-8000-00000000000a', 'Ada two'),
        ('00000000-0000-4000-8000-00000000000b', 'Bob one')`,
    "INSERT INTO public.notes (body) VALUES ('hello'), ('world')"
];

/**
 * What a user writes by hand against the framework's names, and the rename
 * must not break: a string-bodied function (Postgres records no dependency on
 * what its body calls), a hand-written policy, and a trigger on the
 * framework's `set_updated_at()`.
 */
export const BASELINE_HANDWRITTEN_SQL: readonly string[] = [
    `CREATE FUNCTION public.my_uid() RETURNS text LANGUAGE sql STABLE AS 'SELECT rebase.uid()'`,
    `CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE AS $$
        SELECT string_to_array(rebase.roles(), ',') && ARRAY['admin']
    $$`,
    `CREATE POLICY notes_handwritten_admin ON public.notes FOR DELETE USING (public.is_admin() AND rebase.uid() IS NOT NULL)`,
    `CREATE TRIGGER notes_touch BEFORE UPDATE ON public.notes FOR EACH ROW EXECUTE FUNCTION rebase.set_updated_at('updated_at')`
];
