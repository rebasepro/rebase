-- A Corabase scaffold's database, exactly as the runtime provisions it at boot.
--
-- NOT hand-written. This is `pg_dump -s` of a database that
-- `packages/cli/templates/template/backend/schema/*` was booted against —
-- the four scaffold tables (posts, authors, tags, and the `corabase.users`
-- auth table), the `posts_tags` junction the many-to-many derives, the
-- auth and internal tables boot creates, the `cora.uid()` / `cora.roles()`
-- helpers the policies call, and the request roles (`cora_user`, and the
-- `cora_admin` family admin policies are written to) with their grants. It
-- exists so `scaffold-baseline.e2e.test.ts` can assert what `rls-check` says
-- about a stock Corabase project on day one: the baseline is a product decision
-- (the scaffold's `defaultRls` grants unfiltered reads on purpose;
-- `posts` reads only published rows), and a scanner that quietly starts saying
-- something else about it — in either direction — is a regression in one of
-- the two.
--
-- To re-record after a change to the scaffold's tables or to boot-time
-- provisioning:
--
--   1. start an empty Postgres, as a role not named `rebase`, `cora` or
--      `corabase` (a role named like a schema shadows it on `search_path`);
--   2. import the template's `backend/schema/index.ts` and boot its tables
--      with `initializeCorabaseBackend({ tables: <every exported table>,
--      defaultRls, database: createPostgresAdapter(…), auth: { jwtSecret },
--      provisionSchema: true })` (the auth table is the `defineAuthTable`
--      among them), then shut it down;
--   3. `pg_dump -s`, then drop the pg_dump preamble (comments, `SET`,
--      `set_config`, `\restrict`), the comments and blank lines between
--      statements, the `OWNER TO` lines and the `FOR ROLE <owner>` of the
--      default-privilege grants, so the file applies as whoever runs it;
--   4. write the `cora_*` (and any `rebase_*`) roles and memberships from
--      `pg_dumpall --roles-only` above it, without `GRANTED BY`.
--
-- Recorded 2026-11-12 against feat/postgres-first-baas@b61e063d4d (package version
-- 0.30.1), PostgreSQL 18.6. Against the 2026-11-11 recording the scaffold's
-- own tables, policies, functions and grants are byte-identical; the
-- additions are framework tables boot now provisions (`cora.cron_claims`,
-- `cora.cron_job_state`, `cora.cron_logs`, `cora.ui_preferences`).
-- Re-recorded 2026-11-13 against feat/postgres-first-baas@0812d4735c,
-- PostgreSQL 18.6, after the template's columns were re-spelled the Drizzle
-- way (45323f117c): the dump is byte-identical to the 2026-11-12 recording —
-- the same 20 tables, policies, functions, grants and roles.
-- Re-recorded 2026-11-22 against main@226bd6a14f, PostgreSQL 18.4, after the
-- template's users table was made to match `cora.users` as auth creates it
-- (610bdcfb07): its key is `text`, so the `uid` columns that reference it and
-- `users_default_self_read` follow. Boot also provisions the zero-code catalog
-- now (`cora.cron_jobs`, `roles`, `storage_policies`, `table_meta`,
-- `webhooks`) and, as a role that may, the DDL event trigger that reloads the
-- schema (`rebase_schema_change_ddl`). Roles unchanged.
-- Users policies re-dumped 2026-11-27 against main, PostgreSQL 18, after the
-- auth table's grants stopped being written `TO cora_admin` (auth reads and
-- writes it on the connection's own role): its policies are `TO public` and
-- have no `cora_admin_request` companions. Everything else is unchanged.
-- Re-recorded 2026-12-01 against claude/cora-schema-rename@59741b2f62 (package
-- version 0.39.0, heading for 0.40), PostgreSQL 18-alpine, for the 0.40 cora
-- rename: the schema is `cora` and the roles `cora_*` (a fresh boot creates
-- no `rebase_*` role), and boot now also makes the `rebase` compatibility
-- schema — a wrapper or copy of each `cora` function it has made by the time
-- the security posture is settled, and a `security_invoker` view
-- `rebase.schema_meta` over `cora.schema_meta`, with `cora_user` holding
-- USAGE on it. Against the codemodded file it replaces, every table,
-- function, policy (name and expression) and grant is identical; the policy
-- stamp comments (`rebase:<sha256>`) changed, because they hash the compiled
-- SQL, which now says `cora.uid()` and `TO cora_admin`.
-- Re-recorded 2026-12-02 against 373ca049d4 (package version 0.41.0, the
-- corabase table schema), PostgreSQL 18.7 (postgres:18-alpine), after users.ts
-- came to declare `schema: "corabase"`: the framework's tables are in
-- `corabase` (`corabase.users` among them, and the grants and default
-- privileges follow), the SQL helpers stay in `cora`, and `cora.schema_meta`
-- is a `security_invoker` view over `corabase.schema_meta`, as on every
-- database. Boot's own drift since 2026-12-01 is in too: the change-capture
-- functions and triggers are `cora_cdc_*` and notify on `cora_cdc` beside
-- `rebase_cdc`, and the DDL event trigger is `cora_schema_change_ddl`. The
-- scaffold's own tables, policies (names and expressions) and roles are
-- unchanged.

-- Boot creates these; they are cluster objects, so `pg_dump` of one database
-- does not carry them.
CREATE ROLE cora_user NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
CREATE ROLE cora_admin NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
CREATE ROLE cora_admin_request NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
CREATE ROLE cora_user_admin NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
GRANT cora_admin TO cora_user_admin WITH INHERIT TRUE, SET FALSE;
GRANT cora_admin_request TO cora_user_admin WITH INHERIT TRUE, SET FALSE;
GRANT cora_user TO cora_user_admin WITH INHERIT TRUE, SET FALSE;

CREATE SCHEMA cora;
CREATE SCHEMA corabase;
CREATE SCHEMA rebase;
COMMENT ON SCHEMA rebase IS 'corabase:compat — the names Corabase used before 0.40, kept working: wrappers over the cora schema''s functions and views over the corabase schema''s tables. Safe to drop once nothing calls them. See https://corabase.dev/docs/upgrading/0-40/';
CREATE TYPE public.posts_status AS ENUM (
    'draft',
    'review',
    'published'
);
CREATE FUNCTION cora.cora_cdc_notify() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    rec     jsonb;
    ident   jsonb := '{}'::jsonb;
    col     text;
    payload text;
BEGIN
    -- The common key, read on its own: no other column is fetched.
    IF TG_NARGS = 1 AND TG_ARGV[0] = 'id' THEN
        BEGIN
            IF (TG_OP = 'DELETE') THEN
                ident := jsonb_build_object('id', OLD.id);
            ELSE
                ident := jsonb_build_object('id', NEW.id);
            END IF;
        EXCEPTION WHEN undefined_column THEN
            ident := '{}'::jsonb;
        END;
    END IF;

    IF ident = '{}'::jsonb THEN
        -- The tuple is read here and never leaves this function: only the
        -- identity below is put on the channel.
        IF (TG_OP = 'DELETE') THEN
            rec := to_jsonb(OLD);
        ELSE
            rec := to_jsonb(NEW);
        END IF;

        FOR n IN 0 .. TG_NARGS - 1 LOOP
            col := TG_ARGV[n];
            IF rec ? col THEN
                ident := ident || jsonb_build_object(col, rec -> col);
            END IF;
        END LOOP;

        IF ident = '{}'::jsonb THEN
            SELECT coalesce(jsonb_object_agg(a.attname, rec -> a.attname), '{}'::jsonb) INTO ident
            FROM pg_index i
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
            WHERE i.indrelid = TG_RELID AND i.indisprimary;
        END IF;

        IF ident = '{}'::jsonb AND rec ? 'id' THEN
            ident := jsonb_build_object('id', rec -> 'id');
        END IF;
    END IF;

    payload := json_build_object(
        'schema', TG_TABLE_SCHEMA,
        'table',  TG_TABLE_NAME,
        'op',     TG_OP,
        'row',    ident
    )::text;

    -- Never let CDC abort the write: a key too large to notify is sent as no
    -- key, which the consumer treats as a change to the whole collection.
    IF (octet_length(payload) > 7900) THEN
        payload := json_build_object(
            'schema',    TG_TABLE_SCHEMA,
            'table',     TG_TABLE_NAME,
            'op',        TG_OP,
            'row',       '{}'::jsonb,
            'truncated', true
        )::text;
    END IF;

    PERFORM pg_notify(notify_to, payload) FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
    RETURN NULL;
END;
$$;
CREATE FUNCTION cora.cora_cdc_notify_statement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    -- One row per notification until then: see CDC_ROW_COMPAT_MS in trigger-cdc.ts.
    compat_until CONSTANT timestamptz := '-infinity';
    head    text;
    cols    text[];
    collist text;
    n       bigint;
    one     text;
    budget  bigint;
    chunks  text[];
    chunk   text;
    payload text;
BEGIN
    head := format('{"schema":%s,"table":%s,"op":%s', to_json(TG_TABLE_SCHEMA::text), to_json(TG_TABLE_NAME::text), to_json(TG_OP::text));
    IF TG_OP = 'TRUNCATE' THEN
        PERFORM pg_notify(notify_to, head || '}') FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
        RETURN NULL;
    END IF;

    IF TG_NARGS = 1 AND TG_ARGV[0] = 'id' THEN
        BEGIN
            -- None, one, or more (no further), and the one named as the row trigger names it.
            IF TG_OP = 'DELETE' THEN
                SELECT count(*), max(json_build_object('id', t.id)::text) INTO n, one FROM (SELECT id FROM cora_cdc_old LIMIT 2) t;
            ELSE
                SELECT count(*), max(json_build_object('id', t.id)::text) INTO n, one FROM (SELECT id FROM cora_cdc_new LIMIT 2) t;
            END IF;
            IF n = 0 THEN
                RETURN NULL;
            END IF;
            IF n = 1 THEN
                payload := head || ',"row":' || one || '}';
                -- A key too large to notify is sent as no key: never let CDC abort the write.
                PERFORM pg_notify(notify_to, CASE WHEN octet_length(payload) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE payload END) FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
                RETURN NULL;
            END IF;
            IF now() < compat_until THEN
                IF TG_OP = 'DELETE' THEN
                    PERFORM pg_notify(notify_to, CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
                       FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to, (SELECT head || ',"row":' || json_build_object('id', t.id)::text || '}' AS p FROM cora_cdc_old t) s;
                ELSE
                    PERFORM pg_notify(notify_to, CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
                       FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to, (SELECT head || ',"row":' || json_build_object('id', t.id)::text || '}' AS p FROM cora_cdc_new t) s;
                END IF;
                RETURN NULL;
            END IF;
            budget := greatest(7900 - octet_length(head) - 25 - 64, 64);
            IF TG_OP = 'DELETE' THEN
                chunks := ARRAY(SELECT string_agg(k, ',') AS keys
                   FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / budget AS c
                           FROM (SELECT to_json(t.id)::text AS k FROM cora_cdc_old t) s) s
                  GROUP BY c);
            ELSE
                chunks := ARRAY(SELECT string_agg(k, ',') AS keys
                   FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / budget AS c
                           FROM (SELECT to_json(t.id)::text AS k FROM cora_cdc_new t) s) s
                  GROUP BY c);
            END IF;
            cols := ARRAY['id'];
        EXCEPTION WHEN undefined_column THEN
            -- `id` is gone since the trigger was attached: named below like any other key.
            cols := NULL;
        END;
    END IF;

    IF cols IS NULL THEN
        IF TG_OP = 'DELETE' THEN
            SELECT count(*) INTO n FROM (SELECT FROM cora_cdc_old LIMIT 2) s;
        ELSE
            SELECT count(*) INTO n FROM (SELECT FROM cora_cdc_new LIMIT 2) s;
        END IF;
        IF n = 0 THEN
            RETURN NULL;
        END IF;
        cols := ARRAY(SELECT x.col FROM unnest(TG_ARGV) WITH ORDINALITY AS x(col, i)
                       WHERE EXISTS (SELECT FROM pg_attribute a
                                      WHERE a.attrelid = TG_RELID AND a.attname = x.col AND a.attnum > 0 AND NOT a.attisdropped)
                       ORDER BY x.i);
        IF cardinality(cols) = 0 THEN
            cols := ARRAY(SELECT a.attname::text FROM pg_index i
                            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
                           WHERE i.indrelid = TG_RELID AND i.indisprimary
                           ORDER BY a.attnum);
        END IF;
        IF cardinality(cols) = 0 AND EXISTS (SELECT FROM pg_attribute a
                                              WHERE a.attrelid = TG_RELID AND a.attname = 'id' AND a.attnum > 0 AND NOT a.attisdropped) THEN
            cols := ARRAY['id'];
        END IF;
        IF cardinality(cols) = 0 THEN
            -- Nothing names a row of this table: a change to all of it.
            PERFORM pg_notify(notify_to, head || ',"row":{}}') FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
            RETURN NULL;
        END IF;

        IF n = 1 OR now() < compat_until THEN
            EXECUTE format(
                'SELECT pg_notify(notify_to, CASE WHEN octet_length(p) > 7900 THEN %L ELSE p END)
                   FROM unnest(%L::text[]) AS notify_to, (SELECT %L || json_build_object(%s)::text || ''}'' AS p FROM %I t) s',
                head || ',"row":{},"truncated":true}', ARRAY['cora_cdc', 'rebase_cdc'], head || ',"row":',
                (SELECT string_agg(format('%L, t.%I', c, c), ', ') FROM unnest(cols) AS c),
                CASE TG_OP WHEN 'DELETE' THEN 'cora_cdc_old' ELSE 'cora_cdc_new' END);
            RETURN NULL;
        END IF;

        collist := (SELECT string_agg(format('t.%I', c), ', ') FROM unnest(cols) AS c);
        budget := greatest(7900 - octet_length(head) - octet_length(to_json(cols)::text) - 20 - 64, 64);
        EXECUTE format(
            'SELECT ARRAY(SELECT string_agg(k, '','')
                            FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / %s AS c
                                    FROM (SELECT %s AS k FROM %I t) s) s
                           GROUP BY c)',
            budget,
            CASE WHEN cardinality(cols) = 1 THEN format('to_json(%s)::text', collist)
                 ELSE format('json_build_array(%s)::text', collist) END,
            CASE TG_OP WHEN 'DELETE' THEN 'cora_cdc_old' ELSE 'cora_cdc_new' END) INTO chunks;
    END IF;

    head := head || ',"cols":' || to_json(cols)::text || ',"keys":[';
    FOREACH chunk IN ARRAY chunks LOOP
        payload := head || chunk || ']}';
        IF octet_length(payload) <= 7900 THEN
            PERFORM pg_notify(notify_to, payload) FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
        ELSE
            -- A key long enough to overflow its batch: each of the batch's keys on its own.
            PERFORM pg_notify(notify_to, CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
               FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to, (SELECT head || k.value::text || ']}' AS p FROM json_array_elements(('[' || chunk || ']')::json) AS k) s;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;
CREATE FUNCTION cora.is_anonymous() RETURNS boolean
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(NULLIF(current_setting('app.is_anonymous', true), ''), 'false')::boolean;
$$;
CREATE FUNCTION cora.jwt() RETURNS jsonb
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(
        NULLIF(current_setting('app.jwt', true), ''),
        '{}'
    )::jsonb;
$$;
CREATE FUNCTION cora.notify_schema_change() RETURNS event_trigger
    LANGUAGE plpgsql
    AS $$
            BEGIN
                PERFORM pg_notify(channel, json_build_object('tag', tg_tag, 'ts', extract(epoch from now()))::text)
                FROM unnest(ARRAY['cora_schema_changed', 'rebase_schema_changed']) AS channel;
            END;
            $$;
CREATE FUNCTION cora.roles() RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(NULLIF(current_setting('app.user_roles', true), ''), '');
$$;
CREATE FUNCTION cora.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[0], now()));
    RETURN NEW;
END;
$$;
CREATE FUNCTION cora.uid() RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(
        NULLIF(current_setting('app.uid', true), ''),
        NULLIF(current_setting('app.user_id', true), '')
    );
$$;
CREATE FUNCTION rebase.cora_cdc_notify() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    rec     jsonb;
    ident   jsonb := '{}'::jsonb;
    col     text;
    payload text;
BEGIN
    -- The common key, read on its own: no other column is fetched.
    IF TG_NARGS = 1 AND TG_ARGV[0] = 'id' THEN
        BEGIN
            IF (TG_OP = 'DELETE') THEN
                ident := jsonb_build_object('id', OLD.id);
            ELSE
                ident := jsonb_build_object('id', NEW.id);
            END IF;
        EXCEPTION WHEN undefined_column THEN
            ident := '{}'::jsonb;
        END;
    END IF;

    IF ident = '{}'::jsonb THEN
        -- The tuple is read here and never leaves this function: only the
        -- identity below is put on the channel.
        IF (TG_OP = 'DELETE') THEN
            rec := to_jsonb(OLD);
        ELSE
            rec := to_jsonb(NEW);
        END IF;

        FOR n IN 0 .. TG_NARGS - 1 LOOP
            col := TG_ARGV[n];
            IF rec ? col THEN
                ident := ident || jsonb_build_object(col, rec -> col);
            END IF;
        END LOOP;

        IF ident = '{}'::jsonb THEN
            SELECT coalesce(jsonb_object_agg(a.attname, rec -> a.attname), '{}'::jsonb) INTO ident
            FROM pg_index i
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
            WHERE i.indrelid = TG_RELID AND i.indisprimary;
        END IF;

        IF ident = '{}'::jsonb AND rec ? 'id' THEN
            ident := jsonb_build_object('id', rec -> 'id');
        END IF;
    END IF;

    payload := json_build_object(
        'schema', TG_TABLE_SCHEMA,
        'table',  TG_TABLE_NAME,
        'op',     TG_OP,
        'row',    ident
    )::text;

    -- Never let CDC abort the write: a key too large to notify is sent as no
    -- key, which the consumer treats as a change to the whole collection.
    IF (octet_length(payload) > 7900) THEN
        payload := json_build_object(
            'schema',    TG_TABLE_SCHEMA,
            'table',     TG_TABLE_NAME,
            'op',        TG_OP,
            'row',       '{}'::jsonb,
            'truncated', true
        )::text;
    END IF;

    PERFORM pg_notify(notify_to, payload) FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
    RETURN NULL;
END;
$$;
COMMENT ON FUNCTION rebase.cora_cdc_notify() IS 'corabase:compat fc67c8d4938dd8f1449cc0222794c647';
CREATE FUNCTION rebase.cora_cdc_notify_statement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    -- One row per notification until then: see CDC_ROW_COMPAT_MS in trigger-cdc.ts.
    compat_until CONSTANT timestamptz := '-infinity';
    head    text;
    cols    text[];
    collist text;
    n       bigint;
    one     text;
    budget  bigint;
    chunks  text[];
    chunk   text;
    payload text;
BEGIN
    head := format('{"schema":%s,"table":%s,"op":%s', to_json(TG_TABLE_SCHEMA::text), to_json(TG_TABLE_NAME::text), to_json(TG_OP::text));
    IF TG_OP = 'TRUNCATE' THEN
        PERFORM pg_notify(notify_to, head || '}') FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
        RETURN NULL;
    END IF;

    IF TG_NARGS = 1 AND TG_ARGV[0] = 'id' THEN
        BEGIN
            -- None, one, or more (no further), and the one named as the row trigger names it.
            IF TG_OP = 'DELETE' THEN
                SELECT count(*), max(json_build_object('id', t.id)::text) INTO n, one FROM (SELECT id FROM cora_cdc_old LIMIT 2) t;
            ELSE
                SELECT count(*), max(json_build_object('id', t.id)::text) INTO n, one FROM (SELECT id FROM cora_cdc_new LIMIT 2) t;
            END IF;
            IF n = 0 THEN
                RETURN NULL;
            END IF;
            IF n = 1 THEN
                payload := head || ',"row":' || one || '}';
                -- A key too large to notify is sent as no key: never let CDC abort the write.
                PERFORM pg_notify(notify_to, CASE WHEN octet_length(payload) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE payload END) FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
                RETURN NULL;
            END IF;
            IF now() < compat_until THEN
                IF TG_OP = 'DELETE' THEN
                    PERFORM pg_notify(notify_to, CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
                       FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to, (SELECT head || ',"row":' || json_build_object('id', t.id)::text || '}' AS p FROM cora_cdc_old t) s;
                ELSE
                    PERFORM pg_notify(notify_to, CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
                       FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to, (SELECT head || ',"row":' || json_build_object('id', t.id)::text || '}' AS p FROM cora_cdc_new t) s;
                END IF;
                RETURN NULL;
            END IF;
            budget := greatest(7900 - octet_length(head) - 25 - 64, 64);
            IF TG_OP = 'DELETE' THEN
                chunks := ARRAY(SELECT string_agg(k, ',') AS keys
                   FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / budget AS c
                           FROM (SELECT to_json(t.id)::text AS k FROM cora_cdc_old t) s) s
                  GROUP BY c);
            ELSE
                chunks := ARRAY(SELECT string_agg(k, ',') AS keys
                   FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / budget AS c
                           FROM (SELECT to_json(t.id)::text AS k FROM cora_cdc_new t) s) s
                  GROUP BY c);
            END IF;
            cols := ARRAY['id'];
        EXCEPTION WHEN undefined_column THEN
            -- `id` is gone since the trigger was attached: named below like any other key.
            cols := NULL;
        END;
    END IF;

    IF cols IS NULL THEN
        IF TG_OP = 'DELETE' THEN
            SELECT count(*) INTO n FROM (SELECT FROM cora_cdc_old LIMIT 2) s;
        ELSE
            SELECT count(*) INTO n FROM (SELECT FROM cora_cdc_new LIMIT 2) s;
        END IF;
        IF n = 0 THEN
            RETURN NULL;
        END IF;
        cols := ARRAY(SELECT x.col FROM unnest(TG_ARGV) WITH ORDINALITY AS x(col, i)
                       WHERE EXISTS (SELECT FROM pg_attribute a
                                      WHERE a.attrelid = TG_RELID AND a.attname = x.col AND a.attnum > 0 AND NOT a.attisdropped)
                       ORDER BY x.i);
        IF cardinality(cols) = 0 THEN
            cols := ARRAY(SELECT a.attname::text FROM pg_index i
                            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
                           WHERE i.indrelid = TG_RELID AND i.indisprimary
                           ORDER BY a.attnum);
        END IF;
        IF cardinality(cols) = 0 AND EXISTS (SELECT FROM pg_attribute a
                                              WHERE a.attrelid = TG_RELID AND a.attname = 'id' AND a.attnum > 0 AND NOT a.attisdropped) THEN
            cols := ARRAY['id'];
        END IF;
        IF cardinality(cols) = 0 THEN
            -- Nothing names a row of this table: a change to all of it.
            PERFORM pg_notify(notify_to, head || ',"row":{}}') FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
            RETURN NULL;
        END IF;

        IF n = 1 OR now() < compat_until THEN
            EXECUTE format(
                'SELECT pg_notify(notify_to, CASE WHEN octet_length(p) > 7900 THEN %L ELSE p END)
                   FROM unnest(%L::text[]) AS notify_to, (SELECT %L || json_build_object(%s)::text || ''}'' AS p FROM %I t) s',
                head || ',"row":{},"truncated":true}', ARRAY['cora_cdc', 'rebase_cdc'], head || ',"row":',
                (SELECT string_agg(format('%L, t.%I', c, c), ', ') FROM unnest(cols) AS c),
                CASE TG_OP WHEN 'DELETE' THEN 'cora_cdc_old' ELSE 'cora_cdc_new' END);
            RETURN NULL;
        END IF;

        collist := (SELECT string_agg(format('t.%I', c), ', ') FROM unnest(cols) AS c);
        budget := greatest(7900 - octet_length(head) - octet_length(to_json(cols)::text) - 20 - 64, 64);
        EXECUTE format(
            'SELECT ARRAY(SELECT string_agg(k, '','')
                            FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / %s AS c
                                    FROM (SELECT %s AS k FROM %I t) s) s
                           GROUP BY c)',
            budget,
            CASE WHEN cardinality(cols) = 1 THEN format('to_json(%s)::text', collist)
                 ELSE format('json_build_array(%s)::text', collist) END,
            CASE TG_OP WHEN 'DELETE' THEN 'cora_cdc_old' ELSE 'cora_cdc_new' END) INTO chunks;
    END IF;

    head := head || ',"cols":' || to_json(cols)::text || ',"keys":[';
    FOREACH chunk IN ARRAY chunks LOOP
        payload := head || chunk || ']}';
        IF octet_length(payload) <= 7900 THEN
            PERFORM pg_notify(notify_to, payload) FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to;
        ELSE
            -- A key long enough to overflow its batch: each of the batch's keys on its own.
            PERFORM pg_notify(notify_to, CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
               FROM unnest(ARRAY['cora_cdc', 'rebase_cdc']) AS notify_to, (SELECT head || k.value::text || ']}' AS p FROM json_array_elements(('[' || chunk || ']')::json) AS k) s;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;
COMMENT ON FUNCTION rebase.cora_cdc_notify_statement() IS 'corabase:compat 059457062e705e9accc92a430c707428';
CREATE FUNCTION rebase.is_anonymous() RETURNS boolean
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT cora.is_anonymous() $$;
COMMENT ON FUNCTION rebase.is_anonymous() IS 'corabase:compat 5d4bf207eac01f2b289e436af00440bd';
CREATE FUNCTION rebase.jwt() RETURNS jsonb
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT cora.jwt() $$;
COMMENT ON FUNCTION rebase.jwt() IS 'corabase:compat 43f0386d49214ea507d07e48a74650a0';
CREATE FUNCTION rebase.notify_schema_change() RETURNS event_trigger
    LANGUAGE plpgsql
    AS $$
            BEGIN
                PERFORM pg_notify(channel, json_build_object('tag', tg_tag, 'ts', extract(epoch from now()))::text)
                FROM unnest(ARRAY['cora_schema_changed', 'rebase_schema_changed']) AS channel;
            END;
            $$;
COMMENT ON FUNCTION rebase.notify_schema_change() IS 'corabase:compat 976ac0624376336bf3915b874076f909';
CREATE FUNCTION rebase.roles() RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT cora.roles() $$;
COMMENT ON FUNCTION rebase.roles() IS 'corabase:compat e9aa1a0a74a19aecd52bdfa7fa55f102';
CREATE FUNCTION rebase.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[0], now()));
    RETURN NEW;
END;
$$;
COMMENT ON FUNCTION rebase.set_updated_at() IS 'corabase:compat 16653112d2f772cc3d37af7c16641960';
CREATE FUNCTION rebase.uid() RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT cora.uid() $$;
COMMENT ON FUNCTION rebase.uid() IS 'corabase:compat 2e1f444e4d7ac0f3c7841f51a5bd767b';


SET default_tablespace = '';

SET default_table_access_method = heap;
CREATE TABLE corabase.schema_meta (
    key text NOT NULL,
    value text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE VIEW cora.schema_meta WITH (security_invoker='true') AS
 SELECT key,
    value,
    updated_at
   FROM corabase.schema_meta;
COMMENT ON VIEW cora.schema_meta IS 'corabase:compat-table — the table is corabase.<name>; this view keeps cora.<name> reading and writing for SQL that still names it, and goes in a later release. See https://corabase.dev/docs/upgrading/0-41-to-next/';
CREATE TABLE corabase.api_keys (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    name text NOT NULL,
    kind text DEFAULT 'service'::text NOT NULL,
    key_prefix text NOT NULL,
    key_hash text NOT NULL,
    scopes jsonb,
    roles jsonb DEFAULT '[]'::jsonb NOT NULL,
    owner_uid text,
    rate_limit integer,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone
);
CREATE TABLE corabase.app_config (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now()
);
CREATE TABLE corabase.cron_claims (
    job_id text NOT NULL,
    slot timestamp with time zone NOT NULL,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE corabase.cron_job_state (
    job_id text NOT NULL,
    enabled boolean,
    updated_at timestamp with time zone,
    updated_by text,
    running_until timestamp with time zone,
    running_by text,
    total_runs bigint DEFAULT 0 NOT NULL,
    total_failures bigint DEFAULT 0 NOT NULL,
    last_run_at timestamp with time zone,
    last_duration_ms integer,
    last_success boolean,
    last_error text
);
CREATE TABLE corabase.cron_jobs (
    id text NOT NULL,
    name text NOT NULL,
    schedule text NOT NULL,
    timezone text DEFAULT 'UTC'::text NOT NULL,
    kind text NOT NULL,
    config jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cron_jobs_kind_check CHECK ((kind = ANY (ARRAY['http'::text, 'sql'::text])))
);
CREATE TABLE corabase.cron_logs (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    job_id text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone NOT NULL,
    duration_ms integer NOT NULL,
    success boolean DEFAULT true NOT NULL,
    error text,
    result jsonb,
    logs jsonb,
    manual boolean DEFAULT false NOT NULL,
    counted boolean
);
CREATE TABLE corabase.magic_link_tokens (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE corabase.metric_samples (
    at timestamp with time zone NOT NULL,
    series text NOT NULL,
    instance text NOT NULL,
    value double precision NOT NULL
);
CREATE TABLE corabase.mfa_challenges (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    factor_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    verified_at timestamp with time zone,
    ip_address text,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL
);
CREATE TABLE corabase.mfa_factors (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    factor_type text DEFAULT 'totp'::text NOT NULL,
    secret_encrypted text NOT NULL,
    friendly_name text,
    verified boolean DEFAULT false,
    last_used_counter bigint,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);
CREATE TABLE corabase.password_reset_tokens (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE corabase.recovery_codes (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    code_hash text NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE corabase.refresh_tokens (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    session_id text DEFAULT (gen_random_uuid())::text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked boolean DEFAULT false NOT NULL,
    rotated_at timestamp with time zone,
    session_started_at timestamp with time zone DEFAULT now() NOT NULL,
    user_agent text,
    ip_address text,
    created_at timestamp with time zone DEFAULT now(),
    aal text,
    method text
);
CREATE TABLE corabase.roles (
    name text NOT NULL,
    description text,
    scopes text[] DEFAULT ARRAY[]::text[] NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    assignable boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE corabase.storage_policies (
    id text NOT NULL,
    bucket text DEFAULT 'default'::text NOT NULL,
    name text NOT NULL,
    path_pattern text NOT NULL,
    operations text[] DEFAULT ARRAY['read'::text, 'write'::text, 'delete'::text, 'list'::text] NOT NULL,
    rule jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    priority integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE corabase.table_meta (
    schema_name text DEFAULT 'public'::text NOT NULL,
    table_name text NOT NULL,
    slug text,
    exposed boolean DEFAULT true NOT NULL,
    description text,
    soft_delete_column text,
    history_enabled boolean DEFAULT false NOT NULL,
    tenant_column text,
    tenant_source jsonb,
    tenant_bypass_roles text[] DEFAULT ARRAY['admin'::text] NOT NULL,
    search_config jsonb,
    column_access jsonb DEFAULT '{}'::jsonb NOT NULL,
    column_storage jsonb DEFAULT '{}'::jsonb NOT NULL,
    private_columns text[] DEFAULT ARRAY[]::text[] NOT NULL,
    readonly_columns text[] DEFAULT ARRAY[]::text[] NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE corabase.ui_preferences (
    scope text NOT NULL,
    owner text DEFAULT ''::text NOT NULL,
    table_slug text NOT NULL,
    preferences jsonb NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ui_preferences_scope_check CHECK ((scope = ANY (ARRAY['workspace'::text, 'user'::text])))
);
CREATE TABLE corabase.user_identities (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    provider text NOT NULL,
    provider_id text NOT NULL,
    profile_data jsonb,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);
CREATE TABLE corabase.users (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    email text NOT NULL,
    display_name text,
    photo_url text,
    roles text[] DEFAULT '{}'::text[] NOT NULL,
    password_hash text,
    email_verified boolean DEFAULT false NOT NULL,
    email_verification_token text,
    email_verification_sent_at timestamp with time zone,
    is_anonymous boolean DEFAULT false NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    tokens_valid_after timestamp with time zone,
    disabled_at timestamp with time zone,
    pending_email text,
    email_change_token text,
    email_change_sent_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE corabase.webhooks (
    id text NOT NULL,
    name text NOT NULL,
    table_slug text NOT NULL,
    events text[] NOT NULL,
    url text NOT NULL,
    secret text,
    headers jsonb DEFAULT '{}'::jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public.authors (
    id integer NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    picture text
);
ALTER TABLE public.authors ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.authors_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.posts (
    id integer NOT NULL,
    title text NOT NULL,
    content text,
    status public.posts_status,
    author_id integer
);
ALTER TABLE public.posts ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.posts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.posts_tags (
    post_id integer NOT NULL,
    tag_id integer NOT NULL
);
CREATE TABLE public.tags (
    id integer NOT NULL,
    name text NOT NULL
);
ALTER TABLE public.tags ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tags_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE VIEW rebase.schema_meta WITH (security_invoker='true') AS
 SELECT key,
    value,
    updated_at
   FROM corabase.schema_meta;
ALTER TABLE ONLY corabase.api_keys
    ADD CONSTRAINT api_keys_key_hash_key UNIQUE (key_hash);
ALTER TABLE ONLY corabase.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.app_config
    ADD CONSTRAINT app_config_pkey PRIMARY KEY (key);
ALTER TABLE ONLY corabase.cron_claims
    ADD CONSTRAINT cron_claims_pkey PRIMARY KEY (job_id, slot);
ALTER TABLE ONLY corabase.cron_job_state
    ADD CONSTRAINT cron_job_state_pkey PRIMARY KEY (job_id);
ALTER TABLE ONLY corabase.cron_jobs
    ADD CONSTRAINT cron_jobs_name_key UNIQUE (name);
ALTER TABLE ONLY corabase.cron_jobs
    ADD CONSTRAINT cron_jobs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.cron_logs
    ADD CONSTRAINT cron_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.magic_link_tokens
    ADD CONSTRAINT magic_link_tokens_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.magic_link_tokens
    ADD CONSTRAINT magic_link_tokens_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY corabase.metric_samples
    ADD CONSTRAINT metric_samples_pkey PRIMARY KEY (series, instance, at);
ALTER TABLE ONLY corabase.mfa_challenges
    ADD CONSTRAINT mfa_challenges_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.mfa_factors
    ADD CONSTRAINT mfa_factors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY corabase.recovery_codes
    ADD CONSTRAINT recovery_codes_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.refresh_tokens
    ADD CONSTRAINT refresh_tokens_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.refresh_tokens
    ADD CONSTRAINT refresh_tokens_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY corabase.roles
    ADD CONSTRAINT roles_pkey PRIMARY KEY (name);
ALTER TABLE ONLY corabase.schema_meta
    ADD CONSTRAINT schema_meta_pkey PRIMARY KEY (key);
ALTER TABLE ONLY corabase.storage_policies
    ADD CONSTRAINT storage_policies_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.table_meta
    ADD CONSTRAINT table_meta_pkey PRIMARY KEY (schema_name, table_name);
ALTER TABLE ONLY corabase.ui_preferences
    ADD CONSTRAINT ui_preferences_pkey PRIMARY KEY (scope, owner, table_slug);
ALTER TABLE ONLY corabase.user_identities
    ADD CONSTRAINT user_identities_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.user_identities
    ADD CONSTRAINT user_identities_provider_provider_id_key UNIQUE (provider, provider_id);
ALTER TABLE corabase.users
    ADD CONSTRAINT users_email_length_check CHECK ((length(email) <= 320)) NOT VALID;
ALTER TABLE ONLY corabase.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);
ALTER TABLE ONLY corabase.webhooks
    ADD CONSTRAINT webhooks_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.authors
    ADD CONSTRAINT authors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.posts
    ADD CONSTRAINT posts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.posts_tags
    ADD CONSTRAINT posts_tags_pkey PRIMARY KEY (post_id, tag_id);
ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_pkey PRIMARY KEY (id);
CREATE INDEX idx_api_keys_owner ON corabase.api_keys USING btree (owner_uid) WHERE (owner_uid IS NOT NULL);
CREATE INDEX idx_api_keys_prefix ON corabase.api_keys USING btree (key_prefix);
CREATE INDEX idx_cron_logs_job ON corabase.cron_logs USING btree (job_id, started_at DESC);
CREATE INDEX idx_cron_logs_started ON corabase.cron_logs USING btree (started_at);
CREATE INDEX idx_cron_logs_uncounted ON corabase.cron_logs USING btree (job_id, started_at DESC) WHERE (counted IS NULL);
CREATE INDEX idx_magic_link_tokens_user ON corabase.magic_link_tokens USING btree (uid);
CREATE INDEX idx_mfa_challenges_factor ON corabase.mfa_challenges USING btree (factor_id);
CREATE INDEX idx_mfa_factors_user ON corabase.mfa_factors USING btree (uid);
CREATE INDEX idx_password_reset_tokens_user ON corabase.password_reset_tokens USING btree (uid);
CREATE INDEX idx_recovery_codes_user ON corabase.recovery_codes USING btree (uid);
CREATE INDEX idx_refresh_tokens_session ON corabase.refresh_tokens USING btree (session_id);
CREATE INDEX idx_refresh_tokens_user ON corabase.refresh_tokens USING btree (uid);
CREATE INDEX idx_user_identities_user ON corabase.user_identities USING btree (uid);
CREATE INDEX metric_samples_series_recent ON corabase.metric_samples USING btree (series, at DESC);
CREATE INDEX users_email_change_token_idx ON corabase.users USING btree (email_change_token) WHERE (email_change_token IS NOT NULL);
CREATE UNIQUE INDEX users_email_lower_key ON corabase.users USING btree (lower(email));
CREATE INDEX users_email_verification_token_idx ON corabase.users USING btree (email_verification_token) WHERE (email_verification_token IS NOT NULL);
CREATE INDEX posts_author_id_ix_00ad191 ON public.posts USING btree (author_id);
CREATE INDEX posts_tags_tag_id_ix_d4456f1 ON public.posts_tags USING btree (tag_id);
CREATE TRIGGER cora_cdc_delete AFTER DELETE ON corabase.users REFERENCING OLD TABLE AS cora_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_insert AFTER INSERT ON corabase.users REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_truncate AFTER TRUNCATE ON corabase.users FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_update AFTER UPDATE ON corabase.users REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER users_updated_at_touch BEFORE UPDATE ON corabase.users FOR EACH ROW EXECUTE FUNCTION cora.set_updated_at('updated_at');
CREATE TRIGGER cora_cdc_delete AFTER DELETE ON public.authors REFERENCING OLD TABLE AS cora_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_delete AFTER DELETE ON public.posts REFERENCING OLD TABLE AS cora_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_delete AFTER DELETE ON public.posts_tags REFERENCING OLD TABLE AS cora_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('post_id', 'tag_id');
CREATE TRIGGER cora_cdc_delete AFTER DELETE ON public.tags REFERENCING OLD TABLE AS cora_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_insert AFTER INSERT ON public.authors REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_insert AFTER INSERT ON public.posts REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_insert AFTER INSERT ON public.posts_tags REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('post_id', 'tag_id');
CREATE TRIGGER cora_cdc_insert AFTER INSERT ON public.tags REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_truncate AFTER TRUNCATE ON public.authors FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_truncate AFTER TRUNCATE ON public.posts FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_truncate AFTER TRUNCATE ON public.posts_tags FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('post_id', 'tag_id');
CREATE TRIGGER cora_cdc_truncate AFTER TRUNCATE ON public.tags FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_update AFTER UPDATE ON public.authors REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_update AFTER UPDATE ON public.posts REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
CREATE TRIGGER cora_cdc_update AFTER UPDATE ON public.posts_tags REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('post_id', 'tag_id');
CREATE TRIGGER cora_cdc_update AFTER UPDATE ON public.tags REFERENCING NEW TABLE AS cora_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.cora_cdc_notify_statement('id');
ALTER TABLE ONLY corabase.magic_link_tokens
    ADD CONSTRAINT magic_link_tokens_uid_fkey FOREIGN KEY (uid) REFERENCES corabase.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY corabase.mfa_challenges
    ADD CONSTRAINT mfa_challenges_factor_id_fkey FOREIGN KEY (factor_id) REFERENCES corabase.mfa_factors(id) ON DELETE CASCADE;
ALTER TABLE ONLY corabase.mfa_factors
    ADD CONSTRAINT mfa_factors_uid_fkey FOREIGN KEY (uid) REFERENCES corabase.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY corabase.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_uid_fkey FOREIGN KEY (uid) REFERENCES corabase.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY corabase.recovery_codes
    ADD CONSTRAINT recovery_codes_uid_fkey FOREIGN KEY (uid) REFERENCES corabase.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY corabase.refresh_tokens
    ADD CONSTRAINT refresh_tokens_uid_fkey FOREIGN KEY (uid) REFERENCES corabase.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY corabase.user_identities
    ADD CONSTRAINT user_identities_uid_fkey FOREIGN KEY (uid) REFERENCES corabase.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.posts
    ADD CONSTRAINT posts_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.authors(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.posts_tags
    ADD CONSTRAINT posts_tags_post_id_fkey FOREIGN KEY (post_id) REFERENCES public.posts(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.posts_tags
    ADD CONSTRAINT posts_tags_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE;
ALTER TABLE corabase.users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_default_admin_read ON corabase.users FOR SELECT USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_default_admin_read ON corabase.users IS 'rebase:d25c4b249db380646995d8e521710da371f8d499f448491451671e8a2b14674f';
CREATE POLICY users_default_admin_write_delete ON corabase.users FOR DELETE USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_default_admin_write_delete ON corabase.users IS 'rebase:523419b61f88fd6b1204e775042c1a082b4d2481fa43983d87fdf90f2d72daec';
CREATE POLICY users_default_admin_write_insert ON corabase.users FOR INSERT WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_default_admin_write_insert ON corabase.users IS 'rebase:13155ed550ac47425ee51ed8ebc401ee6f218121cc01016af7c9be839b5c5221';
CREATE POLICY users_default_admin_write_update ON corabase.users FOR UPDATE USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_default_admin_write_update ON corabase.users IS 'rebase:b0be839e58ff269b26ba5461cccc807b89d97197d2a969fffc0843f19095851e';
CREATE POLICY users_default_self_read ON corabase.users FOR SELECT USING ((id = ( SELECT cora.uid() AS uid)));
COMMENT ON POLICY users_default_self_read ON corabase.users IS 'rebase:f128317e81d3a1e13b9087560feed3cffa6ea30c6092df315fba6cf63f58304c';
CREATE POLICY users_delete_3561e70_2 ON corabase.users FOR DELETE USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY users_delete_3561e70_2 ON corabase.users IS 'rebase:8864983bda7ed07435e3871fe123d1a3b56feec9a98fc6e9ad9955a156ec18fd';
CREATE POLICY users_insert_3561e70_0 ON corabase.users FOR INSERT WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY users_insert_3561e70_0 ON corabase.users IS 'rebase:eb91c2ef92f001278ddad0ed31bd3495731ba4f715c1d29a48b1bac0b6f7a3d9';
CREATE POLICY users_require_admin_write_delete ON corabase.users AS RESTRICTIVE FOR DELETE USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_require_admin_write_delete ON corabase.users IS 'rebase:c1ac917cc4119a155e63714a541e649ae55cb7c3ea3e8e1c900a6d0d081c7e06';
CREATE POLICY users_require_admin_write_insert ON corabase.users AS RESTRICTIVE FOR INSERT WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_require_admin_write_insert ON corabase.users IS 'rebase:a6f5b5a4c08784ff4bb448e683e7c308e47872244b987264372e4c81cbe2c026';
CREATE POLICY users_require_admin_write_update ON corabase.users AS RESTRICTIVE FOR UPDATE USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_require_admin_write_update ON corabase.users IS 'rebase:f319b6f5b7aa32094df6d13554bd19a9f340896251edb26529ebd4c68e0f2425';
CREATE POLICY users_select_5f32f06 ON corabase.users FOR SELECT USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY users_select_5f32f06 ON corabase.users IS 'rebase:fae7ede2f5a279c7926ced3268e73e6c3e7da813572b0a149ef0214c0eb4eb39';
CREATE POLICY users_update_3561e70_1 ON corabase.users FOR UPDATE USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))) WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY users_update_3561e70_1 ON corabase.users IS 'rebase:7a09667ef3db4cf05c30c59428ad01a84b8ceb39b018109fc199c96d136cb38a';
ALTER TABLE public.authors ENABLE ROW LEVEL SECURITY;
CREATE POLICY authors_default_admin_read ON public.authors FOR SELECT TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY authors_default_admin_read ON public.authors IS 'rebase:f316c95fa5478f73e1882d023c3dea8829ac69756cc2cb45204208ddef541f04';
CREATE POLICY authors_default_admin_read_ar_58ab3697 ON public.authors FOR SELECT TO cora_admin_request USING (true);
COMMENT ON POLICY authors_default_admin_read_ar_58ab3697 ON public.authors IS 'rebase:f1b3326fe35c85bb72367fc7ea092c60d37d6ad30009f876e08b1b4313659424';
CREATE POLICY authors_default_admin_write_delete ON public.authors FOR DELETE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY authors_default_admin_write_delete ON public.authors IS 'rebase:574e8b3a8507ebf426956d5b91c6e82ccf73f2685b6d1aef440516017eb46638';
CREATE POLICY authors_default_admin_write_delete_ar_a8ded2de ON public.authors FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY authors_default_admin_write_delete_ar_a8ded2de ON public.authors IS 'rebase:226e8fceecae2e1234a3364e05d7f1cf8fa26e7e8c65b361b4fd1a37f4f07225';
CREATE POLICY authors_default_admin_write_insert ON public.authors FOR INSERT TO cora_admin WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY authors_default_admin_write_insert ON public.authors IS 'rebase:beed4efeea3d5656f2faecf7365a510d4d3942b82f48e8afb491f86db99e4869';
CREATE POLICY authors_default_admin_write_insert_ar_14e16377 ON public.authors FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY authors_default_admin_write_insert_ar_14e16377 ON public.authors IS 'rebase:ce27a369c89bf9936dacde437aafaf071db2b3bd7eff29b05bfeb5685c935c01';
CREATE POLICY authors_default_admin_write_update ON public.authors FOR UPDATE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY authors_default_admin_write_update ON public.authors IS 'rebase:6bdd86b3fd75d2fcc8f8c5d8b7cdc8c879635d96f1fa30821be7b28b3a4ad536';
CREATE POLICY authors_default_admin_write_update_ar_60af55bd ON public.authors FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY authors_default_admin_write_update_ar_60af55bd ON public.authors IS 'rebase:2258a147f4dba6dd1248523a09be5b695ca6bc1c36319bccf7c5a4b6fa60911b';
CREATE POLICY authors_delete_3561e70_2 ON public.authors FOR DELETE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY authors_delete_3561e70_2 ON public.authors IS 'rebase:6e526d36b3f0b3a5bd328dab7d5f516f1c7182f129144b5cdfffc8b67b785cbf';
CREATE POLICY authors_delete_3561e70_2_ar_16f81a8f ON public.authors FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY authors_delete_3561e70_2_ar_16f81a8f ON public.authors IS 'rebase:d73e79cc64920a5c8d9a52e4bdc89e3e7d7af2b42cbb464d2704632edcb0be6e';
CREATE POLICY authors_insert_3561e70_0 ON public.authors FOR INSERT TO cora_admin WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY authors_insert_3561e70_0 ON public.authors IS 'rebase:49f36431b9dd916c0e10ddec986b389e393adcd7f92ce1ec72f977a0ac1ec360';
CREATE POLICY authors_insert_3561e70_0_ar_95941ca6 ON public.authors FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY authors_insert_3561e70_0_ar_95941ca6 ON public.authors IS 'rebase:147e531c9153a4b1f3d99cfc414e3ca87b40da02d294194dfe1dfe7631948c71';
CREATE POLICY authors_select_841c287 ON public.authors FOR SELECT USING (true);
COMMENT ON POLICY authors_select_841c287 ON public.authors IS 'rebase:62b71253c357ff82f6ac6c81bcedeb381563a53b776ff58c108aef1c6a849333';
CREATE POLICY authors_update_3561e70_1 ON public.authors FOR UPDATE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))) WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY authors_update_3561e70_1 ON public.authors IS 'rebase:78ec9996e5c867e53333fc0a59bbc00df4ea21eb506707e1f74f31367d8faf34';
CREATE POLICY authors_update_3561e70_1_ar_d4f8a3ee ON public.authors FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY authors_update_3561e70_1_ar_d4f8a3ee ON public.authors IS 'rebase:9316b01ee4af61f1af3185e101f60bc67aa055cae02889fe6978c09fbd352cb2';
ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;
CREATE POLICY posts_default_admin_read ON public.posts FOR SELECT TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_default_admin_read ON public.posts IS 'rebase:29f090cf898c9737c59f14d4fd17bc18b6f20c4e75ee78e47f3cadd381a406db';
CREATE POLICY posts_default_admin_read_ar_99f56e3b ON public.posts FOR SELECT TO cora_admin_request USING (true);
COMMENT ON POLICY posts_default_admin_read_ar_99f56e3b ON public.posts IS 'rebase:17a43eb0ce0a82aea312585fe27c3d87e58009f0ca5c11eb168c68e455136485';
CREATE POLICY posts_default_admin_write_delete ON public.posts FOR DELETE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_default_admin_write_delete ON public.posts IS 'rebase:2947abf795e712f556e5a84ea3ff73fb953e2e47749568d14a0f4227229227bd';
CREATE POLICY posts_default_admin_write_delete_ar_2461401c ON public.posts FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY posts_default_admin_write_delete_ar_2461401c ON public.posts IS 'rebase:2be356057948e5579d7febf4d5ca4c467faf75bf3b9e10fde0760c94a10649b4';
CREATE POLICY posts_default_admin_write_insert ON public.posts FOR INSERT TO cora_admin WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_default_admin_write_insert ON public.posts IS 'rebase:daf0fed4eae38dbd4bf73fdbfb72818a07f433a0c2ff7b9879c395c891fd4cda';
CREATE POLICY posts_default_admin_write_insert_ar_013fffeb ON public.posts FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY posts_default_admin_write_insert_ar_013fffeb ON public.posts IS 'rebase:686e6c33567d59d95486043f696bce49832cd3aca2607ab588397cf7d24a1b62';
CREATE POLICY posts_default_admin_write_update ON public.posts FOR UPDATE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_default_admin_write_update ON public.posts IS 'rebase:794d0cda331d94c28036c1311eedca570485fd920960da47cea332ae4246fdaa';
CREATE POLICY posts_default_admin_write_update_ar_3d716296 ON public.posts FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY posts_default_admin_write_update_ar_3d716296 ON public.posts IS 'rebase:5eebdbddbe78bd31f8dc1cc0a9eb74d81ff3b8a12b11f8c34864c3e696a98a48';
CREATE POLICY posts_delete_3561e70_2 ON public.posts FOR DELETE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY posts_delete_3561e70_2 ON public.posts IS 'rebase:606772807e73023524eab45fc8807be01320331c6a6b312480db77c7949154bc';
CREATE POLICY posts_delete_3561e70_2_ar_da0cd5d9 ON public.posts FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY posts_delete_3561e70_2_ar_da0cd5d9 ON public.posts IS 'rebase:387d0c25c37cab24b5b09483abed31443e26328f9e5c49aa849e92ee0b01f3e9';
CREATE POLICY posts_insert_3561e70_0 ON public.posts FOR INSERT TO cora_admin WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY posts_insert_3561e70_0 ON public.posts IS 'rebase:702877eb9fc270d56e405176aaf81903ab448f695840750d91f9f8a93b41d5e8';
CREATE POLICY posts_insert_3561e70_0_ar_783e895d ON public.posts FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY posts_insert_3561e70_0_ar_783e895d ON public.posts IS 'rebase:617adb26b5a2ac73dbfb52f148e944f8cf38b68ae81cd535d08da054998cffcb';
CREATE POLICY posts_select_6264b4d ON public.posts FOR SELECT USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['editor'::text])));
COMMENT ON POLICY posts_select_6264b4d ON public.posts IS 'rebase:7cc1dfaada2cee134d4bec6a5bbe1592a2fa484e57c5d916d660a0aff893c4ae';
CREATE POLICY posts_select_f2fe10c ON public.posts FOR SELECT USING ((status = 'published'::public.posts_status));
COMMENT ON POLICY posts_select_f2fe10c ON public.posts IS 'rebase:ab23e54a59bc3c1ff94b23118f7d5626faf71a7065d7b9eacd8b9e66d33b3726';
ALTER TABLE public.posts_tags ENABLE ROW LEVEL SECURITY;
CREATE POLICY posts_tags_default_admin_read ON public.posts_tags FOR SELECT TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_tags_default_admin_read ON public.posts_tags IS 'rebase:37cc7a5abc5264ae5cfb8d4d480b7e372e344fa5f0576cf7065467e2d2c09d42';
CREATE POLICY posts_tags_default_admin_read_ar_79398cd8 ON public.posts_tags FOR SELECT TO cora_admin_request USING (true);
COMMENT ON POLICY posts_tags_default_admin_read_ar_79398cd8 ON public.posts_tags IS 'rebase:824eb4d51f62aeff0ce3eea47cc66e9f8c360b59a4d35f08d0ebcba030970123';
CREATE POLICY posts_tags_default_admin_write_delete ON public.posts_tags FOR DELETE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_tags_default_admin_write_delete ON public.posts_tags IS 'rebase:1e748f27e1f92bfaa54c2e009df7a501bcac37dd4d8be720485be678d618685d';
CREATE POLICY posts_tags_default_admin_write_delete_ar_b4d576aa ON public.posts_tags FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY posts_tags_default_admin_write_delete_ar_b4d576aa ON public.posts_tags IS 'rebase:eb451fbea9e97f918a3909cbcfdd16a73253a87276cdc9eedbc1f1be82d1fae4';
CREATE POLICY posts_tags_default_admin_write_insert ON public.posts_tags FOR INSERT TO cora_admin WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_tags_default_admin_write_insert ON public.posts_tags IS 'rebase:464c9a4fc855f05d0a7e5116ab0cb36062696c0573d1caef53125c7579b22caa';
CREATE POLICY posts_tags_default_admin_write_insert_ar_c13fc632 ON public.posts_tags FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY posts_tags_default_admin_write_insert_ar_c13fc632 ON public.posts_tags IS 'rebase:737b70b046e89f01ef0c0dc6a011cbc98b8014d2bd9e31e43ced75d19d8dc6db';
CREATE POLICY posts_tags_default_admin_write_update ON public.posts_tags FOR UPDATE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_tags_default_admin_write_update ON public.posts_tags IS 'rebase:7ac2a025ba079ee27d5eba24021958842b1483cb410c312b225584e2d958fb00';
CREATE POLICY posts_tags_default_admin_write_update_ar_a0915f75 ON public.posts_tags FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY posts_tags_default_admin_write_update_ar_a0915f75 ON public.posts_tags IS 'rebase:3d458b7010d73e05f5315470ec246f4bde60e90d02276b7ea0a8bd4e84578740';
CREATE POLICY posts_tags_default_edge_read ON public.posts_tags FOR SELECT USING (((EXISTS ( SELECT 1
   FROM public.posts _ex0
  WHERE (_ex0.id = posts_tags.post_id))) AND (EXISTS ( SELECT 1
   FROM public.tags _ex1
  WHERE (_ex1.id = posts_tags.tag_id)))));
COMMENT ON POLICY posts_tags_default_edge_read ON public.posts_tags IS 'rebase:5e13ead17355e44dc5b81f9fec55418af69c42388c7e9ad5e87b6088891a3c94';
CREATE POLICY posts_tags_default_edge_write_delete ON public.posts_tags FOR DELETE USING ((EXISTS ( SELECT 1
   FROM public.posts _ex0
  WHERE ((_ex0.id = posts_tags.post_id) AND ( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))))));
COMMENT ON POLICY posts_tags_default_edge_write_delete ON public.posts_tags IS 'rebase:420e28089d90ea02c599b965bb3c3cd045c0ebd5ac27f8cbff770c30084ff2f9';
CREATE POLICY posts_tags_default_edge_write_insert ON public.posts_tags FOR INSERT WITH CHECK ((EXISTS ( SELECT 1
   FROM public.posts _ex0
  WHERE ((_ex0.id = posts_tags.post_id) AND ( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))))));
COMMENT ON POLICY posts_tags_default_edge_write_insert ON public.posts_tags IS 'rebase:f9cf3f6f8f5ee0efb1568dd6e19c9aba1463df2c108c573cff76ebb13071fcad';
CREATE POLICY posts_tags_default_edge_write_update ON public.posts_tags FOR UPDATE USING ((EXISTS ( SELECT 1
   FROM public.posts _ex0
  WHERE ((_ex0.id = posts_tags.post_id) AND ( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.posts _ex0
  WHERE ((_ex0.id = posts_tags.post_id) AND ( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))))));
COMMENT ON POLICY posts_tags_default_edge_write_update ON public.posts_tags IS 'rebase:25308198b3bd939317b7705647e1646d3ee8a1bd2311c757697e06c0286f7f6a';
CREATE POLICY posts_update_3561e70_1 ON public.posts FOR UPDATE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))) WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY posts_update_3561e70_1 ON public.posts IS 'rebase:7ffd79908f24848825e30c07e887500308f02eba82b4b45bc0905e075e419235';
CREATE POLICY posts_update_3561e70_1_ar_6f223089 ON public.posts FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY posts_update_3561e70_1_ar_6f223089 ON public.posts IS 'rebase:1e7875a73c4af868e5b9a08c18814a474b833afa89fa2320ef1e7cfe897019d3';
ALTER TABLE public.tags ENABLE ROW LEVEL SECURITY;
CREATE POLICY tags_default_admin_read ON public.tags FOR SELECT TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY tags_default_admin_read ON public.tags IS 'rebase:3a1dfcb4225f84c5ef77c4487c8e7a92d2b4717823b44072cd088ca9ab95ab7d';
CREATE POLICY tags_default_admin_read_ar_8bb5294e ON public.tags FOR SELECT TO cora_admin_request USING (true);
COMMENT ON POLICY tags_default_admin_read_ar_8bb5294e ON public.tags IS 'rebase:f536ab2e6755af480869f024c0e0795560dd8d5ee46c582960425a65430afbc9';
CREATE POLICY tags_default_admin_write_delete ON public.tags FOR DELETE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY tags_default_admin_write_delete ON public.tags IS 'rebase:651f5e66334241a2cbcd0d655c39c6d2f27491f2bb37858379a06b3e37283c1f';
CREATE POLICY tags_default_admin_write_delete_ar_a9150697 ON public.tags FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY tags_default_admin_write_delete_ar_a9150697 ON public.tags IS 'rebase:b5101ec0b1d9ed8740f272c39b16a271fc5af9ed0d1c15d5ed8c0f2aa6c0cbbb';
CREATE POLICY tags_default_admin_write_insert ON public.tags FOR INSERT TO cora_admin WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY tags_default_admin_write_insert ON public.tags IS 'rebase:2e598ce492194a6fc12e25c7d87cfd1c10f08e1e98ac2678d4d2b6043b1bd7c7';
CREATE POLICY tags_default_admin_write_insert_ar_aa55f68d ON public.tags FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY tags_default_admin_write_insert_ar_aa55f68d ON public.tags IS 'rebase:6fbf017fab7c9263d73a79f31159af7436dc8f99ae8046388f8ebd9affb7e89d';
CREATE POLICY tags_default_admin_write_update ON public.tags FOR UPDATE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY tags_default_admin_write_update ON public.tags IS 'rebase:1fceed63e5372be60d33850b865ba9e5e692da6b27581ba15d4d88a56fb98b43';
CREATE POLICY tags_default_admin_write_update_ar_fcba2204 ON public.tags FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY tags_default_admin_write_update_ar_fcba2204 ON public.tags IS 'rebase:175bd0ff56e560686fa06d6a76425b1edc1537dd0d046b5b72e523ad86a62fe3';
CREATE POLICY tags_delete_3561e70_2 ON public.tags FOR DELETE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY tags_delete_3561e70_2 ON public.tags IS 'rebase:b2781df4724964bf9ca8a3f30e3fb9613f73d460fc78d269baa8da0f0cde21b2';
CREATE POLICY tags_delete_3561e70_2_ar_401cd4a9 ON public.tags FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY tags_delete_3561e70_2_ar_401cd4a9 ON public.tags IS 'rebase:e58ba5a37fccc6da50d33ae171b46dfc5650eb072928d891c47ed7fc702cf97c';
CREATE POLICY tags_insert_3561e70_0 ON public.tags FOR INSERT TO cora_admin WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY tags_insert_3561e70_0 ON public.tags IS 'rebase:d293a365caf37dc444b7d9373efe426094e48e9acbaa8c186fe090eac3937adc';
CREATE POLICY tags_insert_3561e70_0_ar_e8006c2a ON public.tags FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY tags_insert_3561e70_0_ar_e8006c2a ON public.tags IS 'rebase:42b6fd0049daa1647607094a00d17b702d96bb3fb44166ca7c57d069e3146fbe';
CREATE POLICY tags_select_841c287 ON public.tags FOR SELECT USING (true);
COMMENT ON POLICY tags_select_841c287 ON public.tags IS 'rebase:20c6abc9a7b7495453e8d9004b3b837c4f3a1cdabe88a9cb00fd368ca89d5f90';
CREATE POLICY tags_update_3561e70_1 ON public.tags FOR UPDATE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))) WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY tags_update_3561e70_1 ON public.tags IS 'rebase:393a202c73c8247180b72eb3cd4690d9663e4ca6e438386b8fe66a190ad47205';
CREATE POLICY tags_update_3561e70_1_ar_f575070b ON public.tags FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY tags_update_3561e70_1_ar_f575070b ON public.tags IS 'rebase:cf5becaf2ac12d3f870815ee34adb487ed9b7b5ca1b54fd8a8b255ffc233cfd2';
GRANT USAGE ON SCHEMA cora TO cora_user;
GRANT USAGE ON SCHEMA corabase TO cora_user;
GRANT USAGE ON SCHEMA public TO cora_user;
GRANT USAGE ON SCHEMA rebase TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE corabase.users TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.authors TO cora_user;
GRANT SELECT,USAGE ON SEQUENCE public.authors_id_seq TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.posts TO cora_user;
GRANT SELECT,USAGE ON SEQUENCE public.posts_id_seq TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.posts_tags TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tags TO cora_user;
GRANT SELECT,USAGE ON SEQUENCE public.tags_id_seq TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA cora GRANT SELECT,USAGE ON SEQUENCES TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA cora GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA corabase GRANT SELECT,USAGE ON SEQUENCES TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA corabase GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,USAGE ON SEQUENCES TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO cora_user;
CREATE EVENT TRIGGER cora_schema_change_ddl ON ddl_command_end
         WHEN TAG IN ('CREATE TABLE', 'ALTER TABLE', 'DROP TABLE', 'CREATE VIEW', 'DROP VIEW', 'CREATE POLICY', 'ALTER POLICY', 'DROP POLICY', 'CREATE INDEX', 'DROP INDEX', 'CREATE TYPE', 'ALTER TYPE', 'DROP TYPE')
   EXECUTE FUNCTION cora.notify_schema_change();
