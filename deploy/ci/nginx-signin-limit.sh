#!/usr/bin/env bash
# CI only (e2e job, after every Playwright step, so its buckets never meet the E2E tests).
# Proves, on the running stack, that:
#   0. core answers a blocked sign-in with 429 + Retry-After (a real core body is recorded);
#   1. Nginx cuts a sign-in flood from one address with its own 429 (header and body checked; the
#      number of requests let through is bounded by burst + refill over the measured time);
#   1b. the two 429 bodies carry the same fields, so they cannot drift apart unnoticed;
#   0b. the client address comes from X-Forwarded-For through Nginx: the same user from another
#       address is not blocked;
#   2. other paths are not limited;  3. another address has its own bucket;
#   4. a client outside the trusted ranges cannot get new buckets with a forged X-Forwarded-For.
#   5. the same-origin check still sees the browser's host and scheme through Nginx.
# Usage: nginx-signin-limit.sh [base-url]      (default http://localhost:8088)
#        nginx-signin-limit.sh --self-test     (pure checks on canned responses, no stack needed)
# Needs bash, curl, jq, openssl; step 4 also needs docker.
set -euo pipefail

LOGIN_PATH=/api/v1/auth/login
EMPTY_BODY='{"username":"","password":""}'

# ---- pure helpers: they read a full `curl -i` response (headers, blank line, body) on stdin ----

# The awk scripts read to the end: an early exit closes the pipe and, under pipefail, tr fails with SIGPIPE.
resp_status() { tr -d '\r' | awk 'NR==1 {print $2}'; }

# Value of a header, name matched without regard to case; empty when absent.
resp_header() {
  tr -d '\r' | awk -v n="$(printf '%s' "$1" | tr 'A-Z' 'a-z')" '
    /^$/ {done = 1}
    !done && NR > 1 { i = index($0, ":"); if (i > 0 && tolower(substr($0, 1, i - 1)) == n) {
      v = substr($0, i + 1); sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v); print v; done = 1 } }'
}

resp_body() { tr -d '\r' | awk 'body {print} /^$/ && !body {body = 1}'; }

# Checks one Nginx 429 response. Prints the problems found (none = ok) and returns 1 on any.
check_nginx_429() {
  local resp=$1 problems=() v
  [ "$(resp_status <<<"$resp")" = 429 ] || problems+=("status is not 429")
  [ "$(resp_header Retry-After <<<"$resp")" = 60 ] || problems+=("Retry-After is not 60")
  v=$(resp_header Content-Type <<<"$resp")
  case "$v" in application/problem+json*) ;; *) problems+=("Content-Type is '$v', not application/problem+json") ;; esac
  v=$(resp_body <<<"$resp" | jq -r '.type // ""' 2>/dev/null || true)
  case "$v" in */problems/too-many-attempts) ;; *) problems+=("type '$v' does not end in /problems/too-many-attempts") ;; esac
  v=$(resp_body <<<"$resp" | jq -r '.retryAfterSeconds // "missing"' 2>/dev/null || echo missing)
  [ "$v" = 60 ] || problems+=("retryAfterSeconds is '$v', not 60")
  if [ ${#problems[@]} -gt 0 ]; then printf '%s\n' "${problems[@]}"; return 1; fi
}

# Checks the 429 that core sends: status and a Retry-After of at least 1.
check_core_429() {
  local resp=$1 v
  [ "$(resp_status <<<"$resp")" = 429 ] || { echo "core status is not 429"; return 1; }
  v=$(resp_header Retry-After <<<"$resp")
  case "$v" in ''|*[!0-9]*) echo "core Retry-After is '$v', not a whole number"; return 1 ;; esac
  [ "$v" -ge 1 ] || { echo "core Retry-After is below 1"; return 1; }
}

# Compares the core 429 body (arg 1) with the Nginx 429 body (arg 2): the same fields, the same
# type/title/detail/status. retryAfterSeconds may differ in value only.
compare_bodies() {
  local core=$1 nginx=$2 ok=1 f
  [ "$(jq -S -c 'keys' <<<"$core")" = "$(jq -S -c 'keys' <<<"$nginx")" ] || ok=0
  for f in type title detail status; do
    [ "$(jq -c --arg f "$f" '.[$f]' <<<"$core")" = "$(jq -c --arg f "$f" '.[$f]' <<<"$nginx")" ] || ok=0
  done
  if [ "$ok" = 0 ]; then
    echo "The 429 bodies of core and Nginx differ." >&2
    echo "core:  $core" >&2
    echo "nginx: $nginx" >&2
    return 1
  fi
}

# Prints a failure line and returns 1 when a status is not the expected one.
expect_code() { # expect_code <label> <got> <want>
  [ "$2" = "$3" ] || { echo "$1: expected $3, got $2"; return 1; }
}

# Counts the lines of a list of status codes: count_of 429 <<<"$codes"
count_of() { grep -c -x "$1" || true; }

# ---- self test ----

self_test() {
  local fails=0
  expect() { # expect pass|fail <name> <command...>
    local want=$1 name=$2; shift 2
    local rc=0; "$@" >/dev/null 2>&1 || rc=$?
    if { [ "$want" = pass ] && [ "$rc" = 0 ]; } || { [ "$want" = fail ] && [ "$rc" != 0 ]; }; then
      echo "ok   $name"
    else
      echo "FAIL $name (wanted $want, exit $rc)"; fails=$((fails + 1))
    fi
  }
  local nginx_ok core_ok no_retry_field wrong_ct slow bad_title extra_key extra_instance rest
  nginx_ok=$'HTTP/1.1 429 Too Many Requests\r\nServer: nginx\r\nContent-Type: application/problem+json\r\nRetry-After: 60\r\nCache-Control: no-store\r\n\r\n{"type":"/problems/too-many-attempts","title":"Too many attempts","status":429,"detail":"Too many attempts. Try again later.","retryAfterSeconds":60}'
  core_ok=$'HTTP/1.1 429 \r\nRetry-After: 837\r\nContent-Type: application/problem+json\r\n\r\n{"type":"/problems/too-many-attempts","title":"Too many attempts","status":429,"detail":"Too many attempts. Try again later.","retryAfterSeconds":837}'
  no_retry_field=${nginx_ok/,\"retryAfterSeconds\":60/}
  wrong_ct=${nginx_ok/application\/problem+json/text\/html}
  slow=${nginx_ok/Retry-After: 60/Retry-After: 1}
  rest=$(resp_body <<<"$core_ok")

  expect pass "status parsed" test "$(resp_status <<<"$core_ok")" = 429
  expect pass "header found, any case" test "$(resp_header retry-AFTER <<<"$core_ok")" = 837
  expect pass "nginx 429 accepted" check_nginx_429 "$nginx_ok"
  expect fail "nginx 429 without retryAfterSeconds rejected" check_nginx_429 "$no_retry_field"
  expect fail "nginx 429 with wrong content type rejected" check_nginx_429 "$wrong_ct"
  expect fail "nginx 429 with Retry-After 1 rejected" check_nginx_429 "$slow"
  expect pass "core 429 accepted" check_core_429 "$core_ok"
  expect fail "core 200 rejected" check_core_429 $'HTTP/1.1 200 \r\n\r\n{}'
  expect fail "core 429 without Retry-After rejected" check_core_429 $'HTTP/1.1 429 \r\n\r\n{}'
  expect pass "equal bodies, other retryAfterSeconds, pass" compare_bodies "$rest" "$(resp_body <<<"$nginx_ok")"
  bad_title=${rest/Too many attempts\",\"status/Slow down\",\"status}
  expect fail "different title fails" compare_bodies "$bad_title" "$(resp_body <<<"$nginx_ok")"
  extra_key=$(jq -c '. + {extra: 1}' <<<"$rest")
  expect fail "different keys fail" compare_bodies "$extra_key" "$(resp_body <<<"$nginx_ok")"
  extra_instance=$(jq -c '. + {instance: "/api/v1/auth/login"}' <<<"$rest")
  expect fail "an extra key (instance) on one side fails" compare_bodies "$extra_instance" "$(resp_body <<<"$nginx_ok")"
  expect pass "expected status accepted" expect_code origin 401 401
  expect fail "other status rejected" expect_code origin 403 401
  expect pass "count_of counts whole lines" test "$(printf '400\n429\n429\n4290\n' | count_of 429)" = 2
  [ "$fails" = 0 ] && echo "self-test passed" || { echo "self-test: $fails failed"; return 1; }
}

if [ "${1:-}" = --self-test ]; then self_test; exit $?; fi

# ---- on the stack ----

base=${1:-http://localhost:8088}
base=${base%/}
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
rows=()
row() { rows+=("| $1 | $2 | $3 |"); }

# post_login <xff> <json body>: full response (headers + body) on stdout.
post_login() {
  curl -sS -i --max-time 20 -X POST -H 'Content-Type: application/json' \
    -H "X-Forwarded-For: $1" --data "$2" "$base$LOGIN_PATH"
}
code_of() { resp_status; }

echo "Step 0: a real core 429 through Nginx (203.0.113.20)"
user="ci-signin-$(openssl rand -hex 4)"
pass=$(openssl rand -base64 18)
payload=$(jq -n -c --arg u "$user" --arg p "$pass" '{username: $u, password: $p}')
core_codes=
core_resp=
for i in 1 2 3 4 5 6; do
  r=$(post_login 203.0.113.20 "$payload")
  core_codes+="$(code_of <<<"$r") "
  core_resp=$r
done
echo "  statuses: $core_codes"
[ "$core_codes" = "401 401 401 401 401 429 " ] || { echo "expected 401 x5 then 429, got: $core_codes"; exit 1; }
check_core_429 "$core_resp" || exit 1
resp_body <<<"$core_resp" > "$tmp/core.json"
row "0. core 429 after 5 wrong passwords" "$core_codes" "Retry-After $(resp_header Retry-After <<<"$core_resp")"

echo "Step 0b: the same user from another address (203.0.113.21) is not blocked"
c=$(post_login 203.0.113.21 "$payload" | code_of)
expect_code "same user, other address" "$c" 401 || exit 1
row "0b. same user, other address" "$c" "address comes from X-Forwarded-For"

echo "Step 1: 60 quick sign-in requests from 203.0.113.10"
codes=
nginx_resp=
started=$(date +%s)
for _ in $(seq 1 60); do
  r=$(post_login 203.0.113.10 "$EMPTY_BODY")
  c=$(code_of <<<"$r")
  codes+="$c"$'\n'
  if [ "$c" = 429 ] && [ -z "$nginx_resp" ]; then nginx_resp=$r; fi
done
elapsed=$(( $(date +%s) - started + 1 ))
# Allowed 400s: the burst plus the first request (31), the refill at 30 a minute over the elapsed
# seconds (rounded up), and a margin of 2 for timing at the edges.
max400=$(( 31 + (elapsed * 30 + 59) / 60 + 2 ))
n400=$(count_of 400 <<<"$codes"); n429=$(count_of 429 <<<"$codes")
echo "  400: $n400 (at most $max400), 429: $n429, ${elapsed}s"
other=$(printf '%s' "$codes" | grep -v -x -E '400|429' || true)
[ -z "$other" ] || { echo "unexpected statuses: $(echo "$other" | sort | uniq -c | tr '\n' ' ')"; exit 1; }
[ "$n429" -ge 1 ] || { echo "no 429 in 60 requests"; exit 1; }
[ "$n400" -le "$max400" ] || { echo "$n400 requests passed, at most $max400 expected (${elapsed}s elapsed)"; exit 1; }
check_nginx_429 "$nginx_resp" || { echo "$nginx_resp"; exit 1; }
resp_body <<<"$nginx_resp" > "$tmp/nginx.json"
row "1. one address, 60 requests" "400 x$n400, 429 x$n429" "Retry-After 60, problem+json"

echo "Step 1b: core and Nginx 429 bodies"
compare_bodies "$(cat "$tmp/core.json")" "$(cat "$tmp/nginx.json")" || exit 1
row "1b. core and Nginx 429 bodies" "same fields" "$(jq -S -c 'keys' "$tmp/nginx.json")"

echo "Step 2: other paths are not limited (203.0.113.10)"
c=$(curl -sS -i --max-time 20 -H 'X-Forwarded-For: 203.0.113.10' "$base/api/v1/settings" | code_of)
[ "$c" != 429 ] || { echo "GET /api/v1/settings answered 429"; exit 1; }
row "2. GET /api/v1/settings, same address" "$c" "not limited"

echo "Step 3: another address has its own bucket (203.0.113.11)"
c=$(post_login 203.0.113.11 "$EMPTY_BODY" | code_of)
[ "$c" = 400 ] || { echo "expected 400, got $c"; exit 1; }
row "3. other address" "$c" "own bucket"

echo "Step 4: an untrusted client cannot pick a bucket with a forged header"
web=$(docker compose -f deploy/docker-compose.yml --profile full ps -q web)
[ -n "$web" ] || { echo "web container not found"; exit 1; }
web_name=$(docker inspect -f '{{.Name}}' "$web"); web_name=${web_name#/}
docker network create --subnet 198.51.100.0/24 ci-untrusted >/dev/null
docker network connect ci-untrusted "$web"
# The loop runs in the core image (it has curl) on the untrusted network. Each request forges another address.
loop='i=0; while [ $i -lt 60 ]; do i=$((i+1));
  curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "Content-Type: application/json" \
    -H "X-Forwarded-For: 192.0.2.$i" --data "$BODY" "http://$TARGET:8080'"$LOGIN_PATH"'"; done'
forged=$(docker run --rm --network ci-untrusted -e "BODY=$EMPTY_BODY" -e "TARGET=$web_name" \
  --entrypoint sh medimg-core-service:dev -c "$loop")
f429=$(count_of 429 <<<"$forged"); f400=$(count_of 400 <<<"$forged")
echo "  400: $f400, 429: $f429"
[ "$f429" -ge 1 ] || { echo "forged headers gave the client new buckets (no 429)"; exit 1; }
row "4. untrusted client, 60 forged headers" "400 x$f400, 429 x$f429" "forged header ignored"

echo "Step 5: the same-origin check through Nginx"
# Wrong credentials, so a request that passes the origin check answers 401. Each request has its own
# user and spare address, so none of them counts toward the others' limits.
origin_login() { # origin_login <xff> <extra curl -H args...>: status code
  local xff=$1; shift
  local body
  body=$(jq -n -c --arg u "ci-signin-$(openssl rand -hex 4)" --arg p "$(openssl rand -base64 18)" \
    '{username: $u, password: $p}')
  curl -sS -i --max-time 20 -X POST -H 'Content-Type: application/json' \
    -H "X-Forwarded-For: $xff" "$@" --data "$body" "$base$LOGIN_PATH" | code_of
}
c1=$(origin_login 203.0.113.22 -H 'Host: demo.example' -H 'Origin: https://demo.example' \
  -H 'X-Forwarded-Proto: https')
expect_code "origin https://demo.example behind a TLS proxy" "$c1" 401 || exit 1
c2=$(origin_login 203.0.113.23 -H 'Origin: http://localhost:8088')
expect_code "origin http://localhost:8088" "$c2" 401 || exit 1
c3=$(origin_login 203.0.113.24 -H 'Origin: https://evil.example')
expect_code "foreign origin" "$c3" 403 || exit 1
row "5. same-origin check through Nginx" "$c1 / $c2 / $c3" "own host 401, foreign origin 403"

{
  echo "### Nginx sign-in limit"
  echo "| Check | Result | Note |"
  echo "| --- | --- | --- |"
  printf '%s\n' "${rows[@]}"
} >> "$summary"
echo "All checks passed."
