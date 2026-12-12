-- Platform. One schema + one login role per service; services never read each other's schemas.
-- Shared building blocks: messaging tables, monthly partitions, the archive manifest, tamper-evident hash chains.
CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public;
-- Passwords are set by the deploy (ALTER ROLE ... PASSWORD), never in migrations.

CREATE TABLE IF NOT EXISTS public.applied_migrations (file text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());

DO $$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['identity','content','assessment','battle','progress','billing','ai','community'] LOOP
    EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', s);
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_' || s) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', 'svc_' || s);
    END IF;
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', s, 'svc_' || s);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', s, 'svc_' || s);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', s, 'svc_' || s);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', s);
    -- Supabase: never reachable through the data API, whatever the project's default grants are.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON SCHEMA %I FROM anon', s); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON SCHEMA %I FROM authenticated', s); END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- ---------- monthly partitions ----------
-- Every partitioned table gets 13 months ahead plus a default partition. The ops job calls this monthly.
CREATE OR REPLACE FUNCTION public.ensure_monthly_partitions(tbl text, from_month date, months int) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE m date; s text := split_part(tbl, '.', 1); t text := split_part(tbl, '.', 2);
BEGIN
  FOR i IN 0..months - 1 LOOP
    m := (date_trunc('month', from_month) + make_interval(months => i))::date;
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I.%I PARTITION OF %I.%I FOR VALUES FROM (%L) TO (%L)',
                   s, t || '_' || to_char(m, 'YYYY_MM'), s, t, m, (m + interval '1 month')::date);
  END LOOP;
  EXECUTE format('CREATE TABLE IF NOT EXISTS %I.%I PARTITION OF %I.%I DEFAULT', s, t || '_default', s, t);
END $$;

-- ---------- messaging ----------
-- outbox: a log of every event a service published, split by month and archived (never just deleted).
-- inbox: only "have I applied this event?" for redelivery; every event is already in the sender's outbox
-- archive, so the inbox is a plain table keyed on event_id and pruned after 14 days.
CREATE OR REPLACE FUNCTION public.create_messaging_tables(s text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format($f$
    CREATE SEQUENCE IF NOT EXISTS %1$I.outbox_id_seq;
    CREATE TABLE IF NOT EXISTS %1$I.outbox (
      id            bigint NOT NULL DEFAULT nextval(%2$L),
      event_id      uuid NOT NULL DEFAULT gen_random_uuid(),
      topic         text NOT NULL,
      aggregate_id  uuid NOT NULL,
      payload       jsonb NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now(),
      published_at  timestamptz,
      PRIMARY KEY (id, created_at)
    ) PARTITION BY RANGE (created_at);
    CREATE INDEX IF NOT EXISTS outbox_unpublished ON %1$I.outbox (id) WHERE published_at IS NULL;
    CREATE TABLE IF NOT EXISTS %1$I.inbox (
      event_id     uuid PRIMARY KEY,
      topic        text NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS inbox_prune ON %1$I.inbox (processed_at);
  $f$, s, s || '.outbox_id_seq');
  PERFORM public.ensure_monthly_partitions(s || '.outbox', date_trunc('month', now())::date, 13);
END $$;
SELECT public.create_messaging_tables(s) FROM unnest(ARRAY['identity','content','assessment','battle','progress','billing','ai','community']) s;

-- ---------- archive for audits ----------
-- One row per exported month. A month leaves the live database only after its file's checksum is verified here.
CREATE TABLE public.archive_manifest (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  schema_name  text NOT NULL,
  table_name   text NOT NULL,
  month        date NOT NULL CHECK (month = date_trunc('month', month)),
  row_count    bigint NOT NULL CHECK (row_count >= 0),
  sha256       bytea NOT NULL CHECK (length(sha256) = 32),
  location     text NOT NULL,                       -- s3://bucket/key or file:///path
  retain_until date,                                -- NULL = keep forever (the default until retention is decided)
  exported_at  timestamptz NOT NULL DEFAULT now(),
  verified_at  timestamptz,
  detached_at  timestamptz,
  mode         text NOT NULL DEFAULT 'detach' CHECK (mode IN ('detach', 'copy')),   -- copy: rows stay in the live table too
  last_hash    bytea,
  last_pos     bigint,                            -- chain position of last_hash (chained tables)
  compression  text NOT NULL DEFAULT 'gzip' CHECK (compression IN ('none', 'gzip')),
  encryption   text NOT NULL DEFAULT 'aes-256-gcm' CHECK (encryption IN ('none', 'aes-256-gcm')),
  key_id       text,                              -- which archive key encrypted the file (keys rotate; old ones are kept)
  CHECK ((encryption = 'none') = (key_id IS NULL)),                             -- hash-chained tables: the month's last row_hash, so the chain can be
                                                  -- followed from the archive into the rows still in the database
  UNIQUE (schema_name, table_name, month),
  CHECK (detached_at IS NULL OR verified_at IS NOT NULL)
);

-- ---------- tamper-evident hash chains ----------
-- A chained table has columns prev_hash and row_hash. Each row's hash covers its content and the previous row's hash,
-- so editing or removing any row breaks every hash after it. Inserts are serialised per table by an advisory lock.
-- UTC is pinned: timestamps are hashed as text, and their text depends on the session time zone.
-- SECURITY DEFINER so the link to an archived month (archive_manifest) can be read without granting services the manifest.
CREATE OR REPLACE FUNCTION public.chain_row() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET TimeZone = 'UTC' SET search_path = pg_catalog, public AS $$
DECLARE prev bytea; pos bigint;
BEGIN
  -- The position is assigned here, under the lock, so chain order = position order. (Ids come from defaults, which
  -- are filled before this trigger runs, so two writers can take ids in one order and the lock in the other.)
  PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA || '.' || TG_ARGV[0]));
  EXECUTE format('SELECT row_hash, chain_pos FROM %I.%I ORDER BY chain_pos DESC LIMIT 1', TG_TABLE_SCHEMA, TG_ARGV[0]) INTO prev, pos;
  IF prev IS NULL THEN            -- every earlier row was archived: continue from the archive's last row
    SELECT m.last_hash, m.last_pos INTO prev, pos FROM public.archive_manifest m WHERE m.schema_name = TG_TABLE_SCHEMA AND m.table_name = TG_ARGV[0]
      AND m.mode = 'detach' AND m.last_hash IS NOT NULL ORDER BY m.month DESC LIMIT 1;
  END IF;
  NEW.chain_pos := coalesce(pos, 0) + 1;
  NEW.prev_hash := coalesce(prev, '\x00'::bytea);
  NEW.row_hash := NULL;
  NEW.row_hash := sha256(NEW.prev_hash || convert_to((to_jsonb(NEW) - 'row_hash' - 'prev_hash')::text, 'UTF8'));
  RETURN NEW;
END $$;
-- Rows in a chained or append-only table are never edited or deleted (archiving detaches whole partitions instead).
CREATE OR REPLACE FUNCTION public.forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%.% is append-only: % is not allowed', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

-- Re-computes a hash chain. Returns how many rows were checked and the first row whose hash or link is wrong
-- (NULL = intact). The first row may link to a row already archived: its prev_hash is then checked against
-- the archive manifest's last_hash, by the caller.
CREATE OR REPLACE FUNCTION public.verify_chain(tbl text, order_col text, OUT checked bigint, OUT first_bad text, OUT first_prev bytea)
LANGUAGE plpgsql SET TimeZone = 'UTC' AS $$
DECLARE r record; prev bytea := NULL; n bigint := 0;
BEGIN
  first_bad := NULL;
  FOR r IN EXECUTE format('SELECT %I::text k, prev_hash, row_hash, to_jsonb(t) - ''row_hash'' - ''prev_hash'' body FROM %s t ORDER BY %I', order_col, tbl, order_col) LOOP
    n := n + 1;
    IF n = 1 THEN first_prev := r.prev_hash; END IF;
    IF (n > 1 AND r.prev_hash IS DISTINCT FROM prev)
       OR r.row_hash IS DISTINCT FROM sha256(r.prev_hash || convert_to(r.body::text, 'UTF8')) THEN
      first_bad := r.k; EXIT;
    END IF;
    prev := r.row_hash;
  END LOOP;
  checked := n;
END $$;
