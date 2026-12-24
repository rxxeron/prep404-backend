#!/usr/bin/env bash
# Follows lines from where they are written to where an admin reads them, with the real collector and the real store: a request, a
# failure of the gateway, an error on somebody's phone, a slow query. Also what happens when the store is away. Runs in CI.
set -euo pipefail
cd "$(dirname "$0")/../.."
export C="docker compose -f docker-compose.yml -f deploy/observability/docker-compose.observability.yml -f deploy/test/logs.yml"
# shellcheck source=deploy/lightsail/replace.sh
source deploy/lightsail/replace.sh
trap 'code=$?; if (( code )); then $C logs --tail 40 loki logs identity; fi' EXIT
$C build -q identity ai
$C up -d --wait postgres redis
$C run --rm --no-deps migrate >/dev/null
quiet_values
$C up -d --no-deps identity ai gateway loki logs        # `community` is missing on purpose
node deploy/test/logs.ts
echo "== memory"; docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | grep -E 'loki|logs|identity'
