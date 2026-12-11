#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  printf '%s\n' 'Run this script with sudo.' >&2
  exit 1
fi

cd "$(dirname "$0")/../.."
install -d -m 700 /etc/lightpic
if [ ! -f /etc/lightpic/content-safety.env ]; then
  install -m 600 server/content-safety/.env.example /etc/lightpic/content-safety.env
fi
chmod 600 /etc/lightpic/content-safety.env

if docker container inspect lightpic-content-safety >/dev/null 2>&1; then
  owner=$(docker container inspect --format '{{index .Config.Labels "com.lightpic.service"}}' lightpic-content-safety)
  if [ "$owner" != content-safety ]; then
    printf '%s\n' 'Container name belongs to another service; deployment stopped.' >&2
    exit 1
  fi
fi

docker compose -f server/content-safety/compose.yaml config --quiet
docker compose -f server/content-safety/compose.yaml up -d --build --wait --wait-timeout 60
docker compose -f server/content-safety/compose.yaml ps
