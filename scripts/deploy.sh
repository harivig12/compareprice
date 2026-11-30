#!/usr/bin/env bash
# Rebuild and restart the Jhola container, keeping exactly one previous build.
#
#   scripts/deploy.sh              tests, build, restart, health check, tidy
#   SKIP_TESTS=1 scripts/deploy.sh
#   JHOLA_CPUS=2 JHOLA_MEMORY=3g scripts/deploy.sh   other CPU / memory caps
#   JHOLA_DATA=/srv/jhola scripts/deploy.sh           another data folder
#
# Data folder: JHOLA_DATA, else the older BASKET_DATA, else ~/basket-data.
# Port: BASKET_PORTS (a docker -p value) wins; otherwise JHOLA_BIND and
# JHOLA_PORT as in .env (JHOLA_BIND=127.0.0.1 = this computer only). With none
# of them set it publishes 7777:7777 on every interface, as before.
# This script does not read .env; set the variables in the shell.
#
# The container is capped at JHOLA_CPUS cores (default 4) and JHOLA_MEMORY
# (default 4g): one catalogue sweep run took 4–6 of 8 cores and 2.6 GB
# (2026-11-30). Its log rotates at 10 MB, 3 files kept.
#
# The previous image is kept as jhola:previous. If the new container
# isn't healthy within HEALTH_WAIT seconds, the previous image is started again
# and the script exits 1. After a healthy start, only untagged leftovers of
# this project's builds are removed (label org.opencontainers.image.title=jhola).
# The data folder, volumes and other projects' images are never touched.
#
# Before 1.3 the container was called "basket" and the image "compareprice".
# The first deploy of 1.3 removes that container (it holds the same port) and
# keeps compareprice:latest as jhola:previous, so a rollback still works.
set -euo pipefail
cd "$(dirname "$0")/.."

NAME=${CONTAINER:-jhola}
IMAGE=jhola
LEGACY_NAME=basket
LEGACY_IMAGE=compareprice
DATA=${JHOLA_DATA:-${BASKET_DATA:-$HOME/basket-data}}
PORTS=${BASKET_PORTS:-${JHOLA_BIND:+$JHOLA_BIND:}${JHOLA_PORT:-7777}:7777}
# The health checks call the host side of the port mapping: [ip:]host:container.
HOST_PORT=$(awk -F: '{ print $(NF-1) }' <<<"$PORTS")
HEALTH_HOST=127.0.0.1
case "$PORTS" in *:*:*) ip=${PORTS%%:*}; [ "$ip" = 0.0.0.0 ] || HEALTH_HOST=$ip ;; esac
HEALTH_WAIT=${HEALTH_WAIT:-60}
CPUS=${JHOLA_CPUS:-4}
MEMORY=${JHOLA_MEMORY:-4g}
LABEL='org.opencontainers.image.title=jhola'

say() { printf '[deploy] %s\n' "$*"; }

start() {
  docker run -d --name "$NAME" --restart unless-stopped -p "$PORTS" \
    -v "$DATA:/data" -e TZ=Asia/Kolkata --shm-size=1g \
    --cpus="$CPUS" --memory="$MEMORY" \
    --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 "$1" >/dev/null
}

# Check the caps before anything is stopped: docker run refuses a bad value,
# and by then the running container would already be gone.
[[ $CPUS =~ ^[0-9]*\.?[0-9]+$ ]] || { say "JHOLA_CPUS=$CPUS is not a number of cores (e.g. 4 or 2.5)"; exit 1; }
[[ $MEMORY =~ ^[0-9]+(\.[0-9]+)?[kmgKMG][bB]?$ ]] || { say "JHOLA_MEMORY=$MEMORY is not a size with a unit (e.g. 4g or 3500m)"; exit 1; }
host_cpus=$(nproc 2>/dev/null || echo 1)
if awk -v c="$CPUS" -v n="$host_cpus" 'BEGIN { exit !(c > n) }'; then
  say "JHOLA_CPUS=$CPUS is more than this machine's $host_cpus cores; using $host_cpus"
  CPUS=$host_cpus
fi

healthy() {
  for _ in $(seq 1 "$HEALTH_WAIT"); do
    if curl -fsS "http://$HEALTH_HOST:$HOST_PORT/health" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

[ -d "$DATA" ] || { say "data folder $DATA not found; set JHOLA_DATA"; exit 1; }

if [ "${SKIP_TESTS:-}" != 1 ]; then
  say 'npm test'
  npm test --silent >/tmp/jhola-deploy-test.log 2>&1 || { say 'tests failed, nothing deployed (see /tmp/jhola-deploy-test.log)'; exit 1; }
fi

# Don't restart in the middle of a search: wait for the queue to drain.
for _ in $(seq 1 120); do
  h=$(curl -fsS "http://$HEALTH_HOST:$HOST_PORT/health" 2>/dev/null || true)
  case "$h" in *'"busy":true'*|*'"queued":'[1-9]*) say 'a job is running; waiting…'; sleep 10 ;; *) break ;; esac
done

# Keep the running image as :previous (re-tagging untags the older :previous).
if docker image inspect "$IMAGE:latest" >/dev/null 2>&1; then
  docker tag "$IMAGE:latest" "$IMAGE:previous"
elif docker image inspect "$LEGACY_IMAGE:latest" >/dev/null 2>&1; then
  docker tag "$LEGACY_IMAGE:latest" "$IMAGE:previous"
fi

say 'docker build'
docker build -q -t "$IMAGE:latest" . >/dev/null

say "restart $NAME"
docker rm -f "$NAME" >/dev/null 2>&1 || true
if [ "$NAME" != "$LEGACY_NAME" ] && docker container inspect "$LEGACY_NAME" >/dev/null 2>&1; then
  say "removing the pre-1.3 container $LEGACY_NAME"
  docker rm -f "$LEGACY_NAME" >/dev/null 2>&1 || true
fi
start "$IMAGE:latest"

if ! healthy; then
  say "new build not healthy after ${HEALTH_WAIT}s; rolling back to $IMAGE:previous"
  docker logs --tail 30 "$NAME" || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  if docker image inspect "$IMAGE:previous" >/dev/null 2>&1; then
    start "$IMAGE:previous"
    healthy && say 'previous build is running again' || say 'previous build did not come up either; check docker logs'
  fi
  exit 1
fi

# Healthy: drop this project's untagged leftovers (old :previous, build intermediates).
# The legacy builder chains intermediates, so repeat until nothing more is freed.
for _ in $(seq 1 20); do
  out=$(docker image prune -f --filter "label=$LABEL" 2>&1)
  case "$out" in *'deleted'*|*'Deleted'*) ;; *) break ;; esac
done
say "done: $(curl -fsS "http://$HEALTH_HOST:$HOST_PORT/health"); disk $(df -h / | awk 'NR==2{print $4" free ("$5" used)"}')"
