#!/usr/bin/env bash
# Checks a built image of the server, from the repository's root:
#
#   bash .github/scripts/check-server-image.sh <image> [platform]
#
# - The Web UI's core library in the image, public/js/dropgate-core.js, must be
#   server/public/js/dropgate-core.js byte for byte. CI checks that file is
#   core's build.
# - The server's license in the image, LICENSE, must be server/LICENSE byte for
#   byte, and its org.opencontainers.image.licenses label must be the license
#   server/package.json gives.
# - Started as it is, with a port on 127.0.0.1 only, it must answer GET
#   /api/info with server/package.json's version, and its health check must
#   pass. Its entrypoint must have made /app/data and /app/data/uploads, owned
#   by the user the server runs as.
# - `docker exec <container> node server.js admin-invite` runs as root. The
#   accounts file it makes must still belong to the server's user, and nobody
#   else may read it. With accounts on, it must print an invite beside the
#   running server, which must still be able to write to the file after.
#
# CI runs it on the image it builds on every push, and the release workflow's
# dry run on each platform's image. It pushes and publishes nothing, and the
# container is only reached from this machine.
set -euo pipefail

image=$1
platform=${2:-}
on=()
if [ -n "$platform" ]; then on=(--platform "$platform"); fi
label=${platform:-$image}

copy=$(mktemp)
for file in public/js/dropgate-core.js LICENSE; do
    if ! docker run --rm "${on[@]}" --entrypoint cat "$image" "/app/$file" > "$copy" ||
        ! cmp -s "$copy" "server/$file"; then
        echo "$label: the image's $file isn't server/$file."
        exit 1
    fi
    echo "$label: it carries server/$file as it is."
done

license=$(node -p "require('./server/package.json').license")
labelled=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.licenses"}}' "$image")
if [ "$labelled" != "$license" ]; then
    echo "$label: its org.opencontainers.image.licenses label is $labelled, but server/package.json's license is $license."
    exit 1
fi
echo "$label: its license label is $license, as server/package.json gives it."

version=$(node -p "require('./server/package.json').version")
id=$(docker run -d "${on[@]}" -p 127.0.0.1::52443 "$image")
with_accounts=
trap 'docker rm -f "$id" $with_accounts > /dev/null' EXIT
port=$(docker port "$id" 52443/tcp | head -n 1 | sed 's/.*://')

# Under emulation, another platform's image starts more slowly.
info=
for _ in $(seq 1 90); do
    if info=$(curl -sf "http://127.0.0.1:$port/api/info"); then break; fi
    sleep 1
done
if [ -z "$info" ]; then
    echo "$label: GET /api/info never answered. The container's log:"
    docker logs "$id" 2>&1 | tail -n 40
    exit 1
fi
answered=$(printf '%s' "$info" | node -e 'let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => console.log(JSON.parse(s).version))')
if [ "$answered" != "$version" ]; then
    echo "$label: GET /api/info gives version $answered, but server/package.json has $version."
    exit 1
fi
echo "$label: it starts, and GET /api/info gives version $version."

# The Dockerfile's health check runs every 30 s, after a 15 s start period.
health=
for _ in $(seq 1 120); do
    health=$(docker inspect --format '{{.State.Health.Status}}' "$id")
    if [ "$health" != starting ]; then break; fi
    sleep 1
done
if [ "$health" != healthy ]; then
    echo "$label: its health check says $health."
    docker inspect --format '{{json .State.Health}}' "$id"
    exit 1
fi
echo "$label: its health check passes."

# The entrypoint makes the folders the server writes to, and gives them to dropgate.
for dir in /app/data /app/data/uploads; do
    owner=$(docker exec "$id" stat -c '%U' "$dir" 2> /dev/null || echo 'no one (it is missing)')
    if [ "$owner" != dropgate ]; then
        echo "$label: $dir belongs to $owner, not dropgate."
        exit 1
    fi
done
echo "$label: /app/data and its uploads/ belong to dropgate, the user the server runs as."

# Accounts are off here, so there's no accounts file until the command, as root, makes it.
file=/app/data/accounts.sqlite
if docker exec "$id" test -e "$file"; then
    echo "$label: it made $file with accounts off."
    exit 1
fi
invite='^Open /invite#[A-Za-z0-9_-]{43} at this server'
said=$(docker exec -u root -e ENABLE_ACCOUNTS=true "$id" node server.js admin-invite 2>&1 || true)
if ! [[ $said =~ $invite ]]; then
    echo "$label: admin-invite printed no invite: $said"
    exit 1
fi
made=$(docker exec "$id" stat -c '%U:%G %a' "$file" 2> /dev/null || echo 'no one (it is missing)')
if [ "$made" != 'dropgate:dropgate 600' ]; then
    echo "$label: the accounts file admin-invite made as root is $made, not dropgate:dropgate 600."
    exit 1
fi
echo "$label: admin-invite, run as root, makes an accounts file that belongs to dropgate."

with_accounts=$(docker run -d "${on[@]}" -e ENABLE_ACCOUNTS=true "$image")
log=
for _ in $(seq 1 90); do
    log=$(docker logs "$with_accounts" 2>&1)
    if [[ $log == *'is running.'* ]]; then break; fi
    sleep 1
done
if ! [[ $log =~ 'No admin yet. Open /invite#'[A-Za-z0-9_-]{43}' ' ]]; then
    echo "$label: with accounts on and no admin, it logged no invite for the first one. The container's log:"
    printf '%s\n' "$log" | tail -n 40
    exit 1
fi
said=$(docker exec -u root "$with_accounts" node server.js admin-invite 2>&1 || true)
if ! [[ $said =~ $invite ]]; then
    echo "$label: admin-invite printed no invite beside the running server: $said"
    exit 1
fi
# An invite that has already expired goes at the server's next sweep, within a
# minute, if it can still write to the file. The command's own stays.
docker exec -u dropgate "$with_accounts" node -e "
    const accounts = require('./accounts').createAccounts({ dataDir: 'data' });
    accounts.makeInvite({ role: 'user', lifetimeMs: -1 });
    accounts.close();"
left=
for _ in $(seq 1 80); do
    left=$(docker exec -u dropgate "$with_accounts" node -p "
        new (require('better-sqlite3'))('data/accounts.sqlite').prepare('SELECT count(*) FROM invites').pluck().get()")
    if [ "$left" = 1 ]; then break; fi
    sleep 1
done
if [ "$left" != 1 ]; then
    echo "$label: after admin-invite ran as root, the server didn't remove an expired invite ($left left, not 1). The container's log:"
    docker logs "$with_accounts" 2>&1 | tail -n 40
    exit 1
fi
echo "$label: after admin-invite ran as root beside it, the server still writes to its accounts file."
