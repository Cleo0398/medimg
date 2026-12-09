#!/usr/bin/env bash
# Fails when the ranges Nginx trusts for X-Forwarded-For (set_real_ip_from) differ from the ranges
# core-service trusts (server.tomcat.remoteip.internal-proxies). If they drifted apart, Nginx and core
# would disagree about who the client is, and a forged header could pick the throttle bucket.
# Usage: check-trusted-proxies.sh [nginx.conf] [application.yml]   (defaults: this repository's files)
#        check-trusted-proxies.sh --self-test   (runs the check on temp copies: equal passes, drift fails)
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)

if [ "${1:-}" = --self-test ]; then
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  this=${BASH_SOURCE[0]}
  real_nginx=$root/frontend/nginx.conf
  real_yml=$root/backend/core-service/src/main/resources/application.yml
  fails=0
  expect() { # expect pass|fail <name> <nginx.conf> <application.yml>
    local rc=0; bash "$this" "$3" "$4" >/dev/null 2>&1 || rc=$?
    if { [ "$1" = pass ] && [ "$rc" = 0 ]; } || { [ "$1" = fail ] && [ "$rc" = 1 ]; }; then
      echo "ok   $2"
    else
      echo "FAIL $2 (wanted $1, exit $rc)"; fails=$((fails + 1))
    fi
  }
  expect pass "identical sets pass" "$real_nginx" "$real_yml"
  grep -v 'set_real_ip_from 192.168.0.0/16' "$real_nginx" > "$tmp/removed.conf"
  expect fail "a range removed from Nginx fails" "$tmp/removed.conf" "$real_yml"
  awk '{print} /set_real_ip_from 127.0.0.0\/8;/ {print "    set_real_ip_from 100.64.0.0/10;"}' "$real_nginx" > "$tmp/added.conf"
  expect fail "a range added to Nginx fails" "$tmp/added.conf" "$real_yml"
  sed 's|internal-proxies: |&100.64.0.0/10, |' "$real_yml" > "$tmp/yml-added.yml"
  expect fail "a range added to core fails" "$real_nginx" "$tmp/yml-added.yml"
  [ "$fails" = 0 ] && echo "self-test passed" || { echo "self-test: $fails failed"; exit 1; }
  exit 0
fi

nginx_conf=${1:-$root/frontend/nginx.conf}
app_yml=${2:-$root/backend/core-service/src/main/resources/application.yml}

# One CIDR per line, sorted. Comment lines are skipped; a trailing ';' is removed.
nginx_ranges=$(grep -v '^[[:space:]]*#' "$nginx_conf" \
  | grep -oE 'set_real_ip_from[[:space:]]+[^;[:space:]]+' \
  | awk '{print $2}' | sort -u || true)

core_ranges=$(grep -E '^[[:space:]]*internal-proxies:' "$app_yml" \
  | head -n 1 | sed -E 's/^[[:space:]]*internal-proxies:[[:space:]]*//' \
  | tr ',' '\n' | sed -E 's/^[[:space:]]+|[[:space:]]+$//g' | grep -v '^$' | sort -u || true)

if [ -z "$core_ranges" ]; then
  echo "check-trusted-proxies: no internal-proxies found in $app_yml" >&2
  exit 1
fi

if [ "$nginx_ranges" != "$core_ranges" ]; then
  echo "check-trusted-proxies: Nginx set_real_ip_from and core internal-proxies differ." >&2
  echo "Left: Nginx only (<), right: core only (>)." >&2
  diff <(printf '%s\n' "$nginx_ranges") <(printf '%s\n' "$core_ranges") >&2 || true
  exit 1
fi

echo "check-trusted-proxies: $(printf '%s\n' "$core_ranges" | wc -l | tr -d ' ') ranges match."
