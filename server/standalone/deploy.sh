#!/bin/sh
set -eu
if [ "$(id -u)" -ne 0 ]; then
  printf '%s\n' 'Run this script with sudo.' >&2
  exit 1
fi
cd "$(dirname "$0")/../.."
install -d -m 700 /etc/lightpic
install -d -o 1000 -g 1000 -m 700 /var/lib/lightpic-safety
base=public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
docker run --rm --network none --mount "type=bind,source=$(pwd)/server/standalone/bootstrap.js,target=/bootstrap.js,readonly" \
  --mount type=bind,source=/etc/lightpic,target=/config "$base" node /bootstrap.js /config/standalone.env
if docker container inspect lightpic-safety-standalone >/dev/null 2>&1; then
  owner=$(docker container inspect --format '{{index .Config.Labels "com.lightpic.service"}}' lightpic-safety-standalone)
  if [ "$owner" != standalone ]; then
    printf '%s\n' 'Container name belongs to another service; deployment stopped.' >&2
    exit 1
  fi
fi
docker compose -f server/standalone/compose.yaml config --quiet
docker compose -f server/standalone/compose.yaml up -d --build --wait --wait-timeout 60
curl --fail --silent --show-error --max-time 5 http://127.0.0.1:8081/healthz
