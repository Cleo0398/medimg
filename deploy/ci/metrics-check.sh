#!/usr/bin/env bash
# CI only (e2e job, after the AI, ingest and CT steps have ended their jobs). On the running stack it:
#   1. scrapes core's management port from inside the container, retrying for up to 30 s until the counters
#      of the earlier steps are in, and runs check-metrics.py on the scrape (metrics, labels, cost bounds);
#   2. prints the memory of the core container once;
#   3. proves the metrics are not reachable from outside: through Nginx (five path variants, none may
#      return a metrics body), on port 8081 of the host (nothing listens, curl exit 7), and on core's
#      published port 8080 (401 or 403, with no token, a doctor token and an admin token).
# Usage: metrics-check.sh <compose-file> <application.yml> [web-url] [core-url]
#          METRICS_CHECK_EXTRA, if set, holds more options for check-metrics.py (the stream trim checks).
#          web-url   default http://localhost:8088      core-url   default http://localhost:8080
#          The demo password is DEMO_PASSWORD from the environment, else the default in application.yml.
# Needs bash, curl, jq and docker compose; the checker needs python3.
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "usage: $0 <compose-file> <application.yml> [web-url] [core-url]" >&2
  exit 2
fi
compose_file=$1
application_yml=$2
web=${3:-http://localhost:8088}
core=${4:-http://localhost:8080}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
checker=$here/check-metrics.py
compose=(docker compose -f "$compose_file" --profile full)

read -ra extra <<< "${METRICS_CHECK_EXTRA:-}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail=0
problem() { echo "FAIL $*"; fail=1; }

# ---- 1. the scrape from inside the stack ----

# Values that must never appear in a label: the stack's own patient codes, file names, e-mail addresses
# and full names. User names are left out: the demo ones are also route words.
"${compose[@]}" exec -T postgres psql -U postgres -d medimg -At -c "
  SELECT code FROM medimg.patient
  UNION SELECT original_name FROM medimg.image_file
  UNION SELECT name FROM medimg.upload_file
  UNION SELECT email FROM medimg.app_user
  UNION SELECT full_name FROM medimg.app_user" | sed '/^$/d' > "$work/seeds.txt"
echo "$(wc -l < "$work/seeds.txt") seeded values read"

scrape() {
  "${compose[@]}" exec -T core-service \
    curl -sS -w '\nscrape_seconds=%{time_total} scrape_bytes=%{size_download}\n' http://127.0.0.1:8081/actuator/prometheus \
    > "$work/raw.txt" || return 1
  trailer=$(tail -n 1 "$work/raw.txt")
  case "$trailer" in scrape_seconds=*" scrape_bytes="*) ;; *) return 1 ;; esac
  seconds=${trailer#scrape_seconds=}; seconds=${seconds%% *}
  bytes=${trailer##*scrape_bytes=}
  sed '$d' "$work/raw.txt" > "$work/scrape.txt"
}

# Retries only while values the earlier steps produce are not there yet (checker exit 3) or the scrape
# itself failed. Any other failure of the checker is final: the time, size and label checks run once.
deadline=$((SECONDS + 30))
while :; do
  rc=0
  if scrape; then
    python3 "$checker" "$work/scrape.txt" --seconds "$seconds" --bytes "$bytes" --seeds "$work/seeds.txt" \
      --model cxr-multilabel "${extra[@]}" > "$work/report.txt" || rc=$?
  else
    echo "the scrape failed" > "$work/report.txt"; rc=3
  fi
  if [ "$rc" != 3 ] || [ "$SECONDS" -ge "$deadline" ]; then break; fi
  sleep 2
done
cat "$work/report.txt"
if [ "$rc" = 0 ]; then echo "ok   the scrape passes the checks"; else problem "the scrape did not pass the checks"; fi

# ---- 2. memory of the core container, once ----

core_id=$("${compose[@]}" ps -q core-service)
docker stats --no-stream --format 'core-service memory {{.MemUsage}} ({{.MemPerc}}), cpu {{.CPUPerc}}' "$core_id"

# ---- 3. what outside readers get ----

has_metrics_body() { grep -Eq '^(# HELP|medimg_)' "$1"; }

# Through Nginx: curl keeps the dot segments and the encoded slashes as written (--path-as-is).
paths=(
  /actuator/prometheus
  /api/../actuator/prometheus
  /api/%2e%2e/actuator/prometheus
  '/api/v1/..%2f..%2factuator/prometheus'
  '/api/..;/actuator/prometheus'
)
for p in "${paths[@]}"; do
  : > "$work/web.txt"
  code=$(curl -sS --path-as-is -o "$work/web.txt" -w '%{http_code}' "$web$p") || { problem "Nginx, $p: curl failed"; continue; }
  if has_metrics_body "$work/web.txt"; then problem "Nginx returned metrics for $p"; else echo "ok   Nginx, $p: $code, no metrics"; fi
done

# The same five paths on port 8081 of the host: nothing may listen there (curl exit 7, connection refused).
host=${web#*://}; host=${host%%:*}
for p in "${paths[@]}"; do
  rc=0
  curl -sS --path-as-is --connect-timeout 5 -o /dev/null "http://$host:8081$p" 2> /dev/null || rc=$?
  if [ "$rc" = 7 ]; then echo "ok   $host:8081, $p: connection refused"; else problem "$host:8081 $p: curl exit $rc, wanted 7"; fi
done

# On core's published port the endpoint does not exist: refused with no token and with two tokens.
password=${DEMO_PASSWORD:-$(sed -n 's/^ *password: \${DEMO_PASSWORD:\(.*\)}$/\1/p' "$application_yml" | tr -d '\r' | head -n 1)}
[ -n "$password" ] || { echo "no demo password in the environment or in $application_yml" >&2; exit 2; }
token_of() { # token_of <username>
  jq -n -c --arg u "$1" --arg p "$password" '{username: $u, password: $p}' \
    | curl -sS -X POST -H 'Content-Type: application/json' --data-binary @- "$web/api/v1/auth/login" | jq -r '.accessToken // empty'
}
refused() { # refused <label> [curl args...]
  local label=$1; shift
  local code
  code=$(curl -sS -o "$work/core.txt" -w '%{http_code}' "$@" "$core/actuator/prometheus")
  if has_metrics_body "$work/core.txt"; then problem "core:8080 returned metrics $label"
  elif [ "$code" = 401 ] || [ "$code" = 403 ]; then echo "ok   core:8080 $label: $code"
  else problem "core:8080 $label: status $code, wanted 401 or 403"; fi
}
refused "without a token"
for user in doctor admin; do
  token=$(token_of "$user")
  [ -n "$token" ] || { problem "could not sign in as $user"; continue; }
  refused "with the $user token" -H "Authorization: Bearer $token"
done

# The probes the compose health check reads stay on 8080.
code=$(curl -sS -o "$work/ready.txt" -w '%{http_code}' "$core/actuator/health/readiness")
if [ "$code" = 200 ] && [ "$(jq -r .status "$work/ready.txt")" = UP ]; then echo "ok   core:8080 readiness: 200 UP"
else problem "core:8080 readiness: $code"; fi

exit "$fail"
