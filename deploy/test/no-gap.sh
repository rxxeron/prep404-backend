#!/usr/bin/env bash
# Starts the real stack, keeps asking it questions, and replaces every service and the gateway's settings meanwhile. Fails if one
# question got no answer. Runs in CI for every change to how we deploy (needs Docker).
set -euo pipefail
cd "$(dirname "$0")/../.."
C="docker compose -f docker-compose.yml -f deploy/test/no-ports.yml"
# shellcheck source=deploy/lightsail/replace.sh
source deploy/lightsail/replace.sh
SERVICES="identity content assessment progress ai billing community"

echo "== start"
$C build -q
$C up -d
for s in $SERVICES battle; do
  for i in $(seq 1 90); do answers "$($C ps -q "$s")" "$(port_of "$s")" && break; (( i < 90 )) || { $C logs --tail 40 "$s"; exit 1; }; sleep 1; done
done
before=$($C ps -q postgres redis battle gateway | sort)

echo "== replace everything while somebody is asking"
node deploy/test/ask.mjs & asker=$!
sleep 2
for s in $SERVICES; do FORCE=1 replace "$s"; done
reload_gateway
$C up -d --remove-orphans
sleep 2
kill -TERM "$asker"; wait "$asker"

echo "== one container each, and nothing else was restarted"
for s in $SERVICES; do [[ $($C ps -q "$s" | wc -l) == 1 ]] || { echo "$s has $($C ps -q "$s" | wc -l) containers"; exit 1; }; done
[[ "$before" == "$($C ps -q postgres redis battle gateway | sort)" ]] || { echo "a container that should have been left alone was replaced"; exit 1; }
for s in $SERVICES; do [[ "$(replace "$s")" == "$s: no change" ]] || { echo "$s would be replaced again without a reason"; exit 1; }; done

echo "== a version that never answers changes nothing"
cat > /tmp/broken.yml <<'Y'
services: { ai: { command: ["sleep", "600"] } }
Y
good=$($C ps -q ai)
if ( C="$C -f /tmp/broken.yml"; WAIT_SECONDS=5 replace ai ); then echo "a broken version was put live"; exit 1; fi
[[ "$($C ps -q ai)" == "$good" ]] && curl -fsS http://127.0.0.1:4140/api/v2/ai/fleet/status >/dev/null

echo "== one person asking far too much is slowed down, everybody else is not"
node deploy/test/flood.mjs
echo "passed"
