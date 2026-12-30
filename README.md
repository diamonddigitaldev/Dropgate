<div align="center">
   <img alt="Dropgate Logo" src="./docs/img/dropgate.png" style="width:100px;height:auto;margin-bottom:1rem;" />

   # Dropgate

   <p style="margin-bottom:1rem;">A self-hosted, privacy-first file sharing system with both hosted upload and direct P2P transfer capabilities.</p>
</div>

<div align="center">

![license](https://img.shields.io/badge/license-Mixed-lightgrey?style=flat-square)
![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Docker-lightgrey?style=flat-square)

[![discord](https://img.shields.io/discord/667479986214666272?logo=discord&logoColor=white&style=flat-square)](https://diamonddigital.dev/discord)
[![buy me a coffee](https://img.shields.io/badge/-Buy%20Me%20a%20Coffee-ffdd00?logo=Buy%20Me%20A%20Coffee&logoColor=000000&style=flat-square)](https://www.buymeacoffee.com/willtda)

</div>

<div align="center">
  <img alt="Dropgate Banner" src="./docs/img/banner.png" style="width:75%;height:auto;" />
</div>


## Available on TrueNAS and umbrelOS

Install **Dropgate Server** on your favourite home server platform:

| Platform | Install | Learn more |
|----------|---------|------------|
| **TrueNAS** | [Apps Market →](https://apps.truenas.com/catalog/dropgate-server) | [Announcement](https://diamonddigital.dev/blog/announcing-dropgate-for-truenas) |
| **umbrelOS** | [App Store →](https://apps.umbrel.com/app/dropgate-server) | [Announcement](https://diamonddigital.dev/blog/announcing-dropgate-for-umbrelos) |

## Overview

**Dropgate** is a file sharing system you host yourself. It keeps your files private and is easy to set up and use.

It comes in three parts:

- [**Dropgate Client**](./client/README.md) - An Electron-based desktop app for uploading, encrypting and sharing files, and downloading them again, for Windows and Linux.
- [**Dropgate Server**](./server/README.md) - A Node.js backend that hosts the API and Web UI, with optional end-to-end encryption and configurable storage.
- [**@dropgate/core**](./packages/dropgate-core/README.md) - A headless TypeScript library that powers the client and server, and can be used in your own projects.

Files move in one of two ways:

- **Hosted upload (classic mode)** - you upload to your server, share a link, and the server holds the file for a while.
- **Direct transfer (P2P)** - the file goes from one device to another, and the server only helps them find each other.

Dropgate was built so that sharing a file doesn't mean handing it to someone else's server. It runs on a home NAS, a VPS or in Docker.


## Features

- **End-to-End Encryption (E2EE)** - Files are encrypted on the sender's device and decrypted on the recipient's. The keys never need to reach the server.
- **Privacy First** - No analytics or tracking, and file contents are never logged.
- **Simple Share Links** - Links expire after a set number of downloads or a set time.
- **Direct Transfer (P2P)** - Good for big files, and nothing is stored on the server (when enabled).
- **Built-in Web UI** - Send and receive from a browser with nothing to install.
- **Accounts** - Optional, off by default. With them on, only people you invite can upload or start a direct transfer.
- **Server Controls** - Set size and rate limits, how long files are kept and how much storage they can use.
- **Self-Host Ready** - Works behind common reverse proxies and tunnels.

<div align="center">

| | |
|---------|-----------|
| ![Upload](./docs/img/screenshots/upload.png) | ![Download](./docs/img/screenshots/download.png) |
| ![P2P](./docs/img/screenshots/p2p.png) | ![P2P (Awaiting)](./docs/img/screenshots/p2p_awaiting.png) |
| ![P2P (QR Code)](./docs/img/screenshots/p2p_qr.png) | ![P2P (Receiving)](./docs/img/screenshots/p2p_receiving.png) |

</div>

## Project Structure

```
/Dropgate
├── client/                  # Electron desktop app: uploads and downloads (GPL-3.0)
├── server/                  # Node.js server + Web UI (AGPL-3.0)
├── packages/
│   └── dropgate-core/       # Shared TypeScript library (Apache-2.0)
├── tests/
│   ├── docs/                # Checks that the docs' links and names match the repository (AGPL-3.0)
│   └── integration/         # End-to-end tests of the Web UI and the client, with Playwright (AGPL-3.0)
└── docs/                    # Privacy, troubleshooting, and technical notes
```

Each part has its own tests. See the READMEs linked below, and the [integration tests README](./tests/integration/README.md) for the end-to-end tests of the Web UI and the client. The [docs checks](./tests/docs/README.md) check that every link in the READMEs and the docs leads somewhere, that the environment variables, endpoints and error codes they name match the code, and that every claim in the privacy docs that something isn't logged or stored names the test that proves it.


## Getting Started

### Clone the Repository

```bash
git clone https://github.com/diamonddigitaldev/Dropgate.git
cd Dropgate
```

### Client

See the [client README](./client/README.md) for installation, usage, and build instructions.

### Server

See the [server README](./server/README.md) for configuration, Docker setup, and deployment.

### Core Library

See [core's documentation](./docs/core/README.md) for its API and usage examples.


## Privacy and Security Philosophy

Dropgate is built so you stay in control of your data.

* With E2EE, even the server operator can’t read encrypted uploads.
* Hosted uploads are meant to be temporary. They are removed once downloaded or expired.
* Direct transfer can avoid server storage entirely (when enabled).

If you self-host, you decide how strict to be, from private-only to public-facing with limits.


## Docs

- [`docs/PRIVACY.md`](./docs/PRIVACY.md)
- [`docs/TROUBLESHOOTING.md`](./docs/TROUBLESHOOTING.md)
- [`Technical Documentation`](./docs/technical/)

GitHub Actions checks their links, and the names they give, against the code on every push and pull request ([docs checks](./tests/docs/README.md)).


## Releases

Core, the server and the client share one version, and are released together, from a tag that is that version (such as `4.0.0-alpha.1`). The version is changed by hand, in one commit, in each part's `package.json` and `package-lock.json`, and in the version badge at the top of its README. On every push and pull request, GitHub Actions checks that they all give the same version, and fails if one doesn't ([`check-versions.mjs`](./.github/scripts/check-versions.mjs)).

Each release is built and published from its tag by one workflow, [`release.yml`](./.github/workflows/release.yml), when its GitHub release is published. In order:

* it checks that the release's target is `master`, or `4.0.0` until that's merged, and that the tag's commit is on that branch;
* it checks that the release's tag is the version, and that the release is a pre-release exactly when the version has a pre-release part, such as `4.0.0-alpha.1`, so a pre-release can never become the latest release;
* it looks the version up on npm, which never takes a version twice, and stops there if npm already has it, before anything is attached, pushed or published. It stops for an image already on Docker Hub too, and for a version older than the one its npm tag is on;
* it runs every test and builds the client, as CI does;
* it builds the client again on Windows and on Ubuntu, and attaches each platform's files to the release, straight from the build that made them: the NSIS installer and its `.blockmap`, the AppImage, the `.deb` and the `.rpm` ([`desktop-release-files.mjs`](./.github/scripts/desktop-release-files.mjs)). Any other file the build writes fails the run, until it's decided whether a release attaches it;
* it makes the server's and core's source archives, `dropgate-server-<version>.tar.gz` and `dropgate-core-<version>.tar.gz`: each folder as it is at the release's commit, from `git archive`, with its line endings as committed and every file dated at that commit, so the same commit gives the same archive on any machine (see below). Each is unpacked on its own, away from the repository, then installed and tested (core is also typechecked and built), so each stands alone. Then both are attached;
* it builds the server's Docker image for `linux/amd64` and `linux/arm64`, checks each platform's image as CI checks its own (below), and pushes it to `willtda/dropgate-server` as its exact version. Each platform's image, pulled back from Docker Hub, is checked again. Then the release's other [tags](#tags) are moved to that image, and every tag on Docker Hub is checked;
* it attaches the client's update files, `latest.yml` for Windows and `latest-linux.yml` for Linux, which the installed app reads to update itself, after every other file and the image, so the app never finds one before everything it names is there. Each must name only files its own build attached, with the same size and SHA-512. A pre-release attaches both too: the app's Beta and Alpha channels read a pre-release's, and its Stable channel never offers one;
* last of all, it stages core on npm, tagged `latest` for a stable release, `beta` for a beta and `alpha` for any other pre-release, with provenance, through npm's trusted publishing: npm swaps the job's GitHub ID token for a token that can only stage `@dropgate/core`, so GitHub keeps no npm token. **Nothing is on npm until a maintainer approves it there, with two-factor authentication** (on npmjs.com, or with `npm stage approve`). First it checks what provenance needs ([`check-npm-provenance.mjs`](./.github/scripts/check-npm-provenance.mjs)): npm 11.15.0 or later, the package's `repository` naming this repository and its folder, the repository and the package public, and the workflow being `release.yml`.

Each file attached is then checked against GitHub's own size and SHA-256 for it, and a file the release already has is never replaced: the job fails instead ([`attach-release-files.sh`](./.github/scripts/attach-release-files.sh)). To run a job that attaches files again, delete its files from the release first. Since the files are attached after the release is published, the repository's immutable releases setting stays off. Nothing is uploaded as a workflow artifact.

### Tags

Docker Hub and npm have the same tags:

| Tag | Points to |
|---|---|
| `latest` | The newest stable release |
| `4`, `4.0` | The newest stable release of that major or minor (Docker only) |
| `beta` | The newest beta or stable release |
| `alpha` | The newest release of any kind |

None of them ever moves to an older version, so a fix to an old version moves only that version's own tags. An exact version, such as `4.0.0-alpha.1`, never moves at all.

[`release-tags.mjs`](./.github/scripts/release-tags.mjs) works out where each one should point. The release workflow publishes by it, and checks every image tag with it once the image is up. Core is staged with one tag, and the others are moved by hand once it's approved on npm, with the commands in the run's summary. Then check them all, on Docker Hub and npm. It fails if one is wrong, and prints the command that puts it right:

```bash
node .github/scripts/release-tags.mjs check
```

It needs Node.js 24.2 or later. A release under a day old may still be on its way, so it doesn't fail for that one's missing image or package. Name the version you've just released to check it too:

```bash
node .github/scripts/release-tags.mjs check --released 4.0.0-alpha.1
```

> [!IMPORTANT]
> A release made by hand isn't finished until this passes with its version named.

> [!WARNING]
> Approve or reject an older staged version of core before approving a newer one. Approving the older one later would move its tag back.

### Source archives

A release's source archive can be made again from its tag, to compare with the one attached. For the server's (core's is `packages/dropgate-core`, named `dropgate-core-`):

```bash
v=4.0.0-alpha.1
git -c core.autocrlf=false archive --format=tar.gz --prefix=dropgate-server-$v/ --mtime="$(git log -1 --format=%cI $v)" -o dropgate-server-$v.tar.gz $v:server
```

### Permissions and the dry run

A job's permissions can't depend on what started it, so each job that attaches, pushes or publishes has a copy that only a published release runs, with the permissions it needs, and that runs the dry run's own steps first (below). The image and npm jobs run in the repository's `release` environment, which only a tag can deploy to: it holds the Docker Hub secrets, and npm's trusted publisher for `@dropgate/core` names it, with this repository and `release.yml`, and allows staging only.

The workflow's dry run does everything but attach, push and publish, with a read-only token and no ID token:

* it checks that it's run from `master` or `4.0.0`, and the versions against the release the packages' version would make;
* while npm already has the version, as it has for every version released, it warns and goes on;
* it lists every file the release would attach, with their sizes and SHA-256, and the tags it would push, and builds and checks everything as a release does;
* last of all, it runs npm's dry run of publishing core, which lists every file in the package. While npm has the version, it passes `--force`, which skips only npm's own checks against the registry. npm's dry run skips provenance, so the run checks what provenance needs without asking for a token: given one, npm would swap it for a real token, even in a dry run.

The dry run runs by itself on a push that changes `release.yml`, and by hand, where it can pretend a tag and pre-release flag to show what the checks would say:

```bash
gh workflow run release.yml --ref 4.0.0
gh workflow run release.yml --ref 4.0.0 -f tag=4.0.0-alpha.1 -f prerelease=yes
```

On every push and pull request, GitHub Actions also builds the server's Docker image and checks it ([`check-server-image.sh`](./.github/scripts/check-server-image.sh)): it must carry core's build, `server/public/js/dropgate-core.js`, and the server's license, `server/LICENSE`, byte for byte; its `org.opencontainers.image.licenses` label must be the license `server/package.json` gives; and when it's started, with a port on `127.0.0.1` only, it must answer `GET /api/info` with the server's version and pass its health check.


## Licenses

* **Client:** GPL-3.0 License – See [`client/LICENSE`](./client/LICENSE)
* **Server:** AGPL-3.0 License – See [`server/LICENSE`](./server/LICENSE)
* **Core Library:** Apache-2.0 License – See [`packages/dropgate-core/LICENSE`](./packages/dropgate-core/LICENSE)


## Acknowledgements

* Logo designed by [TheFuturisticIdiot](https://github.com/TheFuturisticIdiot)
* Built with [Electron](https://www.electronjs.org/) and [Node.js](https://www.nodejs.org/)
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