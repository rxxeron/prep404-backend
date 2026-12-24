#!/usr/bin/env bash
# Build and (re)start everything. Run on the server from the prep404-core-v2 folder after `git pull`:
#   sudo bash deploy/lightsail/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ -f .env ]] || { echo "no .env: run deploy/lightsail/setup.sh first"; exit 1; }
# Secrets added after first setup: append any that an older .env lacks (values never printed).
add_secret() { grep -q "^$1=" .env || { umask 077; echo "$1=$(openssl rand -hex 24)" >> .env; echo "added $1 to .env"; }; }
add_secret VIEWER_PASSWORD
add_secret DBVIEW_PASSWORD
add_secret DBVIEW_COOKIE_SECRET
add_secret GRAFANA_ADMIN_PASSWORD
# viewer host: db.<parent of DOMAIN>, e.g. api.prep404.app -> db.prep404.app (edit .env to change)
grep -q "^DB_DOMAIN=" .env || { d=$(grep ^DOMAIN= .env | cut -d= -f2 | tr -d "'\""); echo "DB_DOMAIN=db.${d#*.}" >> .env; echo "added DB_DOMAIN to .env"; }
C="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
[[ -f deploy/observability/docker-compose.observability.yml ]] && C="$C -f deploy/observability/docker-compose.observability.yml"
# shellcheck source=deploy/lightsail/replace.sh
source deploy/lightsail/replace.sh
$C build
# The database is brought up to date while the old version still answers, so a migration must not break the version that is running.
$C up -d postgres redis
$C run --rm --no-deps migrate
for s in identity content assessment progress ai billing community; do replace "$s"; done
$C up -d --no-deps battle          # live duels are in its memory, so there is only ever one; it waits for them to end
$C up -d --remove-orphans          # whatever is new
reload_gateway
reload_caddy
quiet_values
restart_if_changed grafana deploy/observability/grafana
restart_if_changed loki deploy/observability/loki.yml
restart_if_changed logs deploy/observability/logs
$C ps
echo "== memory"; free -m; docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sort
# Nightly backup and the 5-minute server check. A backup line someone added to root's own crontab is left in charge.
backup_line="15 3 * * * root flock -n /run/prep404-backup.lock bash $PWD/deploy/lightsail/backup.sh 2>&1 | logger -t prep404-backup"
if crontab -l 2>/dev/null | grep -v '^ *#' | grep -q 'lightsail/backup\.sh'; then backup_line="# the nightly backup is in root's crontab"; fi
cat > /etc/cron.d/prep404 <<CRON
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
$backup_line
*/5 * * * * root flock -n /run/prep404-watch.lock bash $PWD/deploy/lightsail/watch.sh 2>&1 | logger -t prep404-watch
CRON
chmod 644 /etc/cron.d/prep404
echo "health: curl -s https://\$(grep ^DOMAIN= .env | cut -d= -f2)/health"
