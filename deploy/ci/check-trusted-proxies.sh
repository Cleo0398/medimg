#!/usr/bin/env bash
# Fails when the ranges Nginx trusts for X-Forwarded-For (set_real_ip_from) differ from the ranges
# core-service trusts (server.tomcat.remoteip.internal-proxies). If they drifted apart, Nginx and core
# would disagree about who the client is, and a forged header could pick the throttle bucket.
# Usage: check-trusted-proxies.sh [nginx.conf] [application.yml]   (defaults: this repository's files)
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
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
