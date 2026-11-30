-- Recorded by tooling/scripts/record-boot-baseline.mts from @corabase/server-postgres v0.39.0
-- (auth schema version 2). A record of what that release's boot left behind:
-- do not hand-edit.

--
-- PostgreSQL database dump
--


-- Dumped from database version 18.7
-- Dumped by pg_dump version 18.7

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: SCHEMA "public"; Type: COMMENT; Schema: -; Owner: pg_database_owner
--

COMMENT ON SCHEMA "public" IS 'standard public schema';


--
-- Name: rebase; Type: SCHEMA; Schema: -; Owner: app
--

CREATE SCHEMA "rebase";


ALTER SCHEMA "rebase" OWNER TO "app";

--
-- Name: is_admin(); Type: FUNCTION; Schema: public; Owner: app
--

CREATE FUNCTION "public"."is_admin"() RETURNS boolean
    LANGUAGE "sql" STABLE
    AS $$
        SELECT string_to_array(rebase.roles(), ',') && ARRAY['admin']
    $$;


ALTER FUNCTION "public"."is_admin"() OWNER TO "app";

--
-- Name: my_uid(); Type: FUNCTION; Schema: public; Owner: app
--

CREATE FUNCTION "public"."my_uid"() RETURNS "text"
    LANGUAGE "sql" STABLE
    AS $$SELECT rebase.uid()$$;


ALTER FUNCTION "public"."my_uid"() OWNER TO "app";

--
-- Name: is_anonymous(); Type: FUNCTION; Schema: rebase; Owner: app
--

CREATE FUNCTION "rebase"."is_anonymous"() RETURNS boolean
    LANGUAGE "sql" STABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(NULLIF(current_setting('app.is_anonymous', true), ''), 'false')::boolean;
$$;


ALTER FUNCTION "rebase"."is_anonymous"() OWNER TO "app";

--
-- Name: jwt(); Type: FUNCTION; Schema: rebase; Owner: app
--

CREATE FUNCTION "rebase"."jwt"() RETURNS "jsonb"
    LANGUAGE "sql" STABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(
        NULLIF(current_setting('app.jwt', true), ''),
        '{}'
    )::jsonb;
$$;


ALTER FUNCTION "rebase"."jwt"() OWNER TO "app";

--
-- Name: notify_schema_change(); Type: FUNCTION; Schema: rebase; Owner: app
--

CREATE FUNCTION "rebase"."notify_schema_change"() RETURNS "event_trigger"
    LANGUAGE "plpgsql"
    AS $$
            BEGIN
                PERFORM pg_notify(
                    'rebase_schema_changed',
                    json_build_object('tag', tg_tag, 'ts', extract(epoch from now()))::text
                );
            END;
            $$;


ALTER FUNCTION "rebase"."notify_schema_change"() OWNER TO "app";

--
-- Name: rebase_cdc_notify(); Type: FUNCTION; Schema: rebase; Owner: app
--

CREATE FUNCTION "rebase"."rebase_cdc_notify"() RETURNS "trigger"
    LANGUAGE "plpgsql"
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


ALTER FUNCTION "rebase"."rebase_cdc_notify"() OWNER TO "app";

--
-- Name: rebase_cdc_notify_statement(); Type: FUNCTION; Schema: rebase; Owner: app
--

CREATE FUNCTION "rebase"."rebase_cdc_notify_statement"() RETURNS "trigger"
    LANGUAGE "plpgsql"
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


ALTER FUNCTION "rebase"."rebase_cdc_notify_statement"() OWNER TO "app";

--
-- Name: roles(); Type: FUNCTION; Schema: rebase; Owner: app
--

CREATE FUNCTION "rebase"."roles"() RETURNS "text"
    LANGUAGE "sql" STABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(NULLIF(current_setting('app.user_roles', true), ''), '');
$$;


ALTER FUNCTION "rebase"."roles"() OWNER TO "app";

--
-- Name: set_updated_at(); Type: FUNCTION; Schema: rebase; Owner: app
--

CREATE FUNCTION "rebase"."set_updated_at"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
    NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[0], now()));
    RETURN NEW;
END;
$$;


ALTER FUNCTION "rebase"."set_updated_at"() OWNER TO "app";

--
-- Name: uid(); Type: FUNCTION; Schema: rebase; Owner: app
--

CREATE FUNCTION "rebase"."uid"() RETURNS "text"
    LANGUAGE "sql" STABLE PARALLEL SAFE
    AS $$
    SELECT COALESCE(
        NULLIF(current_setting('app.uid', true), ''),
        NULLIF(current_setting('app.user_id', true), '')
    );
$$;


ALTER FUNCTION "rebase"."uid"() OWNER TO "app";

SET default_tablespace = '';

SET default_table_access_method = "heap";

--
-- Name: notes; Type: TABLE; Schema: public; Owner: app
--

CREATE TABLE "public"."notes" (
    "id" integer NOT NULL,
    "body" "text" NOT NULL,
    "updated_at" timestamp with time zone
);


ALTER TABLE "public"."notes" OWNER TO "app";

--
-- Name: notes_id_seq; Type: SEQUENCE; Schema: public; Owner: app
--

CREATE SEQUENCE "public"."notes_id_seq"
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE "public"."notes_id_seq" OWNER TO "app";

--
-- Name: notes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: app
--

ALTER SEQUENCE "public"."notes_id_seq" OWNED BY "public"."notes"."id";


--
-- Name: songs; Type: TABLE; Schema: public; Owner: app
--

CREATE TABLE "public"."songs" (
    "id" integer NOT NULL,
    "owner_id" "text" NOT NULL,
    "title" "text" NOT NULL
);


ALTER TABLE "public"."songs" OWNER TO "app";

--
-- Name: songs_id_seq; Type: SEQUENCE; Schema: public; Owner: app
--

CREATE SEQUENCE "public"."songs_id_seq"
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE "public"."songs_id_seq" OWNER TO "app";

--
-- Name: songs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: app
--

ALTER SEQUENCE "public"."songs_id_seq" OWNED BY "public"."songs"."id";


--
-- Name: api_keys; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."api_keys" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "name" "text" NOT NULL,
    "kind" "text" DEFAULT 'service'::"text" NOT NULL,
    "key_prefix" "text" NOT NULL,
    "key_hash" "text" NOT NULL,
    "scopes" "jsonb",
    "roles" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "owner_uid" "text",
    "rate_limit" integer,
    "created_by" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "last_used_at" timestamp with time zone,
    "expires_at" timestamp with time zone,
    "revoked_at" timestamp with time zone
);


ALTER TABLE "rebase"."api_keys" OWNER TO "app";

--
-- Name: app_config; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."app_config" (
    "key" "text" NOT NULL,
    "value" "jsonb" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "rebase"."app_config" OWNER TO "app";

--
-- Name: cron_claims; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."cron_claims" (
    "job_id" "text" NOT NULL,
    "slot" timestamp with time zone NOT NULL,
    "claimed_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "rebase"."cron_claims" OWNER TO "app";

--
-- Name: cron_job_state; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."cron_job_state" (
    "job_id" "text" NOT NULL,
    "enabled" boolean,
    "updated_at" timestamp with time zone,
    "updated_by" "text",
    "running_until" timestamp with time zone,
    "running_by" "text",
    "total_runs" bigint DEFAULT 0 NOT NULL,
    "total_failures" bigint DEFAULT 0 NOT NULL,
    "last_run_at" timestamp with time zone,
    "last_duration_ms" integer,
    "last_success" boolean,
    "last_error" "text"
);


ALTER TABLE "rebase"."cron_job_state" OWNER TO "app";

--
-- Name: cron_jobs; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."cron_jobs" (
    "id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "schedule" "text" NOT NULL,
    "timezone" "text" DEFAULT 'UTC'::"text" NOT NULL,
    "kind" "text" NOT NULL,
    "config" "jsonb" NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "cron_jobs_kind_check" CHECK (("kind" = ANY (ARRAY['http'::"text", 'sql'::"text"])))
);


ALTER TABLE "rebase"."cron_jobs" OWNER TO "app";

--
-- Name: cron_logs; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."cron_logs" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "job_id" "text" NOT NULL,
    "started_at" timestamp with time zone NOT NULL,
    "finished_at" timestamp with time zone NOT NULL,
    "duration_ms" integer NOT NULL,
    "success" boolean DEFAULT true NOT NULL,
    "error" "text",
    "result" "jsonb",
    "logs" "jsonb",
    "manual" boolean DEFAULT false NOT NULL,
    "counted" boolean
);


ALTER TABLE "rebase"."cron_logs" OWNER TO "app";

--
-- Name: magic_link_tokens; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."magic_link_tokens" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "uid" "uuid" NOT NULL,
    "token_hash" "text" NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "used_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "rebase"."magic_link_tokens" OWNER TO "app";

--
-- Name: metric_samples; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."metric_samples" (
    "at" timestamp with time zone NOT NULL,
    "series" "text" NOT NULL,
    "instance" "text" NOT NULL,
    "value" double precision NOT NULL
);


ALTER TABLE "rebase"."metric_samples" OWNER TO "app";

--
-- Name: mfa_challenges; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."mfa_challenges" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "factor_id" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "verified_at" timestamp with time zone,
    "ip_address" "text",
    "attempts" integer DEFAULT 0 NOT NULL,
    "expires_at" timestamp with time zone NOT NULL
);


ALTER TABLE "rebase"."mfa_challenges" OWNER TO "app";

--
-- Name: mfa_factors; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."mfa_factors" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "uid" "uuid" NOT NULL,
    "factor_type" "text" DEFAULT 'totp'::"text" NOT NULL,
    "secret_encrypted" "text" NOT NULL,
    "friendly_name" "text",
    "verified" boolean DEFAULT false,
    "last_used_counter" bigint,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "rebase"."mfa_factors" OWNER TO "app";

--
-- Name: password_reset_tokens; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."password_reset_tokens" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "uid" "uuid" NOT NULL,
    "token_hash" "text" NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "used_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "rebase"."password_reset_tokens" OWNER TO "app";

--
-- Name: recovery_codes; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."recovery_codes" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "uid" "uuid" NOT NULL,
    "code_hash" "text" NOT NULL,
    "used_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "rebase"."recovery_codes" OWNER TO "app";

--
-- Name: refresh_tokens; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."refresh_tokens" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "uid" "uuid" NOT NULL,
    "session_id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "token_hash" "text" NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "revoked" boolean DEFAULT false NOT NULL,
    "rotated_at" timestamp with time zone,
    "session_started_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "user_agent" "text",
    "ip_address" "text",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "aal" "text",
    "method" "text"
);


ALTER TABLE "rebase"."refresh_tokens" OWNER TO "app";

--
-- Name: roles; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."roles" (
    "name" "text" NOT NULL,
    "description" "text",
    "scopes" "text"[] DEFAULT ARRAY[]::"text"[] NOT NULL,
    "is_default" boolean DEFAULT false NOT NULL,
    "assignable" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "rebase"."roles" OWNER TO "app";

--
-- Name: schema_meta; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."schema_meta" (
    "key" "text" NOT NULL,
    "value" "text" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "rebase"."schema_meta" OWNER TO "app";

--
-- Name: storage_policies; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."storage_policies" (
    "id" "text" NOT NULL,
    "bucket" "text" DEFAULT 'default'::"text" NOT NULL,
    "name" "text" NOT NULL,
    "path_pattern" "text" NOT NULL,
    "operations" "text"[] DEFAULT ARRAY['read'::"text", 'write'::"text", 'delete'::"text", 'list'::"text"] NOT NULL,
    "rule" "jsonb" NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "priority" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "rebase"."storage_policies" OWNER TO "app";

--
-- Name: table_meta; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."table_meta" (
    "schema_name" "text" DEFAULT 'public'::"text" NOT NULL,
    "table_name" "text" NOT NULL,
    "slug" "text",
    "exposed" boolean DEFAULT true NOT NULL,
    "description" "text",
    "soft_delete_column" "text",
    "history_enabled" boolean DEFAULT false NOT NULL,
    "tenant_column" "text",
    "tenant_source" "jsonb",
    "tenant_bypass_roles" "text"[] DEFAULT ARRAY['admin'::"text"] NOT NULL,
    "search_config" "jsonb",
    "column_access" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "column_storage" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "private_columns" "text"[] DEFAULT ARRAY[]::"text"[] NOT NULL,
    "readonly_columns" "text"[] DEFAULT ARRAY[]::"text"[] NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "rebase"."table_meta" OWNER TO "app";

--
-- Name: ui_preferences; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."ui_preferences" (
    "scope" "text" NOT NULL,
    "owner" "text" DEFAULT ''::"text" NOT NULL,
    "table_slug" "text" NOT NULL,
    "preferences" "jsonb" NOT NULL,
    "updated_by" "text",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "ui_preferences_scope_check" CHECK (("scope" = ANY (ARRAY['workspace'::"text", 'user'::"text"])))
);


ALTER TABLE "rebase"."ui_preferences" OWNER TO "app";

--
-- Name: user_identities; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."user_identities" (
    "id" "text" DEFAULT ("gen_random_uuid"())::"text" NOT NULL,
    "uid" "uuid" NOT NULL,
    "provider" "text" NOT NULL,
    "provider_id" "text" NOT NULL,
    "profile_data" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "rebase"."user_identities" OWNER TO "app";

--
-- Name: users; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."users" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "email" "text" NOT NULL,
    "display_name" "text",
    "roles" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "password_hash" "text",
    "email_verified" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "photo_url" "text",
    "email_verification_token" "text",
    "email_verification_sent_at" timestamp with time zone,
    "is_anonymous" boolean DEFAULT false NOT NULL,
    "metadata" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "tokens_valid_after" timestamp with time zone,
    "disabled_at" timestamp with time zone,
    "pending_email" "text",
    "email_change_token" "text",
    "email_change_sent_at" timestamp with time zone
);


ALTER TABLE "rebase"."users" OWNER TO "app";

--
-- Name: webhooks; Type: TABLE; Schema: rebase; Owner: app
--

CREATE TABLE "rebase"."webhooks" (
    "id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "table_slug" "text" NOT NULL,
    "events" "text"[] NOT NULL,
    "url" "text" NOT NULL,
    "secret" "text",
    "headers" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "rebase"."webhooks" OWNER TO "app";

--
-- Name: notes id; Type: DEFAULT; Schema: public; Owner: app
--

ALTER TABLE ONLY "public"."notes" ALTER COLUMN "id" SET DEFAULT "nextval"('"public"."notes_id_seq"'::"regclass");


--
-- Name: songs id; Type: DEFAULT; Schema: public; Owner: app
--

ALTER TABLE ONLY "public"."songs" ALTER COLUMN "id" SET DEFAULT "nextval"('"public"."songs_id_seq"'::"regclass");


--
-- Data for Name: notes; Type: TABLE DATA; Schema: public; Owner: app
--

COPY "public"."notes" ("id", "body", "updated_at") FROM stdin;
1	hello	\N
2	world	\N
\.


--
-- Data for Name: songs; Type: TABLE DATA; Schema: public; Owner: app
--

COPY "public"."songs" ("id", "owner_id", "title") FROM stdin;
1	00000000-0000-4000-8000-00000000000a	Ada one
2	00000000-0000-4000-8000-00000000000a	Ada two
3	00000000-0000-4000-8000-00000000000b	Bob one
\.


--
-- Data for Name: api_keys; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."api_keys" ("id", "name", "kind", "key_prefix", "key_hash", "scopes", "roles", "owner_uid", "rate_limit", "created_by", "created_at", "updated_at", "last_used_at", "expires_at", "revoked_at") FROM stdin;
\.


--
-- Data for Name: app_config; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."app_config" ("key", "value", "updated_at") FROM stdin;
\.


--
-- Data for Name: cron_claims; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."cron_claims" ("job_id", "slot", "claimed_at") FROM stdin;
rebase:auth:expired-tokens	2026-11-30 23:00:00+00	2026-11-30 23:52:11.200315+00
\.


--
-- Data for Name: cron_job_state; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."cron_job_state" ("job_id", "enabled", "updated_at", "updated_by", "running_until", "running_by", "total_runs", "total_failures", "last_run_at", "last_duration_ms", "last_success", "last_error") FROM stdin;
\.


--
-- Data for Name: cron_jobs; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."cron_jobs" ("id", "name", "schedule", "timezone", "kind", "config", "enabled", "created_at", "updated_at") FROM stdin;
\.


--
-- Data for Name: cron_logs; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."cron_logs" ("id", "job_id", "started_at", "finished_at", "duration_ms", "success", "error", "result", "logs", "manual", "counted") FROM stdin;
\.


--
-- Data for Name: magic_link_tokens; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."magic_link_tokens" ("id", "uid", "token_hash", "expires_at", "used_at", "created_at") FROM stdin;
\.


--
-- Data for Name: metric_samples; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."metric_samples" ("at", "series", "instance", "value") FROM stdin;
2026-11-30 23:52:00+00	memory_bytes	pid-39235	246349824
\.


--
-- Data for Name: mfa_challenges; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."mfa_challenges" ("id", "factor_id", "created_at", "verified_at", "ip_address", "attempts", "expires_at") FROM stdin;
\.


--
-- Data for Name: mfa_factors; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."mfa_factors" ("id", "uid", "factor_type", "secret_encrypted", "friendly_name", "verified", "last_used_counter", "created_at", "updated_at") FROM stdin;
\.


--
-- Data for Name: password_reset_tokens; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."password_reset_tokens" ("id", "uid", "token_hash", "expires_at", "used_at", "created_at") FROM stdin;
\.


--
-- Data for Name: recovery_codes; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."recovery_codes" ("id", "uid", "code_hash", "used_at", "created_at") FROM stdin;
\.


--
-- Data for Name: refresh_tokens; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."refresh_tokens" ("id", "uid", "session_id", "token_hash", "expires_at", "revoked", "rotated_at", "session_started_at", "user_agent", "ip_address", "created_at", "aal", "method") FROM stdin;
1d93d061-e484-4cb6-8583-2202eb576249	00000000-0000-4000-8000-00000000000a	00000000-0000-4000-8000-0000000000f1	baseline-token-hash	2026-12-30 23:52:11.235086+00	f	\N	2026-11-30 23:52:11.235086+00	\N	\N	2026-11-30 23:52:11.235086+00	\N	\N
\.


--
-- Data for Name: roles; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."roles" ("name", "description", "scopes", "is_default", "assignable", "created_at", "updated_at") FROM stdin;
\.


--
-- Data for Name: schema_meta; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."schema_meta" ("key", "value", "updated_at") FROM stdin;
auth_schema_version	2	2026-11-30 23:52:10.786363+00
collections_schema_version	v2:53ec9942152f0791	2026-11-30 23:52:10.892407+00
\.


--
-- Data for Name: storage_policies; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."storage_policies" ("id", "bucket", "name", "path_pattern", "operations", "rule", "enabled", "priority", "created_at", "updated_at") FROM stdin;
\.


--
-- Data for Name: table_meta; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."table_meta" ("schema_name", "table_name", "slug", "exposed", "description", "soft_delete_column", "history_enabled", "tenant_column", "tenant_source", "tenant_bypass_roles", "search_config", "column_access", "column_storage", "private_columns", "readonly_columns", "updated_at") FROM stdin;
\.


--
-- Data for Name: ui_preferences; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."ui_preferences" ("scope", "owner", "table_slug", "preferences", "updated_by", "updated_at") FROM stdin;
\.


--
-- Data for Name: user_identities; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."user_identities" ("id", "uid", "provider", "provider_id", "profile_data", "created_at", "updated_at") FROM stdin;
\.


--
-- Data for Name: users; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."users" ("id", "email", "display_name", "roles", "password_hash", "email_verified", "created_at", "updated_at", "photo_url", "email_verification_token", "email_verification_sent_at", "is_anonymous", "metadata", "tokens_valid_after", "disabled_at", "pending_email", "email_change_token", "email_change_sent_at") FROM stdin;
00000000-0000-4000-8000-00000000000a	ada@example.com	Ada	{user}	\N	f	2026-11-30 23:52:11.22977+00	2026-11-30 23:52:11.22977+00	\N	\N	\N	f	{}	\N	\N	\N	\N	\N
00000000-0000-4000-8000-00000000000b	bob@example.com	Bob	{user}	\N	f	2026-11-30 23:52:11.22977+00	2026-11-30 23:52:11.22977+00	\N	\N	\N	f	{}	\N	\N	\N	\N	\N
00000000-0000-4000-8000-0000000000ad	root@example.com	Root	{admin}	\N	f	2026-11-30 23:52:11.22977+00	2026-11-30 23:52:11.22977+00	\N	\N	\N	f	{}	\N	\N	\N	\N	\N
\.


--
-- Data for Name: webhooks; Type: TABLE DATA; Schema: rebase; Owner: app
--

COPY "rebase"."webhooks" ("id", "name", "table_slug", "events", "url", "secret", "headers", "enabled", "created_at", "updated_at") FROM stdin;
\.


--
-- Name: notes_id_seq; Type: SEQUENCE SET; Schema: public; Owner: app
--

SELECT pg_catalog.setval('"public"."notes_id_seq"', 2, true);


--
-- Name: songs_id_seq; Type: SEQUENCE SET; Schema: public; Owner: app
--

SELECT pg_catalog.setval('"public"."songs_id_seq"', 3, true);


--
-- Name: notes notes_pkey; Type: CONSTRAINT; Schema: public; Owner: app
--

ALTER TABLE ONLY "public"."notes"
    ADD CONSTRAINT "notes_pkey" PRIMARY KEY ("id");


--
-- Name: songs songs_pkey; Type: CONSTRAINT; Schema: public; Owner: app
--

ALTER TABLE ONLY "public"."songs"
    ADD CONSTRAINT "songs_pkey" PRIMARY KEY ("id");


--
-- Name: api_keys api_keys_key_hash_key; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."api_keys"
    ADD CONSTRAINT "api_keys_key_hash_key" UNIQUE ("key_hash");


--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."api_keys"
    ADD CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id");


--
-- Name: app_config app_config_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."app_config"
    ADD CONSTRAINT "app_config_pkey" PRIMARY KEY ("key");


--
-- Name: cron_claims cron_claims_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."cron_claims"
    ADD CONSTRAINT "cron_claims_pkey" PRIMARY KEY ("job_id", "slot");


--
-- Name: cron_job_state cron_job_state_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."cron_job_state"
    ADD CONSTRAINT "cron_job_state_pkey" PRIMARY KEY ("job_id");


--
-- Name: cron_jobs cron_jobs_name_key; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."cron_jobs"
    ADD CONSTRAINT "cron_jobs_name_key" UNIQUE ("name");


--
-- Name: cron_jobs cron_jobs_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."cron_jobs"
    ADD CONSTRAINT "cron_jobs_pkey" PRIMARY KEY ("id");


--
-- Name: cron_logs cron_logs_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."cron_logs"
    ADD CONSTRAINT "cron_logs_pkey" PRIMARY KEY ("id");


--
-- Name: magic_link_tokens magic_link_tokens_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."magic_link_tokens"
    ADD CONSTRAINT "magic_link_tokens_pkey" PRIMARY KEY ("id");


--
-- Name: magic_link_tokens magic_link_tokens_token_hash_key; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."magic_link_tokens"
    ADD CONSTRAINT "magic_link_tokens_token_hash_key" UNIQUE ("token_hash");


--
-- Name: metric_samples metric_samples_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."metric_samples"
    ADD CONSTRAINT "metric_samples_pkey" PRIMARY KEY ("series", "instance", "at");


--
-- Name: mfa_challenges mfa_challenges_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."mfa_challenges"
    ADD CONSTRAINT "mfa_challenges_pkey" PRIMARY KEY ("id");


--
-- Name: mfa_factors mfa_factors_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."mfa_factors"
    ADD CONSTRAINT "mfa_factors_pkey" PRIMARY KEY ("id");


--
-- Name: password_reset_tokens password_reset_tokens_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."password_reset_tokens"
    ADD CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id");


--
-- Name: password_reset_tokens password_reset_tokens_token_hash_key; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."password_reset_tokens"
    ADD CONSTRAINT "password_reset_tokens_token_hash_key" UNIQUE ("token_hash");


--
-- Name: recovery_codes recovery_codes_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."recovery_codes"
    ADD CONSTRAINT "recovery_codes_pkey" PRIMARY KEY ("id");


--
-- Name: refresh_tokens refresh_tokens_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."refresh_tokens"
    ADD CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id");


--
-- Name: refresh_tokens refresh_tokens_token_hash_key; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."refresh_tokens"
    ADD CONSTRAINT "refresh_tokens_token_hash_key" UNIQUE ("token_hash");


--
-- Name: roles roles_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."roles"
    ADD CONSTRAINT "roles_pkey" PRIMARY KEY ("name");


--
-- Name: schema_meta schema_meta_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."schema_meta"
    ADD CONSTRAINT "schema_meta_pkey" PRIMARY KEY ("key");


--
-- Name: storage_policies storage_policies_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."storage_policies"
    ADD CONSTRAINT "storage_policies_pkey" PRIMARY KEY ("id");


--
-- Name: table_meta table_meta_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."table_meta"
    ADD CONSTRAINT "table_meta_pkey" PRIMARY KEY ("schema_name", "table_name");


--
-- Name: ui_preferences ui_preferences_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."ui_preferences"
    ADD CONSTRAINT "ui_preferences_pkey" PRIMARY KEY ("scope", "owner", "table_slug");


--
-- Name: user_identities user_identities_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."user_identities"
    ADD CONSTRAINT "user_identities_pkey" PRIMARY KEY ("id");


--
-- Name: user_identities user_identities_provider_provider_id_key; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."user_identities"
    ADD CONSTRAINT "user_identities_provider_provider_id_key" UNIQUE ("provider", "provider_id");


--
-- Name: users users_email_length_check; Type: CHECK CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE "rebase"."users"
    ADD CONSTRAINT "users_email_length_check" CHECK (("length"("email") <= 320)) NOT VALID;


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."users"
    ADD CONSTRAINT "users_pkey" PRIMARY KEY ("id");


--
-- Name: webhooks webhooks_pkey; Type: CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."webhooks"
    ADD CONSTRAINT "webhooks_pkey" PRIMARY KEY ("id");


--
-- Name: idx_api_keys_owner; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_api_keys_owner" ON "rebase"."api_keys" USING "btree" ("owner_uid") WHERE ("owner_uid" IS NOT NULL);


--
-- Name: idx_api_keys_prefix; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_api_keys_prefix" ON "rebase"."api_keys" USING "btree" ("key_prefix");


--
-- Name: idx_cron_logs_job; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_cron_logs_job" ON "rebase"."cron_logs" USING "btree" ("job_id", "started_at" DESC);


--
-- Name: idx_cron_logs_started; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_cron_logs_started" ON "rebase"."cron_logs" USING "btree" ("started_at");


--
-- Name: idx_cron_logs_uncounted; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_cron_logs_uncounted" ON "rebase"."cron_logs" USING "btree" ("job_id", "started_at" DESC) WHERE ("counted" IS NULL);


--
-- Name: idx_magic_link_tokens_user; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_magic_link_tokens_user" ON "rebase"."magic_link_tokens" USING "btree" ("uid");


--
-- Name: idx_mfa_challenges_factor; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_mfa_challenges_factor" ON "rebase"."mfa_challenges" USING "btree" ("factor_id");


--
-- Name: idx_mfa_factors_user; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_mfa_factors_user" ON "rebase"."mfa_factors" USING "btree" ("uid");


--
-- Name: idx_password_reset_tokens_user; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_password_reset_tokens_user" ON "rebase"."password_reset_tokens" USING "btree" ("uid");


--
-- Name: idx_recovery_codes_user; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_recovery_codes_user" ON "rebase"."recovery_codes" USING "btree" ("uid");


--
-- Name: idx_refresh_tokens_session; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_refresh_tokens_session" ON "rebase"."refresh_tokens" USING "btree" ("session_id");


--
-- Name: idx_refresh_tokens_user; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_refresh_tokens_user" ON "rebase"."refresh_tokens" USING "btree" ("uid");


--
-- Name: idx_user_identities_user; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "idx_user_identities_user" ON "rebase"."user_identities" USING "btree" ("uid");


--
-- Name: metric_samples_series_recent; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "metric_samples_series_recent" ON "rebase"."metric_samples" USING "btree" ("series", "at" DESC);


--
-- Name: users_email_change_token_idx; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "users_email_change_token_idx" ON "rebase"."users" USING "btree" ("email_change_token") WHERE ("email_change_token" IS NOT NULL);


--
-- Name: users_email_lower_key; Type: INDEX; Schema: rebase; Owner: app
--

CREATE UNIQUE INDEX "users_email_lower_key" ON "rebase"."users" USING "btree" ("lower"("email"));


--
-- Name: users_email_verification_token_idx; Type: INDEX; Schema: rebase; Owner: app
--

CREATE INDEX "users_email_verification_token_idx" ON "rebase"."users" USING "btree" ("email_verification_token") WHERE ("email_verification_token" IS NOT NULL);


--
-- Name: notes notes_touch; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "notes_touch" BEFORE UPDATE ON "public"."notes" FOR EACH ROW EXECUTE FUNCTION "rebase"."set_updated_at"('updated_at');


--
-- Name: notes rebase_cdc_delete; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "rebase_cdc_delete" AFTER DELETE ON "public"."notes" REFERENCING OLD TABLE AS "rebase_cdc_old" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: songs rebase_cdc_delete; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "rebase_cdc_delete" AFTER DELETE ON "public"."songs" REFERENCING OLD TABLE AS "rebase_cdc_old" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: notes rebase_cdc_insert; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "rebase_cdc_insert" AFTER INSERT ON "public"."notes" REFERENCING NEW TABLE AS "rebase_cdc_new" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: songs rebase_cdc_insert; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "rebase_cdc_insert" AFTER INSERT ON "public"."songs" REFERENCING NEW TABLE AS "rebase_cdc_new" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: notes rebase_cdc_truncate; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "rebase_cdc_truncate" AFTER TRUNCATE ON "public"."notes" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: songs rebase_cdc_truncate; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "rebase_cdc_truncate" AFTER TRUNCATE ON "public"."songs" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: notes rebase_cdc_update; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "rebase_cdc_update" AFTER UPDATE ON "public"."notes" REFERENCING NEW TABLE AS "rebase_cdc_new" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: songs rebase_cdc_update; Type: TRIGGER; Schema: public; Owner: app
--

CREATE TRIGGER "rebase_cdc_update" AFTER UPDATE ON "public"."songs" REFERENCING NEW TABLE AS "rebase_cdc_new" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: users rebase_cdc_delete; Type: TRIGGER; Schema: rebase; Owner: app
--

CREATE TRIGGER "rebase_cdc_delete" AFTER DELETE ON "rebase"."users" REFERENCING OLD TABLE AS "rebase_cdc_old" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: users rebase_cdc_insert; Type: TRIGGER; Schema: rebase; Owner: app
--

CREATE TRIGGER "rebase_cdc_insert" AFTER INSERT ON "rebase"."users" REFERENCING NEW TABLE AS "rebase_cdc_new" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: users rebase_cdc_truncate; Type: TRIGGER; Schema: rebase; Owner: app
--

CREATE TRIGGER "rebase_cdc_truncate" AFTER TRUNCATE ON "rebase"."users" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: users rebase_cdc_update; Type: TRIGGER; Schema: rebase; Owner: app
--

CREATE TRIGGER "rebase_cdc_update" AFTER UPDATE ON "rebase"."users" REFERENCING NEW TABLE AS "rebase_cdc_new" FOR EACH STATEMENT EXECUTE FUNCTION "rebase"."rebase_cdc_notify_statement"('id');


--
-- Name: users users_updated_at_touch; Type: TRIGGER; Schema: rebase; Owner: app
--

CREATE TRIGGER "users_updated_at_touch" BEFORE UPDATE ON "rebase"."users" FOR EACH ROW EXECUTE FUNCTION "rebase"."set_updated_at"('updated_at');


--
-- Name: magic_link_tokens magic_link_tokens_uid_fkey; Type: FK CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."magic_link_tokens"
    ADD CONSTRAINT "magic_link_tokens_uid_fkey" FOREIGN KEY ("uid") REFERENCES "rebase"."users"("id") ON DELETE CASCADE;


--
-- Name: mfa_challenges mfa_challenges_factor_id_fkey; Type: FK CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."mfa_challenges"
    ADD CONSTRAINT "mfa_challenges_factor_id_fkey" FOREIGN KEY ("factor_id") REFERENCES "rebase"."mfa_factors"("id") ON DELETE CASCADE;


--
-- Name: mfa_factors mfa_factors_uid_fkey; Type: FK CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."mfa_factors"
    ADD CONSTRAINT "mfa_factors_uid_fkey" FOREIGN KEY ("uid") REFERENCES "rebase"."users"("id") ON DELETE CASCADE;


--
-- Name: password_reset_tokens password_reset_tokens_uid_fkey; Type: FK CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."password_reset_tokens"
    ADD CONSTRAINT "password_reset_tokens_uid_fkey" FOREIGN KEY ("uid") REFERENCES "rebase"."users"("id") ON DELETE CASCADE;


--
-- Name: recovery_codes recovery_codes_uid_fkey; Type: FK CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."recovery_codes"
    ADD CONSTRAINT "recovery_codes_uid_fkey" FOREIGN KEY ("uid") REFERENCES "rebase"."users"("id") ON DELETE CASCADE;


--
-- Name: refresh_tokens refresh_tokens_uid_fkey; Type: FK CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."refresh_tokens"
    ADD CONSTRAINT "refresh_tokens_uid_fkey" FOREIGN KEY ("uid") REFERENCES "rebase"."users"("id") ON DELETE CASCADE;


--
-- Name: user_identities user_identities_uid_fkey; Type: FK CONSTRAINT; Schema: rebase; Owner: app
--

ALTER TABLE ONLY "rebase"."user_identities"
    ADD CONSTRAINT "user_identities_uid_fkey" FOREIGN KEY ("uid") REFERENCES "rebase"."users"("id") ON DELETE CASCADE;


--
-- Name: notes; Type: ROW SECURITY; Schema: public; Owner: app
--

ALTER TABLE "public"."notes" ENABLE ROW LEVEL SECURITY;

--
-- Name: notes notes_default_admin_read; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_default_admin_read" ON "public"."notes" FOR SELECT TO "rebase_admin" USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "notes_default_admin_read" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_default_admin_read" ON "public"."notes" IS 'rebase:59f4702a4538baba32f33623f65e743e93f0cc01249d4e4777401567e5ab8f8a';


--
-- Name: notes notes_default_admin_read_ar_a30a0f27; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_default_admin_read_ar_a30a0f27" ON "public"."notes" FOR SELECT TO "rebase_admin_request" USING (true);


--
-- Name: POLICY "notes_default_admin_read_ar_a30a0f27" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_default_admin_read_ar_a30a0f27" ON "public"."notes" IS 'rebase:af2cdf9da31eb4697e1f3a6ae8fef6be5a573821827dc34836045f0065404052';


--
-- Name: notes notes_default_admin_write_delete; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_default_admin_write_delete" ON "public"."notes" FOR DELETE TO "rebase_admin" USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "notes_default_admin_write_delete" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_default_admin_write_delete" ON "public"."notes" IS 'rebase:cc27fd638a2737a6f73fa3c9b1b4cdebe88f9ef27d499a328ed69f5740be4e71';


--
-- Name: notes notes_default_admin_write_delete_ar_45e136ab; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_default_admin_write_delete_ar_45e136ab" ON "public"."notes" FOR DELETE TO "rebase_admin_request" USING (true);


--
-- Name: POLICY "notes_default_admin_write_delete_ar_45e136ab" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_default_admin_write_delete_ar_45e136ab" ON "public"."notes" IS 'rebase:9caf31e3f820feca94e972745c52d227f8bee448b23fa6de1588792389763991';


--
-- Name: notes notes_default_admin_write_insert; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_default_admin_write_insert" ON "public"."notes" FOR INSERT TO "rebase_admin" WITH CHECK (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "notes_default_admin_write_insert" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_default_admin_write_insert" ON "public"."notes" IS 'rebase:977764d58e0cebd17c7a7b3e317148a0b3bfac8cb55b9b41df5242491889f140';


--
-- Name: notes notes_default_admin_write_insert_ar_092129f7; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_default_admin_write_insert_ar_092129f7" ON "public"."notes" FOR INSERT TO "rebase_admin_request" WITH CHECK (true);


--
-- Name: POLICY "notes_default_admin_write_insert_ar_092129f7" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_default_admin_write_insert_ar_092129f7" ON "public"."notes" IS 'rebase:18721bd8be55bdf958312fdf79d390c10ebf50aa9cb20561e19b098196f62f6a';


--
-- Name: notes notes_default_admin_write_update; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_default_admin_write_update" ON "public"."notes" FOR UPDATE TO "rebase_admin" USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"])))) WITH CHECK (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "notes_default_admin_write_update" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_default_admin_write_update" ON "public"."notes" IS 'rebase:7329da2b18ecad363f6bd22958f2a07a62499cdbf1390d2aaa9c3a1c2d89fece';


--
-- Name: notes notes_default_admin_write_update_ar_153091c5; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_default_admin_write_update_ar_153091c5" ON "public"."notes" FOR UPDATE TO "rebase_admin_request" USING (true) WITH CHECK (true);


--
-- Name: POLICY "notes_default_admin_write_update_ar_153091c5" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_default_admin_write_update_ar_153091c5" ON "public"."notes" IS 'rebase:906f3fcbd4abba7d04a07a58ac8c2e3f635cceb2fab69d258546690784ff2357';


--
-- Name: notes notes_delete_3561e70_2; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_delete_3561e70_2" ON "public"."notes" FOR DELETE TO "rebase_admin" USING (( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"])));


--
-- Name: POLICY "notes_delete_3561e70_2" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_delete_3561e70_2" ON "public"."notes" IS 'rebase:b6f7caf37281ba89b86f271407b756cb4734213b022a90bf9628b7c613035128';


--
-- Name: notes notes_delete_3561e70_2_ar_a4624637; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_delete_3561e70_2_ar_a4624637" ON "public"."notes" FOR DELETE TO "rebase_admin_request" USING (true);


--
-- Name: POLICY "notes_delete_3561e70_2_ar_a4624637" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_delete_3561e70_2_ar_a4624637" ON "public"."notes" IS 'rebase:ef5df8313319460d5ec73b3dfba270355083ea7b6873f720fee332586c3ebd92';


--
-- Name: notes notes_handwritten_admin; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_handwritten_admin" ON "public"."notes" FOR DELETE USING (("public"."is_admin"() AND ("rebase"."uid"() IS NOT NULL)));


--
-- Name: notes notes_insert_3561e70_0; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_insert_3561e70_0" ON "public"."notes" FOR INSERT TO "rebase_admin" WITH CHECK (( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"])));


--
-- Name: POLICY "notes_insert_3561e70_0" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_insert_3561e70_0" ON "public"."notes" IS 'rebase:2c03651dd345e490db203aa62cd0919db02ca544ae3fd3eb7468852f834719a9';


--
-- Name: notes notes_insert_3561e70_0_ar_7fbfae20; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_insert_3561e70_0_ar_7fbfae20" ON "public"."notes" FOR INSERT TO "rebase_admin_request" WITH CHECK (true);


--
-- Name: POLICY "notes_insert_3561e70_0_ar_7fbfae20" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_insert_3561e70_0_ar_7fbfae20" ON "public"."notes" IS 'rebase:07058c8f247c202cf3b2930fe07a6e375afe82cbc8fd88873b252d77448586c3';


--
-- Name: notes notes_select_841c287; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_select_841c287" ON "public"."notes" FOR SELECT USING (true);


--
-- Name: POLICY "notes_select_841c287" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_select_841c287" ON "public"."notes" IS 'rebase:b1afcece8c521e3a16517092afe51cc0725aedaa8d08811b1af313c692e7df01';


--
-- Name: notes notes_update_3561e70_1; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_update_3561e70_1" ON "public"."notes" FOR UPDATE TO "rebase_admin" USING (( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))) WITH CHECK (( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"])));


--
-- Name: POLICY "notes_update_3561e70_1" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_update_3561e70_1" ON "public"."notes" IS 'rebase:10431466968781b4b1c5cb21fa7ee9abd969dbc4ff2ac0674841efe04155eb22';


--
-- Name: notes notes_update_3561e70_1_ar_e5401f07; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "notes_update_3561e70_1_ar_e5401f07" ON "public"."notes" FOR UPDATE TO "rebase_admin_request" USING (true) WITH CHECK (true);


--
-- Name: POLICY "notes_update_3561e70_1_ar_e5401f07" ON "notes"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "notes_update_3561e70_1_ar_e5401f07" ON "public"."notes" IS 'rebase:f5fff87b01ed5ac217619d768bf7e856fbec4d30b608d9fab85851fa6f611e12';


--
-- Name: songs; Type: ROW SECURITY; Schema: public; Owner: app
--

ALTER TABLE "public"."songs" ENABLE ROW LEVEL SECURITY;

--
-- Name: songs songs_default_admin_read; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_default_admin_read" ON "public"."songs" FOR SELECT TO "rebase_admin" USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "songs_default_admin_read" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_default_admin_read" ON "public"."songs" IS 'rebase:0ed1541b410462ae9c96805ba7d61c7b6d9db1e98955b5cd0e68510dfd8bd1fa';


--
-- Name: songs songs_default_admin_read_ar_d56440cc; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_default_admin_read_ar_d56440cc" ON "public"."songs" FOR SELECT TO "rebase_admin_request" USING (true);


--
-- Name: POLICY "songs_default_admin_read_ar_d56440cc" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_default_admin_read_ar_d56440cc" ON "public"."songs" IS 'rebase:5cd400835247293ed2ab33bc34b13a228b03abcbe5a81b5b0988a49957ba445c';


--
-- Name: songs songs_default_admin_write_delete; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_default_admin_write_delete" ON "public"."songs" FOR DELETE TO "rebase_admin" USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "songs_default_admin_write_delete" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_default_admin_write_delete" ON "public"."songs" IS 'rebase:6967fef48c609dddd054820f7f8386b9964b9c502c28006e7b4961d6f2de635d';


--
-- Name: songs songs_default_admin_write_delete_ar_97139765; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_default_admin_write_delete_ar_97139765" ON "public"."songs" FOR DELETE TO "rebase_admin_request" USING (true);


--
-- Name: POLICY "songs_default_admin_write_delete_ar_97139765" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_default_admin_write_delete_ar_97139765" ON "public"."songs" IS 'rebase:ed315f61bc56248b04fedb49008cd47a8af8810fdaeed2e8feafa9fa960ac5e1';


--
-- Name: songs songs_default_admin_write_insert; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_default_admin_write_insert" ON "public"."songs" FOR INSERT TO "rebase_admin" WITH CHECK (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "songs_default_admin_write_insert" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_default_admin_write_insert" ON "public"."songs" IS 'rebase:7a8ed44528bbc3782c4bf8d70ddaca2898e1ecfa549cd7f155b6345389062dfb';


--
-- Name: songs songs_default_admin_write_insert_ar_497d6a41; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_default_admin_write_insert_ar_497d6a41" ON "public"."songs" FOR INSERT TO "rebase_admin_request" WITH CHECK (true);


--
-- Name: POLICY "songs_default_admin_write_insert_ar_497d6a41" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_default_admin_write_insert_ar_497d6a41" ON "public"."songs" IS 'rebase:c790d7e37251ac3fd3ff84034389e5147406d9f01da3945b7974615e94f76046';


--
-- Name: songs songs_default_admin_write_update; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_default_admin_write_update" ON "public"."songs" FOR UPDATE TO "rebase_admin" USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"])))) WITH CHECK (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "songs_default_admin_write_update" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_default_admin_write_update" ON "public"."songs" IS 'rebase:f0f4a5c55d26a89a0bca09c2774653bdac949e6474755d1498dc89b046eaba89';


--
-- Name: songs songs_default_admin_write_update_ar_2c033b66; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_default_admin_write_update_ar_2c033b66" ON "public"."songs" FOR UPDATE TO "rebase_admin_request" USING (true) WITH CHECK (true);


--
-- Name: POLICY "songs_default_admin_write_update_ar_2c033b66" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_default_admin_write_update_ar_2c033b66" ON "public"."songs" IS 'rebase:29f091b31a4b6e0c8bd7a0920aa184f12a04632397f1a1c9918f23e09943726f';


--
-- Name: songs songs_delete_05b8b31_2; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_delete_05b8b31_2" ON "public"."songs" FOR DELETE USING (("owner_id" = ( SELECT "rebase"."uid"() AS "uid")));


--
-- Name: POLICY "songs_delete_05b8b31_2" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_delete_05b8b31_2" ON "public"."songs" IS 'rebase:f9c12f1400432b78107902c2a1830a8f8babd40867f24bd6e0fa2ecdc0ec409c';


--
-- Name: songs songs_insert_05b8b31_0; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_insert_05b8b31_0" ON "public"."songs" FOR INSERT WITH CHECK (("owner_id" = ( SELECT "rebase"."uid"() AS "uid")));


--
-- Name: POLICY "songs_insert_05b8b31_0" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_insert_05b8b31_0" ON "public"."songs" IS 'rebase:e9fe3659a9b4f3605ed917852a51943c362061d7c4ffd19e5471cc1eb8634417';


--
-- Name: songs songs_select_2b9e688; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_select_2b9e688" ON "public"."songs" FOR SELECT USING (("owner_id" = ( SELECT "rebase"."uid"() AS "uid")));


--
-- Name: POLICY "songs_select_2b9e688" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_select_2b9e688" ON "public"."songs" IS 'rebase:8a1202c3d5cb5079859d0ec04c7acd31190cecfa0ebe3861e1ac296bf9629a62';


--
-- Name: songs songs_update_05b8b31_1; Type: POLICY; Schema: public; Owner: app
--

CREATE POLICY "songs_update_05b8b31_1" ON "public"."songs" FOR UPDATE USING (("owner_id" = ( SELECT "rebase"."uid"() AS "uid"))) WITH CHECK (("owner_id" = ( SELECT "rebase"."uid"() AS "uid")));


--
-- Name: POLICY "songs_update_05b8b31_1" ON "songs"; Type: COMMENT; Schema: public; Owner: app
--

COMMENT ON POLICY "songs_update_05b8b31_1" ON "public"."songs" IS 'rebase:62ae5febb84da04a36cb81d8bc4d2b279a8ed5b13f8dc8fc664e2900ad8885fe';


--
-- Name: users; Type: ROW SECURITY; Schema: rebase; Owner: app
--

ALTER TABLE "rebase"."users" ENABLE ROW LEVEL SECURITY;

--
-- Name: users users_default_admin_read; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_default_admin_read" ON "rebase"."users" FOR SELECT USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_default_admin_read" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_default_admin_read" ON "rebase"."users" IS 'rebase:97138605cd47fa750ffd5fd0277ae9b86fe19e5d8f9d8b60b1b0204d8b83a9a7';


--
-- Name: users users_default_admin_write_delete; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_default_admin_write_delete" ON "rebase"."users" FOR DELETE USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_default_admin_write_delete" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_default_admin_write_delete" ON "rebase"."users" IS 'rebase:0a62f60f28c78769f2deaf7bd97ca4346eafb75ab59a50b267a272eda7d4ede4';


--
-- Name: users users_default_admin_write_insert; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_default_admin_write_insert" ON "rebase"."users" FOR INSERT WITH CHECK (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_default_admin_write_insert" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_default_admin_write_insert" ON "rebase"."users" IS 'rebase:14642f3c8fbc2b86d67f9d147749e40d94b00df16f8dbbb8a1494c52f6ee480c';


--
-- Name: users users_default_admin_write_update; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_default_admin_write_update" ON "rebase"."users" FOR UPDATE USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"])))) WITH CHECK (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_default_admin_write_update" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_default_admin_write_update" ON "rebase"."users" IS 'rebase:9e07f09e146e8703eefa26d22e89dbc718fdd189de8d6373352f21debe8339eb';


--
-- Name: users users_default_self_read; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_default_self_read" ON "rebase"."users" FOR SELECT USING ((("id")::"text" = ( SELECT "rebase"."uid"() AS "uid")));


--
-- Name: POLICY "users_default_self_read" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_default_self_read" ON "rebase"."users" IS 'rebase:30de33dd00153a8d146b8cdd80af27a203e84d7f10934bd5f81777e7d35d8c75';


--
-- Name: users users_read_policy; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_read_policy" ON "rebase"."users" FOR SELECT USING ((("rebase"."uid"() IS NULL) OR ("id" = ("rebase"."uid"())::"uuid") OR ( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_read_policy" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_read_policy" ON "rebase"."users" IS 'rebase:abd6e44db141e73faaf4ad0db1eb9ab3b06f4224e834e02a3e514b5e83a07f85';


--
-- Name: users users_require_admin_write_delete; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_require_admin_write_delete" ON "rebase"."users" AS RESTRICTIVE FOR DELETE USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_require_admin_write_delete" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_require_admin_write_delete" ON "rebase"."users" IS 'rebase:eef67ebf8d9a42362d73b9225df0ada34caf41f997a29de9f377196b36736895';


--
-- Name: users users_require_admin_write_insert; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_require_admin_write_insert" ON "rebase"."users" AS RESTRICTIVE FOR INSERT WITH CHECK (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_require_admin_write_insert" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_require_admin_write_insert" ON "rebase"."users" IS 'rebase:fd72784d960397f9467cb14f11902f07b4d894e86dec117da2f894f61c0b653e';


--
-- Name: users users_require_admin_write_update; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_require_admin_write_update" ON "rebase"."users" AS RESTRICTIVE FOR UPDATE USING (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"])))) WITH CHECK (( SELECT (("rebase"."uid"() IS NULL) OR ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_require_admin_write_update" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_require_admin_write_update" ON "rebase"."users" IS 'rebase:e72a46f49fd6e93e383cb54ac54935cc3b7071c1b5f530896dc1cd04d2a8f8fa';


--
-- Name: users users_write_policy_delete; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_write_policy_delete" ON "rebase"."users" FOR DELETE USING ((("rebase"."uid"() IS NULL) OR ( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_write_policy_delete" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_write_policy_delete" ON "rebase"."users" IS 'rebase:655115006c03aeb179db380d4504e26a0e1244721497666cd2b6115c8d9bb610';


--
-- Name: users users_write_policy_insert; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_write_policy_insert" ON "rebase"."users" FOR INSERT WITH CHECK ((("rebase"."uid"() IS NULL) OR ( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_write_policy_insert" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_write_policy_insert" ON "rebase"."users" IS 'rebase:6c3574372ccf185cb4c5b32652c07e866c1cd71dece0b44b073a0b5ab2088864';


--
-- Name: users users_write_policy_update; Type: POLICY; Schema: rebase; Owner: app
--

CREATE POLICY "users_write_policy_update" ON "rebase"."users" FOR UPDATE USING ((("rebase"."uid"() IS NULL) OR ( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"])))) WITH CHECK ((("rebase"."uid"() IS NULL) OR ( SELECT ("string_to_array"("rebase"."roles"(), ','::"text") && ARRAY['admin'::"text"]))));


--
-- Name: POLICY "users_write_policy_update" ON "users"; Type: COMMENT; Schema: rebase; Owner: app
--

COMMENT ON POLICY "users_write_policy_update" ON "rebase"."users" IS 'rebase:39398fb70304ff941f049d69e5fad89df80eb7fd7f89f4f3ebaa728cebe5f4a8';


--
-- Name: SCHEMA "public"; Type: ACL; Schema: -; Owner: pg_database_owner
--

GRANT USAGE ON SCHEMA "public" TO "rebase_user";


--
-- Name: SCHEMA "rebase"; Type: ACL; Schema: -; Owner: app
--

GRANT USAGE ON SCHEMA "rebase" TO "rebase_user";


--
-- Name: TABLE "notes"; Type: ACL; Schema: public; Owner: app
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE "public"."notes" TO "rebase_user";


--
-- Name: SEQUENCE "notes_id_seq"; Type: ACL; Schema: public; Owner: app
--

GRANT SELECT,USAGE ON SEQUENCE "public"."notes_id_seq" TO "rebase_user";


--
-- Name: TABLE "songs"; Type: ACL; Schema: public; Owner: app
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE "public"."songs" TO "rebase_user";


--
-- Name: SEQUENCE "songs_id_seq"; Type: ACL; Schema: public; Owner: app
--

GRANT SELECT,USAGE ON SEQUENCE "public"."songs_id_seq" TO "rebase_user";


--
-- Name: TABLE "users"; Type: ACL; Schema: rebase; Owner: app
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE "rebase"."users" TO "rebase_user";


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: public; Owner: app
--

ALTER DEFAULT PRIVILEGES FOR ROLE "app" IN SCHEMA "public" GRANT SELECT,USAGE ON SEQUENCES TO "rebase_user";


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: app
--

ALTER DEFAULT PRIVILEGES FOR ROLE "app" IN SCHEMA "public" GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO "rebase_user";


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: rebase; Owner: app
--

ALTER DEFAULT PRIVILEGES FOR ROLE "app" IN SCHEMA "rebase" GRANT SELECT,USAGE ON SEQUENCES TO "rebase_user";


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: rebase; Owner: app
--

ALTER DEFAULT PRIVILEGES FOR ROLE "app" IN SCHEMA "rebase" GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO "rebase_user";


--
-- PostgreSQL database dump complete
--

