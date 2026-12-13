#!/usr/bin/env bash
# Nightly database dump, keeps 14 days. Install with:  sudo crontab -e  →  15 3 * * * bash /path/to/backup.sh
# Also turn on Lightsail automatic snapshots in the console for whole-disk backups.
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a
# shellcheck source=/dev/null
source .env
set +a
mkdir -p /var/backups/prep404 && chmod 700 /var/backups/prep404
dump="/var/backups/prep404/prep404-$(date -u +%F).dump"
tmp="${dump}.tmp"
trap 'rm -f "$tmp"' EXIT
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T -e PGPASSWORD="${POSTGRES_PASSWORD}" postgres \
  pg_dump -U postgres -Fc prep404 > "$tmp"
mv -f "$tmp" "$dump"
find /var/backups/prep404 -name '*.dump' -mtime +14 -delete
