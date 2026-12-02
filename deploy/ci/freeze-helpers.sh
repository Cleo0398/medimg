#!/bin/sh
# CI only. Runs inside the ai-worker container (the worker is PID 1) and freezes the helper
# processes of a running CT segmentation (nnU-Net's multiprocessing workers) with SIGSTOP, so the
# job hangs the way a real one did. Usage: sh -s -- <wait-seconds> < freeze-helpers.sh
# Exit codes: 0 frozen, 3 no helper process showed up within the wait.
wait_seconds=${1:-90}

field() { sed -n "s/^$1:[[:space:]]*//p" "/proc/$2/status" 2>/dev/null; }
cmdline() { tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null; }

# Prints the pids of the helpers: multiprocessing children, not the fork server itself (a child of
# PID 1) and not the resource tracker.
helpers() {
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    [ "$pid" = 1 ] && continue
    [ "$pid" = "$$" ] && continue
    c=$(cmdline "$pid")
    case "$c" in
      *resource_tracker*) continue ;;
      *forkserver*) [ "$(field PPid "$pid")" = 1 ] && continue ;;
      *multiprocessing*) ;;
      *) continue ;;
    esac
    echo "$pid"
  done
}

frozen=" "
freeze_new() {
  for pid in $(helpers); do
    case "$frozen" in *" $pid "*) continue ;; esac
    kill -STOP "$pid" 2>/dev/null || continue
    frozen="$frozen$pid "
    echo "froze pid=$pid ppid=$(field PPid "$pid") cmd=$(cmdline "$pid" | cut -c1-120)"
  done
}

end=$(( $(date +%s) + wait_seconds ))
while [ "$(date +%s)" -lt "$end" ]; do
  freeze_new
  if [ "$frozen" != " " ]; then
    # More helpers may still be starting: keep freezing newcomers for a few seconds.
    i=0
    while [ "$i" -lt 8 ]; do
      sleep 0.5
      freeze_new
      i=$((i + 1))
    done
    echo "frozen:$frozen"
    exit 0
  fi
  sleep 0.5
done
echo "no helper process found within ${wait_seconds}s"
exit 3
