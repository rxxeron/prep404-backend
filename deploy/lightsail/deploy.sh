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
$C build
$C up -d --remove-orphans
# Recreate gateway and caddy so bind-mounted config updates (new git inodes) always take effect.
$C up -d --no-deps --force-recreate gateway caddy
$C ps
echo "health: curl -s https://\$(grep ^DOMAIN= .env | cut -d= -f2)/health"
