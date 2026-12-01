-- A Corabase scaffold's database, exactly as the runtime provisions it at boot.
--
-- NOT hand-written. This is `pg_dump -s` of a database that
-- `packages/cli/templates/template/backend/schema/*` was booted against —
-- the four scaffold tables (posts, authors, tags, and the `cora.users`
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
--   1. start an empty Postgres, as a role not named `rebase` (a role named
--      like a schema shadows it on `search_path`);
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
CREATE SCHEMA rebase;
COMMENT ON SCHEMA rebase IS 'corabase:compat — the names Corabase used before 0.40, kept working: wrappers over the cora schema''s functions and views over its tables. Safe to drop once nothing calls them. See https://corabase.dev/docs/upgrading/0-40/';
CREATE TYPE public.posts_status AS ENUM (
    'draft',
    'review',
    'published'
);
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
                PERFORM pg_notify(
                    'rebase_schema_changed',
                    json_build_object('tag', tg_tag, 'ts', extract(epoch from now()))::text
                );
            END;
            $$;
CREATE FUNCTION cora.rebase_cdc_notify() RETURNS trigger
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

    PERFORM pg_notify('rebase_cdc', payload);
    RETURN NULL;
END;
$$;
CREATE FUNCTION cora.rebase_cdc_notify_statement() RETURNS trigger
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
        PERFORM pg_notify('rebase_cdc', head || '}');
        RETURN NULL;
    END IF;

    IF TG_NARGS = 1 AND TG_ARGV[0] = 'id' THEN
        BEGIN
            -- None, one, or more (no further), and the one named as the row trigger names it.
            IF TG_OP = 'DELETE' THEN
                SELECT count(*), max(json_build_object('id', t.id)::text) INTO n, one FROM (SELECT id FROM rebase_cdc_old LIMIT 2) t;
            ELSE
                SELECT count(*), max(json_build_object('id', t.id)::text) INTO n, one FROM (SELECT id FROM rebase_cdc_new LIMIT 2) t;
            END IF;
            IF n = 0 THEN
                RETURN NULL;
            END IF;
            IF n = 1 THEN
                payload := head || ',"row":' || one || '}';
                -- A key too large to notify is sent as no key: never let CDC abort the write.
                PERFORM pg_notify('rebase_cdc', CASE WHEN octet_length(payload) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE payload END);
                RETURN NULL;
            END IF;
            IF now() < compat_until THEN
                IF TG_OP = 'DELETE' THEN
                    PERFORM pg_notify('rebase_cdc', CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
                       FROM (SELECT head || ',"row":' || json_build_object('id', t.id)::text || '}' AS p FROM rebase_cdc_old t) s;
                ELSE
                    PERFORM pg_notify('rebase_cdc', CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
                       FROM (SELECT head || ',"row":' || json_build_object('id', t.id)::text || '}' AS p FROM rebase_cdc_new t) s;
                END IF;
                RETURN NULL;
            END IF;
            budget := greatest(7900 - octet_length(head) - 25 - 64, 64);
            IF TG_OP = 'DELETE' THEN
                chunks := ARRAY(SELECT string_agg(k, ',') AS keys
                   FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / budget AS c
                           FROM (SELECT to_json(t.id)::text AS k FROM rebase_cdc_old t) s) s
                  GROUP BY c);
            ELSE
                chunks := ARRAY(SELECT string_agg(k, ',') AS keys
                   FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / budget AS c
                           FROM (SELECT to_json(t.id)::text AS k FROM rebase_cdc_new t) s) s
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
            SELECT count(*) INTO n FROM (SELECT FROM rebase_cdc_old LIMIT 2) s;
        ELSE
            SELECT count(*) INTO n FROM (SELECT FROM rebase_cdc_new LIMIT 2) s;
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
            PERFORM pg_notify('rebase_cdc', head || ',"row":{}}');
            RETURN NULL;
        END IF;

        IF n = 1 OR now() < compat_until THEN
            EXECUTE format(
                'SELECT pg_notify(%L, CASE WHEN octet_length(p) > 7900 THEN %L ELSE p END)
                   FROM (SELECT %L || json_build_object(%s)::text || ''}'' AS p FROM %I t) s',
                'rebase_cdc', head || ',"row":{},"truncated":true}', head || ',"row":',
                (SELECT string_agg(format('%L, t.%I', c, c), ', ') FROM unnest(cols) AS c),
                CASE TG_OP WHEN 'DELETE' THEN 'rebase_cdc_old' ELSE 'rebase_cdc_new' END);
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
            CASE TG_OP WHEN 'DELETE' THEN 'rebase_cdc_old' ELSE 'rebase_cdc_new' END) INTO chunks;
    END IF;

    head := head || ',"cols":' || to_json(cols)::text || ',"keys":[';
    FOREACH chunk IN ARRAY chunks LOOP
        payload := head || chunk || ']}';
        IF octet_length(payload) <= 7900 THEN
            PERFORM pg_notify('rebase_cdc', payload);
        ELSE
            -- A key long enough to overflow its batch: each of the batch's keys on its own.
            PERFORM pg_notify('rebase_cdc', CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
               FROM (SELECT head || k.value::text || ']}' AS p FROM json_array_elements(('[' || chunk || ']')::json) AS k) s;
        END IF;
    END LOOP;
    RETURN NULL;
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
CREATE FUNCTION rebase.is_anonymous() RETURNS boolean
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT cora.is_anonymous() $$;
COMMENT ON FUNCTION rebase.is_anonymous() IS 'corabase:compat 5d4bf207eac01f2b289e436af00440bd';
CREATE FUNCTION rebase.jwt() RETURNS jsonb
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$ SELECT cora.jwt() $$;
COMMENT ON FUNCTION rebase.jwt() IS 'corabase:compat 43f0386d49214ea507d07e48a74650a0';
CREATE FUNCTION rebase.rebase_cdc_notify() RETURNS trigger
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

    PERFORM pg_notify('rebase_cdc', payload);
    RETURN NULL;
END;
$$;
COMMENT ON FUNCTION rebase.rebase_cdc_notify() IS 'corabase:compat f8bd1d8728ed4249a1d4e334c86c9f79';
CREATE FUNCTION rebase.rebase_cdc_notify_statement() RETURNS trigger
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
        PERFORM pg_notify('rebase_cdc', head || '}');
        RETURN NULL;
    END IF;

    IF TG_NARGS = 1 AND TG_ARGV[0] = 'id' THEN
        BEGIN
            -- None, one, or more (no further), and the one named as the row trigger names it.
            IF TG_OP = 'DELETE' THEN
                SELECT count(*), max(json_build_object('id', t.id)::text) INTO n, one FROM (SELECT id FROM rebase_cdc_old LIMIT 2) t;
            ELSE
                SELECT count(*), max(json_build_object('id', t.id)::text) INTO n, one FROM (SELECT id FROM rebase_cdc_new LIMIT 2) t;
            END IF;
            IF n = 0 THEN
                RETURN NULL;
            END IF;
            IF n = 1 THEN
                payload := head || ',"row":' || one || '}';
                -- A key too large to notify is sent as no key: never let CDC abort the write.
                PERFORM pg_notify('rebase_cdc', CASE WHEN octet_length(payload) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE payload END);
                RETURN NULL;
            END IF;
            IF now() < compat_until THEN
                IF TG_OP = 'DELETE' THEN
                    PERFORM pg_notify('rebase_cdc', CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
                       FROM (SELECT head || ',"row":' || json_build_object('id', t.id)::text || '}' AS p FROM rebase_cdc_old t) s;
                ELSE
                    PERFORM pg_notify('rebase_cdc', CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
                       FROM (SELECT head || ',"row":' || json_build_object('id', t.id)::text || '}' AS p FROM rebase_cdc_new t) s;
                END IF;
                RETURN NULL;
            END IF;
            budget := greatest(7900 - octet_length(head) - 25 - 64, 64);
            IF TG_OP = 'DELETE' THEN
                chunks := ARRAY(SELECT string_agg(k, ',') AS keys
                   FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / budget AS c
                           FROM (SELECT to_json(t.id)::text AS k FROM rebase_cdc_old t) s) s
                  GROUP BY c);
            ELSE
                chunks := ARRAY(SELECT string_agg(k, ',') AS keys
                   FROM (SELECT k, (sum(octet_length(k) + 1) OVER (ROWS UNBOUNDED PRECEDING) - 1) / budget AS c
                           FROM (SELECT to_json(t.id)::text AS k FROM rebase_cdc_new t) s) s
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
            SELECT count(*) INTO n FROM (SELECT FROM rebase_cdc_old LIMIT 2) s;
        ELSE
            SELECT count(*) INTO n FROM (SELECT FROM rebase_cdc_new LIMIT 2) s;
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
            PERFORM pg_notify('rebase_cdc', head || ',"row":{}}');
            RETURN NULL;
        END IF;

        IF n = 1 OR now() < compat_until THEN
            EXECUTE format(
                'SELECT pg_notify(%L, CASE WHEN octet_length(p) > 7900 THEN %L ELSE p END)
                   FROM (SELECT %L || json_build_object(%s)::text || ''}'' AS p FROM %I t) s',
                'rebase_cdc', head || ',"row":{},"truncated":true}', head || ',"row":',
                (SELECT string_agg(format('%L, t.%I', c, c), ', ') FROM unnest(cols) AS c),
                CASE TG_OP WHEN 'DELETE' THEN 'rebase_cdc_old' ELSE 'rebase_cdc_new' END);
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
            CASE TG_OP WHEN 'DELETE' THEN 'rebase_cdc_old' ELSE 'rebase_cdc_new' END) INTO chunks;
    END IF;

    head := head || ',"cols":' || to_json(cols)::text || ',"keys":[';
    FOREACH chunk IN ARRAY chunks LOOP
        payload := head || chunk || ']}';
        IF octet_length(payload) <= 7900 THEN
            PERFORM pg_notify('rebase_cdc', payload);
        ELSE
            -- A key long enough to overflow its batch: each of the batch's keys on its own.
            PERFORM pg_notify('rebase_cdc', CASE WHEN octet_length(p) > 7900 THEN head || ',"row":{},"truncated":true}' ELSE p END)
               FROM (SELECT head || k.value::text || ']}' AS p FROM json_array_elements(('[' || chunk || ']')::json) AS k) s;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;
COMMENT ON FUNCTION rebase.rebase_cdc_notify_statement() IS 'corabase:compat 1c58d748c9a2ed641f8c1a8f68c71a2b';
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
CREATE TABLE cora.api_keys (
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
CREATE TABLE cora.app_config (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now()
);
CREATE TABLE cora.cron_claims (
    job_id text NOT NULL,
    slot timestamp with time zone NOT NULL,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE cora.cron_job_state (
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
CREATE TABLE cora.cron_jobs (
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
CREATE TABLE cora.cron_logs (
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
CREATE TABLE cora.magic_link_tokens (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE cora.metric_samples (
    at timestamp with time zone NOT NULL,
    series text NOT NULL,
    instance text NOT NULL,
    value double precision NOT NULL
);
CREATE TABLE cora.mfa_challenges (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    factor_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    verified_at timestamp with time zone,
    ip_address text,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL
);
CREATE TABLE cora.mfa_factors (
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
CREATE TABLE cora.password_reset_tokens (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE cora.recovery_codes (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    code_hash text NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE cora.refresh_tokens (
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
CREATE TABLE cora.roles (
    name text NOT NULL,
    description text,
    scopes text[] DEFAULT ARRAY[]::text[] NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    assignable boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE cora.schema_meta (
    key text NOT NULL,
    value text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE cora.storage_policies (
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
CREATE TABLE cora.table_meta (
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
CREATE TABLE cora.ui_preferences (
    scope text NOT NULL,
    owner text DEFAULT ''::text NOT NULL,
    table_slug text NOT NULL,
    preferences jsonb NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ui_preferences_scope_check CHECK ((scope = ANY (ARRAY['workspace'::text, 'user'::text])))
);
CREATE TABLE cora.user_identities (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    uid text NOT NULL,
    provider text NOT NULL,
    provider_id text NOT NULL,
    profile_data jsonb,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);
CREATE TABLE cora.users (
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
CREATE TABLE cora.webhooks (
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
   FROM cora.schema_meta;
ALTER TABLE ONLY cora.api_keys
    ADD CONSTRAINT api_keys_key_hash_key UNIQUE (key_hash);
ALTER TABLE ONLY cora.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.app_config
    ADD CONSTRAINT app_config_pkey PRIMARY KEY (key);
ALTER TABLE ONLY cora.cron_claims
    ADD CONSTRAINT cron_claims_pkey PRIMARY KEY (job_id, slot);
ALTER TABLE ONLY cora.cron_job_state
    ADD CONSTRAINT cron_job_state_pkey PRIMARY KEY (job_id);
ALTER TABLE ONLY cora.cron_jobs
    ADD CONSTRAINT cron_jobs_name_key UNIQUE (name);
ALTER TABLE ONLY cora.cron_jobs
    ADD CONSTRAINT cron_jobs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.cron_logs
    ADD CONSTRAINT cron_logs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.magic_link_tokens
    ADD CONSTRAINT magic_link_tokens_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.magic_link_tokens
    ADD CONSTRAINT magic_link_tokens_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY cora.metric_samples
    ADD CONSTRAINT metric_samples_pkey PRIMARY KEY (series, instance, at);
ALTER TABLE ONLY cora.mfa_challenges
    ADD CONSTRAINT mfa_challenges_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.mfa_factors
    ADD CONSTRAINT mfa_factors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY cora.recovery_codes
    ADD CONSTRAINT recovery_codes_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.refresh_tokens
    ADD CONSTRAINT refresh_tokens_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.refresh_tokens
    ADD CONSTRAINT refresh_tokens_token_hash_key UNIQUE (token_hash);
ALTER TABLE ONLY cora.roles
    ADD CONSTRAINT roles_pkey PRIMARY KEY (name);
ALTER TABLE ONLY cora.schema_meta
    ADD CONSTRAINT schema_meta_pkey PRIMARY KEY (key);
ALTER TABLE ONLY cora.storage_policies
    ADD CONSTRAINT storage_policies_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.table_meta
    ADD CONSTRAINT table_meta_pkey PRIMARY KEY (schema_name, table_name);
ALTER TABLE ONLY cora.ui_preferences
    ADD CONSTRAINT ui_preferences_pkey PRIMARY KEY (scope, owner, table_slug);
ALTER TABLE ONLY cora.user_identities
    ADD CONSTRAINT user_identities_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.user_identities
    ADD CONSTRAINT user_identities_provider_provider_id_key UNIQUE (provider, provider_id);
ALTER TABLE cora.users
    ADD CONSTRAINT users_email_length_check CHECK ((length(email) <= 320)) NOT VALID;
ALTER TABLE ONLY cora.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);
ALTER TABLE ONLY cora.webhooks
    ADD CONSTRAINT webhooks_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.authors
    ADD CONSTRAINT authors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.posts
    ADD CONSTRAINT posts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.posts_tags
    ADD CONSTRAINT posts_tags_pkey PRIMARY KEY (post_id, tag_id);
ALTER TABLE ONLY public.tags
    ADD CONSTRAINT tags_pkey PRIMARY KEY (id);
CREATE INDEX idx_api_keys_owner ON cora.api_keys USING btree (owner_uid) WHERE (owner_uid IS NOT NULL);
CREATE INDEX idx_api_keys_prefix ON cora.api_keys USING btree (key_prefix);
CREATE INDEX idx_cron_logs_job ON cora.cron_logs USING btree (job_id, started_at DESC);
CREATE INDEX idx_cron_logs_started ON cora.cron_logs USING btree (started_at);
CREATE INDEX idx_cron_logs_uncounted ON cora.cron_logs USING btree (job_id, started_at DESC) WHERE (counted IS NULL);
CREATE INDEX idx_magic_link_tokens_user ON cora.magic_link_tokens USING btree (uid);
CREATE INDEX idx_mfa_challenges_factor ON cora.mfa_challenges USING btree (factor_id);
CREATE INDEX idx_mfa_factors_user ON cora.mfa_factors USING btree (uid);
CREATE INDEX idx_password_reset_tokens_user ON cora.password_reset_tokens USING btree (uid);
CREATE INDEX idx_recovery_codes_user ON cora.recovery_codes USING btree (uid);
CREATE INDEX idx_refresh_tokens_session ON cora.refresh_tokens USING btree (session_id);
CREATE INDEX idx_refresh_tokens_user ON cora.refresh_tokens USING btree (uid);
CREATE INDEX idx_user_identities_user ON cora.user_identities USING btree (uid);
CREATE INDEX metric_samples_series_recent ON cora.metric_samples USING btree (series, at DESC);
CREATE INDEX users_email_change_token_idx ON cora.users USING btree (email_change_token) WHERE (email_change_token IS NOT NULL);
CREATE UNIQUE INDEX users_email_lower_key ON cora.users USING btree (lower(email));
CREATE INDEX users_email_verification_token_idx ON cora.users USING btree (email_verification_token) WHERE (email_verification_token IS NOT NULL);
CREATE INDEX posts_author_id_ix_00ad191 ON public.posts USING btree (author_id);
CREATE INDEX posts_tags_tag_id_ix_d4456f1 ON public.posts_tags USING btree (tag_id);
CREATE TRIGGER rebase_cdc_delete AFTER DELETE ON cora.users REFERENCING OLD TABLE AS rebase_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_insert AFTER INSERT ON cora.users REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_truncate AFTER TRUNCATE ON cora.users FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_update AFTER UPDATE ON cora.users REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER users_updated_at_touch BEFORE UPDATE ON cora.users FOR EACH ROW EXECUTE FUNCTION cora.set_updated_at('updated_at');
CREATE TRIGGER rebase_cdc_delete AFTER DELETE ON public.authors REFERENCING OLD TABLE AS rebase_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_delete AFTER DELETE ON public.posts REFERENCING OLD TABLE AS rebase_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_delete AFTER DELETE ON public.posts_tags REFERENCING OLD TABLE AS rebase_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('post_id', 'tag_id');
CREATE TRIGGER rebase_cdc_delete AFTER DELETE ON public.tags REFERENCING OLD TABLE AS rebase_cdc_old FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_insert AFTER INSERT ON public.authors REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_insert AFTER INSERT ON public.posts REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_insert AFTER INSERT ON public.posts_tags REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('post_id', 'tag_id');
CREATE TRIGGER rebase_cdc_insert AFTER INSERT ON public.tags REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_truncate AFTER TRUNCATE ON public.authors FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_truncate AFTER TRUNCATE ON public.posts FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_truncate AFTER TRUNCATE ON public.posts_tags FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('post_id', 'tag_id');
CREATE TRIGGER rebase_cdc_truncate AFTER TRUNCATE ON public.tags FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_update AFTER UPDATE ON public.authors REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_update AFTER UPDATE ON public.posts REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
CREATE TRIGGER rebase_cdc_update AFTER UPDATE ON public.posts_tags REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('post_id', 'tag_id');
CREATE TRIGGER rebase_cdc_update AFTER UPDATE ON public.tags REFERENCING NEW TABLE AS rebase_cdc_new FOR EACH STATEMENT EXECUTE FUNCTION cora.rebase_cdc_notify_statement('id');
ALTER TABLE ONLY cora.magic_link_tokens
    ADD CONSTRAINT magic_link_tokens_uid_fkey FOREIGN KEY (uid) REFERENCES cora.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY cora.mfa_challenges
    ADD CONSTRAINT mfa_challenges_factor_id_fkey FOREIGN KEY (factor_id) REFERENCES cora.mfa_factors(id) ON DELETE CASCADE;
ALTER TABLE ONLY cora.mfa_factors
    ADD CONSTRAINT mfa_factors_uid_fkey FOREIGN KEY (uid) REFERENCES cora.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY cora.password_reset_tokens
    ADD CONSTRAINT password_reset_tokens_uid_fkey FOREIGN KEY (uid) REFERENCES cora.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY cora.recovery_codes
    ADD CONSTRAINT recovery_codes_uid_fkey FOREIGN KEY (uid) REFERENCES cora.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY cora.refresh_tokens
    ADD CONSTRAINT refresh_tokens_uid_fkey FOREIGN KEY (uid) REFERENCES cora.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY cora.user_identities
    ADD CONSTRAINT user_identities_uid_fkey FOREIGN KEY (uid) REFERENCES cora.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.posts
    ADD CONSTRAINT posts_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.authors(id) ON DELETE SET NULL;
ALTER TABLE ONLY public.posts_tags
    ADD CONSTRAINT posts_tags_post_id_fkey FOREIGN KEY (post_id) REFERENCES public.posts(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.posts_tags
    ADD CONSTRAINT posts_tags_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE;
ALTER TABLE cora.users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_default_admin_read ON cora.users FOR SELECT USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_default_admin_read ON cora.users IS 'rebase:da13693cdeb09c38c231199d102b9111d89c6163773e3fe089ddddc9382a66f1';
CREATE POLICY users_default_admin_write_delete ON cora.users FOR DELETE USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_default_admin_write_delete ON cora.users IS 'rebase:79d2be72285bac99669e57207e5fe76a5c746880f69486ee117b7f9a68ef9895';
CREATE POLICY users_default_admin_write_insert ON cora.users FOR INSERT WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_default_admin_write_insert ON cora.users IS 'rebase:ad367e525d3f0183b6eb360db536ae6fb76e7a72deee5699be3813ac6c43e43a';
CREATE POLICY users_default_admin_write_update ON cora.users FOR UPDATE USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_default_admin_write_update ON cora.users IS 'rebase:ad047764b615ace1c7894a6496191a1d60f8116bd3d6e8fe1f0521b13fc590db';
CREATE POLICY users_default_self_read ON cora.users FOR SELECT USING ((id = ( SELECT cora.uid() AS uid)));
COMMENT ON POLICY users_default_self_read ON cora.users IS 'rebase:be829827ea794f295c3667e307b6cb0eb2d1970766720e44639e9d636094ff14';
CREATE POLICY users_delete_3561e70_2 ON cora.users FOR DELETE USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY users_delete_3561e70_2 ON cora.users IS 'rebase:e5fa8eab993198ae950ee38d60ec4e78a6ad402b8afbb6f2446c98de7a47bac3';
CREATE POLICY users_insert_3561e70_0 ON cora.users FOR INSERT WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY users_insert_3561e70_0 ON cora.users IS 'rebase:1917481542fb7b164f3132916c85fc43280e93260d08bc6502e71346f0614bbb';
CREATE POLICY users_require_admin_write_delete ON cora.users AS RESTRICTIVE FOR DELETE USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_require_admin_write_delete ON cora.users IS 'rebase:712d7ab81231e82176971a7831a95edc16bae663458006be2d0c84357cb94d75';
CREATE POLICY users_require_admin_write_insert ON cora.users AS RESTRICTIVE FOR INSERT WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_require_admin_write_insert ON cora.users IS 'rebase:1cac6460599cd25b6bf49706712843dd08ff7120b822818de355d0fe564875e6';
CREATE POLICY users_require_admin_write_update ON cora.users AS RESTRICTIVE FOR UPDATE USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY users_require_admin_write_update ON cora.users IS 'rebase:350ae1ddb7517f905a8dce8b60a88c2d8f785693b739b41acda8ae6cb2b5c9d2';
CREATE POLICY users_select_5f32f06 ON cora.users FOR SELECT USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY users_select_5f32f06 ON cora.users IS 'rebase:3663266458e3f28cf47b7d08b51b664b942d9f245dcc5240c11b9418afb9ab85';
CREATE POLICY users_update_3561e70_1 ON cora.users FOR UPDATE USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))) WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY users_update_3561e70_1 ON cora.users IS 'rebase:af15e2a11f6135007d32aba38f1ed6061bdba996b16294eec3813cfeec9cee6e';
ALTER TABLE public.authors ENABLE ROW LEVEL SECURITY;
CREATE POLICY authors_default_admin_read ON public.authors FOR SELECT TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY authors_default_admin_read ON public.authors IS 'rebase:8712e8b3e2a591b83faa9d5577eff7dc7700c74fed724a3895d0f3d90edd4e39';
CREATE POLICY authors_default_admin_read_ar_58ab3697 ON public.authors FOR SELECT TO cora_admin_request USING (true);
COMMENT ON POLICY authors_default_admin_read_ar_58ab3697 ON public.authors IS 'rebase:ac12a31d6f4e23554a897fed862e094e9ba526836e86a1039c91ab69e11f7a19';
CREATE POLICY authors_default_admin_write_delete ON public.authors FOR DELETE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY authors_default_admin_write_delete ON public.authors IS 'rebase:68bacffb20423778790a763d3ee51bc48df5d8425f27b50cbccc9d0ca769ffe6';
CREATE POLICY authors_default_admin_write_delete_ar_a8ded2de ON public.authors FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY authors_default_admin_write_delete_ar_a8ded2de ON public.authors IS 'rebase:5b077fda06005291a1513c96dd64f1a9f1f8af8f9408f4ddb1f522d256dcb011';
CREATE POLICY authors_default_admin_write_insert ON public.authors FOR INSERT TO cora_admin WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY authors_default_admin_write_insert ON public.authors IS 'rebase:ff9f656382713bea4d3aa3fae93d8d4f1ef4fcd56ad3f2f4bebeac4fc8e51907';
CREATE POLICY authors_default_admin_write_insert_ar_14e16377 ON public.authors FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY authors_default_admin_write_insert_ar_14e16377 ON public.authors IS 'rebase:7c977d6b586ebd72c48229858e8ae4f5c200d3fdc29355496de494fd85356bf7';
CREATE POLICY authors_default_admin_write_update ON public.authors FOR UPDATE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY authors_default_admin_write_update ON public.authors IS 'rebase:649ea56889ca9c284a55ae1c95e34efabfa61c5421059c56ab1f3f71e755ec6d';
CREATE POLICY authors_default_admin_write_update_ar_60af55bd ON public.authors FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY authors_default_admin_write_update_ar_60af55bd ON public.authors IS 'rebase:a0d75fa3225a0f2051e06f71bc2655a5a828d38955e0c3993d0e9803ce47daee';
CREATE POLICY authors_delete_3561e70_2 ON public.authors FOR DELETE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY authors_delete_3561e70_2 ON public.authors IS 'rebase:d2e078dac53da970b410e3e8b772c0423fba7988674212baa80ffa24dbb3fa32';
CREATE POLICY authors_delete_3561e70_2_ar_16f81a8f ON public.authors FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY authors_delete_3561e70_2_ar_16f81a8f ON public.authors IS 'rebase:1b7818961a135d229b0443ff2a877e75e3a75f258b5df3f9ce0c411c171c8b56';
CREATE POLICY authors_insert_3561e70_0 ON public.authors FOR INSERT TO cora_admin WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY authors_insert_3561e70_0 ON public.authors IS 'rebase:f4e8d2cb55c680ab3406584c09baa7a8e67d4b0b67850d62de6871a2f9676e22';
CREATE POLICY authors_insert_3561e70_0_ar_95941ca6 ON public.authors FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY authors_insert_3561e70_0_ar_95941ca6 ON public.authors IS 'rebase:66f7499f6c6eaf8abdf0fe750530edee930e566f876f9c5cf9ed308b01d7cbc1';
CREATE POLICY authors_select_841c287 ON public.authors FOR SELECT USING (true);
COMMENT ON POLICY authors_select_841c287 ON public.authors IS 'rebase:62b71253c357ff82f6ac6c81bcedeb381563a53b776ff58c108aef1c6a849333';
CREATE POLICY authors_update_3561e70_1 ON public.authors FOR UPDATE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))) WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY authors_update_3561e70_1 ON public.authors IS 'rebase:47bbfe614dcfa0127d3ae3dc3b124fad21664ac1cecb65d717db67c370617da1';
CREATE POLICY authors_update_3561e70_1_ar_d4f8a3ee ON public.authors FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY authors_update_3561e70_1_ar_d4f8a3ee ON public.authors IS 'rebase:d2f92e066b75bb5eb752aff7d12331ae24c7d985639c0805e1268a28055a9161';
ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;
CREATE POLICY posts_default_admin_read ON public.posts FOR SELECT TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_default_admin_read ON public.posts IS 'rebase:860d00081020aabb1f44589cafe468c497b74a892bbc0e4a93cbb0bc1c98782a';
CREATE POLICY posts_default_admin_read_ar_99f56e3b ON public.posts FOR SELECT TO cora_admin_request USING (true);
COMMENT ON POLICY posts_default_admin_read_ar_99f56e3b ON public.posts IS 'rebase:7cc7df9a93477aab5ea633ed3a57986a5a436b62b7b90a72501b48add6d4aede';
CREATE POLICY posts_default_admin_write_delete ON public.posts FOR DELETE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_default_admin_write_delete ON public.posts IS 'rebase:67bd225601382122deb5c151c8274bd6559530ea2b02d028ddc0ae223a4e6109';
CREATE POLICY posts_default_admin_write_delete_ar_2461401c ON public.posts FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY posts_default_admin_write_delete_ar_2461401c ON public.posts IS 'rebase:5c6260661c816392db189e53de7a5d39e123298a5951ecb03bb1051e640ed5f5';
CREATE POLICY posts_default_admin_write_insert ON public.posts FOR INSERT TO cora_admin WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_default_admin_write_insert ON public.posts IS 'rebase:58ecbebee20dc5bc693ae2fe9fc6ad70878f9f9775285467bbfe976aa81e44f2';
CREATE POLICY posts_default_admin_write_insert_ar_013fffeb ON public.posts FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY posts_default_admin_write_insert_ar_013fffeb ON public.posts IS 'rebase:4437571f03ecb7e94c0f57c2da4a7403a89b866f22f47898fb542cbaf2a691f2';
CREATE POLICY posts_default_admin_write_update ON public.posts FOR UPDATE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_default_admin_write_update ON public.posts IS 'rebase:9e88ed78b0982cd3326e6a34ed4d316a3cd6c25adb61279a6947badb3d5e9fb7';
CREATE POLICY posts_default_admin_write_update_ar_3d716296 ON public.posts FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY posts_default_admin_write_update_ar_3d716296 ON public.posts IS 'rebase:38e848c779de9c7b1a8126b990009a541325ec1e251f71a06828162efcf9ba30';
CREATE POLICY posts_delete_3561e70_2 ON public.posts FOR DELETE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY posts_delete_3561e70_2 ON public.posts IS 'rebase:e2c82ceb4f6d47db6776931cf5187d5dc7dfd3a7177273ea3a5ec5e0d6e3f6ae';
CREATE POLICY posts_delete_3561e70_2_ar_da0cd5d9 ON public.posts FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY posts_delete_3561e70_2_ar_da0cd5d9 ON public.posts IS 'rebase:3337796c21617135612088b267c76cc30c127cc7c43b9cc5f5770881efe5dba2';
CREATE POLICY posts_insert_3561e70_0 ON public.posts FOR INSERT TO cora_admin WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY posts_insert_3561e70_0 ON public.posts IS 'rebase:be95ad19822c91cba4917ed04af635fc9e06f37d3a5602430ea28303dc7c2741';
CREATE POLICY posts_insert_3561e70_0_ar_783e895d ON public.posts FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY posts_insert_3561e70_0_ar_783e895d ON public.posts IS 'rebase:b7e487a9b405ef08ec809c04a98cd6d4f11c0d896b28bc7e596f08f5145ffcb6';
CREATE POLICY posts_select_6264b4d ON public.posts FOR SELECT USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['editor'::text])));
COMMENT ON POLICY posts_select_6264b4d ON public.posts IS 'rebase:7cc1dfaada2cee134d4bec6a5bbe1592a2fa484e57c5d916d660a0aff893c4ae';
CREATE POLICY posts_select_f2fe10c ON public.posts FOR SELECT USING ((status = 'published'::public.posts_status));
COMMENT ON POLICY posts_select_f2fe10c ON public.posts IS 'rebase:ab23e54a59bc3c1ff94b23118f7d5626faf71a7065d7b9eacd8b9e66d33b3726';
ALTER TABLE public.posts_tags ENABLE ROW LEVEL SECURITY;
CREATE POLICY posts_tags_default_admin_read ON public.posts_tags FOR SELECT TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_tags_default_admin_read ON public.posts_tags IS 'rebase:6b929996d0c512ee45a2ec7fbe25231471cc76f438ed46ad9da8d5980dd28a37';
CREATE POLICY posts_tags_default_admin_read_ar_79398cd8 ON public.posts_tags FOR SELECT TO cora_admin_request USING (true);
COMMENT ON POLICY posts_tags_default_admin_read_ar_79398cd8 ON public.posts_tags IS 'rebase:85bd8c9ca90695cee5a3a88c10674aa82a7b2f7a95383a7ad26cfd17005ba520';
CREATE POLICY posts_tags_default_admin_write_delete ON public.posts_tags FOR DELETE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_tags_default_admin_write_delete ON public.posts_tags IS 'rebase:ee121be9a689c6ac7f7b1ece66019353a299744903b7ca1dd0ac086e43ce4dd3';
CREATE POLICY posts_tags_default_admin_write_delete_ar_b4d576aa ON public.posts_tags FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY posts_tags_default_admin_write_delete_ar_b4d576aa ON public.posts_tags IS 'rebase:e5f3b632d9ad126768d711942979639f185045b86cf1db4ac709b72b23a70323';
CREATE POLICY posts_tags_default_admin_write_insert ON public.posts_tags FOR INSERT TO cora_admin WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_tags_default_admin_write_insert ON public.posts_tags IS 'rebase:a6ef72b2da0aa73136a4466f3b1b53f314eb1069385728300fe3c5a070ef9b5b';
CREATE POLICY posts_tags_default_admin_write_insert_ar_c13fc632 ON public.posts_tags FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY posts_tags_default_admin_write_insert_ar_c13fc632 ON public.posts_tags IS 'rebase:ebcb0004442a4ee2bd8ea0baa5b815a3cad65440d3463f4630c53f25d315a699';
CREATE POLICY posts_tags_default_admin_write_update ON public.posts_tags FOR UPDATE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY posts_tags_default_admin_write_update ON public.posts_tags IS 'rebase:13c0fb1388e2d0c81e887a43030f154be38dbf3a6177e18f608a8d611baccc1b';
CREATE POLICY posts_tags_default_admin_write_update_ar_a0915f75 ON public.posts_tags FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY posts_tags_default_admin_write_update_ar_a0915f75 ON public.posts_tags IS 'rebase:6b614976c3cbf0ec69e7de084600867dea4c440a5a44198489b53d215a82520f';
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
COMMENT ON POLICY posts_update_3561e70_1 ON public.posts IS 'rebase:26dcd676315c8b95cf8906f2431ff05820e6fc1de95d41bc028464f37b780a04';
CREATE POLICY posts_update_3561e70_1_ar_6f223089 ON public.posts FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY posts_update_3561e70_1_ar_6f223089 ON public.posts IS 'rebase:04c4bd88b0017fbf6a756e641577bdafe6d2b98ff33a9340efc6753d722d06ff';
ALTER TABLE public.tags ENABLE ROW LEVEL SECURITY;
CREATE POLICY tags_default_admin_read ON public.tags FOR SELECT TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY tags_default_admin_read ON public.tags IS 'rebase:fcba502a4cb69c330f58ed1836e522691f2f1885ba7f4d794ccd6733ed1ce6a9';
CREATE POLICY tags_default_admin_read_ar_8bb5294e ON public.tags FOR SELECT TO cora_admin_request USING (true);
COMMENT ON POLICY tags_default_admin_read_ar_8bb5294e ON public.tags IS 'rebase:0c9a799fd563b5c4c8750e3cb6d735bb02f10113402c43dfbb3f4a6dd9722441';
CREATE POLICY tags_default_admin_write_delete ON public.tags FOR DELETE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY tags_default_admin_write_delete ON public.tags IS 'rebase:69298a0474decc364f5059cca064c1bca268494ccc468e8dd4a01b15c8bb90ac';
CREATE POLICY tags_default_admin_write_delete_ar_a9150697 ON public.tags FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY tags_default_admin_write_delete_ar_a9150697 ON public.tags IS 'rebase:74f007085d1747a49a91c090afa35382bb2bf4023305c0f19baabb534a5185b3';
CREATE POLICY tags_default_admin_write_insert ON public.tags FOR INSERT TO cora_admin WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY tags_default_admin_write_insert ON public.tags IS 'rebase:0bf636758a7b88f4c1ead0920a3c96b19823d0a0b8d3e5ed21a7d0a28d7a084c';
CREATE POLICY tags_default_admin_write_insert_ar_aa55f68d ON public.tags FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY tags_default_admin_write_insert_ar_aa55f68d ON public.tags IS 'rebase:061a7b64b4ee35bb3b621b9bdad66d2d2df7b96f8cdf1c12ac30aacf60699fb4';
CREATE POLICY tags_default_admin_write_update ON public.tags FOR UPDATE TO cora_admin USING (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])))) WITH CHECK (( SELECT ((cora.uid() IS NULL) OR (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))));
COMMENT ON POLICY tags_default_admin_write_update ON public.tags IS 'rebase:2ca7de66069dd96c2ac4f865b889d5a99c516852e35137aa0348e4ca86c0b8bc';
CREATE POLICY tags_default_admin_write_update_ar_fcba2204 ON public.tags FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY tags_default_admin_write_update_ar_fcba2204 ON public.tags IS 'rebase:e9ca579a872485689282b10b7618654769e4c89e73c579d4a0dcd5b807faa513';
CREATE POLICY tags_delete_3561e70_2 ON public.tags FOR DELETE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY tags_delete_3561e70_2 ON public.tags IS 'rebase:573d93ee4ff03ab12c741c5ec9350c2badecd866a1963ae05469bd71ab55da2d';
CREATE POLICY tags_delete_3561e70_2_ar_401cd4a9 ON public.tags FOR DELETE TO cora_admin_request USING (true);
COMMENT ON POLICY tags_delete_3561e70_2_ar_401cd4a9 ON public.tags IS 'rebase:c2001313896e0276278a7df0031c684e5672991d8ee3a7245d825a31ef41b0ad';
CREATE POLICY tags_insert_3561e70_0 ON public.tags FOR INSERT TO cora_admin WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY tags_insert_3561e70_0 ON public.tags IS 'rebase:88433032e5667c16a5d53c73ab51934ce5851e08a447a1faebbf03da30d23e78';
CREATE POLICY tags_insert_3561e70_0_ar_e8006c2a ON public.tags FOR INSERT TO cora_admin_request WITH CHECK (true);
COMMENT ON POLICY tags_insert_3561e70_0_ar_e8006c2a ON public.tags IS 'rebase:10eb99fd83eb5dc24a40ddeee7233901db0ffc9b0df670bdbb661d4ed4811a0f';
CREATE POLICY tags_select_841c287 ON public.tags FOR SELECT USING (true);
COMMENT ON POLICY tags_select_841c287 ON public.tags IS 'rebase:20c6abc9a7b7495453e8d9004b3b837c4f3a1cdabe88a9cb00fd368ca89d5f90';
CREATE POLICY tags_update_3561e70_1 ON public.tags FOR UPDATE TO cora_admin USING (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text]))) WITH CHECK (( SELECT (string_to_array(cora.roles(), ','::text) && ARRAY['admin'::text])));
COMMENT ON POLICY tags_update_3561e70_1 ON public.tags IS 'rebase:3104a92a07b12debd4067e5055116ce66a32f59254bdf92078a20e973306bb53';
CREATE POLICY tags_update_3561e70_1_ar_f575070b ON public.tags FOR UPDATE TO cora_admin_request USING (true) WITH CHECK (true);
COMMENT ON POLICY tags_update_3561e70_1_ar_f575070b ON public.tags IS 'rebase:739731c8cf8c0529cac5f69f61be8d9434e62c57142fa959e87da69972950298';
GRANT USAGE ON SCHEMA cora TO cora_user;
GRANT USAGE ON SCHEMA public TO cora_user;
GRANT USAGE ON SCHEMA rebase TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE cora.users TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.authors TO cora_user;
GRANT SELECT,USAGE ON SEQUENCE public.authors_id_seq TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.posts TO cora_user;
GRANT SELECT,USAGE ON SEQUENCE public.posts_id_seq TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.posts_tags TO cora_user;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tags TO cora_user;
GRANT SELECT,USAGE ON SEQUENCE public.tags_id_seq TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA cora GRANT SELECT,USAGE ON SEQUENCES TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA cora GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,USAGE ON SEQUENCES TO cora_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO cora_user;
CREATE EVENT TRIGGER rebase_schema_change_ddl ON ddl_command_end
         WHEN TAG IN ('CREATE TABLE', 'ALTER TABLE', 'DROP TABLE', 'CREATE VIEW', 'DROP VIEW', 'CREATE POLICY', 'ALTER POLICY', 'DROP POLICY', 'CREATE INDEX', 'DROP INDEX', 'CREATE TYPE', 'ALTER TYPE', 'DROP TYPE')
   EXECUTE FUNCTION cora.notify_schema_change();
