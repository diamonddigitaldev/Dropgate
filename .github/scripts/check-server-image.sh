#!/usr/bin/env bash
# Checks a built image of the server, from the repository's root:
#
#   bash .github/scripts/check-server-image.sh <image> <platform>
#
# Started as it is, with a port on 127.0.0.1 only, it must answer GET /api/info
# with server/package.json's version, and its health check must pass. It
# publishes nothing.
set -euo pipefail

image=$1
platform=$2

version=$(node -p "require('./server/package.json').version")
id=$(docker run -d --platform "$platform" -p 127.0.0.1::52443 "$image")
trap 'docker rm -f "$id" > /dev/null' EXIT
port=$(docker port "$id" 52443/tcp | head -n 1 | sed 's/.*://')

# Under emulation, another platform's image starts more slowly.
info=
for _ in $(seq 1 90); do
    if info=$(curl -sf "http://127.0.0.1:$port/api/info"); then break; fi
    sleep 1
done
if [ -z "$info" ]; then
    echo "$platform: GET /api/info never answered. The container's log:"
    docker logs "$id" 2>&1 | tail -n 40
    exit 1
fi
answered=$(printf '%s' "$info" | jq -r .version)
if [ "$answered" != "$version" ]; then
    echo "$platform: GET /api/info gives version $answered, but server/package.json has $version."
    exit 1
fi
echo "$platform: it starts, and GET /api/info gives version $version."

# The Dockerfile's health check runs every 30 s, after a 15 s start period.
health=
for _ in $(seq 1 120); do
    health=$(docker inspect --format '{{.State.Health.Status}}' "$id")
    if [ "$health" != starting ]; then break; fi
    sleep 1
done
if [ "$health" != healthy ]; then
    echo "$platform: its health check says $health."
    docker inspect --format '{{json .State.Health}}' "$id"
    exit 1
fi
echo "$platform: its health check passes."
