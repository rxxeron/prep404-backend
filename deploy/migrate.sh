#!/bin/sh
# Applies each migration once, as the owner. A migration and its ledger row commit in one transaction, so a crash
# can't leave a file applied but unrecorded. Connection: libpq variables (PGHOST, PGUSER, PGDATABASE, PGPASSWORD,
# PGSSLMODE, PGSSLROOTCERT) or a full URL in MIGRATE_DATABASE_URL.
# SVC_PASSWORD (optional): gives each svc_<name> role a login password. Unset in the local stack (trust auth).
set -eu
P="psql -v ON_ERROR_STOP=1 -q ${MIGRATE_DATABASE_URL:-}"
$P -c "CREATE TABLE IF NOT EXISTS public.applied_migrations (file text PRIMARY KEY, at timestamptz DEFAULT now())"
for f in /migrations/*.sql; do
  n=$(basename "$f")
  case "$n" in *[!A-Za-z0-9._-]*) echo "bad migration name: $n"; exit 1;; esac
  if [ -z "$($P -tAc "SELECT 1 FROM public.applied_migrations WHERE file='$n'")" ]; then
    echo "applying $n"
    # -1 wraps every -f and -c of this call in one transaction
    $P -1 -f "$f" -c "INSERT INTO public.applied_migrations(file) VALUES ('$n')"
  fi
done
for s in identity content assessment battle progress billing ai community; do
  if [ -n "${SVC_PASSWORD:-}" ]; then
    # psql quotes :'pw' itself; variables are only substituted in piped input, not in -c
    echo "ALTER ROLE svc_$s LOGIN PASSWORD :'pw'" | $P -v pw="$SVC_PASSWORD"
  else
    $P -c "ALTER ROLE svc_$s LOGIN"
  fi
done
# VIEWER_PASSWORD (optional): lets the read-only db_viewer role (0013) log in, for the pgweb database viewer.
if [ -n "${VIEWER_PASSWORD:-}" ]; then
  echo "ALTER ROLE db_viewer LOGIN PASSWORD :'pw'" | $P -v pw="$VIEWER_PASSWORD"
fi
echo "migrations done"
