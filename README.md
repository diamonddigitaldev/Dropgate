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

- [**Dropgate Client**](./client/README.md) - A lightweight Electron app for uploading, encrypting and sharing files.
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
├── client/                  # Electron-based uploader app (GPL-3.0)
├── server/                  # Node.js server + Web UI (AGPL-3.0)
├── packages/
│   └── dropgate-core/       # Shared TypeScript library (Apache-2.0)
└── docs/                    # Privacy, troubleshooting, and technical notes
```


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

See the [core README](./packages/dropgate-core/README.md) for API documentation and usage examples.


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