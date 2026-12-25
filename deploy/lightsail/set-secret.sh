#!/usr/bin/env bash
# Puts one value into .env from standard input, for secrets that are kept in GitHub. Only the names below; an empty value changes
# nothing, and a value is never printed. It never stops a deploy.
#   printf '%s' "$VALUE" | sudo bash deploy/lightsail/set-secret.sh SENTRY_AUTH_TOKEN
set -uo pipefail
cd "$(dirname "$0")/../.."
file=${ENV_FILE:-.env}; name=${1:-}
case "$name" in SENTRY_AUTH_TOKEN) ;; *) echo "set-secret: this name is not allowed"; exit 0 ;; esac
value=$(head -c 500 | tr -d '\r\n')
[[ -n "$value" ]] || exit 0
[[ "$value" =~ ^[A-Za-z0-9_.=+/-]{20,}$ ]] || { echo "set-secret: $name does not look like a token, nothing was changed"; exit 0; }
[[ -f "$file" ]] || { echo "set-secret: there is no .env"; exit 0; }
[[ "$(grep "^$name=" "$file" | tail -1)" != "$name=$value" ]] || exit 0
new=$(mktemp "$file.XXXXXX") || exit 0
# the same owner and rights as before; the old file stays until the new one is whole
if { grep -v "^$name=" "$file"; printf '%s=%s\n' "$name" "$value"; } > "$new" && chown --reference="$file" "$new" 2>/dev/null; chmod --reference="$file" "$new" && mv "$new" "$file"; then echo "set-secret: $name was saved"; else rm -f "$new"; echo "set-secret: $name could not be saved"; fi
exit 0
