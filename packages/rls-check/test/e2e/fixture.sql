-- Fixture schema for the rls-check integration suite.
--
-- Every object here exists to prove one thing. Tables prefixed `vuln_` carry
-- exactly one deliberate defect and must produce the finding named in the
-- comment above them. Tables prefixed `secure_` are correct and must produce
-- NO findings at all — that half of the suite is what stops the tool from
-- becoming a machine that shouts at every table it sees.
--
-- The shape is deliberately Supabase-flavoured (an `auth` schema, `anon` and
-- `authenticated` roles), because that is what people will point this at.

-- ---------------------------------------------------------------------------
-- Platform shape: the roles an untrusted caller can reach, and auth.uid().
-- ---------------------------------------------------------------------------

CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;

-- The role requests actually arrive as, which then SET ROLEs to anon or
-- authenticated. Without it, `anon` and `authenticated` would be unreachable —
-- nothing can log in as them — and every policy in the fixture would be dead.
-- Supabase's `authenticator` works exactly this way.
CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD 'authenticator-e2e';
GRANT anon TO authenticator;
GRANT authenticated TO authenticator;

-- Reachable by nobody: no LOGIN, and no login role is a member of it.
CREATE ROLE reporting_bot NOLOGIN;

CREATE SCHEMA auth;

-- `storage` makes the platform detectable as Supabase, which is the shape most
-- people will point this tool at. Both `auth` and `storage` are platform
-- schemas: they are full of grants and RLS-less tables by design, and the
-- scanner excludes them unless `--schema` asks for them by name. The table
-- below exists to prove that exclusion holds.
CREATE SCHEMA storage;
CREATE TABLE storage.objects (
    id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket  text,
    path    text
);
GRANT SELECT ON storage.objects TO anon;

CREATE FUNCTION auth.uid() RETURNS uuid
    LANGUAGE sql STABLE
    AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

CREATE FUNCTION auth.role() RETURNS text
    LANGUAGE sql STABLE
    AS $$ SELECT coalesce(current_setting('request.jwt.claim.role', true), 'anon') $$;

-- What a signed-out Supabase request carries: the anon key's claims. Not NULL.
CREATE FUNCTION auth.jwt() RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{"role":"anon"}')::jsonb $$;

GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT USAGE ON SCHEMA auth TO anon, authenticated;

-- ===========================================================================
-- SECURE OBJECTS — the negative half. Nothing below this banner may produce a
-- finding. If a check starts flagging one of these, the check is wrong.
-- ===========================================================================

CREATE TABLE public.secure_documents (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id  uuid NOT NULL,
    body      text
);
ALTER TABLE public.secure_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secure_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY secure_documents_select ON public.secure_documents
    FOR SELECT TO authenticated USING (owner_id = auth.uid());
CREATE POLICY secure_documents_insert ON public.secure_documents
    FOR INSERT TO authenticated WITH CHECK (owner_id = auth.uid());
CREATE POLICY secure_documents_update ON public.secure_documents
    FOR UPDATE TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
CREATE POLICY secure_documents_delete ON public.secure_documents
    FOR DELETE TO authenticated USING (owner_id = auth.uid());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.secure_documents TO authenticated;

-- Tenant scoping done right: `current_setting(..., true)` returns NULL when the
-- GUC is unset instead of raising, so an unauthenticated request gets zero rows
-- rather than a 500.
CREATE TABLE public.secure_tenanted (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  text NOT NULL,
    label      text
);
ALTER TABLE public.secure_tenanted ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secure_tenanted FORCE ROW LEVEL SECURITY;
CREATE POLICY secure_tenanted_all ON public.secure_tenanted
    FOR ALL TO authenticated
    USING (tenant_id = current_setting('app.tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.secure_tenanted TO authenticated;

CREATE TABLE public.projects (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id  uuid NOT NULL,
    name      text
);
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects FORCE ROW LEVEL SECURITY;
CREATE POLICY projects_all ON public.projects
    FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.projects TO authenticated;

CREATE TABLE public.people (
    id     uuid PRIMARY KEY,
    email  text
);
ALTER TABLE public.people ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.people FORCE ROW LEVEL SECURITY;
CREATE POLICY people_all ON public.people
    FOR ALL TO authenticated USING (id = auth.uid()) WITH CHECK (id = auth.uid());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.people TO authenticated;

-- A junction table, protected the way a junction table should be: reads and
-- writes follow the owning endpoint, every column reference qualified.
CREATE TABLE public.secure_project_members (
    project_id  uuid NOT NULL REFERENCES public.projects (id),
    person_id   uuid NOT NULL REFERENCES public.people (id),
    PRIMARY KEY (project_id, person_id)
);
ALTER TABLE public.secure_project_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secure_project_members FORCE ROW LEVEL SECURITY;
CREATE POLICY secure_project_members_all ON public.secure_project_members
    FOR ALL TO authenticated
    USING (EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = secure_project_members.project_id AND p.owner_id = auth.uid()
    ))
    WITH CHECK (EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = secure_project_members.project_id AND p.owner_id = auth.uid()
    ));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.secure_project_members TO authenticated;

-- SECURITY DEFINER done right: search_path pinned, so the function cannot be
-- hijacked by a caller who creates a shadowing object in a schema it searches.
CREATE FUNCTION public.secure_definer_fn() RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path = pg_catalog, public
    AS $$ SELECT 1 $$;

-- ===========================================================================
-- VULNERABLE OBJECTS — one defect each, named by the check that must catch it.
-- ===========================================================================

-- rls-disabled: no row-level security at all, and anon can read it.
CREATE TABLE public.vuln_rls_disabled (
    id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid,
    secret   text
);
GRANT SELECT ON public.vuln_rls_disabled TO anon, authenticated;

-- policy-always-true: RLS is on and forced, and the policy lets everyone read
-- every row anyway.
CREATE TABLE public.vuln_policy_always_true (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body  text
);
ALTER TABLE public.vuln_policy_always_true ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_policy_always_true FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_policy_always_true_select ON public.vuln_policy_always_true
    FOR SELECT TO anon, authenticated USING (true);
GRANT SELECT ON public.vuln_policy_always_true TO anon, authenticated;

-- policy-anonymous-tautology: "is anyone logged in" is not a row filter. Every
-- authenticated user reads every other user's rows.
CREATE TABLE public.vuln_anon_tautology (
    id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid,
    body     text
);
ALTER TABLE public.vuln_anon_tautology ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_anon_tautology FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_anon_tautology_select ON public.vuln_anon_tautology
    FOR SELECT TO public USING (auth.uid() IS NOT NULL);
GRANT SELECT ON public.vuln_anon_tautology TO anon, authenticated;

-- policy-anonymous-tautology, built on calls that are NOT NULL for a signed-out
-- Supabase request: it carries the anon key's JWT, so `auth.jwt()` is that key's
-- claims and `auth.role()` is 'anon'. Unlike the `auth.uid()` table above, these
-- hand every row to anyone holding the public anon key — critical, not low.
CREATE TABLE public.vuln_jwt_tautology (
    id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid,
    body     text
);
ALTER TABLE public.vuln_jwt_tautology ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_jwt_tautology FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_jwt_tautology_select ON public.vuln_jwt_tautology
    FOR SELECT TO public USING (auth.jwt() IS NOT NULL);
GRANT SELECT ON public.vuln_jwt_tautology TO anon, authenticated;

CREATE TABLE public.vuln_role_tautology (
    id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid,
    body     text
);
ALTER TABLE public.vuln_role_tautology ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_role_tautology FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_role_tautology_select ON public.vuln_role_tautology
    FOR SELECT TO public USING (auth.role() IS NOT NULL);
GRANT SELECT ON public.vuln_role_tautology TO anon, authenticated;

-- One row each, so the suite can ask Postgres what anon actually reads rather
-- than trusting the scanner's reading of the policy text.
INSERT INTO public.vuln_anon_tautology (body) VALUES ('a row');
INSERT INTO public.vuln_jwt_tautology (body) VALUES ('a row');
INSERT INTO public.vuln_role_tautology (body) VALUES ('a row');

-- policy-anonymous-tautology: the guard that names the wrong literal.
--
-- These two were live on the same production database on 2026-09-02 and differ
-- only in which literals they exclude. The first was readable by anyone for
-- three and a half weeks; the second, the same shape spelled completely,
-- returned nothing throughout. `rls-check` was run against that database and
-- reported clean, because the check bailed on the literal string `'anonymous'`
-- and a policy naming `'anon'` fell past the bail into no match at all.
--
-- They are here rather than only in the unit tests because the expression has
-- to survive Postgres's own rewriting — the parens it adds and the `::text`
-- casts it inserts are exactly what the parse has to see through, and a
-- hand-written string cannot prove that.
--
-- `current_setting(...)` rather than `auth.uid()` because this fixture's
-- `auth.uid()` returns uuid, and no sentinel string is a valid uuid.
CREATE TABLE public.vuln_anon_decoy_guard (
    id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid,
    body     text
);
ALTER TABLE public.vuln_anon_decoy_guard ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_anon_decoy_guard FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_anon_decoy_guard_all ON public.vuln_anon_decoy_guard
    FOR ALL TO public USING (
        current_setting('request.jwt.claim.sub', true) IS NOT NULL
        AND current_setting('request.jwt.claim.sub', true) <> 'anon'
    );
GRANT SELECT, INSERT, UPDATE, DELETE ON public.vuln_anon_decoy_guard TO anon, authenticated;

-- The same policy written so that it excludes every id a signed-out caller can
-- arrive with. This one must stay quiet, and it is the whole reason the check
-- cannot simply flag any `<>` against a literal.
CREATE TABLE public.secure_anon_real_guard (
    id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid,
    body     text
);
ALTER TABLE public.secure_anon_real_guard ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secure_anon_real_guard FORCE ROW LEVEL SECURITY;
CREATE POLICY secure_anon_real_guard_all ON public.secure_anon_real_guard
    FOR ALL TO public USING (
        current_setting('request.jwt.claim.sub', true) IS NOT NULL
        AND current_setting('request.jwt.claim.sub', true) <> ALL (ARRAY['anon', 'anonymous'])
    );
GRANT SELECT, INSERT, UPDATE, DELETE ON public.secure_anon_real_guard TO anon, authenticated;

-- Corabase's `policy.registered()`: signed in, not the anonymous sentinel, not a
-- guest — and nothing about which rows. Written as the compiler writes it, so
-- what is scanned is what Postgres stores for it: the guest conjunct comes
-- back as `(NOT ( SELECT rebase.is_anonymous() AS is_anonymous))`, which the
-- parser did not recognise, and the whole clause went unreported. Every
-- account that is not a guest reads every row: `policy-authenticated-tautology`.
CREATE SCHEMA rebase;
GRANT USAGE ON SCHEMA rebase TO anon, authenticated;
CREATE FUNCTION rebase.uid() RETURNS text
    LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.uid', true), '') $$;
CREATE FUNCTION rebase.is_anonymous() RETURNS boolean
    LANGUAGE sql STABLE AS $$ SELECT COALESCE(NULLIF(current_setting('app.is_anonymous', true), ''), 'false')::boolean $$;
CREATE TABLE public.vuln_registered_tautology (
    id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body text
);
ALTER TABLE public.vuln_registered_tautology ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_registered_tautology FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_registered_tautology_read ON public.vuln_registered_tautology
    FOR SELECT TO authenticated USING (
        (SELECT rebase.uid()) IS NOT NULL AND (SELECT rebase.uid()) NOT IN ('anonymous', 'anon')
        AND NOT (SELECT rebase.is_anonymous())
    );
GRANT SELECT ON public.vuln_registered_tautology TO authenticated;

-- `auth.role() = 'authenticated'`: `TO authenticated USING (true)` written as an
-- expression. Every signed-in account reads every row; the scanner used to say
-- nothing here while grading the policy-level spelling critical. Postgres stores
-- it as `(auth.role() = 'authenticated'::text)`, which is what is scanned.
CREATE TABLE public.vuln_role_authenticated (
    id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body text
);
ALTER TABLE public.vuln_role_authenticated ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_role_authenticated FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_role_authenticated_read ON public.vuln_role_authenticated
    FOR SELECT TO public USING (auth.role() = 'authenticated');
GRANT SELECT ON public.vuln_role_authenticated TO anon, authenticated;

-- The base table for the view checks below. Correct in itself.
CREATE TABLE public.protected_ledger (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id  uuid NOT NULL,
    amount    numeric NOT NULL
);
ALTER TABLE public.protected_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.protected_ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY protected_ledger_all ON public.protected_ledger
    FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
GRANT SELECT ON public.protected_ledger TO authenticated;

-- view-bypasses-rls: a plain view runs with its owner's privileges, so it reads
-- straight past the policy on protected_ledger.
CREATE VIEW public.vuln_ledger_view AS SELECT * FROM public.protected_ledger;
GRANT SELECT ON public.vuln_ledger_view TO anon, authenticated;

-- view-bypasses-rls, owner subject to the policies: ledger_reporter is no
-- superuser, holds no BYPASSRLS and does not own protected_ledger, so the view
-- returns what the policies give ledger_reporter — to every caller alike.
-- Reported, but heuristic rather than a certain bypass.
CREATE ROLE ledger_reporter NOLOGIN;
GRANT SELECT ON public.protected_ledger TO ledger_reporter;
CREATE VIEW public.vuln_ledger_view_constrained_owner AS SELECT * FROM public.protected_ledger;
ALTER VIEW public.vuln_ledger_view_constrained_owner OWNER TO ledger_reporter;
GRANT SELECT ON public.vuln_ledger_view_constrained_owner TO anon, authenticated;

-- The same view made safe, spelled every way Postgres accepts a boolean. It
-- stores the option verbatim (`security_invoker=1`), and a scanner that only
-- read `true`/`on` called each of these a critical bypass.
CREATE VIEW public.secure_ledger_view_invoker_1 WITH (security_invoker = 1)
    AS SELECT * FROM public.protected_ledger;
GRANT SELECT ON public.secure_ledger_view_invoker_1 TO anon, authenticated;
CREATE VIEW public.secure_ledger_view_invoker_yes WITH (security_invoker = yes)
    AS SELECT * FROM public.protected_ledger;
GRANT SELECT ON public.secure_ledger_view_invoker_yes TO anon, authenticated;
CREATE VIEW public.secure_ledger_view_invoker_t WITH (security_invoker = 't')
    AS SELECT * FROM public.protected_ledger;
GRANT SELECT ON public.secure_ledger_view_invoker_t TO anon, authenticated;

-- matview-bypasses-rls: a materialized view has no security_invoker option at
-- all — the rows are already copied out from under the policy.
CREATE MATERIALIZED VIEW public.vuln_ledger_matview AS SELECT * FROM public.protected_ledger;
GRANT SELECT ON public.vuln_ledger_matview TO anon, authenticated;

-- matview-bypasses-rls, for the suite that applies the printed fix and scans
-- again. The fix used to revoke from the first exposed role only: the first
-- matview kept `authenticated`'s grant, and on the second `REVOKE … FROM anon`
-- was a no-op, because anon reads it through `app_reader`.
CREATE ROLE app_reader NOLOGIN;
GRANT app_reader TO anon;
CREATE MATERIALIZED VIEW public.vuln_matview_two_grants AS SELECT * FROM public.protected_ledger;
GRANT SELECT ON public.vuln_matview_two_grants TO anon, authenticated;
CREATE MATERIALIZED VIEW public.vuln_matview_via_member AS SELECT * FROM public.protected_ledger;
GRANT SELECT ON public.vuln_matview_via_member TO app_reader;

-- anonymous-write-allowed: an unauthenticated caller can insert.
CREATE TABLE public.vuln_anon_write (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body  text
);
ALTER TABLE public.vuln_anon_write ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_anon_write FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_anon_write_insert ON public.vuln_anon_write
    FOR INSERT TO anon WITH CHECK (true);
GRANT INSERT ON public.vuln_anon_write TO anon;

-- anonymous-write-allowed through membership: the policy names app_writer, and
-- anon is a member of it. A check that compared role names scanned this clean.
CREATE ROLE app_writer NOLOGIN;
GRANT app_writer TO anon;
CREATE TABLE public.vuln_anon_write_member (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body  text
);
ALTER TABLE public.vuln_anon_write_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_anon_write_member FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_anon_write_member_insert ON public.vuln_anon_write_member
    FOR INSERT TO app_writer WITH CHECK (true);
GRANT INSERT ON public.vuln_anon_write_member TO app_writer;

-- A write policy with no clause is not one whose clause is true. Postgres ORs
-- the expressions permissive policies have and denies when there are none, so
-- anon can neither insert here nor delete the row that is there. Both used to
-- be reported as high, certain anonymous-write-allowed.
CREATE TABLE public.secure_anon_insert_nocheck (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body  text
);
ALTER TABLE public.secure_anon_insert_nocheck ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secure_anon_insert_nocheck FORCE ROW LEVEL SECURITY;
CREATE POLICY secure_anon_insert_nocheck_insert ON public.secure_anon_insert_nocheck
    FOR INSERT TO anon;
GRANT INSERT ON public.secure_anon_insert_nocheck TO anon;

CREATE TABLE public.secure_anon_delete_nousing (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body  text
);
ALTER TABLE public.secure_anon_delete_nousing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secure_anon_delete_nousing FORCE ROW LEVEL SECURITY;
CREATE POLICY secure_anon_delete_nousing_delete ON public.secure_anon_delete_nousing
    FOR DELETE TO anon;
GRANT SELECT, DELETE ON public.secure_anon_delete_nousing TO anon;
INSERT INTO public.secure_anon_delete_nousing (body) VALUES ('a row');

-- policy-always-true, with only the check constant. USING still scopes which
-- rows an UPDATE reaches; WITH CHECK (true) lets a reached row become anything
-- (another owner, another tenant). High, not "no scoping whatsoever" critical.
CREATE TABLE public.vuln_update_check_true (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id  uuid NOT NULL,
    body      text
);
ALTER TABLE public.vuln_update_check_true ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_update_check_true FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_update_check_true_update ON public.vuln_update_check_true
    FOR UPDATE TO authenticated USING (owner_id = auth.uid()) WITH CHECK (true);
GRANT SELECT, UPDATE ON public.vuln_update_check_true TO authenticated;

-- The same check with no USING at all: on its own it updates no row, so anon
-- cannot write through it (no anonymous-write-allowed), and what it widens is
-- any other UPDATE policy's check.
CREATE TABLE public.vuln_update_check_only (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body  text
);
ALTER TABLE public.vuln_update_check_only ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_update_check_only FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_update_check_only_update ON public.vuln_update_check_only
    FOR UPDATE TO anon WITH CHECK (true);
GRANT UPDATE ON public.vuln_update_check_only TO anon;

-- Membership table for the subquery check. One FK, so it is not junction-shaped.
CREATE TABLE public.memberships (
    id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id  uuid NOT NULL,
    org_id   uuid NOT NULL
);
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_select ON public.memberships
    FOR SELECT TO authenticated USING (user_id = auth.uid());
GRANT SELECT ON public.memberships TO authenticated;

-- unqualified-column-in-subquery: the second `org_id` binds to memberships, not
-- to the outer table, so the EXISTS is true for anyone who is a member of
-- anything. Postgres accepts it and deparses it as
-- `memberships.org_id = memberships.org_id`.
CREATE TABLE public.vuln_unqualified (
    id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id  uuid NOT NULL,
    body    text
);
ALTER TABLE public.vuln_unqualified ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_unqualified FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_unqualified_select ON public.vuln_unqualified
    FOR SELECT TO authenticated
    USING (EXISTS (
        SELECT 1 FROM public.memberships
        WHERE memberships.user_id = auth.uid() AND org_id = org_id
    ));
GRANT SELECT ON public.vuln_unqualified TO authenticated;

-- junction-table-unprotected: both endpoints are locked down, the join table
-- between them is not — which is the whole edge list, readable by anyone.
CREATE TABLE public.posts (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    author_id uuid NOT NULL,
    title     text
);
ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.posts FORCE ROW LEVEL SECURITY;
CREATE POLICY posts_all ON public.posts
    FOR ALL TO authenticated USING (author_id = auth.uid()) WITH CHECK (author_id = auth.uid());
GRANT SELECT ON public.posts TO authenticated;

CREATE TABLE public.tags (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name  text
);
ALTER TABLE public.tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tags FORCE ROW LEVEL SECURITY;
CREATE POLICY tags_select ON public.tags FOR SELECT TO authenticated USING (true);
GRANT SELECT ON public.tags TO authenticated;

CREATE TABLE public.vuln_post_tags (
    post_id  uuid NOT NULL REFERENCES public.posts (id),
    tag_id   uuid NOT NULL REFERENCES public.tags (id),
    PRIMARY KEY (post_id, tag_id)
);
GRANT SELECT ON public.vuln_post_tags TO anon, authenticated;

-- rls-enabled-not-forced: the policy is right, but the table owner (and
-- anything running as it, including most SECURITY DEFINER functions) skips it.
CREATE TABLE public.vuln_not_forced (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id  uuid NOT NULL,
    body      text
);
ALTER TABLE public.vuln_not_forced ENABLE ROW LEVEL SECURITY;
CREATE POLICY vuln_not_forced_all ON public.vuln_not_forced
    FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
GRANT SELECT ON public.vuln_not_forced TO authenticated;

-- rls-enabled-no-policies: locked, not secured. Every query returns zero rows,
-- which is usually a bug rather than a decision.
CREATE TABLE public.vuln_no_policies (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body  text
);
ALTER TABLE public.vuln_no_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_no_policies FORCE ROW LEVEL SECURITY;
GRANT SELECT ON public.vuln_no_policies TO authenticated;

-- policy-role-unreachable: the only policy is granted to a role no caller can
-- become, so the table behaves as if it had no policy at all.
CREATE TABLE public.vuln_unreachable_policy (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id  uuid NOT NULL,
    body      text
);
ALTER TABLE public.vuln_unreachable_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_unreachable_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_unreachable_policy_select ON public.vuln_unreachable_policy
    FOR SELECT TO reporting_bot USING (owner_id = auth.uid());
GRANT SELECT ON public.vuln_unreachable_policy TO authenticated;

-- grant-to-public: the policy is fine; the grant hands the table to every role
-- in the cluster, present and future.
CREATE TABLE public.vuln_grant_public (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id  uuid NOT NULL,
    body      text
);
ALTER TABLE public.vuln_grant_public ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_grant_public FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_grant_public_all ON public.vuln_grant_public
    FOR ALL TO authenticated USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());
GRANT SELECT ON public.vuln_grant_public TO PUBLIC;

-- security-definer-mutable-search-path: runs as its owner with an unpinned
-- search_path, so a caller who can create objects can decide what `now()` means.
CREATE FUNCTION public.vuln_definer_fn(target uuid) RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    AS $$ SELECT count(*)::int FROM public.protected_ledger WHERE owner_id = target $$;

-- current-setting-throws: no `missing_ok` argument, so the policy raises
-- 42704 instead of returning no rows whenever the GUC is not set.
CREATE TABLE public.vuln_current_setting (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  text NOT NULL,
    body       text
);
ALTER TABLE public.vuln_current_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vuln_current_setting FORCE ROW LEVEL SECURITY;
CREATE POLICY vuln_current_setting_select ON public.vuln_current_setting
    FOR SELECT TO authenticated USING (tenant_id = current_setting('app.tenant_id'));
GRANT SELECT ON public.vuln_current_setting TO authenticated;

-- ---------------------------------------------------------------------------
-- Unreachable, so not exposed. Every check reports a table only when a role an
-- untrusted caller arrives as can reach it; these three are each one step short
-- of that, and each used to be reported anyway.
-- ---------------------------------------------------------------------------

-- `USING (true) TO anon`, and anon holds nothing on the table: anon gets
-- "permission denied" before the policy is ever consulted. It is reported as
-- latent `info` only: one GRANT away from a critical, never an exposure today.
CREATE TABLE public.secure_true_ungranted (
    id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    body  text
);
ALTER TABLE public.secure_true_ungranted ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secure_true_ungranted FORCE ROW LEVEL SECURITY;
CREATE POLICY secure_true_ungranted_select ON public.secure_true_ungranted
    FOR SELECT TO anon USING (true);

-- A join table between two protected tables, granted to nobody untrusted.
CREATE TABLE public.secure_post_tags_ungranted (
    post_id  uuid NOT NULL REFERENCES public.posts (id),
    tag_id   uuid NOT NULL REFERENCES public.tags (id),
    PRIMARY KEY (post_id, tag_id)
);

-- RLS off and granted to anon, in a schema anon has no USAGE on: anon cannot
-- even name the table.
CREATE SCHEMA hidden_ops;
CREATE TABLE hidden_ops.secure_no_schema_usage (
    id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    note  text
);
GRANT SELECT ON hidden_ops.secure_no_schema_usage TO anon;

-- ---------------------------------------------------------------------------
-- A second schema, so `--schema public` has something to exclude.
-- ---------------------------------------------------------------------------

CREATE SCHEMA private_ops;
GRANT USAGE ON SCHEMA private_ops TO anon;

CREATE TABLE private_ops.vuln_audit_log (
    id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    note  text
);
GRANT SELECT ON private_ops.vuln_audit_log TO anon;

-- ---------------------------------------------------------------------------
-- A database served by a role this tool does not recognise by name.
--
-- `custom_role_table` is exactly as open as `vuln_rls_disabled` — RLS off, full
-- DML to a role an untrusted caller arrives as — but the role is called
-- `app_user` rather than `anon`/`authenticated`/`web_anon`/`rebase_user`. Every
-- check gates on a grant to an *exposed* role, so before `--role` existed this
-- table produced nothing and the scan reported a clean database.
--
-- Deliberately named neither `vuln_*` nor `secure_*`: it is not a defect the
-- default scan is expected to find, and it is not an object that must stay
-- silent. It is the one case whose correct behaviour depends on the flag.
-- ---------------------------------------------------------------------------

CREATE ROLE app_user NOLOGIN;
GRANT USAGE ON SCHEMA public TO app_user;

CREATE TABLE public.custom_role_table (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_id  uuid,
    secret    text
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.custom_role_table TO app_user;

-- ---------------------------------------------------------------------------
-- A SELECT-only role, and the scan that arrives as it.
--
-- `readonly_reports` holds nothing but SELECT, which the unrecognised-grantee
-- caveat used to filter out as "a normal, deliberate grant on a reference
-- table". Read the risk the other way round: `select_only_table` has RLS off,
-- so what SELECT hands this role is every row in it — the exact shape of
-- `rls-disabled`, skipped by the one caveat that exists to stop a false
-- negative.
--
-- It also LOGINs, because the second half of the same problem is the scan run
-- as the application's own role. That is how anyone without the superuser
-- password runs this tool, and the connecting role used not to be part of the
-- exposed set: scanning as `readonly_reports` reported nothing about the very
-- table `readonly_reports` can read in full.
-- ---------------------------------------------------------------------------

CREATE ROLE readonly_reports LOGIN PASSWORD 'readonly-reports-e2e';
GRANT USAGE ON SCHEMA public TO readonly_reports;

CREATE TABLE public.select_only_table (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_id  uuid,
    salary    numeric
);
GRANT SELECT ON public.select_only_table TO readonly_reports;
