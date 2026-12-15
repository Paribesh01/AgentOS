#!/usr/bin/env bash
# Run WORKERS worker processes and SIGKILL a random one every KILL_EVERY seconds,
# starting a replacement each time, until DURATION seconds pass.
set -u
WORKERS=${WORKERS:-4}
KILL_EVERY=${KILL_EVERY:-3}
DURATION=${DURATION:-120}
LOG_DIR=${LOG_DIR:-/tmp/agentos-chaos}
cd "$(dirname "$0")/../apps/worker"
mkdir -p "$LOG_DIR"

export NODE_ENV=production LOG_LEVEL=${LOG_LEVEL:-warn}
export LEASE_MS=${LEASE_MS:-5000} HEARTBEAT_MS=${HEARTBEAT_MS:-1500}
export AGENTOS_SEED_AGENTS=0

pids=()
spawn() {
  node --env-file=../../.env dist/main.js >> "$LOG_DIR/worker.log" 2>&1 &
  pids+=($!)
}
for _ in $(seq 1 "$WORKERS"); do spawn; done

kills=0
end=$((SECONDS + DURATION))
rm -f "$LOG_DIR/stop"
while [ $SECONDS -lt $end ] && [ ! -f "$LOG_DIR/stop" ]; do
  sleep "$KILL_EVERY"
  if [ "${CHAOS:-1}" = "1" ]; then
    i=$((RANDOM % ${#pids[@]}))
    kill -9 "${pids[$i]}" 2>/dev/null && kills=$((kills + 1))
    unset 'pids[i]'; pids=("${pids[@]}")
    spawn
  fi
done
for p in "${pids[@]}"; do kill -TERM "$p" 2>/dev/null; done
wait 2>/dev/null
echo "chaos: $kills workers killed with SIGKILL"
echo "$kills" > "$LOG_DIR/kills"
