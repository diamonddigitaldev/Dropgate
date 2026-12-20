# Dropgate Data Processing

**Last Updated:** November 2026

This document describes what data Dropgate collects, where and why it is stored, how it is processed, and when it is deleted. It covers all three components of the monorepo: the Dropgate Server, the Dropgate Client (Electron), and the `dropgate-core` library (which is also used in the Web UI).

Every claim here that Dropgate doesn't log or keep something links the automated test that checks it, by the test's name (or its first words, ending in "…").

---

## 1. Principles

Dropgate follows a data-minimisation approach:

- **No user accounts or authentication,** unless the server's operator turns on [accounts](../../server/README.md#accounts), which are off by default and not finished. Without them, there is no concept of a registered user. No usernames, passwords, email addresses, or tokens are collected (test: [the server asks no credential, and a client with an auth provider sends none](../../server/test/credentials.test.mjs)).
- **No tracking or analytics.** Dropgate does not embed analytics scripts, tracking pixels, or third-party telemetry (test: [every response sends no referrer, sets no cookie, and names no third-party origin in its CSP](../../server/test/privacy-data.test.mjs)).
- **No cookies.** Neither the server nor the Web UI sets any cookies, and none are ever sent: every request the Web UI, the core library and the Dropgate Client make omits credentials (`credentials: 'omit'`) (tests: [every response sends no referrer, sets no cookie…](../../server/test/privacy-data.test.mjs); [every fetch() in the web UI's pages and scripts omits credentials](../../server/test/web-ui-requests.test.mjs); [omits credentials from every request it makes](../../packages/dropgate-core/tests/client.test.ts); [a new profile's first server check reaches the server without ever reading the cookie store](../../tests/integration/desktop/first-check.spec.mjs)).
- **No persistent client-side web storage.** The Web UI does not use `localStorage`, `sessionStorage`, or `IndexedDB`. The one thing the browser keeps is the service worker that streamed downloads use (StreamSaver): after the first streamed download, it stays registered for the server's site. It stores no data. (Checked after every Web UI test in all three browsers, such as [uploads from the home page, is stored encrypted, and downloads intact from the standard download page](../../tests/integration/parity/hosted-single.spec.mjs): the site keeps no cookie, `localStorage`, `sessionStorage`, IndexedDB or Cache Storage entry, and at most that one service worker.)
- **Encryption by default.** When E2EE is enabled (the default), the server stores only ciphertext and has no mechanism to recover plaintext file content or filenames (test: [encrypted: one padded object, its chunks sealed and each sent with its digest; the secret and the name never reach the server](../../packages/dropgate-core/tests/hosted.test.ts)).

---

## 2. Data Inventory

The following tables enumerate every category of data processed by Dropgate, grouped by component.

### 2.1 Dropgate Server — Upload Protocol (DGUP)

| Data | Stored? | Where | Why | When Created | When Deleted |
|------|---------|-------|-----|--------------|--------------|
| **Stored upload** (a file or several, ciphertext or plaintext) | Yes | Filesystem: `data/uploads/objects/<id>` | Core purpose — the upload must be kept so recipients can download it: one object per upload, several files in one object. Encrypted, it holds a header the server reads only for its format and chunk size, then the chunks, with the files padded inside them. | On finishing (`POST /api/v4/upload/complete`). | On expiry, at its download limit, by its uploader's delete, or server restart (unless `UPLOAD_PRESERVE_UPLOADS=true`). |
| **Upload in progress** | Temporarily | Filesystem: `data/uploads/tmp/<uploadId>`; in memory: its ID, `encrypted`, size, chunk size and count, the file list (below), lifetime, download limit, manage-token hash, each chunk held with its SHA-256, the storage reserved, paused or not, whether a chunk has come since its last pause, its deadline, and its address's count key (below) | The chunks are written to disk as they arrive, each straight to its place as it comes, never held whole in memory. Each chunk's digest is kept, so the same chunk sent again is recognised and different bytes for it refused. The storage is reserved under a lock, so two uploads at once can't both take the last of it. No IP address, account or time it started (test: [an upload in progress holds what its start sent and how far it has got…](../../server/test/privacy-data.test.mjs)). | On starting (`POST /api/v4/uploads`). | On finishing (renamed), cancellation, its deadline (5 minutes after its last new chunk, or its start until one comes; or, paused after one, when the pause runs out: nothing else renews it, so an upload that sends nothing can't hold storage by asking about itself; tests: [uploads that send nothing hold the storage no longer than their first 5 minutes…](../../server/test/pause.test.mjs); [once a chunk has come, only another it didn't hold renews its 5 minutes…](../../server/test/pause.test.mjs)), or server restart, persistent mode included: never written to a database (test: [a restart ends a paused upload, in persistent mode too…](../../server/test/pause.test.mjs)). |
| **Uploads in progress per address** | Transiently | Server memory | So one client can't reserve the server's storage with many uploads at once: one address has at most `UPLOAD_MAX_IN_PROGRESS_PER_IP` in progress (5 by default; `0` for no limit), paused ones included. Each address with one is counted under its count key: HMAC-SHA-256 of the address (an IPv6 address's /56 network, as the rate limiter counts it), cut to 16 bytes, under a key of 32 random bytes made as the server starts and never written anywhere, with how many it has; each upload in progress keeps its count key, so its end lowers the count. **Privacy cost:** until Dropgate 4 an upload in progress held nothing of its address; it now holds this keyed hash while it's in progress, in memory only, never the address, and after a restart the same address has a different hash, so nothing links one run's counts to the next (tests: [the count holds no address: nothing in memory, on disk or in the log is one…](../../server/test/upload-addresses.test.mjs), which also looks through the server's whole memory for the addresses; [one address has at most 5 uploads in progress, paused ones included…](../../server/test/upload-addresses.test.mjs)). | When an address starts its first upload in progress. | When its last upload in progress finishes, is cancelled or ends, and at a restart. |
| **Upload ID** (UUID) | Temporarily | In memory, with the upload in progress | Names the upload in the `Dropgate-Upload` header of each request after the start, never in a URL. | On starting. | With the upload in progress; and kept 5 minutes after finishing (below). |
| **Upload's ID** (UUID) | Yes | Database (as key), and the object's file name | Identifies the upload in its link. | On finishing. | When the record is deleted. |
| **Size** (bytes) | Yes | Database | The stored object's size, padding included: for storage counting, `Content-Length` and ranges. | On finishing. | When the record is deleted. |
| **Encryption flag** (`encrypted`) | Yes | Database | How the upload is served: an encrypted one goes only through a client that can decrypt it, and isn't served while E2EE is off. | On finishing. | When the record is deleted. |
| **Expiry timestamp** (`expiresAt`) | Yes | Database | Drives automatic deletion. `null` if no expiry. | On finishing. | When the record is deleted. |
| **Maximum downloads** (`maxDownloads`) | Yes | Database | The upload's download limit, `0` for none. | On finishing. | When the record is deleted. |
| **Sealed file list** (`meta`) | Yes | Database | An encrypted upload's file names and sizes, encrypted by the client and padded to a size from 4 KiB to 1 MiB. The server can't read it, and its size says little about how many files there are. | On starting (in memory); on finishing (record). | When the record is deleted. |
| **File list** (`files`, unencrypted) | Yes | Database | An unencrypted upload's file names and sizes, for its download pages and the name a browser saves a single file under, as Dropgate 3 kept an unencrypted file's name. | On starting (in memory); on finishing (record). | When the record is deleted. |
| **Manage-token hash** | Yes | Database | The SHA-256 of a random token only the uploader's page or app holds, so the uploader can delete their own upload. The token itself is sent only with the delete (`DELETE /api/v4/objects/{id}`), compared with the hash, and never stored or logged (tests: [no stored byte holds a lease, a manage token, an ID, a name or an address](../../server/test/privacy-data.test.mjs); [Dropgate's own log lines never contain an ID, a name, a key…](../../server/test/privacy-logs.test.mjs)). | On starting (in memory); on finishing (record). | When the record is deleted. |
| **Download count** (`downloadCount`) | Yes | Database | Enforces the upload's download limit. Only stored when it has one. One download is one lease that sent any bytes, counted when the lease ends. | On finishing, at 0. | When the record is deleted. |
| **Download lease** | Temporarily | In memory: a random lease ID, the upload's ID, whether it has sent any bytes, paused or not, its deadline, and the answers sending its bytes now | So a download's retries, ranges and files count once, and two downloads can't both take a limit's last place. No IP address, account or time it was taken (test: [a lease holds only its upload's ID, its own, how far it has got and its deadline: nothing from the request](../../server/test/privacy-data.test.mjs)). | On a download's first request for the bytes (`GET /api/v4/objects/{id}/content` with no lease), or `POST /api/v4/objects/{id}/leases`. | When it's released, at its deadline (5 minutes after its last request, or, paused, when the pause runs out), when its upload is removed, or server restart. |
| **A finished upload's answer** | Temporarily | In memory: upload ID → the object's ID | So that finishing again gets the same answer. | On finishing. | 5 minutes later, or server restart. |
| **Storage format marker** | Yes | Filesystem: `data/uploads/dropgate-storage.json` | Says which version's layout the uploads folder holds (`{"format": 4}`), so a later version can tell. It holds nothing about any upload (test: [everything the server keeps is in data/…](../../server/test/startup.test.mjs)). | At every start with uploads on. | With the rest of the uploads folder: at shutdown and the next start in the default mode. |

### 2.2 Dropgate Server — What a Dropgate 3 Server Left

Dropgate 4 reads nothing a Dropgate 3 server stored, and no Dropgate 3 link works with it. So it keeps none of it either (test: [a persistent server deletes exactly Dropgate 3's layout as it starts, logging one line with the count and no ID or name](../../server/test/dropgate3.test.mjs)):

| Data | Stored? | Where | Why | When Created | When Deleted |
|------|---------|-------|-----|--------------|--------------|
| **A persistent Dropgate 3 server's uploads** | Deleted | `data/uploads/`: `db/file-database.sqlite` and `db/bundle-database.sqlite` (with SQLite's `-wal`, `-shm` and `-journal` files), and stored files named by their IDs | Nobody can reach them any more, so keeping them would only keep data. Nothing else in `data/uploads/` is touched. | By Dropgate 3. | At each start in persistent mode, with one `INFO` line giving how many uploads went, and no ID or name ([DGUP §10.4](./DGUP.md#104-a-dropgate-3-servers-leftovers)). In the default mode, the start clears `data/uploads/` whole anyway. |
| **A Dropgate 3 folder the server doesn't use** | Left as it is | `server/uploads/` beside `server/data/` in a copy run from the repository, or a Docker volume still mapped to Dropgate 3's `/usr/src/app/uploads` | Dropgate 4 never looks there. | By Dropgate 3. | When its operator removes it ([Dropgate Server README](../../server/README.md)). |

### 2.3 Dropgate Server — P2P Signalling (DGDTP)

| Data | Stored? | Where | Why | When Created | When Deleted |
|------|---------|-------|-----|--------------|--------------|
| **Dropgate 3's PeerJS signalling** (peer IDs, which were its codes; ICE candidates; SDP) | **Never** | — | Dropgate 4 has no PeerJS. A Dropgate 3 app's request to `/peerjs`, or its WebSocket there, is answered 410 "update" and nothing of it is kept (tests: [every request under /peerjs answers 410 VERSION_UNSUPPORTED…](../../server/test/dropgate3.test.mjs); [PeerJS's WebSocket is answered the same, and never opens](../../server/test/dropgate3.test.mjs)). Dropgate 3's receiver link had the code in its path (`/p2p/<code>`); a Dropgate 4 server answers it with the older-version page, and Dropgate 4's links and typed codes go after the `#`, which no request carries (see §9.2). | — | — |
| **Rendezvous rooms** (at `/api/v4/rendezvous`, which every direct transfer uses) | Transiently | Server memory | Lets a receiver's device find a sender's and pass it the sealed messages that set up their connection ([DGDTP §5](./DGDTP.md#5-the-rendezvouss-wire), [§17](./DGDTP.md#17-what-the-server-holds)). A room holds its ID (made from the link's secret, which never reaches the server), its random nonce, the SHA-256 of its owner key (16 random bytes the sender makes for the room and sends as it opens it, so only that sender can open the room again on a new socket; the key itself isn't kept, and nothing logs either; test: [keeps an owner key only as its SHA-256, and only while its room lives…](../../server/test/rendezvous.test.mjs)), its unused code's locator (2 or 3 letters; the rest of the code never reaches the server), the sender's socket, and each receiver's socket under a one-byte tag. From a receiver's acceptance, a transfer has a room of its own, the transfer room, under an ID made from a secret only its two devices hold, and the link's room goes, so nothing the server holds ties the two; while either device's connection is away, the server keeps nothing for it, and the device connects again (tests: [at acceptance the sender opens the transfer room on a second socket and closes the link's room…](../../packages/dropgate-core/tests/transfer-room.test.ts); [while one side's socket is away, the other is told (GONE)…](../../packages/dropgate-core/tests/transfer-room.test.ts)). The messages pass through whole, unread and not kept, and the rendezvous holds no address, only the keyed hash below; the rate limiter counts each connection as a request (tests: [a room, a code, an attempt and a socket each hold only known fields…](../../server/test/rendezvous.test.mjs); [nothing once every room has ended, however they ended](../../server/test/rendezvous.test.mjs)). | When a sender's device opens one. | When the sender's socket closes (a link's room as its receiver accepts, once that receiver is in the transfer room), or its sender opens it again on a new socket with its owner key (its attempts end then, and the new socket's room starts afresh). A sender that ended while reconnecting, its close not yet delivered, keeps its transfer room up to its reconnect window, answering only with that close. A receiver's part when its own socket closes, or the sender drops it. A code's locator leaves the room when the code is used, released (10 minutes after the sender last renewed it) or locked, and is then held 5 minutes, tied to nothing, before it's handed out again. |
| **Unused codes per address** | Transiently | Server memory | Codes can run out, so one address holds at most `P2P_MAX_CODES_PER_IP` unused codes at once (5 by default). Each address with one is counted under a keyed hash: HMAC-SHA-256 of the address (an IPv6 address's /56 network, as the rate limiter counts it), cut to 16 bytes, under a key of 32 random bytes made as the server starts and never written anywhere. The count holds no address in any form, the address itself is hashed as its connection opens and not kept, and after a restart the same address has a different hash, so nothing links one run's counts to the next (tests: [holds no address: its keys are 16-byte keyed hashes…](../../server/test/rendezvous.test.mjs), which also looks through the server's whole memory for the addresses; [a sixth unused code from one address gives a room with no code…](../../server/test/rendezvous.test.mjs)). | When an address's first unused code is given. | When its last unused code is used, released or locked, or its room ends; and at a restart. |
| **Tries by code per address** | Transiently | Server memory | A guess at a code can only be tried by joining by it, so each address has at most 5 tries by code in any 10 minutes that don't prove right; past them, a receive by code from that address is refused. Each address is counted under the same keyed hash as its unused codes (above), with how many tries it has: a try counts from its join, for 10 minutes, unless the sender answers it past CPace's second message, which it does only for a right code. **Privacy cost:** a 16-byte keyed hash and a number for each address that tried a code that didn't work out, in memory only, for 10 minutes; never the address, and after a restart the same address has a different hash (tests: [the tries hold no address: their keys are the code count's 16-byte keyed hashes…](../../server/test/rendezvous.test.mjs); [past 5 tries that didn't prove right, a JOIN by code from that address is refused…](../../server/test/rendezvous.test.mjs)). | When an address first tries a code. | 10 minutes after each try, or at once for one that proves right; and at a restart. |
| **Sealed frames** (what the devices send each other through the rendezvous) | Transiently | Server memory: the sockets' buffers | Relayed whole and in order, never read or kept: at most 1 MiB waits for any one socket, which is closed past that (tests: [is closed once 1 MiB waits to be sent to it…](../../server/test/rendezvous.test.mjs); [nothing that goes through the rendezvous, either way, holds anything of the connection, an address or a name, and no frame is over its cap](../../tests/integration/web-ui/direct-pages.spec.mjs)). | As each is sent. | As each is passed on. |
| **File content** | **Never** | — | File data flows directly between peers via the WebRTC data channel. The server is not involved (tests: [a file sent by direct transfer arrives intact when the receiver types the code into the home page, and none of it passes through the server](../../tests/integration/parity/direct-transfer.spec.mjs); [several files sent together by direct transfer arrive intact as one ZIP, and none of them passes through the server](../../tests/integration/parity/direct-transfer.spec.mjs)). | — | — |
| **File metadata** (name, size, MIME) | **Never** | — | Exchanged between peers over the encrypted data channel. The server cannot observe it. (No request or WebSocket message reaching the server holds a file's name: checked after every test, such as [a file sent by direct transfer arrives intact when the receiver opens the link…](../../tests/integration/parity/direct-transfer.spec.mjs).) | — | — |

These hold even if the server isn't honest. What it relays is sealed, and both devices' certificate fingerprints are bound into an encrypted handshake over their connection, so a malicious or compromised server can drop or delay a transfer's set-up, ending it, but can't read the transfer or put itself between the devices unnoticed (test: [a swapped fingerprint ends both sides with SECURITY_POLICY_MISMATCH…](../../packages/dropgate-core/tests/channel.test.ts)). Nor can it make the sender seal anything twice under one key by sending a receiver's first message again as a new attempt: the sender takes each attempt ID once, and seals nothing for one it has seen (test: [a receiver's first frame sent again as a new attempt, by link or on resume, is refused before anything is sealed for it…](../../packages/dropgate-core/tests/channel.test.ts)). And it can't route a transfer through a relay of its own: core uses only the STUN servers it lists, never a TURN relay ([§9.1](#91-stun-servers)). Dropgate 3's direct transfers had no such protection. See [DGDTP §4.1](./DGDTP.md#41-what-it-protects-and-what-it-doesnt) and [§19.1](./DGDTP.md#191-transport-encryption).

### 2.4 Dropgate Server — HTTP Request Metadata

| Data | Stored? | Where | Why | When Created | When Deleted |
|------|---------|-------|-----|--------------|--------------|
| **Client IP address** | Transiently | In-memory (rate limiter) | Rate limiting. Tracked per sliding window by `express-rate-limit`. Not written to disk, a database or a log (tests: [no stored byte holds a lease, a manage token, an ID, a name or an address](../../server/test/privacy-data.test.mjs); [Dropgate's own log lines never contain an ID, a name, a key, a code, an IP…](../../server/test/privacy-logs.test.mjs)). | On each HTTP request. | When the rate-limit window expires (default: 60 seconds). |
| **User-Agent header** | **No** | — | Present in HTTP requests but not logged, stored, or processed by Dropgate (tests: [every stored record holds only known fields, with no IP, user agent or creation time](../../server/test/privacy-data.test.mjs); [Dropgate's own log lines never contain an ID, a name, a key, a code, an IP, a user agent…](../../server/test/privacy-logs.test.mjs)). | — | — |
| **Request paths and methods** | **No** | — | Dropgate's own log lines never name a request's path, so never an upload's ID. The one route they name is an unexpected error's, by its pattern (`GET /api/v4/objects/:id`), at `ERROR` (see [§8.3](#83-what-does-not-appear-in-logs); tests: [every message is a known event carrying only sizes, counts and timestamps](../../server/test/privacy-logs.test.mjs); [an error while answering gives 500 SERVER_ERROR, and the log names the route's pattern, never its ID](../../server/test/api.test.mjs)). A reverse proxy in front of the server may log them (§9.2). | — | — |

### 2.5 Dropgate Client (Electron)

The client's settings are kept by `electron-store` in `config.json` in its user data directory, under one `settings` key, with their version beside them (`settingsSchema`, 4: the second added the downloads folder and transfers at once, the third made the one server and its settings for new uploads the first of a list of saved servers, the fourth added **Settings**, under **Network**, each earlier version's settings kept as they were). Dropgate 3's settings were top-level keys of the same file; the first launch of version 4 deletes them, once, so the server has to be entered again.

On Windows, the uninstaller deletes `Location Data` whether or not **Also remove settings and logs** is ticked as it starts, and the whole user data directory, `config.json` with it, when that box is ticked (it isn't by default); an update never does either ([on Windows, every uninstall but an update's removes Location Data…](../../client/test/main.test.mjs)). "Uninstalling leaves it in place", below, is the box unticked. On Linux, removing the package or deleting the AppImage leaves the user data directory (`~/.config/dropgate-client`) as it is.

| Data | Stored? | Where | Why | When Created | When Deleted |
|------|---------|-------|-----|--------------|--------------|
| **Saved servers** (each one's address, name and settings for new uploads; which is the default; whether a plain-HTTP one was said to be used anyway) | Yes | `config.json` | The servers the user uploads to, kept by the user's choice: each one's address as the app reads it (`https://` added where none was typed), its name (its own, or its address's host), its settings for new uploads (the file lifetime and max downloads each new upload to it starts with, and whether those uploads allow fallback, off for a new server: below) and its ID, in order (`servers`), and which one new uploads and **Share with Dropgate** start on (`defaultServer`). Set in **Settings**, under **Servers**: **Add Server**, **Set as Default**, **Move Up**, **Move Down**, **Remove**, and each server's settings for new uploads. A server on plain HTTP to another machine also keeps `plainHttpAccepted: true`, the user's **Save Anyway** at **Connection Not Secure**; no other server keeps it. A server is saved only once **Add Server** has checked it and found a Dropgate server there, under the address it was found at, and nothing a check found (whether it was there, its version, its limits) is written: the app's main process holds each saved server's last check in memory, for **Settings**, under **Servers**, to show, until the server is removed or the app quits. Which saved server each upload goes to (its **To**) is kept with the upload in the app's memory only, until it's removed or the app quits, never written; and a server other than the default is asked nothing, so learns nothing of the device, until it's added or tested, an upload is moved to it, an upload starts on it, or an upload falls back to it ([at launch only the default server is asked anything…](../../tests/integration/desktop/upload-servers.spec.mjs); [Share with Dropgate stays on the default server…](../../tests/integration/desktop/upload-servers.spec.mjs)). Only the app's main process changes them: the window can't (tests: [the list keeps each server's address, name, settings for new uploads and Allow Fallback, in order, and the default; nothing a check found is written](../../client/test/servers.test.mjs); [a plain-HTTP server said to be used anyway keeps plainHttpAccepted: true, and nothing more; no other server keeps it…](../../client/test/servers.test.mjs); [Add Server asks "Connection Not Secure" after Check: Cancel saves nothing, Save Anyway saves the server with the answer kept…](../../tests/integration/desktop/plain-http.spec.mjs); [settings version 3: a version 2 profile's server and its settings for new uploads become the first saved server, and the default, once](../../client/test/servers.test.mjs); [a version 1 profile is brought to version 4 once, its server the first saved and the default…](../../tests/integration/desktop/transfers-settings.spec.mjs); [Add Server checks an address first, showing its name, version, encryption and limits, and saves nothing until Add Server; the first added is the default](../../tests/integration/desktop/servers.spec.mjs); [server:test checks a saved server, by its ID, at its saved address; main keeps what it found in memory only, and every list answer says it until the server goes](../../client/test/channels.test.mjs); [Add, Set as Default, Move Up, Move Down and Remove (which asks first) change the saved list…](../../tests/integration/desktop/servers.spec.mjs)). **The privacy cost:** the list is a record of the servers the user chose to save, with their settings, which anyone who can read the user data directory can see. It's the only one: nothing else in the profile holds a server's address, and a server removed, or only checked in **Add Server** and never added, leaves nothing (test: [the profile names a saved server in config.json alone, and one only checked, or used and removed, nowhere…](../../tests/integration/desktop/servers.spec.mjs)). | When **Add Server** adds a server. | On user change: **Remove** deletes one, with its settings (the first left becomes the default, if it was). Uninstalling leaves them in place. |
| **The fallback between saved servers** (which server an upload moved to, and from) | No | Memory (the app's main process) | **Allow Fallback**, off unless the user turns it on, for a saved server's new uploads (its row in **Settings**, under **Servers**) or for one upload (its **Advanced Options**); **Share with Dropgate** takes the default server's. With it on, an upload its server can't take before any of its bytes are sent (not reached, uploads off, full, too small, its lifetime not allowed, an update needed) goes to the next saved server below, in the saved order, each checked by the main process only as the upload gets to it. A server that would be less private (plain HTTP after HTTPS, no end-to-end encryption, a shorter lifetime or fewer downloads) is used only once the user says so; once a server has taken the upload's start, it stays there. **The privacy cost, where it's on:** each server tried learns the device's IP address and the upload's size, as the server chosen would; and a server that turns down an upload's start has been sent that start, as any server is (for an upload that isn't end-to-end encrypted, its files' names). No file's bytes go to two servers (tests: [an upload its server refuses before any byte is sent moves to the next server below, checked only then…](../../tests/integration/desktop/fallback.spec.mjs); [a step down is never used without asking…](../../tests/integration/desktop/fallback.spec.mjs); [once its server has taken its start, a failure fails the upload, with Retry, and nothing moves…](../../tests/integration/desktop/fallback.spec.mjs); [Share with Dropgate takes the default server's Allow Fallback…](../../tests/integration/desktop/fallback.spec.mjs); [an upload moves on only with Allow Fallback, refused before its server took its start…](../../client/test/fallback.test.mjs)). Which server took each upload, and the server it moved from, are kept with the upload in memory only. | When an upload falls back. | When the upload is removed, or the app quits. |
| **The network adapter** (its name, or none) | Yes | `config.json` | **Settings**, under **Network**: **Network interface**, the one adapter every request the app makes to a server is held to, by the name the OS gives it (`networkInterface`, `null` until the user chooses one, meaning any, as the OS chooses). Only the app's main process sets it, and only to an adapter the app's network service lists at that moment: the window can't (tests: [a version 3 profile is brought to version 4 once, its servers kept; the page is refused the adapter; only a name the service lists now, or none, is taken](../../tests/integration/desktop/network.spec.mjs); [network:set-interface and network:watch take only what they should, and the setting only a name or null](../../client/test/network-host.test.mjs)). With one chosen, each request goes through the app's own network service on this computer, from that adapter's address, which looks names up through it too; if it goes, nothing connects until it's back, and nothing is sent anywhere else (tests: [every request of an upload, a download, a delete and every check reaches the server from its address, and every name is looked up through it](../../tests/integration/desktop/network.spec.mjs); [an upload running fails at once, one queued at its turn, nothing moves to the next server, and Retry works once it is back](../../tests/integration/desktop/network.spec.mjs)). The connections go through a SOCKS5 proxy in that service, which listens only on the computer's loopback address (`::1`, else `127.0.0.1`) and binds each one to the adapter's address; it sends nothing of its own, and if the service stops, nothing connects until it's started again (tests: [the proxy listens on IPv6 loopback, else IPv4's, and nowhere but loopback; main is told where](../../client/test/network-service.test.mjs); [killed, what runs fails, nothing reaches the server from anywhere else, and it is started again](../../tests/integration/desktop/network.spec.mjs)). The list of adapters and their addresses is the app's, in memory, while **Settings**, under **Network**, is shown, and is never written (test: [after choosing an adapter, refreshing the location data and checking the External IP, the profile holds the adapter's name and the switches in config.json…](../../tests/integration/desktop/network-kept.spec.mjs)). **The privacy cost:** the adapter's name, by the user's choice, which anyone who can read the user data directory can see. It's the only thing the choice keeps. Another program on the computer could connect through the proxy to reach that adapter, which it can already do. | When the user chooses an adapter. | On user change (**Any interface** sets it back to `null`). Uninstalling leaves it in place. |
| **Connection settings** (each a switch) | Yes | `config.json` | Whether the bottom bar shows the connection (`networkBar`), whether the app checks its External IP (`externalIpCheck`), which addresses that bar shows (`barShowsIpv4`, `barShowsIpv6`), and whether the location data refreshes monthly (`locationRefresh`). The first two and the last are off until the user turns them on. The bottom bar (**Settings**, under **Network**: **Show the connection in the bottom bar**, then **Show IPv4** and **Show IPv6**) draws the connection's health and what the External IP check found, from the app's memory: it asks nothing of anyone and starts nothing of its own (tests: [off by default, and its switches with it; on, the dot and the health…](../../tests/integration/desktop/network-bar.spec.mjs); [18.15: the bottom bar starts nothing…](../../client/test/network-host.test.mjs)). **Refresh location data monthly** (`locationRefresh`) is in the refreshed location data's row below. The version 4 migration adds them at those values, once ([settings version 4: a version 3 profile keeps everything it had, its servers above all, and gains Settings > Network's defaults…](../../client/test/main.test.mjs)). | On the first launch of version 4. | On user change. Uninstalling leaves them in place. |
| **The External IP** (each family's address, its country and ISP, the latency, when it was checked) | No | Memory (the app's main process, and the window showing it) | **Settings**, under **Network**: **Check my External IP**, off until the user turns it on. With it on, the app shows the address the internet sees it at, from the STUN server its default saved server lists (§9.1), and the connection's health. Each address's country, and its ISP (the AS organisation and number), come from the location data on the user's computer (the row below). The Connection card, and the bottom bar and its details where they're on, draw it from there. None of it is ever written to the settings or the log, or sent anywhere else (tests: [what it finds is nowhere in the profile or the log it keeps](../../tests/integration/desktop/external-ip.spec.mjs); [what it finds is nowhere in the profile or the log it keeps; off, it goes from the card](../../tests/integration/desktop/location.spec.mjs); [what it finds is never written or logged: main holds it, and only the window hears it](../../client/test/network-host.test.mjs); [after choosing an adapter, refreshing the location data and checking the External IP…](../../tests/integration/desktop/network-kept.spec.mjs)). What was known goes when the switch is turned off, when the chosen adapter goes, and when the app quits. **Check Again** first checks the default saved server, if its last check failed or it hasn't been checked since the app started, to learn which STUN server to ask; that server sees the IP address, as any check of it does. With a good last check, the switch off or the chosen adapter gone, no server is asked (test: [network:check-ip asks through main: a default server with no good check is checked first, once…](../../client/test/channels.test.mjs)). | When a check answers. | When the switch is turned off, when the chosen adapter goes, and when the app quits. |
| **The location data** (DB-IP's IP to Country Lite and IP to ASN Lite, CC BY 4.0) | Yes | The app's own files (`resources/location-data/`), not the user data directory | Public data about address ranges, nothing about the user, to tell an External IP's country and ISP. The app's build downloads each month's two files from db-ip.com, and refuses any that don't open as DB-IP's (tests: [18.14: the build refuses a file that doesn't open as DB-IP's database, and writes neither](../../client/test/location.test.mjs); [18.14: nothing is packed without good data of this month or last, however the build was started](../../client/test/location.test.mjs)). The app reads them in its network service for each check and lets them go, and a lookup makes no request of anyone (tests: [18.14: a lookup makes no request: no socket of either kind, no HTTP, no fetch, no DNS](../../client/test/location.test.mjs); [the flag and "<Country> · <ISP> (<ASN>) · Latency"; the lookup sends nothing but the one request, and asks no name](../../tests/integration/desktop/location.spec.mjs)). **Settings**, under **Network**, and the bottom bar's details say which month's data is used, which the app's main process reads from the end of each file (its metadata), with nothing sent for it (test: [18.16: the month held is read from the end of…](../../client/test/location.test.mjs)). | When the app is installed or updated. | When the app is uninstalled or updated. |
| **The refreshed location data** (DB-IP's same two files, of a later month) | Yes, only with **Refresh location data monthly** on | `Location Data/` in the user data directory | **Settings**, under **Network**: **Refresh location data monthly** (`locationRefresh`), off until the user turns it on. With it on, as the switch is turned on and as the app opens its window (not for a Share with Dropgate launch), when the newest data it holds is from an earlier month than the current one (UTC), it downloads that month's two files from db-ip.com over HTTPS, through the chosen network adapter if there is one (waiting until it's connected), and keeps them only if both open as DB-IP's databases of that month, checked as the build checks its own; neither is written unless both are good (tests: [18.16: a file that isn't DB-IP's, of another month, too small or not packed is refused, and neither is kept…](../../client/test/network-service.test.mjs); [a file that isn't DB-IP's is refused, and neither is kept: the old data stays, as the card and the country say](../../tests/integration/desktop/location-refresh.spec.mjs)). db-ip.com sees the IP address the download comes from, once a month; nothing else is sent, and the files hold nothing about the user: `Location Data` holds DB-IP's two files as db-ip.com served them, and nothing else (test: [after choosing an adapter, refreshing the location data and checking the External IP…](../../tests/integration/desktop/network-kept.spec.mjs)). A failed download is tried again at the next launch, never sooner, and nothing more is asked that month once one is kept (test: [on, with the data from an earlier month: a failure waits for the next launch…](../../tests/integration/desktop/location-refresh.spec.mjs)). With the switch off, nothing is asked of db-ip.com (test: [off by default, nothing is asked…](../../tests/integration/desktop/location-refresh.spec.mjs)). The newest month held is the one used, the app's own on a tie. | When a monthly download is checked and kept. | When the app's own data is as new (a newer version brought it), and when the switch is turned off (test: [a newer app release's own data wins: the refresh's older files are deleted, and nothing is asked](../../tests/integration/desktop/location-refresh.spec.mjs)). On Windows, every uninstall removes it, **Also remove settings and logs** ticked or not, and an update never does. On Linux, removing the package or the AppImage leaves it, as it leaves the settings (the client README says how to delete them). |
| **Downloads folder and transfers at once** | Yes | `config.json` | **Settings**, under **Transfers**: the folder new downloads are saved in, once the user chooses one with the system's folder picker (`downloadFolder`, `null` until then, meaning the system's Downloads folder), and how many uploads and downloads run at once (`transfersAtOnce`, 1 to 6, 3 by default). Only the app's main process sets the folder: the window can't, and holds its path only to show it in **Settings**, under **Transfers** (tests: [Save downloads to and Transfers at once: the system's Downloads and 3 at first…](../../tests/integration/desktop/transfers-settings.spec.mjs); [a version 1 profile is brought to version 4 once, its server the first saved and the default…](../../tests/integration/desktop/transfers-settings.spec.mjs)). | When the user chooses a folder, or moves the slider. | On user change (**Reset** sets the folder back to `null`). Uninstalling leaves them in place. |
| **Update preferences** (download automatically, update channel) | Yes | `config.json` | **Settings**, under **Update**. The channel starts as the running build's own (Stable, Beta or Alpha) and is then the user's choice. | On the first launch, and on user change. | On user change. Uninstalling leaves them in place. |
| **Whether the navigation rail is collapsed**, and whether to keep the log on disk | Yes | `config.json` | Remembers how the window was left, and **Keep log on disk for troubleshooting** (**Settings**, under **Privacy**; off; see §8.6). | On user change. | On user change. Uninstalling leaves them in place. |
| **Window bounds** (x, y, width, height) | Yes | `config.json` | Restores window position and size between sessions. | On window move/resize. | Never deleted automatically. Uninstalling leaves it in place. |
| **Log** | In memory; on disk only if the user turns it on | The app's memory; `debug.log` in the user data directory | Troubleshooting. The run's last 1,000 lines, redacted before they're kept (see §8.6). | As the app runs; the file when the setting is turned on. | When the app quits; the file as soon as the setting is turned off, and at a launch with it off. A `debug.log` an earlier version wrote is deleted when the app starts. |
| **The download link, on the clipboard** | Until something else is copied | The system clipboard | Every successful upload's link is copied, as is the link when **Copy Link** is chosen; when several finish, each replaces the one before. It holds an encrypted upload's key, so it's copied marked to be left out of Windows' clipboard history and cloud clipboard (and by apps that watch the clipboard), and out of KDE's clipboard history on Linux. | When an upload finishes, or on **Copy Link**. | When the clipboard is next written to. Other clipboard managers on Linux may still keep it. |
| **Notifications** | By the OS | The OS's notification history | **Share with Dropgate** says what it's doing in notifications, which say how many files ("Uploading 3 files…"), never which. Uploads ending while the window isn't in front of the user are told of together, in counts ("3 Uploads Finished", "2 succeeded, 1 failed"), and the window closed to the tray says how many transfers go on. A download's ending says only that it's saved in its folder ("Download Successful", "2 Downloads Finished"). A paused upload's or download's notification, 5 minutes before the server drops it, gives the time and nothing about the files, and a download's ending names neither the file nor its folder. None names a file (tests: [closing the window with an upload running hides it to the tray, saying so the first time…](../../tests/integration/desktop/tray.spec.mjs); [transfers ending while the window is out of sight are told of in one notification…](../../tests/integration/desktop/tray.spec.mjs); [a notification comes 5 minutes before the deadline, naming no file, and the download stays paused](../../tests/integration/desktop/download-pause.spec.mjs)). | During a background upload, as transfers end out of sight, as the window goes to the tray, and before a paused transfer's deadline. | As the OS clears its notifications. |
| **Files chosen, and uploads waiting, in progress, queued, paused or finished** | In memory only | The app's memory | Each file chosen's path, with its size and modification time then, so a file changed since isn't read; and each upload's state (up to **Transfers at once** run at once, 3 by default, the rest queued), with, while it's paused, the chunk it stopped and the deadline the server gave; once it has finished, its link (with its key), shown until it's removed, and, in the transfer window alone, its manage token, for its **Delete** (see [§3.3](#33-key-lifecycle)); a deleted one forgets its link. They go on while the window is closed to the tray. Nothing is written to disk, and quitting cancels every upload on its server (tests: [after an upload and a restart, nothing in the profile holds the file's name…](../../tests/integration/desktop/profile.spec.mjs); [quit with an upload paused part-way, nothing in the profile holds…](../../tests/integration/desktop/profile.spec.mjs); [Quit from the tray cancels every transfer, running, paused and queued…](../../tests/integration/desktop/tray.spec.mjs); [a finished upload's link is copied as it finishes and shown; Copy Link copies it again; finished ones stay until removed…](../../tests/integration/desktop/upload-cards.spec.mjs); [removing a finished upload makes the transfer window forget its token…](../../tests/integration/desktop/delete-upload.spec.mjs)). | When files are added; when the upload starts, queues, pauses or finishes. | When it's removed (its ×, Remove, Clear Finished), and when the app quits. |
| **Downloads waiting, in progress, queued, paused or finished** | In memory only | The app's memory | A pasted link is handed to the transfer window at once, which holds it (with its key) until the download is removed or the app quits, to read its list of files (with no lease, so the server counts nothing) and to download it; the window holds it only until it's handed over, and the main process keeps only the server's address and host, never the link, and never writes it to disk or its log. The main process keeps each download's state, its files' names and sizes, the folder it's saved to (a folder chosen for one download with **Choose Folder…** is known for that run only), for a link to several files which of them it saves and whether as one ZIP, and once it's saved, where (for **Show in Folder**, which shows the folder and never opens the file, or **Open Folder**, which opens a bundle's own folder). Nothing is written to disk but the download itself (tests: [after a download and a restart, nothing in the profile holds the link, its key…](../../tests/integration/desktop/download.spec.mjs); [quit with a download paused, the partial folder is empty, and nothing in the profile holds…](../../tests/integration/desktop/download-pause.spec.mjs); [after uploads, a Delete, downloads saved and one paused at quit, nothing in the profile holds…](../../tests/integration/desktop/nothing-kept.spec.mjs)). It logs that a download finished, and how, never its link, files or folder (test: [the log kept on disk holds the downloads, and none of their names, folders, links, keys or IDs](../../tests/integration/desktop/nothing-kept.spec.mjs)). | When a link is added; as it starts, queues, pauses and finishes. | When it's removed (its ×, Remove, Clear Finished), and when the app quits. |
| **A download as it's written** | Yes, until it's whole | `Partial Downloads`, in the user data directory | While it runs or is paused, a download's decrypted bytes are written here, under a random name that holds nothing of the file's (held open while it's paused), then moved into the folder it's saved in, under its own name, never over a file there. A link to several files saved as files keeps each here whole until the last is, then moves them all into a new folder of their own; saved as one ZIP, it's one file here. A download cancelled, or one that fails, is deleted at once (a bundle's files already whole with it, and no folder made), and the folder is emptied every time the app starts (so a crash leaves nothing for long) and quits (tests: [paused, its file is held open in the partial folder under a random name…](../../tests/integration/desktop/download-pause.spec.mjs); [quit with a download paused, the partial folder is empty, and nothing in the profile holds…](../../tests/integration/desktop/download-pause.spec.mjs); [cancelled while it runs, a download leaves nothing…](../../tests/integration/desktop/download-leftovers.spec.mjs); [killed mid-download, the app leaves its partial file in the profile…](../../tests/integration/desktop/download-leftovers.spec.mjs)). | As a download starts. | When it's saved, cancelled or fails; at every start and quit. |
| **Downloaded files** | Yes | The folder each was saved to | The user's own: a file's name is made safe on every system and unique in its folder (`name (1).ext`), and nothing is ever replaced. A link to several files is saved as files in a new folder of its own there, or as one ZIP, named for when it was saved (`dropgate-bundle-20261010-143205`, `.zip` for the ZIP) and nothing else (tests: [every awkward name, received through a real download, lands inside the folder under its made-safe name…](../../tests/integration/desktop/download-names.spec.mjs); [a download's own folder: Choose Folder… with the system's picker…](../../tests/integration/desktop/download.spec.mjs); [a bundle's chosen files are saved as files into a new folder of their own…](../../tests/integration/desktop/download-bundle.spec.mjs); [a bundle as one ZIP…](../../tests/integration/desktop/download-bundle.spec.mjs)). | When a download is saved. | By the user. |
| **The Mark of the Web** (Windows) | Yes | Each saved file's `Zone.Identifier` stream | Every file the app saves, a ZIP and each of a bundle's files, is marked as from the internet (`ZoneId=3`), as a browser's downloads are, so Windows checks a program before it runs and Office opens a document in Protected View. It holds the zone alone: no `HostUrl` or `ReferrerUrl`, so it says nothing of the server or the link, and no other stream is made. Nothing on Linux (test: [on Windows, every file saved carries the Mark of the Web, the zone alone, and no other stream…](../../tests/integration/desktop/download-bundle.spec.mjs)). | When a file is saved. | With the file. |
| **The tray icon** | In memory only | The notification area (Windows), or the desktop's tray (Linux) | Shown while the main window is closed with transfers running, paused or queued: its menu and tooltip say how many are going, in counts ("2 Uploading • 1 Queued"), and never name a file, a folder or a server (tests: [closing the window with an upload running hides it to the tray, saying so the first time…](../../tests/integration/desktop/tray.spec.mjs); [the tray says how many are going, in Title Case between bullets](../../client/test/notices.test.mjs)). | As the window closes with transfers going. | When the window is opened again, or the app quits. |
| **The app's own browser files** (Electron's caches and state) | Yes | The user data directory | Electron keeps its usual files for the app's window, such as its GPU cache and preferences. Every request the app makes to a server is made by its transfer window, in a session kept in memory only, and none by its window or its main process, so none of these files holds a server's address, a link or anything of an upload or a download (tests: [the transfer window is hidden, sandboxed and isolated, in a session that keeps nothing and grants nothing…](../../tests/integration/desktop/transfer-window.spec.mjs); [through an upload, a pause and a resume, every request to the server comes from the transfer window's session…](../../tests/integration/desktop/transfer-window.spec.mjs); [the main window's page has its CSP: nothing it does is refused, and an inline script, an inline style and any request are](../../tests/integration/desktop/page-csp.spec.mjs); [after uploads, a Delete, downloads saved and one paused at quit, nothing in the profile holds…](../../tests/integration/desktop/nothing-kept.spec.mjs); [the profile names a saved server in config.json alone…](../../tests/integration/desktop/servers.spec.mjs)). The server's own answers are never cached either (`Cache-Control: no-store`; test: [/api/info gives Dropgate 4's upload settings, the accounts block, and is never cached](../../server/test/startup.test.mjs)). | As the app runs. | Never deleted automatically. Uninstalling leaves them in place. |
| **The installer's choices** (Windows) | Yes | The registry, in the install's own key (`Software\<app's ID>`) | Whether "Share with Dropgate" was added to the right-click menu: one value, so an update keeps the choice. Who it's installed for is the install's location (only for you, or everyone). Nothing about the person. | When the app is installed. | When it's uninstalled, with the right-click entry. |
| **Update-check ID** | **No** | — | The app sends a fixed value, the same for every installation, in place of an ID, and never makes or keeps one (see [§9.3](#93-github-dropgate-client-update-checks)). An `.updaterId` file written by version 3 is deleted when the app starts, and never read or sent (tests: [on each channel, two new installs' update checks carry no ID of either, and leave none in the profile](../../tests/integration/desktop/updates.spec.mjs); [an upgrade from v3 deletes the ID of the install v3's updater kept, and never sends it](../../tests/integration/desktop/updates.spec.mjs)). | — | — |
| **Spell-check dictionaries** | **No** | — | The app has no spell checking, so it downloads no dictionaries. (On Linux, Electron would otherwise download them from Google as the app starts.) (test: [downloads no spell-check dictionaries](../../tests/integration/desktop/dictionaries.spec.mjs)) | — | — |
| **Update downloads** | Yes, until installed | The user's cache folder (`dropgate-client-updater`) | An update the app has downloaded, waiting to be installed when the app closes. | When an update is downloaded. | Replaced by the next update. |

### 2.6 Web UI (Browser)

| Data | Stored? | Where | Why | When Created | When Deleted |
|------|---------|-------|-----|--------------|--------------|
| **Server capabilities** | Transiently | JavaScript memory | Cached `/api/info` response for the current page session. | On connection test. | On page unload. |
| **File references** | Transiently | JavaScript memory (`File` objects) | The user's selected files, held in memory for upload. | On file selection. | On page unload or upload completion. |
| **Transfer progress** | Transiently | JavaScript memory | Percentage, bytes transferred, etc. | During upload/P2P transfer. | On page unload or transfer completion. |
| **A direct transfer's recovery state** (the resume secret and the rest of [§3.5](#35-direct-transfers)'s table) | Transiently | JavaScript memory | To bring back a connection that drops after acceptance. | At acceptance. | When the transfer ends, or up to the reconnect window after (§3.5); on page unload. A reload can't carry a transfer on. |
| **What a page receives over plain HTTP** (from another machine) | Transiently | JavaScript memory (`Blob` parts of 16 MiB) | With no secure context, the page can't write to disk as bytes arrive, so it keeps a download or a direct transfer, up to 1 GB, and hands it to the browser as one file (several as one ZIP). | As bytes arrive. | Its address is let go a minute after the hand-over, or as the page goes. A cancel or a closed tab hands nothing over (tests: [the address saved from is let go a minute after the hand-over, and as the page goes; Cancel and a tab closed mid-download leave nothing](../../tests/integration/web-ui/plain-http-download.spec.mjs); [the address saved from is let go a minute after the hand-over, and as the page goes; Cancel and a tab closed part-way make none](../../tests/integration/web-ui/plain-http-direct.spec.mjs)). |
| **An encrypted download's bytes waiting over plain HTTP** | Transiently | JavaScript memory | The page asks for an encrypted download in windows of whole chunks, at most 16 MiB, one after another under one lease, and asks for the next only once it has read the last, so no more than one window waits to be decrypted. The server counts it as one download, as before (test: [an encrypted download of one file never holds the page, comes in windows under one lease…](../../tests/integration/web-ui/plain-http-responsive.spec.mjs)). | As each window arrives. | As its chunks are decrypted. |
| **The crypto worker's chunk and key** (over plain HTTP) | Transiently | The worker's memory | With no secure context, core's JavaScript crypto would hold the page's thread, so each chunk is sealed, opened or hashed, and a ZIP download's CRC-32s worked out, in a worker from the same server (`/js/dropgate-core-worker.js`). Each call carries a copy of the chunk and, to seal or open, a copy of the key's 32 bytes; the worker writes both over once it has answered and keeps nothing between calls. It has no storage of its own and uses none (tests: [an encrypted upload never holds the page, downloads byte for byte, and holds it without the worker](../../tests/integration/web-ui/plain-http-responsive.spec.mjs); [an encrypted download of a file of several, and of all of them as one ZIP, never holds the page, and holds it without the worker](../../tests/integration/web-ui/plain-http-responsive.spec.mjs); [keeps nothing: the key and the data it was given are written over once it has answered…](../../packages/dropgate-core/tests/crypto-worker.test.ts)). | For each call. | When the worker answers. |
| **Anything for plain HTTP in the browser's storage** | **No** | — | The answer to "Connection Not Secure" is held in the page's memory until it's reloaded. Nothing goes in cookies, web storage, IndexedDB or Cache Storage (test: [a download kept in memory leaves nothing in the browser's storage…](../../tests/integration/web-ui/plain-http-download.spec.mjs)). | — | — |
| **A file's name, in its download address** | **No** | — | A download page saves each file through StreamSaver, at a random address the browser answers itself. The name isn't in it, only in the download's `Content-Disposition` header, so a browser that sends the address to the server, as Firefox's own Resume does, sends no name (test: [the addresses a file and a ZIP are saved from hold no file name, and each saves under its own name](../../tests/integration/web-ui/download-address.spec.mjs)). | — | — |

---

## 3. Encryption and Key Handling

### 3.1 What Is Encrypted

When E2EE is active:

- **File content** — encrypted with AES-256-GCM before leaving the client, in chunks, with the files padded inside them.
- **File names and sizes** — in a list sealed with AES-256-GCM, padded to 4 KiB or more.

Each has its own key, made from the link's secret ([DGUP §4](./DGUP.md#4-the-object)). Each chunk's position, and whether it's the last, are authenticated too, so a changed, reordered, shortened or mixed-up upload fails to download ([DGUP §4.4](./DGUP.md#44-the-chunks)). A link with a secret is only made for an encrypted upload, so a server that answers one with an unencrypted upload in its place (its own files and names) is refused before anything is downloaded ([DGUP §6.1](./DGUP.md#61-metadata); tests: [a link with a secret is for an encrypted upload: a server answering it with an unencrypted one is INTEGRITY_FAILED…](../../packages/dropgate-core/tests/client.test.ts); [is refused for…](../../tests/integration/web-ui/download-page.spec.mjs)).

### 3.2 What Is NOT Encrypted

Even with E2EE active, the following metadata is visible to the server:

- The stored size: the files' sizes together, padded (Padmé, to within about 1%, and never past the maximum upload size), with the header and each chunk's tag.
- Roughly how many files there are, but only above a few dozen: the sealed list's size doubles from 4 KiB.
- Whether the upload is encrypted.
- Expiry timestamp and download limit.
- Upload timing patterns (when chunks arrive), and when downloads happen.

A file name's length isn't visible: names are only in the sealed list.

### 3.3 Key Lifecycle

For an upload of one file or several:

1. **A secret is generated** by the client: 32 bytes from the browser's or the system's secure random numbers.
2. **Keys are made from it**, one for the upload's header, one for its chunks and one for its list of files, each with HKDF-SHA256 and the upload's own random salt. They can't be exported, and are never stored (test: [keeps derived keys to itself: they can't be exported, show no bytes, and each does only its own job](../../packages/dropgate-core/tests/crypto.test.ts)).
3. **The secret is appended** to the download URL as a fragment, in URL-safe Base64 (`#<secret>`, 43 characters).
4. **Not transmitted to the server.** URL fragments are not included in HTTP requests. A whole link pasted into the Web UI's "Enter Sharing Code" boxes, or given to the core library's `client.links.resolve()`, is read on the device, and nothing of it is sent: the download page it opens asks about the upload. See [DGUP §9.1](./DGUP.md#91-links). (Tests: [encrypted: one padded object, its chunks sealed and each sent with its digest; the secret and the name never reach the server](../../packages/dropgate-core/tests/hosted.test.ts); [pasting an end-to-end encrypted link into Enter Sharing Code sends nothing of it to the server](../../tests/integration/web-ui/pasted-link.spec.mjs).)
5. **Not persisted** by the client. The secret exists only in the download link. If the link is lost, the file cannot be decrypted. (The Web UI keeps nothing in the browser, checked after every Web UI test; the desktop app nothing in its profile: test [after an upload and a restart, nothing in the profile holds the file's name, its folder, its bytes, the link or its key](../../tests/integration/desktop/profile.spec.mjs).)

The upload's **manage token**, which deletes it ([DGUP §7](./DGUP.md#7-the-uploaders-delete)), is 32 more random bytes, made with the secret. The server is sent only its SHA-256, and the token itself stays in the memory of the page or app that uploaded the file: neither the Web UI nor the desktop app writes it anywhere, and it's gone when the page or the app closes. In the desktop app it's held by its transfer window alone (the hidden window that makes the app's requests), from the upload's end until the upload is removed from **Upload** or deleted, or the app quits; the rest of the app never holds it, and **Delete** sends it (tests: [Delete asks first…](../../tests/integration/desktop/delete-upload.spec.mjs); [removing a finished upload makes the transfer window forget its token…](../../tests/integration/desktop/delete-upload.spec.mjs)). The Web UI's result screen offers **Delete Upload** while the page holds it; a reload, or **Send More Files**, drops it ([DGUP §9.3](./DGUP.md#93-deleting-from-the-result-screen)). The token itself is sent only to delete the upload, in the `Dropgate-Manage-Token` header: never in a URL, so it's in no address bar, history or proxy log, and never in an error or a log line, on either side (tests: [is 32 random bytes, sent only as its SHA-256 with the start, and given only in the completed value](../../packages/dropgate-core/tests/client.test.ts); [a token that isn't the upload's is REQUEST_REJECTED (403) and deletes nothing…](../../packages/dropgate-core/tests/client.test.ts); [a reload drops the manage token, and the Delete button with it](../../tests/integration/web-ui/delete-upload.spec.mjs)).

Several files are one upload: one secret, one manage token and one link for all of them.

**The browser's history keeps the link, key and all.** An upload's download page reads the secret from after the `#` and leaves it in its address, as Dropgate 3's did, so a reload still opens the upload. So the browser holds the whole link, the key with it, wherever it keeps addresses: the address bar, the tab's history, the browser's history, and any history it syncs to an account or another device, until it's cleared there. Anyone who can read that history can open the upload while it lasts. Where that matters, open the link in a private window, or clear it from the history once the files are saved. (A direct transfer's receive page is different: it takes a link's secret out of its address at Connect, and a typed code at once, putting `/p2p` in its place in the tab's history: [DGDTP §4.16](./DGDTP.md#416-in-the-web-ui).)

### 3.4 Server's Cryptographic Capabilities

The server has no access to encryption keys and therefore **cannot**:

- Decrypt file content.
- Read an encrypted upload's file names or sizes, or its sealed file list.
- Recover keys from stored data.
- Read a direct transfer, or the sealed messages that set up its connection, or find a link's secret from the room ID it's given.
- Test a guess at a code: a guess can only be tried by connecting, once per code ([DGDTP §4.3](./DGDTP.md#43-cpace-typed-codes)).

### 3.5 Direct Transfers

Every direct transfer runs over its own encrypted channel between the two devices, inside WebRTC's DTLS ([DGDTP §4](./DGDTP.md#4-the-secure-channel)): the files, their names and sizes, and every message about the transfer, how it ended included. The messages that set up the connection (each device's addresses and certificate) go through the server sealed, and padded so the server can't tell one kind of address from another.

What the server, or anyone between the devices, still sees: the timing and volume of traffic; how many sealed messages each device sends, and when; a code's first 2 or 3 letters, which find the sender's room; and the IP addresses the server, the STUN server and the other device see ([§9.1](#91-stun-servers)). A direct transfer's keys are made for that transfer alone, held in memory only, and gone when it ends, but for what recovering a dropped connection needs, below.

**What each device holds to recover a dropped connection** ([DGDTP §16](./DGDTP.md#16-recovery)), all in memory:

| What | Which device | How long |
|------|--------------|----------|
| The resume secret, 32 random bytes the receiver makes as it accepts | Both | From acceptance to the transfer's end. A receiver that completed with no answer to its result keeps it, with the result and its path, up to its reconnect window, so the sender can still hear the result (test: [RESULT sent and the connection gone before RESULT_ACK…](../../packages/dropgate-core/tests/tier2.test.ts)) |
| The transfer room's address, and its owner key (16 random bytes) | The sender | The transfer; the key goes only in `CREATE` (test: [CREATE carries an owner key after the nonce…](../../packages/dropgate-core/tests/rendezvous-client.test.ts)) |
| BIND's close secret, for the close keys of each path | Both | While the channel is up, then overwritten (test: [the close secret each side keeps for the transfer room's path…](../../packages/dropgate-core/tests/channel.test.ts)) |
| The checkpoint chain after each block sent and not yet confirmed | The sender | Until the receiver's credit confirms it: at most 4 MiB of blocks and 8 file ends. Hashes only (test: [a point sent and not yet confirmed, with its chain…](../../packages/dropgate-core/tests/tier2.test.ts)) |
| The close secret, its close and the transfer room's address, after ending while reconnecting with no path to tell the other device | The device that ended | Up to its reconnect window, to deliver the close; the resume secret and every path's keys go at once (tests: [the receiver cancels while reconnecting with its socket down (no path)…](../../packages/dropgate-core/tests/recovery-ends.test.ts); [the sender cancels while reconnecting with its room's socket down (no path)…](../../packages/dropgate-core/tests/recovery-ends.test.ts)) |

None of it is written to disk or logged, and none of it survives a restart, a reload or a crash: a device killed mid-transfer leaves nothing in its folders, and the other device ends `RECOVERY_EXHAUSTED` (tests: [the sender's process killed mid-transfer…](../../packages/dropgate-core/tests/killed.test.ts); [the receiver's process killed mid-transfer…](../../packages/dropgate-core/tests/killed.test.ts)). While a device is away, the server keeps nothing for it ([§2.3](#23-dropgate-server--p2p-signalling-dgdtp)).

---

## 4. Data Storage Locations

### 4.1 Server Filesystem

Everything the server keeps is in one folder, `data/` beside `server.js` (`/app/data` in the Docker image). Its uploads are in `data/uploads/`, which the default mode clears; the rest of `data/` is the server's own and is never cleaned, though nothing uses it yet.

```
data/
  └── uploads/                 Main upload directory
      ├── dropgate-storage.json  {"format": 4}: which version's layout this is
      ├── objects/
      │   └── <id>             Stored uploads, a file or several each
      ├── tmp/
      │   └── <uploadId>       Uploads in progress
      └── db/                  Only if UPLOAD_PRESERVE_UPLOADS=true
          └── objects.sqlite   The records
```

### 4.2 Server Memory

| Structure | Contents | Lifetime |
|-----------|----------|----------|
| Uploads in progress | Each upload's session ([§2.1](#21-dropgate-server--upload-protocol-dgup)), with a timer for its deadline. | Until it's finished, cancelled, reaches its deadline, or the server restarts. |
| Uploads in progress per address | A 16-byte keyed hash of each address with an upload in progress, with how many it has; the hash's key, made at random as the server starts and never written ([§2.1](#21-dropgate-server--upload-protocol-dgup); test: [the count holds no address: nothing in memory, on disk or in the log is one…](../../server/test/upload-addresses.test.mjs)). | Until the address has no upload in progress, or the server restarts. |
| Finished answers | Upload ID → the stored upload's ID. | 5 minutes. |
| Download leases | Each lease ([§2.1](#21-dropgate-server--upload-protocol-dgup)), with a timer for its deadline, by lease ID and by upload. | Until it's released, reaches its deadline, its upload is removed, or the server restarts. |
| Rate limiter store | IP → request count mappings. | Sliding window (default 60 s). |
| Records (default mode) | Each stored upload's record. | Until it's deleted, or the server restarts. |
| Rendezvous rooms | Each room's ID and nonce, its owner key's SHA-256, its unused code's locator, and its devices' sockets ([§2.3](#23-dropgate-server--p2p-signalling-dgdtp)). Messages only in flight, at most 1 MiB waiting for any socket. | Until the sender's socket closes, or the server restarts: a link's room goes as its receiver accepts, and the transfer room lives from then to the transfer's end (up to the sender's reconnect window after it, if it ended while reconnecting). A locator, until its code is used or released, then 5 minutes on its own. |
| Unused codes per address | A 16-byte keyed hash of each address holding an unused code, with how many it holds; the hash's key, made at random as the server starts and never written ([§2.3](#23-dropgate-server--p2p-signalling-dgdtp); test: [holds no address: its keys are 16-byte keyed hashes…](../../server/test/rendezvous.test.mjs)). | Until the address holds no unused code, or the server restarts. |
| Tries by code per address | The same 16-byte keyed hash as the unused codes', for each address with a try by code in the last 10 minutes that didn't prove right, with how many ([§2.3](#23-dropgate-server--p2p-signalling-dgdtp); test: [the tries hold no address: their keys are the code count's 16-byte keyed hashes…](../../server/test/rendezvous.test.mjs)). | 10 minutes from each try, or until it proves right, or the server restarts. |

### 4.3 Database Persistence Modes

| `UPLOAD_PRESERVE_UPLOADS` | Database Driver | Behaviour on Restart |
|---------------------------|-----------------|----------------------|
| `false` (default) | In-memory | All metadata lost. All files in `data/uploads/` deleted. |
| `true` | SQLite (`data/uploads/db/`) | Metadata and files preserved. Only `data/uploads/tmp/` is cleaned. |

With SQLite, `objects.sqlite` writes zeros over a record as it deletes it (SQLite's `secure_delete`), so an upload that's gone leaves nothing of itself, such as its ID or an unencrypted file's name, in the file (test: [no stored byte holds a lease, a manage token, an ID, a name or an address](../../server/test/privacy-data.test.mjs)). Dropgate 3's two databases didn't, which is one more reason they're deleted (§2.2).

---

## 5. Data Deletion Triggers

### 5.1 Automatic Deletion

| Trigger | What Is Deleted | Frequency |
|---------|-----------------|-----------|
| **An upload in progress's deadline** | Temporary file + storage reservation + session state + its place in its address's count. Quiet: 5 minutes after its last new chunk (its start, until one comes). Paused after a new chunk: when the pause runs out (`UPLOAD_MAX_PAUSE_MINUTES`). | At once, at the deadline. |
| **Expiry** (`expiresAt`) | The object from disk + its record; its open leases end, uncounted. | Gone the moment it expires: from then on every route answers as if it had never existed. Deleted at the next check, every **60 seconds**. |
| **Download limit** | The object from disk + its record + its storage. One file or several alike: several files are one object, so nothing of the upload is left. One download is one lease that sent any bytes, counted when it ends, however many ranges or files it fetched: a download page's files and its ZIP are one lease, released as the page goes. See [DGUP §6.3](./DGUP.md#63-leases-and-counting). | At once, when the last download's lease ends. |
| **Download lease's deadline** | The lease. If it sent any bytes, it counts as one download. | At once: 5 minutes after its last request, or, paused, when the pause runs out. |
| **Server restart** (non-persistent mode) | All stored uploads, uploads in progress, and in-memory data. | On process start, and as the server stops. |
| **Server restart** (persistent mode) | Uploads in progress (`data/uploads/tmp/`), leases and finished answers; and a Dropgate 3 server's uploads, if any (§2.2). | On process start. |

### 5.2 User-Initiated Deletion

| Action | What Is Deleted |
|--------|-----------------|
| **Upload cancellation** (`DELETE /api/v4/upload`) | Temporary file, storage reservation, session state. |
| **The uploader's delete** (`DELETE /api/v4/objects/{id}`, with the manage token) | The object from disk + its record + its storage, at once. Its open leases end, uncounted, and any of its bytes being sent stop. |
| **A download released** (`DELETE /api/v4/lease`) | The lease. If it sent any bytes, it counts as one download, and at the limit the upload goes. |
| **P2P transfer cancellation** (either peer calls `stop()`) | Connection resources. No server data to delete: the server only relayed the peers' signalling ([§2.3](#23-dropgate-server--p2p-signalling-dgdtp)). |

### 5.3 What Is NOT Automatically Deleted

- **Electron client settings** (`electron-store`), the saved servers among them — persist until the user changes them. Uninstalling the app leaves them in the user data directory.
- **Files the desktop app downloads** — they're the user's, in the folder each was saved to, with their Mark of the Web on Windows.
- **Server operator logs** (stdout/stderr) — Dropgate has no control over log retention once data is written to the process output streams. This is the operator's responsibility.

---

## 6. Data Flow: DGUP Upload

```
Client                          Server                        Filesystem
  │                               │                               │
  │  1. POST /api/v4/uploads      │                               │
  │  { size, header, meta, ... }  │                               │
  │──────────────────────────────►│                               │
  │                               │  2. Reserve quota (mutex)     │
  │                               │  3. Create temp file          │
  │                               │──────────────────────────────►│
  │                               │                               │
  │  4. PUT …/upload/chunks/{i}   │                               │
  │  [×N] <binary>                │                               │
  │──────────────────────────────►│                               │
  │                               │  5. Verify SHA-256            │
  │                               │  6. Write to temp file        │
  │                               │──────────────────────────────►│
  │                               │                               │
  │  7. POST …/upload/complete    │                               │
  │──────────────────────────────►│                               │
  │                               │  8. Rename temp → objects/<id>│
  │                               │──────────────────────────────►│
  │                               │  9. Write the record          │
  │                               │  10. Update quota counter     │
  │                               │                               │

Data at rest: data/uploads/objects/<id> (ciphertext and padding if E2EE)
              Record: size, encrypted, sealed or plain file list, expiry,
                      download limit and count, manage-token hash
```

---

## 7. Data Flow: DGDTP P2P Transfer

```
Sender                 Rendezvous (server)                Receiver
  │  1. Open a room            │                              │
  │  (room ID, nonce, owner    │                              │
  │   key, a code?)            │                              │
  │───────────────────────────►│                              │
  │◄── its code's locator ─────│                              │
  │                            │  2. Join by the room ID      │
  │                            │     or the code's locator    │
  │                            │◄─────────────────────────────│
  │  3. Sealed frames: CPace (by code), offer, answer,        │
  │     ICE candidates — relayed whole, unread, not kept      │
  │◄══════════════════════════►│◄════════════════════════════►│
  │                            │                              │
  │  4. Data channel (DTLS), then the encrypted handshake     │
  │◄═════════════════════════════════════════════════════════►│
  │  5. The list of files, the data, the end: encrypted,      │
  │     device to device; the server not involved            │
  │◄═════════════════════════════════════════════════════════►│
  │                            │                              │
  │  6. At acceptance: the transfer room (an ID from a secret │
  │     only the two hold), the link's room closed; either    │
  │     device's socket dropping connects again               │
  │───────────────────────────►│◄─────────────────────────────│

Data at rest: none (the server keeps nothing on disk)
In memory, while the room lives: the room ID, its nonce, its owner key's
  SHA-256, its code's locator, the sockets; a keyed hash of each address
  holding an unused code. The link's room goes at acceptance, once the
  receiver is in the transfer room, which holds the same, with no code,
  until the transfer ends
Through the server: sealed frames only
Device to device: the files, their names and sizes, every message (encrypted)
```

---

## 8. Logging

### 8.1 Server Log Levels

| Level | Value | What Is Logged |
|-------|-------|----------------|
| `NONE` | -1 | Nothing at all: the server writes nothing to stdout or stderr (test: [nothing reaches stdout or stderr outside LOG_LEVEL](../../server/test/privacy-logs.test.mjs)). |
| `ERROR` | 0 | Startup and configuration errors, file I/O failures, and unexpected errors, by their kind only (see [§8.3](#83-what-does-not-appear-in-logs); test: [an error while answering gives 500 SERVER_ERROR…](../../server/test/api.test.mjs)). |
| `WARN` | 1 | Configuration warnings (such as the HTTPS requirement or an unlimited limit) and rate limit triggers. |
| `INFO` | 2 | Startup configuration and storage capacity at startup, and how many uploads a Dropgate 3 server left, when a start deletes them. Nothing per upload or download (test: [the default log level writes nothing per transfer](../../server/test/privacy-logs.test.mjs)). **Default.** |
| `DEBUG` | 3 | Per-transfer events: an upload's start, each chunk, pause, resume, finish, cancel and deadline, downloads, deletion, expiry and rejections; a direct transfer's room opening and closing, and a receiver joining it. |

### 8.2 What Appears in Logs

**At `INFO` level (default):**

- Server startup configuration (port, enabled features, limits).
- Storage capacity at startup.
- How many uploads a persistent Dropgate 3 server left, when this start deleted them (§2.2): the count, never an ID or name.
- Rate limit triggers (a `WARN` line, with no client details).

**At `DEBUG` level, in addition:**

- Upload lifecycle events: "Upload started", "Upload paused", "Upload resumed", "Upload finished", "Upload cancelled by client", "Upload ended at its deadline" and "Upload expired", with sizes and storage capacity. No line gives how many files an upload has.
- Downloads: "Download lease taken", "Download lease paused", "Download counted" with the count and limit, "Upload deleted at its download limit" and "Upload deleted by its uploader".
- Chunk-level reception details (index, size).
- An upload refused for want of storage, with the storage used, reserved and asked for.
- Direct transfers' rendezvous: "A direct transfer's room opened.", "A direct transfer's room closed.", "A receiver joined." and "No code was free.", each just that, with nothing about the room, its devices or what they send.

Every line carries a timestamp, so `DEBUG` output shows when transfers of a given size happened.

### 8.3 What Does NOT Appear in Logs

At any log level, Dropgate's own messages do **not** include (tests: [Dropgate's own log lines never contain an ID, a name, a key, a code, an IP, a user agent or request body text](../../server/test/privacy-logs.test.mjs), at every level; [every message is a known event carrying only sizes, counts and timestamps](../../server/test/privacy-logs.test.mjs), at `DEBUG`):

- File content.
- Encryption keys.
- Filenames, plain or encrypted.
- Upload IDs, download leases or manage tokens, or P2P codes.
- Individual client IP addresses (the rate limiter tracks these in memory, but they are not written to log output by Dropgate).
- Download URLs.
- User-Agent strings.

**Everything the server writes goes through `LOG_LEVEL`,** errors included (test: [nothing reaches stdout or stderr outside LOG_LEVEL](../../server/test/privacy-logs.test.mjs)):

- **Unexpected errors** are logged at `ERROR` by the kind of error and the route's pattern only, such as `GET /api/v4/objects/:id (Error, EISDIR)`. An error's message or stack trace is never written: it could hold the internal path of a stored upload, which contains its ID, or part of a request body. A request body that can't be read is logged at `DEBUG`, without any of it (tests: [an error while answering gives 500 SERVER_ERROR, and the log names the route's pattern, never its ID](../../server/test/api.test.mjs); [a request body that can't be read answers 400 INVALID_REQUEST…](../../server/test/api.test.mjs)).
- **A misconfigured reverse proxy,** one that passes a client address the rate limiter can't read (for example `IP:port`), is logged at `ERROR` by the rate limiter's error code, never the address (test: [a client address the rate limiter can't read is logged by its code alone, and not at all at NONE](../../server/test/api.test.mjs)). One with `TRUST_PROXY` unset, whose `X-Forwarded-For` the server doesn't believe, is warned of once at `WARN`, at the first request carrying the header, saying to set it, never naming the address (test: [with no proxy trusted, a request with X-Forwarded-For is warned of once…](../../server/test/client-address.test.mjs)).

### 8.4 PeerJS Debug Logging

`PEERJS_DEBUG` was removed in Dropgate 4, which has no PeerJS. It never had an effect: Dropgate 3's bundled PeerJS server (`peer` 1.x) had no logging, and its Web UI and Dropgate Client always ran PeerJS with its debug output off. Set to anything, the server logs one warning at startup that it's ignored, and `GET /api/info` no longer gives `peerjsDebugLogging`.

### 8.5 Operator Responsibility

Dropgate writes logs to stdout/stderr. Whether these logs are persisted, rotated, or forwarded to external systems is entirely under the server operator's control. Operators SHOULD:

- Set `LOG_LEVEL` to the minimum necessary for operational needs.
- Implement log rotation to avoid unbounded log growth.
- Consider the sensitivity of `DEBUG`-level output before enabling it.
- Be aware that reverse proxy access logs (e.g., Nginx, Caddy) may capture client IP addresses, request paths, and file IDs even if Dropgate itself does not log them.

### 8.6 Dropgate Client Log

The desktop client keeps its log in memory: the run's last 1,000 lines, which go when it quits. Nothing is written to disk unless the user turns on **Keep log on disk for troubleshooting** (**Settings**, under **Privacy**; off by default; test: [keeps no log on disk by default, through an upload and a restart](../../tests/integration/desktop/settings-view.spec.mjs)):

- **Turned on,** the run so far is written to `debug.log` in the user data directory, and each line after it is added. It holds at most 2,000 lines after the run's first line, the newest kept. At the next launch, still on, it starts again.
- **Turned off,** `debug.log` is deleted straight away. At a launch with it off, one an earlier run kept is deleted too.

The client's own lines never name the files it's given or where they are: it logs how many files it was opened with, how an upload or a download finished, and an error's code, never its message. Of **Settings**, under **Network**, it logs only whether the location data was refreshed, or why not ("DB-IP couldn't be reached", "the files weren't DB-IP's"), never an External IP, a country, an ISP or an adapter's address (tests: [what it finds is nowhere in the profile or the log it keeps](../../tests/integration/desktop/external-ip.spec.mjs); [after choosing an adapter, refreshing the location data and checking the External IP…](../../tests/integration/desktop/network-kept.spec.mjs)). On top of that, every line is redacted before it's kept:

- A file's path keeps only its file name: `C:\Users\you\Documents\report.pdf` becomes `…\report.pdf`, and a Linux path the same.
- A URL keeps its scheme, host and path, and loses its query, its fragment (where an encrypted upload's key is) and any user name.
- Errors are kept as their stack traces, redacted the same way.

The log never holds file contents or encryption keys (test: [Keep log on disk for troubleshooting: off and no file by default; on, debug.log holds the run so far and none of its files or links…](../../tests/integration/desktop/settings-view.spec.mjs); and [a link is copied kept out of the clipboard's history and sync, and notifications and the log never name a file](../../client/test/main.test.mjs)). A `debug.log` an earlier version wrote in the user data directory is deleted when the client starts, unless the setting is on.

---

## 9. Third-Party Data Exposure

### 9.1 STUN Servers

During DGDTP connection establishment, STUN binding requests are sent to the configured STUN server(s). These requests contain the sender's and receiver's IP addresses. The default STUN server is `stun:stun.cloudflare.com:3478`. With `P2P_STUN_SERVERS=none`, the server offers none, and browsers ask no STUN server; devices on different networks may then not reach each other (test: [P2P_STUN_SERVERS unset offers Cloudflare's STUN server; none offers no ICE servers at all…](../../server/test/startup.test.mjs)). Core uses only the `stun:` and `stuns:` addresses a server lists, with no username or credential, so a TURN relay a server names, and its credentials, are never used, and a direct transfer never goes through one (test: [only STUN servers are taken from what the server lists, with no username or credential…](../../packages/dropgate-core/tests/direct-handles.test.ts)).

**The Dropgate Client's External IP check** asks the same server: with **Check my External IP** on (**Settings**, under **Network**; off by default), the first `stun:` URL its default saved server listed at that server's last check gets one binding request over IPv4, and one over IPv6 where the chosen adapter (or, with none chosen, the machine) has an IPv6 address that reaches past its own link. It goes at launch, when the network changes and on **Check Again**, and never on a timer. The request is the 20-byte STUN header and nothing else, so that server learns the IP address it came from, for each family, and that it was asked (tests: [18.11: a binding request is its header and nothing else: nothing about the person, no software, no name](../../client/test/external-ip.test.mjs); [turned on, it asks once, as the OS routes it, and draws the answer; a launch asks once; a change once; Check Again once](../../tests/integration/desktop/external-ip.spec.mjs); [never on a timer: three minutes with nothing happening asks nothing](../../tests/integration/desktop/external-ip.spec.mjs)). With a network adapter chosen, each request goes from that adapter's address and its server's name is looked up through it; with none, as the OS routes it (test: [each family's request comes from the adapter's address, its name looked up through it; gone, nothing's asked and it's red; back, it asks](../../tests/integration/desktop/external-ip.spec.mjs)). A launch made only to share a file asks nothing (test: [a launch to share a file asks nothing, and starts nothing for it](../../tests/integration/desktop/external-ip.spec.mjs)).

**Mitigation:** Self-host a STUN server to eliminate third-party IP exposure, or set `P2P_STUN_SERVERS=none` where every device is on one network. Alternatively, use a VPN to mask real IP addresses before STUN requests are sent.

### 9.2 Reverse Proxies

A TLS-terminating reverse proxy (Nginx, Caddy, etc.) sits between clients and the Dropgate Server. It sees:

- Client IP addresses.
- Request URLs (including file IDs, but not URL fragments: an encryption key, a direct transfer link's secret, or a code the home page opens as `/p2p#<code>`). Dropgate 4's direct transfers put nothing of a link or a code in any URL: the rendezvous gets a code's locator alone, inside a WebSocket message.
- From a Dropgate 3 app, its code: PeerJS put the peer ID in the URL of its WebSocket connection (`/peerjs/peerjs?key=peerjs&id=<code>&token=…`). A Dropgate 4 server answers it 410 and keeps nothing of it (test: [PeerJS's WebSocket is answered the same, and never opens](../../server/test/dropgate3.test.mjs)), but the proxy's access log may.
- Request and response sizes.
- TLS handshake metadata (SNI, client hello).

**Mitigation:** Configure the reverse proxy to minimise access logging. Be aware that file IDs in URLs are sufficient to construct download links (though not to decrypt encrypted files without the key fragment).

### 9.3 GitHub (Dropgate Client Update Checks)

The Dropgate Client checks GitHub for updates about 5 seconds after it starts, when you choose **Check for Updates**, and when you change the update channel. It doesn't check when it's started for a background upload from **Share with Dropgate**, and a copy run from source never checks.

Each check sends requests to GitHub (`github.com`, and GitHub's release-asset host for the update file). GitHub sees:

- The client's IP address and the time.
- The update channel the check is for, from the files it asks for: Stable reads the latest release, and Beta and Alpha read pre-releases too.
- An `x-user-staging-id` header, which the auto-updater library (`electron-updater`) sends for staged rollouts. Dropgate doesn't use them, so it sends `00000000-0000-0000-0000-000000000000`, the same for every installation, and never makes or keeps an ID of its own. Nothing in a check tells one installation from another (test: [on each channel, two new installs' update checks carry no ID of either, and leave none in the profile](../../tests/integration/desktop/updates.spec.mjs)).
- The user agent `electron-builder` and the system's preferred languages (`Accept-Language`). The check doesn't send the installed Dropgate version or any user details.

When a check finds an update, the client downloads it from GitHub straight away, unless **Download updates automatically** is off in **Settings**, under **Update**, and installs it when you close the app. Those downloads send the same headers.

**What an update is checked against.** A downloaded update is checked only against the SHA-512 in the release's update file (`latest.yml`, or its channel's, such as `beta.yml`), which comes from the same GitHub release, and the installers aren't code-signed. So the check catches a download that went wrong on the way, but whoever can publish a release on Dropgate's GitHub repository (or takes over the account that can) could publish an update that every install would be offered, and that one with automatic downloads on would download and install as it closes. This will be revisited when the builds are code-signed. An update never goes to an older version.

With a network adapter chosen in **Settings**, under **Network**, every check and download goes through that adapter, from a launch's first check on, so GitHub sees the address it connects from; with the adapter gone, a check fails and reaches nothing, and none goes out another way (tests: [with an adapter chosen, every request of a check and a download comes from its address; with it gone, none reaches the server; with Any, as ever](../../tests/integration/desktop/updates.spec.mjs); [a saved adapter that is not there: the check at launch reaches nothing, and says it could not check](../../tests/integration/desktop/updates.spec.mjs)).

Dropgate itself receives none of this.

### 9.4 db-ip.com (Dropgate Client's Location Data)

The Dropgate Client names an External IP's country and ISP from DB-IP's free location data, on the user's computer: the address is never sent anywhere to look them up (§2.5). The data that comes with the app is downloaded by its build, not by the app.

With **Refresh location data monthly** on (**Settings**, under **Network**; off by default), the app downloads that month's two files from `download.db-ip.com` over HTTPS, once a month, as the switch is turned on or the app opens its window, when the data it holds is from an earlier month. db-ip.com sees:

- The IP address the download comes from (the chosen network adapter's, when one is chosen), and the time.
- The two files asked for, whose names give the month.
- Three headers, `Host`, `Accept-Encoding: identity` and `Connection: close`, and nothing else: no user agent, no cookie, nothing about the installation or the person.

A failed download is tried again at the next launch, never sooner. With the switch off, db-ip.com is asked nothing (tests: [off by default, nothing is asked…](../../tests/integration/desktop/location-refresh.spec.mjs); [on, with the data from an earlier month: a failure waits for the next launch…](../../tests/integration/desktop/location-refresh.spec.mjs); [18.16: the refresh asks nothing but DB-IP…](../../client/test/location.test.mjs)).

---

## 10. Best Practices for Data Handling

### 10.1 Server Operators

- **Use non-persistent mode (`UPLOAD_PRESERVE_UPLOADS=false`) unless persistence is required.** This ensures all data is cleared on server restart, reducing the window of exposure for data at rest.
- **Set conservative lifetimes and download limits.** Shorter lifetimes (`UPLOAD_MAX_FILE_LIFETIME_HOURS`) and low download counts (`UPLOAD_MAX_FILE_DOWNLOADS=1`) minimise the duration and accessibility of stored data.
- **Restrict storage quota.** A bounded `UPLOAD_MAX_STORAGE_GB` limits the volume of data that can accumulate.
- **Keep `LOG_LEVEL` at `INFO` or lower in production.** `DEBUG` logging includes chunk-level details that, in aggregate, reveal transfer patterns.
- **Audit reverse proxy logs.** The reverse proxy may capture data that Dropgate itself does not log. Apply appropriate retention and access controls.
- **Review the `P2P_STUN_SERVERS` configuration.** If IP privacy is a concern, self-host STUN infrastructure rather than relying on third-party servers, or set it to `none` for a server used on one network.

### 10.2 Users

- **Enable E2EE wherever possible.** When encryption is active, the server cannot access file content or filenames. There is no meaningful performance cost.
- **Share download links through secure channels.** The encryption key is embedded in the URL fragment. Anyone with the full URL can decrypt the file.
- **Use single-download mode (`maxDownloads=1`) for sensitive files.** The file is automatically deleted after one download, minimising exposure. An upload of several files goes whole, as a single file does.
- **Use short lifetimes for sensitive files.** Even if the download limit is not reached, the file will be automatically deleted when the lifetime expires.
- **Turn on Allow Fallback only where every server below in the list is one you'd upload to.** In the desktop app it's off by default; with it on, each server an upload falls back to learns your IP address and the upload's size, and a step down in privacy is always asked about first.
- **Consider using a VPN** when connecting to a Dropgate Server. This is particularly relevant for P2P transfers (DGDTP), where ICE candidates can expose real IP addresses. Choose a VPN provider that supports peer-to-peer traffic and research their privacy policies, logging practices, and jurisdiction carefully.
- **With a VPN, choose its adapter in the desktop app** (**Settings**, under **Network**: **Network interface**). Then every request Dropgate makes goes through that adapter alone, and if the VPN drops, nothing goes out another way until it's back.
- **Prefer P2P (DGDTP) for the highest privacy.** When both sender and receiver are online simultaneously, DGDTP transfers file data directly between peers without it ever touching the server. The server's role is limited to initial signalling.
