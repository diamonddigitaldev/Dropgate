# @dropgate/core Documentation

**@dropgate/core** is the universal client library for Dropgate. It implements the client side of the Dropgate protocols — [DGUP (Dropgate Upload Protocol)](../technical/DGUP.md) for hosted uploads and [DGDTP (Dropgate Direct Transfer Protocol)](../technical/DGDTP.md) for peer-to-peer transfers — and provides all the core functionality for:

- Uploading files to Dropgate servers (with optional E2EE)
- Downloading files from Dropgate servers
- Direct peer-to-peer file transfers (P2P)
- Server capability detection and version checking
- Signing in to a server that uses accounts, and managing them
- Helpers for lifetimes, upload sizes, file names, direct transfer codes and ZIP archives

This package is **headless** and **environment-agnostic** — it contains no DOM manipulation, no browser-specific APIs, and no Node.js-specific code. All environment-specific concerns (where received files are written, the screen, and in Node the `RTCPeerConnection` a direct transfer uses) are handled by the consumer.


## Contents

* [Quick Start](quick-start.md): configuring a client, connecting, uploading (and file sources), metadata, downloading into a sink, what's running, links, and direct transfers.
* [API Reference](api-reference.md): the client's options and its calls by feature (`client.hosted`, `client.direct`, `client.links`, `client.account`, `client.admin`, `client.server`, `client.operations`), operation handles, download sinks, metadata, file sources, and the helpers.
* [Outcomes and Cancellation](outcomes.md): how an upload, a download or a direct transfer ends, on each device, and the cancellation tree that cancels it.
* [Errors](errors.md): the one error class, and the codes it carries.
* [Browser Usage](browser-usage.md): loading core with a `<script>` tag or as an ES module.
* [Direct Transfers](p2p.md): sending and receiving from one device to another, what core does and what's yours (the sink, names, sharing the link and code), pausing, STUN, and Node with node-datachannel or werift.
* [Crypto](crypto.md): which crypto provider core uses where (Web Crypto, or `@noble` in JavaScript), the `@noble` packages compiled into it, their audits and their licences.
* [Building and Testing](building-and-testing.md): building core, its tests, the copies the server and the client load, and how it's released.


## Installation

```bash
npm install @dropgate/core
```


## Builds

The package ships with multiple build targets:

| Format | File | Use Case |
| --- | --- | --- |
| ESM | `dist/index.js` | Modern bundlers, Node.js 24+ |
| CJS | `dist/index.cjs` | CommonJS consumers, Node.js 24+ |
| Browser IIFE | `dist/index.browser.js` | `<script>` tag, exposes `DropgateCore` global |


## About These Docs

[Core's README](../../packages/dropgate-core/README.md), the page npm shows, is kept short, and links here and nowhere else in these docs. npm shows the README a version was published with, so a change to it only reaches npm with the next release. These docs are read from the repository's `master` branch, which only holds released code, so a correction here reaches readers straight away.

Keep it that way: the README links only to this page, with its full address on `master`, and this page lists every page of the docs. The [docs checks](../../tests/docs/README.md) fail otherwise.
