<div align="center">
   <img alt="Dropgate Logo" src="./public/assets/icon.png" style="width:100px;height:auto;margin-bottom:1rem;" />

   # Dropgate Server

   <p style="margin-bottom:1rem;">A Node.js-based backend for secure, privacy-focused file sharing with optional end-to-end encryption support.</p>
</div>

<div align="center">

![license](https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square)
![version](https://img.shields.io/badge/version-4.0.0--alpha.4-brightgreen?style=flat-square)
![docker](https://img.shields.io/badge/docker-supported-blue?style=flat-square)

[![discord](https://img.shields.io/discord/667479986214666272?logo=discord&logoColor=white&style=flat-square)](https://diamonddigital.dev/discord)
[![buy me a coffee](https://img.shields.io/badge/-Buy%20Me%20a%20Coffee-ffdd00?logo=Buy%20Me%20A%20Coffee&logoColor=000000&style=flat-square)](https://www.buymeacoffee.com/willtda)

</div>


## Available on TrueNAS and umbrelOS

Install **Dropgate Server** on your favourite home server platform:

| Platform | Install | Learn more |
|----------|---------|------------|
| **TrueNAS** | [Apps Market →](https://apps.truenas.com/catalog/dropgate-server) | [Announcement](https://diamonddigital.dev/blog/announcing-dropgate-for-truenas) |
| **umbrelOS** | [App Store →](https://apps.umbrel.com/app/dropgate-server) | [Announcement](https://diamonddigital.dev/blog/announcing-dropgate-for-umbrelos) |

## Overview

**Dropgate Server** is the official backend and reference implementation for secure, privacy-focused file sharing using the Dropgate protocols: [DGUP (Dropgate Upload Protocol)](../docs/technical/DGUP.md) and [DGDTP (Dropgate Direct Transfer Protocol)](../docs/technical/DGDTP.md).

It runs on a home server or NAS, a VPS or in Docker, and works behind a tunnel or reverse proxy such as Cloudflare Tunnel or Tailscale.

Files move in one of two ways:

- **Hosted uploads (classic mode)** - you upload a file, share a link, and the server holds it for a while.
- **Direct transfer (P2P)** - when enabled, files go from one device to another and the server only helps them connect.

With **E2EE**, the server is a **blind data relay**. The contents can't be read without the decryption key, which stays on the client.


## Defaults

Out of the box, the server is cautious:
- ✅ The Web UI is on
- ✅ Direct Transfer (P2P) is on
- ❌ Hosted uploads are off until you turn them on

You can start it, try the Web UI and then choose what to allow.


## Quick Start (Manual)

Requires Node.js 26 or later, which the Docker image runs and the tests run on.

```bash
git clone https://github.com/diamonddigitaldev/Dropgate.git
cd Dropgate/server
npm ci
npm start
```

Enable hosted uploads:

```bash
ENABLE_UPLOAD=true npm start
```

(Windows PowerShell)

```powershell
$env:ENABLE_UPLOAD="true"
npm start
```


## Running the Tests

Requires Node.js 26 or later.

```bash
npm ci
npm test
```

Each test starts its own copy of the server in a temporary folder on a free port, so it never touches your `data/` folder or a running server. Server settings in your shell (`LOG_LEVEL`, `ENABLE_UPLOAD` and so on) are ignored during tests.

Tests for known issues are marked as expected failures (the server has none at the moment). They pass while the issue exists, and fail once it's fixed, so the marker can't be forgotten. To see what each one is waiting on, run the tests with the TAP reporter, which prints each label:

```bash
node --test --test-reporter=tap "test/*.test.mjs"
```

GitHub Actions runs the tests this way on Ubuntu and Windows ([`ci.yml`](../.github/workflows/ci.yml)).

The Web UI is tested in real browsers by the [integration tests](../tests/integration/README.md), which start the server with the same harness.

The server shares its version with the client and core, and they're released together ([Releases](../README.md#releases)). Change it in `package.json`, `package-lock.json` and the badge at the top of this README together, or GitHub Actions fails.


## The Web UI's Core Library

The Web UI runs on [`@dropgate/core`](../packages/dropgate-core/README.md), loaded from [`public/js/dropgate-core.js`](public/js/dropgate-core.js). That file is core's build, written by `npm run build` in `packages/dropgate-core` and committed, so the server and its Docker image don't need core built first. Don't edit it: change core's source and build it again ([Building and Testing](../docs/core/building-and-testing.md)). GitHub Actions fails if it isn't core's build, or if the Docker image doesn't carry it as it is.


## Running with Docker

```bash
docker run -d \
  --name dropgate-server \
  --restart unless-stopped \
  -p 52443:52443 \
  -e ENABLE_UPLOAD=true \
  -e UPLOAD_ENABLE_E2EE=true \
  -e UPLOAD_PRESERVE_UPLOADS=true \
  -e UPLOAD_MAX_FILE_SIZE_MB=1000 \
  -v /path/to/dropgate/data:/app/data \
  willtda/dropgate-server:latest
```

Everything the server keeps is in `/app/data`, so that's the one folder to map, as above. Its uploads are in `/app/data/uploads`, cleared at each start unless `UPLOAD_PRESERVE_UPLOADS=true`; the rest of it is the server's own data, which is never cleaned (the accounts file, with [accounts](#accounts) on). Without a mapping, it all goes when the container is removed. The entrypoint makes the folder and hands it to the user the server runs as, and [`docker-compose.yml`](docker-compose.yml) keeps it in a named volume, `dropgate-data`.

**Changed in 4.0:** the image's folder is `/app`, not `/usr/src/app`, and uploads moved into `/app/data`. A mapping of version 3's `/usr/src/app/uploads` does nothing in version 4, whose server can't serve version 3's uploads anyway: map `/app/data` instead, and remove the old folder (see [Upgrading from Dropgate 3](#upgrading-from-dropgate-3)).

The image holds only what the server runs, and its license: the Dockerfile copies the package files, `server.js`, `accounts.js`, `address-counts.js`, `rendezvous.js`, `views/`, `public/`, `LICENSE` and `entrypoint.sh`, and `.dockerignore` keeps the tests, `test/`, out of the build context altogether. Its `org.opencontainers.image.licenses` label is `AGPL-3.0-only`, as `package.json` gives it.

Images are built for `linux/amd64` and `linux/arm64`. Which one you get depends on the tag:

| Tag | Image |
|---|---|
| `latest` | The newest stable release |
| `beta` | The newest beta or stable release |
| `alpha` | The newest release of any kind |
| `3` | The newest stable 3.x release |
| `3.0` | The newest stable 3.0.x release |
| `3.0.14` | That exact version |

None of the tags ever moves to an older version. Pin a major, such as `3`, to stay on it. See [Releases](../README.md#releases) for how an image is built and checked.


## Environment Variables

Every on/off setting takes `true` or `false`, in any case. Unset or empty, it has its default.

**Changed in 4.0:** anything else in one stops the server at startup, naming the setting. Dropgate 3 took a typo such as `ENABLE_UPLOAD=yes` as the default and said nothing.

### General

| Variable | Default | Description |
| --- | --- | --- |
| `SERVER_PORT` | `52443` | Port to run the server on. |
| `SERVER_NAME` | `Dropgate Server` | Display name used by the Web UI and `GET /api/info`. |
| `ENABLE_WEB_UI` | `true` | Enables the Web UI at `/`. |
| `LOG_LEVEL` | `INFO` | `NONE`, `ERROR`, `WARN`, `INFO`, `DEBUG`. At `NONE` the server writes nothing at all, errors included. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window in milliseconds (`0` disables rate limiting). |
| `RATE_LIMIT_MAX_REQUESTS` | `25` | Requests allowed per window (`0` disables rate limiting). |
| `TRUST_PROXY` | none | How many reverse proxies are in front of the server, so the client's address is the one the first of them adds to `X-Forwarded-For`: `1` (or `true`) behind one, a whole number for more. Unset, empty, `0` or `false`, no proxy is trusted, and a client's address is its connection's. The rate limiter and the limits by address count by it. **Behind a reverse proxy, set it** (`TRUST_PROXY=1` for one), or every client shares the proxy's address; reached directly, leave it unset, or a client can name any address it likes. Anything else stops the server at startup; the value is logged at `INFO` as it starts. **Changed in 4.0:** Dropgate 3 always trusted one proxy (see [HTTPS / Reverse Proxy Setup](#https--reverse-proxy-setup)). |

### Hosted Uploads (classic mode)

| Variable | Default | Description |
| --- | --- | --- |
| `ENABLE_UPLOAD` | `false` | Enables the hosted upload protocol and routes. |
| `UPLOAD_ENABLE_E2EE` | `true` | Enables end-to-end encryption for hosted uploads (keys stay client-side). |
| `UPLOAD_PRESERVE_UPLOADS` | `false` | Persist uploads across restarts (uses `data/uploads/db/`). |
| `UPLOAD_MAX_FILE_SIZE_MB` | `100` | Max upload size in MB, counted in 1024s (`100` is 100 × 1024 × 1024 bytes). It applies to the whole upload: several files count together (`0` = unlimited). |
| `UPLOAD_MAX_STORAGE_GB` | `10` | Max total storage in GB, counted in 1024s (`0` = unlimited). |
| `UPLOAD_MAX_FILE_LIFETIME_HOURS` | `24` | Max file lifetime in hours (`0` = unlimited). |
| `UPLOAD_MAX_FILE_DOWNLOADS` | `1` | Max downloads before file is deleted (`0` = unlimited). |
| `UPLOAD_CHUNK_SIZE_BYTES` | `5242880` | Upload chunk size in bytes (default 5MB). Minimum `65536` (64KB), maximum `67108864` (64MB): outside that, the server doesn't start. Smaller values increase per-chunk overhead; larger values may need proxy body-size adjustments. |
| `UPLOAD_MAX_PAUSE_MINUTES` | `60` | How long an upload or a download can stay paused before the server drops it, in whole minutes from `1` to `1440` (a day), or `0` to turn pausing off. Anything else stops the server at startup. `GET /api/info` gives it as `maxPauseMinutes`. A paused upload ends at once when its pause runs out, and a restart ends it sooner. A pause holds an upload only once a chunk has arrived since its last pause. |
| `UPLOAD_MAX_IN_PROGRESS_PER_IP` | `5` | The most uploads one address can have in progress at once, paused ones included (an IPv6 address counts with the rest of its /56 network, as the rate limiter counts it): one more is refused `429` until one finishes, is cancelled or ends. A whole number; `0` for no limit, with a warning. Anything else stops the server at startup. Behind a reverse proxy, set `TRUST_PROXY`, or every client shares the proxy's count. |
| `UPLOAD_BUNDLE_SIZE_MODE` | none | **Removed in 4.0.** The size limit always applies to the whole upload. Set to `per-file`, the server stops at startup and says why; any other value is ignored, with a warning. |

**Removed in 4.0:** `UPLOAD_ZOMBIE_CLEANUP_INTERVAL_MS`. An upload in progress ends at its own deadline instead (see [Storage and Lifecycle](#storage-and-lifecycle)), so nothing sweeps for abandoned ones, and the server ignores the setting.

### Direct Transfer (P2P)

| Variable | Default | Description |
| --- | --- | --- |
| `ENABLE_P2P` | `true` | Enables direct transfer (P2P). With it off, the settings below aren't read. |
| `P2P_STUN_SERVERS` | `stun:stun.cloudflare.com:3478` | The STUN servers browsers are offered, to find their way through a router: `stun:` or `stuns:` addresses, each a host and an optional port, separated by commas or spaces. `none` offers none at all, for a server used only on one network or to keep devices' addresses away from a third party. Set to nothing, a `turn:` address or anything else, the server stops at startup and says why. |
| `P2P_LOCATOR_LETTERS` | `2` | How many of a code's four letters the server hands out: `2` lets 576 codes wait for a receiver at once, `3` lets 13,824 (each then has one letter fewer of its own). A guess at a code is then right 1 time in 5.76 million with `2`, or 1 in 240,000 with `3`; each address has 5 tries by code in 10 minutes that don't prove right, so one address makes about one right guess in 8,000 days with `2`, and in 330 with `3` (many addresses together do better in proportion). Choose `3` for a busy server knowing that; a link can't be guessed. Anything else stops the server at startup. |
| `P2P_MAX_CODES_PER_IP` | `5` | The most unused codes one address can hold at once (an IPv6 address counts with the rest of its /56 network, as the rate limiter counts it). A sender past it gets a link and no code. A whole number; `0` turns codes off, so direct transfers go by link only. Anything else stops the server at startup. |
| `PEERJS_DEBUG` | none | **Removed in 4.0.** Set to anything, the server warns once at startup that it's ignored. |

Dropgate 4's direct transfers find each other through the server's rendezvous, a WebSocket at `/api/v4/rendezvous`, on the server's own port. A reverse proxy in front of the server has to pass WebSocket upgrades through to it (Dropgate 3's PeerJS, at `/peerjs`, needed the same). Each connection counts against `RATE_LIMIT_MAX_REQUESTS` like a request. The rendezvous keeps a transfer's room in memory while the sender is connected, and relays the sealed messages that set up the two devices' own connection without reading them; it writes nothing to disk, and logs only that a room opened or closed, a receiver joined, no code was free, or a join by code was refused after too many tries, at `DEBUG` ([DATA-PROCESSING.md §2.3](../docs/technical/DATA-PROCESSING.md#23-dropgate-server--p2p-signalling-dgdtp)). The Web UI's direct transfers run on it. **PeerJS is gone:** Dropgate 3's direct transfers signalled through it at `/peerjs`, and anything there, over HTTP or as a WebSocket, is now answered 410, `VERSION_UNSUPPORTED`, telling a Dropgate 3 app to update, whether `ENABLE_P2P` is on or off. A code from a Dropgate 3 sender finds no transfer, and the `peer`, `peerjs` and Express 4 packages are no longer installed.

**The pages.** A sender starts from the home page, which shows the transfer's code and its link (`https://<server>/p2p#<secret>`), with a QR code of the link. The receiver's page is `/p2p`: the server answers it with the same page for every request, since what it receives comes after the `#`, which a browser never sends. A link's page says "Ready to Connect" and asks the server nothing until Connect is clicked. A code typed on the home page opens `/p2p#ABCD-1234`, which the page takes out of the address before asking anything, and connects at once; `/p2p` alone asks for a code, and connects it there. Both pages take the code in eight boxes, which screen readers and password managers see as one field ("Sharing code", `autocomplete="one-time-code"`): four letters (A to Z without I and O), then four digits, any other key refused, and no Go button: it opens once all eight are in. Pasted into it, a code in any form, or text holding exactly one, does the same; a link opens its own page (an upload's with its key, sending nothing about the upload first; a direct transfer's "Ready to Connect"; a Dropgate 3 link the older-version page); another server's link says "URL must be from this server.", and anything else "That isn't a code or a Dropgate link." An upload's bare ID is no longer taken there: its link is. Then the files and their size, Download or Decline, Pause and Resume on both pages, and Cancel. Once the transfer is complete, declined or cancelled, the receiver's page offers Receive More Files, which asks for another code. If the connection drops after Download, both pages say "Reconnecting…" with the time left, or that they're waiting for the other device to come back while it has left the server too, and carry on once it's back. A pause made meanwhile is said in a line under the time left. After 2 minutes still reconnecting, the receive page says "Couldn't reconnect to the sender." and the sending page "Couldn't reconnect to the recipient." A Dropgate 3 direct transfer's link, `/p2p/<code>`, gets the older-version page (410), as a Dropgate 3 bundle's does. With `ENABLE_P2P=false`, `/p2p` is the not-found page.

**Codes.** A sender can ask the rendezvous for a code, such as `ABCD-1234`, which a person can type. Only its first letters, the locator, come from the server's pool; the rest never leaves the sender's device. A code takes one try: the first message a receiver sends by it uses it up. Each locator that leaves a room, used or not, waits 5 minutes before it's handed out again, and an unused code is released 10 minutes after its sender last asked for it or renewed it (the apps renew theirs while they're open). When every code is waiting, or the sender's address holds `P2P_MAX_CODES_PER_IP` of them, the sender gets a link and no code, and its app asks again later. The count by address holds a keyed hash of each address, never the address itself, with a key made at random when the server starts. **Tries by code** are counted the same way: each address has at most 5 in any 10 minutes that don't prove right (a wrong code, or a join that sends nothing or leaves), and past them a receive by code from that address is refused ("Too many codes have been tried from this network.") until the oldest is 10 minutes old. A right code isn't counted, so receiving by code is never held back.


### Accounts

With accounts on, only people an admin has invited can upload or start a direct transfer. What the server keeps of them is in [Privacy](../docs/PRIVACY.md#-accounts).

| Variable | Default | Description |
| --- | --- | --- |
| `ENABLE_ACCOUNTS` | `false` | Turns accounts on, so uploading and sending directly need a sign-in. Receiving never does. With them off, the settings below aren't read and no accounts file is made. |
| `ACCOUNTS_ENABLE_WEB_ADMIN` | `true` | Whether admins can manage accounts in the Web UI. With `false`, neither the page's Accounts view nor its script (`/js/accounts-view.js`) is served, and admins still have the desktop app and the API. `GET /api/info` gives it as `accounts.webAdmin`, which is also `false` with `ENABLE_WEB_UI=false`. |
| `ACCOUNTS_SESSION_DAYS` | `30` | How long a sign-in lasts, in whole days from `1` to `365`. Anything else stops the server at startup. A restart ends every sign-in sooner. |

**Signing in** is by account number, which is made when an invite is redeemed. The routes are in [DGUP §3.6](../docs/technical/DGUP.md#36-accounts). After 10 failed sign-ins or invites from one address in 15 minutes, the server refuses more from it until the oldest is 15 minutes old. If over 50 fail in that time across every address, it logs one `WARN`.

**In the Web UI**, Sign In is in the home page's top right corner. Start Upload or a direct transfer asks for the number first when the page isn't signed in. The number field is marked for password managers, filed under the server's address. The sign-in is kept in the page's memory only, never in cookies or browser storage, so it lasts until the page is reloaded or closed. Once signed in, the corner shows the account's name, or "Account", with a menu holding Rotate Account Number and Sign Out, and Accounts for an admin. Rotate Account Number gives a new number, shown once, and signs out every other device. Over plain HTTP from another machine, Sign In asks first, as a transfer does, and the warning names the account number.

**In the desktop app**, each saved server has its own Sign In, Redeem Invite, Rotate Account Number and Sign Out, and Manage Accounts for an admin ([Signing In](../client/README.md#signing-in)). Its sign-ins outlast the app, encrypted by the system.

**Invites.** An invite's link is `https://<server>/invite#<secret>`. Opened in a browser, it shows the home page's invite view, which takes the secret out of the address bar at once. Accept makes the account and shows its number once, with Copy. Continue goes on, signed in. A used or bad invite says so only after Accept. Someone already on the home page can paste the link, or the `/invite#<secret>` path from the log, into Sign In's Redeem Invite. With `ENABLE_WEB_UI=false`, `/invite` is the not-found page.

**Managing accounts.** An admin's Accounts view lists every account and every pending invite. New Invite takes an optional name and a role, then shows the invite's link, with Copy and a QR code. The link is shown only then, and works once, within 7 days. Withdraw stops it working. Rename, Make Admin or Make User, Disable or Enable, and Remove change an account at once. A disabled or removed account is signed out everywhere, which also stops its uploads. The last admin can't be made a user, disabled or removed. When an admin is, every pending admin invite is withdrawn.

**A lost number** can't be found again: the server keeps only its hash. An admin sends a new invite and removes the old account. If the only admin's number is lost, `admin-invite` (below) gives a new admin invite.

**The accounts file** is `data/accounts.sqlite` (`/app/data/accounts.sqlite` in Docker). It's made at the first start with accounts on, and nothing clears it, whatever `UPLOAD_PRESERVE_UPLOADS` says. On Linux only the server's own user can read it. Back it up with the rest of `data/`. Turning accounts off leaves it, and turning them on again uses it. If the server can't write to `data/`, or can't read the file, it stops at startup and says so.

It holds an ID, a role, a name if an admin gave one, whether the account is disabled, and a hash of the account number. A pending invite is kept as its role, its name, when it ends and a hash of its secret. There are no times, addresses or usage in it, and nothing that says which account made an upload. Account numbers are hashed with Argon2id (19 MiB, 2 passes, 1 lane).

**The first admin.** Until there's an admin, each start logs one invite at `INFO`:

```
No admin yet. Open /invite#<secret> at this server's address to become its admin. It works once, within 24 hours.
```

With `ENABLE_WEB_UI=false` it says to paste `/invite#<secret>` into the desktop app's Redeem Invite instead, and so does the command below. It ends at the next start, or as soon as there's an admin. It's never written to the accounts file. It's the only secret the server logs, so treat the log as private until it's used. With `LOG_LEVEL` at `WARN`, `ERROR` or `NONE` it isn't logged, and the command below gives one instead.

**`admin-invite`** prints a new admin invite at any time, whether or not there's an admin, while the server runs:

```bash
docker exec dropgate-server node server.js admin-invite
```

Run from a copy of the repository, it's `node server.js admin-invite` in `server/`, with the same `ENABLE_ACCOUNTS=true`. The invite works once, within 24 hours. `docker exec` runs as root, so the command first switches to the user who owns `data/`, and the accounts file stays the server's.


## Server Info Endpoint

You can sanity-check your server and see what it supports via:

- `GET /api/info`

Example response:

```json
{
  "name": "Dropgate Server",
  "version": "4.0.0-alpha.4",
  "protocols": {
    "dgup": { "major": 4, "minor": 0 },
    "dgdtp": { "major": 4, "minor": 0 }
  },
  "logLevel": "INFO",
  "capabilities": {
    "upload": {
      "enabled": true,
      "e2ee": true,
      "maxSizeMB": 100,
      "maxLifetimeHours": 24,
      "maxFileDownloads": 1,
      "chunkSize": 5242880,
      "maxPauseMinutes": 60,
      "credentialRequired": false
    },
    "p2p": {
      "enabled": true,
      "iceServers": [
        {
          "urls": [
            "stun:stun.cloudflare.com:3478"
          ]
        }
      ],
      "codeLetters": 2,
      "credentialRequired": false
    },
    "webUI": {
      "enabled": true
    },
    "accounts": {
      "enabled": false
    }
  }
}
```

With uploads off, `upload` is `{ "enabled": false }` and nothing more, and the same goes for `p2p` with direct transfer off. `maxSizeMB` is `UPLOAD_MAX_FILE_SIZE_MB` as set, in 1024s, and `maxPauseMinutes` is `0` when pausing is off. `iceServers` is `[]` with `P2P_STUN_SERVERS=none`. `codeLetters` is `P2P_LOCATOR_LETTERS`, how many of a code's letters are the server's, or `0` when `P2P_MAX_CODES_PER_IP=0` turns codes off. Dropgate 3's `peerjsPath` and `peerjsDebugLogging` are gone. With [accounts](#accounts) on, both `credentialRequired` are `true` and `accounts` is `{ "enabled": true, "webAdmin": true }`, with `webAdmin` as set. It never says how many accounts there are. The answer is never cached. The [DGUP spec](../docs/technical/DGUP.md#3-capability-discovery) describes each field.


## HTTPS / Reverse Proxy Setup

For **E2EE** and **Direct Transfer (P2P)** in browsers, you generally want HTTPS (localhost is the common exception).
Run the server behind a reverse proxy that terminates TLS:

* [NGINX](https://nginx.org/)
* [Caddy](https://caddyserver.com/)
* [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/)
* [Tailscale Funnel](https://tailscale.com/kb/1223/funnel/)

**Set `TRUST_PROXY` to how many there are in front of the server: `TRUST_PROXY=1` behind one.** The server then takes each client's address from the `X-Forwarded-For` header the proxy adds, for the rate limiter and the limits by address. Unset, it trusts no proxy and counts every request by the address it came from: behind a proxy that's the proxy's own, so all clients share one count, and the server warns once, at the first request carrying `X-Forwarded-For`. Leave it unset for a server reached directly, such as one on a local network, where a client could otherwise name its own address in the header. **Changed in 4.0:** Dropgate 3 always trusted one proxy, so a Dropgate 3 server behind one needs `TRUST_PROXY=1` added when it moves to 4. A tunnel such as Cloudflare Tunnel or Tailscale Funnel connects to the server as a proxy does, and needs it set too.

On plain HTTP the Web UI still encrypts uploads. On `localhost` or `127.0.0.1` it does so as on HTTPS, since browsers count localhost as secure. From another machine, such as `http://192.168.1.10`, it encrypts with core's own JavaScript crypto, as the browser gives the page no Web Crypto there. Someone on the network could change the page itself, so every page shows "This server isn't using HTTPS. Use it only on a network you trust.", and each page asks before its first transfer on each page load ("Connection Not Secure"): an upload or direct send on the home page, a download, or Connect on the receive page. The server says so as it starts, unless end-to-end encryption and direct transfer are both off: "Plain HTTP: browsers on other machines will show a warning. Serve it over HTTPS." ([DGUP §4.10](../docs/technical/DGUP.md#410-plain-http)). An upload's download page, `https://<host>/<id>`, one file or several, is served over HTTP and HTTPS alike: the page itself decides how to save the file. Over plain HTTP from another machine it asks before its first download too, and with no way to write to disk as the file comes, it keeps an encrypted upload in memory and hands it to the browser at the end, up to 1 GB; over that, the page says "Download Too Large" before anything is downloaded. An unencrypted upload goes straight to the browser, with no limit. A direct transfer's receive page does the same up to 1 GB, several files as one ZIP; over that, core refuses the offer as it comes, and the page says "Transfer Too Large". (In 3.x, an encrypted bundle's page needed HTTPS even on localhost; that's fixed in 4.0.) A Dropgate 3 bundle's link, `https://<host>/b/<id>`, answers 410 with a page saying it was made with an older version. A Dropgate 3 single file's link, `https://<host>/<id>#<key>`, names an upload the server doesn't have, so it answers 404, and the page, reading the key's older shape in the browser, says the same.

The Web UI's upload can pause: **Pause** stops it part-way, the card says until when the server keeps it ("Kept until 14:32.", `UPLOAD_MAX_PAUSE_MINUTES` from the pause, as a local time), and **Resume** carries it on. Nothing resumes by itself: still paused then, the upload ends. With `UPLOAD_MAX_PAUSE_MINUTES=0` there's no Pause. The download pages have no Pause of their own. A browser's own Pause works in Chrome while the page stays open; in Firefox it ends the download, which then has to be downloaded again ([DGUP §9.2](../docs/technical/DGUP.md#92-the-download-page)).

The Web UI looks and behaves as the desktop app does, and says what it says wherever the two show the same thing: how an upload will go ("End-to-end encrypted. drop.example.com can't read your files or their names."), what the server allows, an upload under way, paused or done, its link copied, and Delete. Its modals (Connection Not Secure, the Upload Security Warning, Delete This Upload? and the QR code) close on Escape as Cancel, as their close button and backdrop do, and the focus goes back to the button that opened them; with no modal open, Escape goes back to the start, but never while an upload is under way. Its toasts are the desktop app's: centred at the top, filled with their kind's colour, gone after 4.5 seconds. Empty files, and folders dropped on it, are skipped, and it says so; a dropped file is told from a folder without reading it, so a large file with no type, such as an ISO, is taken like any other. Every text and control meets WCAG 2.2 AA contrast in the light theme and the dark one, which follow the browser's, with a solid focus ring for the keyboard. Every size it shows, the limit ("Max upload size") included, counts in 1024s, as `UPLOAD_MAX_FILE_SIZE_MB` does: 1.5 MB is 1,572,864 bytes.


## Storage and Lifecycle

- Everything the server keeps is in `data/`, beside `server.js` (`/app/data` in Docker).
- Uploaded files live in `data/uploads/`. The server writes `data/uploads/dropgate-storage.json` at each start, saying which version's layout the folder holds, and keeps its uploads in `data/uploads/objects/`, one file each, a single file or several alike. With `UPLOAD_PRESERVE_UPLOADS=true`, their records are in `data/uploads/db/objects.sqlite`.
- Uploads in progress are in `data/uploads/tmp/`, which is cleared at every start.
- The rest of `data/` is the server's own data, and it's never cleaned. With [accounts](#accounts) on, that's `data/accounts.sqlite`.
- Files can be set to expire after a certain period or after a certain number of downloads. An upload is gone the moment it expires: from then on the server answers as if it had never existed, and deletes it within a minute.
- An upload in progress ends 5 minutes after the last chunk it sent (or after its start, until one comes), or, paused after one, when its pause runs out (`UPLOAD_MAX_PAUSE_MINUTES`). Nothing else keeps it: asking about it, or pausing it again with no chunk since, doesn't, so an upload that sends nothing can't hold the storage it reserved. It ends at once: its temporary file and the storage it reserved go.
- One address has at most `UPLOAD_MAX_IN_PROGRESS_PER_IP` uploads in progress at once (5 by default), paused ones included; one more is refused `429` until one finishes, is cancelled or ends. They're counted by a keyed hash of the address, never the address, under a key made at random at each start.
- A download takes a lease, kept in memory only, and counts once when it ends if it sent anything, however many requests or files it took. At its upload's download limit, the upload is deleted at once, several files as a whole. While open downloads already make the limit, a new one is asked to wait. `UPLOAD_MAX_PAUSE_MINUTES` is also how long a paused download is kept.
- The uploader can delete an upload at once, with the manage token only their page or app holds: in the Web UI, **Delete Upload** on the result screen, while the page is open. With `UPLOAD_PRESERVE_UPLOADS=true`, a deleted record is overwritten with zeros in the database.
- Storage used, for `UPLOAD_MAX_STORAGE_GB`, is what's in `data/uploads/objects/` plus what every upload in progress has reserved. Nothing else in the folder counts.

### Upgrading from Dropgate 3

A Dropgate 4 server can't serve anything a Dropgate 3 server stored, and Dropgate 3's links stop working when it starts: a Dropgate 3 app or link is told to update. Its direct transfers don't work either, in either direction: a Dropgate 3 app's direct send or receive is told to update, and its direct links open the older-version page.

- **In persistent mode** (`UPLOAD_PRESERVE_UPLOADS=true`), each start deletes exactly what a Dropgate 3 server left in `data/uploads/`: its two databases (`db/file-database.sqlite` and `db/bundle-database.sqlite`, with SQLite's own files beside them) and its stored files, named by their IDs. It logs one `INFO` line, such as "Removed 3 uploads left by Dropgate 3. Dropgate 4 can't serve them, and their links stopped working when it started.", with no ID or name. Nothing else in `data/uploads/` is touched. They're only there if Dropgate 3's folder was mapped onto `/app/data/uploads`.
- **In the default mode,** the start clears `data/uploads/` as always, Dropgate 3's files with the rest.
- **The server never looks in Dropgate 3's own folder,** so remove it yourself: in Docker, the volume or folder you mapped to `/usr/src/app/uploads`; run from a copy of the repository, `server/uploads/` beside `server/data/`.


## Logging and Privacy

Dropgate tries to keep logs **minimal and transparent**.
For the full breakdown of what gets logged (and what doesn’t), see:

- [`docs/PRIVACY.md`](../docs/PRIVACY.md)

If you’re debugging a problem, temporarily enable `LOG_LEVEL=DEBUG`, reproduce the issue, then turn it back down.


## License

Licensed under the **AGPL-3.0 License**.
See the [LICENSE](./LICENSE) file for details.


## Acknowledgements

* Logo designed by [TheFuturisticIdiot](https://github.com/TheFuturisticIdiot)
* Built with [Node.js](https://www.nodejs.org/)
* Inspired by the growing need for privacy-respecting, open file transfer tools


### AI Disclosure

This project uses AI tools to aid development. Read our [AI Transparency & Quality Commitment](https://diamonddigital.dev/ai-transparency) statement for more information.


## Contact Us

* **Need help or want to chat?** [Join our Discord Server](https://diamonddigital.dev/discord)
* **Found a bug?** [Open an issue](https://github.com/diamonddigitaldev/Dropgate/issues)
* **Have a suggestion?** [Submit a feature request](https://github.com/diamonddigitaldev/Dropgate/issues/new?labels=enhancement)

<div align="center">
  <a href="https://diamonddigital.dev/">
  <strong>Created and maintained by</strong>
  <img align="center" alt="Diamond Digital Development Logo" src="https://diamonddigital.dev/img/png/ddd_logo_text_transparent.png" style="width:25%;height:auto" /></a>
</div>
