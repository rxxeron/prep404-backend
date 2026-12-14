#!/usr/bin/env bash
# Build and (re)start everything. Run on the server from the prep404-core-v2 folder after `git pull`:
#   sudo bash deploy/lightsail/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ -f .env ]] || { echo "no .env: run deploy/lightsail/setup.sh first"; exit 1; }
C="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
$C build
$C up -d --remove-orphans
# Recreate gateway and caddy so bind-mounted config updates (new git inodes) always take effect.
$C up -d --no-deps --force-recreate gateway caddy
$C ps
echo "health: curl -s https://\$(grep ^DOMAIN= .env | cut -d= -f2)/health"
