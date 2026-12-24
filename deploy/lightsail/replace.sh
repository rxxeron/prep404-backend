#!/usr/bin/env bash
# Puts the new version of the services live without a moment in which nobody answers.
#   source deploy/lightsail/replace.sh; replace ai; reload_gateway
# C is the docker compose command with its files. It used to be `up -d`, which stops the old containers first: on 24 December every
# request got a 502 for about 50 seconds while a migration ran.

port_of() { case "$1" in identity) echo 4141;; content) echo 4142;; assessment) echo 4143;; battle) echo 4144;; progress) echo 4145;; ai) echo 4146;; billing) echo 4147;; community) echo 4148;; *) return 1;; esac; }

answers() { docker exec "$1" node -e "fetch('http://127.0.0.1:$2/health',{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; }

# How long a service may finish what it is doing before it is stopped. A live answer of the tutor takes up to 150 seconds.
patience() { [[ "$1" == ai ]] && echo 160 || echo 30; }

# Starts the new container next to the old one, waits until it answers, gives the gateway time to learn its address, then stops the
# old one. If the new one never answers it is thrown away, the old one stays, and the deploy fails.
replace() {
  local s=$1 port old new tries
  port=$(port_of "$s")
  mapfile -t old < <($C ps -q "$s")
  if (( ${#old[@]} == 0 )); then echo "$s: started"; $C up -d --no-deps "$s"; return; fi
  if [[ "${FORCE:-}" != 1 ]] && up_to_date "$s" "${old[0]}"; then echo "$s: no change"; return; fi
  $C up -d --no-deps --no-recreate --scale "$s=$(( ${#old[@]} + 1 ))" "$s"
  new=$($C ps -q "$s" | grep -vxF -f <(printf '%s\n' "${old[@]}"))
  for (( tries = 0; ; tries++ )); do
    answers "$new" "$port" && break
    if (( tries >= ${WAIT_SECONDS:-60} )); then
      docker logs --tail 30 "$new" >&2 || true
      docker rm -f "$new" >/dev/null
      echo "$s: the new version does not answer; the old one keeps running" >&2
      return 1
    fi
    sleep 1
  done
  sleep "${LEARN_SECONDS:-4}"                      # the gateway asks for addresses every 2 seconds
  docker stop -t "$(patience "$s")" "${old[@]}" >/dev/null
  sleep 1                                          # its last lines are still on their way to the log store
  docker rm "${old[@]}" >/dev/null
  echo "$s: replaced"
}

# Same image and same settings as the container that runs.
up_to_date() {
  local wanted have
  wanted=$($C config --hash "$1" | awk '{print $2}')
  have=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$2")
  [[ "$wanted" == "$have" && "$(docker image inspect -f '{{.Id}}' "$(docker inspect -f '{{.Config.Image}}' "$2")" 2>/dev/null)" == "$(docker inspect -f '{{.Image}}' "$2")" ]]
}

# The gateway and Caddy read their settings again without dropping a connection. A mistake in a file leaves the old settings running.
reload_gateway() { $C exec -T gateway nginx -c /etc/prep404/gateway.nginx.conf -t -q && $C exec -T gateway nginx -c /etc/prep404/gateway.nginx.conf -s reload; }
reload_caddy() { $C exec -T caddy caddy reload --config /etc/prep404/lightsail/Caddyfile --adapter caddyfile; }
# Slow queries, waits for locks and errors of the database go to the log, without the values in them. No restart is needed for it.
quiet_values() {
  # the live database asks for its password also from inside its own container, where it is in the environment
  $C exec -T postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql "$@"' sh -U postgres -q -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET log_min_duration_statement = 500" -c "ALTER SYSTEM SET log_parameter_max_length = 0" \
    -c "ALTER SYSTEM SET log_parameter_max_length_on_error = 0" -c "ALTER SYSTEM SET log_error_verbosity = terse" -c "ALTER SYSTEM SET log_lock_waits = on" -c "SELECT pg_reload_conf()" >/dev/null
}
# These read their settings only when they start, and `up` does not see that a mounted file has changed.
restart_if_changed() {
  local id; id=$($C ps -q "$1")
  [[ -n "$id" && -n "$(find "$2" -type f -newermt "$(docker inspect -f '{{.State.StartedAt}}' "$id")" -print -quit)" ]] || return 0
  echo "$1: new settings"; $C restart "$1" >/dev/null
}
