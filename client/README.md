<div align="center">
   <img alt="Dropgate Logo" src="../docs/img/dropgate.png" style="width:100px;height:auto;margin-bottom:1rem;" />

   # Dropgate Client

   <p style="margin-bottom:1rem;">An Electron-based, privacy-first file sharing client built for secure communication with Dropgate servers.</p>
</div>

<div align="center">

![license](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)
![version](https://img.shields.io/badge/version-3.0.13-brightgreen?style=flat-square)
![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey?style=flat-square)

[![discord](https://img.shields.io/discord/667479986214666272?logo=discord&logoColor=white&style=flat-square)](https://diamonddigital.dev/discord)
[![buy me a coffee](https://img.shields.io/badge/-Buy%20Me%20a%20Coffee-ffdd00?logo=Buy%20Me%20A%20Coffee&logoColor=000000&style=flat-square)](https://www.buymeacoffee.com/willtda)

</div>


## Overview

**Dropgate Client** is the desktop way to upload and share files through a Dropgate Server.
Pick a file, choose your options, hit upload and share the link.


## Features

* **End-to-End Encryption (E2EE)** - Files are encrypted on your device before upload and decrypted on the recipient’s. The server never needs your key.

* **Works With Any Server** - Connect to any compatible Dropgate Server, at home, in Docker or behind a reverse proxy.

* **Private by Design** - No telemetry, no analytics and no personal identifiers. Your data stays between you and your server.

* **Windows, macOS and Linux** - A desktop app for each.

* **Multi-File Uploads** - Select or drag and drop several files at once. They go up together.

* **Light Interface** - A simple drag-and-drop window with little else in it.

* **Server Checks** - The client reads what the server allows, such as its limits and encryption support, so nothing fails halfway through an upload.

* **Windows Context Menu** - Right-click a file and upload it in the background.


## Installation

To install Dropgate Client:

1. Download the latest release for your OS from the [releases page](https://github.com/diamonddigitaldev/Dropgate/releases).
2. Extract or install the app as you would any other desktop app.
3. Launch the client and connect to your preferred server.


## Usage

### Sending a file

1. **Launch** the client.
2. **Enter the server address** you want to connect to (for example, your home server or a private Dropgate instance).
3. **Select a file** to upload (or drag and drop it into the window).
4. **Choose your options** (E2EE is auto-applied when available, file lifetime, etc.).
5. **Hit upload!** When it finishes, the **download link is copied to your clipboard**.

**Protip (Windows):** Right-click a file and choose **"Share with Dropgate"** to upload in the background. E2EE is auto-applied when available; if not, you'll see a warning.

### Receiving a file

1. Open your web browser.
2. Paste the download link into the address bar.
3. Download as usual. If the file is end-to-end encrypted, decryption happens locally on your device.


## Direct Transfer (P2P)

The desktop client focuses on the classic hosted-upload flow.
If your server has **Direct Transfer (P2P)** enabled, you can use it from the server’s **Web UI** in your browser.


## Development

To set up a development environment:

```bash
git clone https://github.com/diamonddigitaldev/Dropgate.git
cd Dropgate/client
npm install
npm start
```


## Building

To build the client for your platform:

```bash
npm run build
```

Distributable binaries will appear in the `dist` folder.


## Self-Hosting & Networking

Dropgate Client works seamlessly with **self-hosted Dropgate Servers**, which you can run from your own **home server**, **NAS**, or **cloud VPS**.

It plays nicely with common setups like:

* **NGINX** or **Caddy** reverse proxies
* **Cloudflare Tunnel**
* **Tailscale** private networks


## License

Dropgate Client is licensed under the **GPL-3.0 License**.
See the [LICENSE](./LICENSE) file for details.


## Acknowledgements

* Logo designed by [TheFuturisticIdiot](https://github.com/TheFuturisticIdiot)
* Built with [Electron](https://www.electronjs.org/)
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
