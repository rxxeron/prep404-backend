-- Read-only role for the database viewer (pgweb at db.<DOMAIN>). It can SELECT every service schema and nothing else:
-- no writes, no DDL, and every session it opens is read-only. The deploy gives it a login password (VIEWER_PASSWORD);
-- without one it stays NOLOGIN.
DO $$
DECLARE s text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'db_viewer') THEN
    CREATE ROLE db_viewer NOLOGIN;
  END IF;
  ALTER ROLE db_viewer SET default_transaction_read_only = on;
  ALTER ROLE db_viewer SET statement_timeout = '30s';
  ALTER ROLE db_viewer CONNECTION LIMIT 3;
  FOREACH s IN ARRAY ARRAY['identity','content','assessment','battle','progress','billing','ai','community'] LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO db_viewer', s);
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO db_viewer', s);
    -- tables made by later migrations: they run as the owner (current_user), so default privileges for that role
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT ON TABLES TO db_viewer', current_user, s);
  END LOOP;
  GRANT SELECT ON public.applied_migrations TO db_viewer;
END $$;
