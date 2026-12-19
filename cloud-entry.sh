#!/bin/sh
set -eu
if [ -n "${WORKER_CA:-}" ]; then
  umask 077
  export DOCKER_CERT_PATH=/run/worker
  mkdir -p "$DOCKER_CERT_PATH"
  printf %s "$WORKER_CA" | base64 -d > "$DOCKER_CERT_PATH/ca.pem"
  printf %s "${WORKER_CERT:?}" | base64 -d > "$DOCKER_CERT_PATH/cert.pem"
  printf %s "${WORKER_KEY:?}" | base64 -d > "$DOCKER_CERT_PATH/key.pem"
  unset WORKER_CA WORKER_CERT WORKER_KEY
fi
if [ "$#" -gt 0 ]; then exec "$@"; fi
set -- cloud --host 0.0.0.0 --port "${PORT:-4200}" --data-dir "${SLINGRUN_DATA_DIR:-/data}"
if [ -n "${SLINGRUN_PUBLIC_URL:-}" ]; then set -- "$@" --public-url "$SLINGRUN_PUBLIC_URL"; fi
exec node --no-warnings /app/dist/cli/main.js "$@"
