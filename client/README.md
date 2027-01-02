<div align="center">
   <img alt="Dropgate Logo" src="../docs/img/dropgate.png" style="width:100px;height:auto;margin-bottom:1rem;" />

   # Dropgate Client

   <p style="margin-bottom:1rem;">An Electron-based desktop app for sharing files through Dropgate, a self-hosted, privacy-first file sharing system.</p>
</div>

<div align="center">

![license](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)
![version](https://img.shields.io/badge/version-4.0.0--alpha.4-brightgreen?style=flat-square)
![platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey?style=flat-square)

[![discord](https://img.shields.io/discord/667479986214666272?logo=discord&logoColor=white&style=flat-square)](https://diamonddigital.dev/discord)
[![buy me a coffee](https://img.shields.io/badge/-Buy%20Me%20a%20Coffee-ffdd00?logo=Buy%20Me%20A%20Coffee&logoColor=000000&style=flat-square)](https://www.buymeacoffee.com/willtda)

</div>


## Overview

**Dropgate Client** is the desktop app for uploading files to a Dropgate Server and downloading them again.
Drop your files, hit **Upload** and share the link, or send them straight to the other device. To download, paste a link, hit **Download** and the files land in your folder.


## Features

* **End-to-End Encryption (E2EE)** - Files are encrypted on your device before upload and decrypted on the recipient’s. The server never needs your key.

* **Works With Any Server** - Connect to any compatible Dropgate Server, at home, in Docker or behind a reverse proxy.

* **Private by Design** - No telemetry, no analytics and no personal identifiers. It keeps no history, so only the files you download outlast quitting the app. Your data stays between you and your server.

* **Windows and Linux** - A desktop app for both.

* **Your Servers** - Save the servers you use and pick one for each upload. If you choose, an upload a server can't take goes on to the next server in your list. A server is only contacted when it's used.

* **Downloads** - Paste a Dropgate link to save its file into a folder you choose, decrypted on your device. A link to several files is saved as files in their own folder, or as one ZIP of all of them or only those you choose.

* **Multi-File Uploads** - Select or drag and drop several files at once. They go up together with one link.

* **Several at Once** - Up to 3 uploads and downloads run at once (up to 6, if you choose) and the rest wait their turn. They keep going in the tray when you close the window.

* **Direct Transfer** - Send and receive files straight between two devices with a code or a link. They aren't stored on the server.

* **Pause and Resume** - Pause an upload or a download and pick it up where it stopped, for as long as the server keeps it.

* **Delete Your Upload** - Delete a finished upload from the server and its link stops working.

* **Network** - Hold Dropgate to one network adapter, such as your VPN's, so nothing it sends goes out another way. It can also show the connection's health and your external IP with its country and ISP, looked up on your computer. All of it is off until you turn it on.

* **Server Checks** - The app reads what the server allows, such as its limits and encryption support, and offers only that, so nothing fails halfway through an upload.

* **Windows Context Menu** - Right-click a file and upload it in the background with **Share with Dropgate**.


## Installation

Download the file for your OS from the latest release on the [releases page](https://github.com/diamonddigitaldev/Dropgate/releases), where `<version>` is the release's version. The app updates itself from then on, however it was installed (**Settings**, under **Update**).

### Windows

1. Download `Dropgate-Client-Setup-<version>.exe` and run it.
2. Windows may say **"Windows protected your PC"**, as the installer isn't signed. Choose **More info**, then **Run anyway**.
3. Choose who it's for: **Only for me** (the default, which needs no administrator), or **Anyone who uses this computer**. If Dropgate Client is already installed for everyone, as every version 3 install was, this is skipped and that copy is upgraded, so there are never two.
4. Choose whether to add **Share with Dropgate** to the menu a file shows when it's right-clicked (ticked by default). Your choice is kept for updates.
5. It adds a desktop shortcut, and one in the Start menu's **Diamond Digital Development** folder.

To open files with the app, drop them on its desktop shortcut, or use **Share with Dropgate**. It claims no file type, so it's never any file's default. Uninstalling it (**Settings** > **Apps**) takes away everything the installer added, and any location data the app downloaded. Your settings and saved servers (in `%APPDATA%\dropgate-client`) go too if you tick **Also remove settings and logs** as it starts; otherwise they stay, so a reinstall starts where you left off.

### Linux

On Debian or Ubuntu, install the `.deb`:

```bash
sudo apt install ./Dropgate-Client-<version>.deb
```

On Fedora, install the `.rpm`:

```bash
sudo dnf install ./Dropgate-Client-<version>.rpm
```

Both install it for everyone on the computer, and add it to the applications menu and to the file manager's **Open With** for any file. They update themselves in the app, asking for your password to install each update.

Or run the AppImage, which needs no installing:

```bash
chmod +x Dropgate-Client-<version>.AppImage
./Dropgate-Client-<version>.AppImage
```

It runs for whoever runs it, and adds itself to the menu and **Open With**, and shows its own icon in the taskbar or dock, only once a tool such as AppImageLauncher or Gear Lever has integrated it.

There's no right-click "Share with Dropgate" on Linux: use **Open With**, which adds the files to Upload.

Removing the `.deb` or `.rpm` (`sudo apt remove dropgate-client`, `sudo dnf remove dropgate-client`), or deleting the AppImage, leaves each person's settings, saved servers and any location data the app downloaded in their home folder, as Linux packages do. To delete them too, run this as that person:

```bash
rm -rf ~/.config/dropgate-client
```

The `latest.yml`, `latest-linux.yml` and `.blockmap` files on each release are for the app's updater: you don't need to download them.

To go back to an earlier version, uninstall the app and install that version from the releases page.

Then launch the app and add your server in **Settings**, under **Servers** ([Uploading](#uploading)).


## Usage

The app has two sections, in the sidebar: **Upload** and **Download**. Each upload and download waits on its own until you start it, runs with its own **Pause**, **Resume** and **Cancel**, and stays, with its link or where it was saved, until you remove it (its **×**, or select several and choose **Remove**), **Clear Finished** takes every one that has ended, or you quit. A failed or cancelled one has **Retry**, which makes it wait again. Click one to select it (**Ctrl** to add one, **Shift** for a range, **Ctrl+A** for all, **Delete** to remove those selected); the bar above them then acts on those selected, or on every one when none is.

### Uploading

1. **Add your server**: until you have one, **Upload** opens with **Add a Server to Start**, whose **Add Server** opens the form there; or add one in **Settings**, under **Servers** (for example, your home server or a private Dropgate instance): choose **Add Server**, enter its address and choose **Check**, which shows what it found (its name and version, whether uploads there are end-to-end encrypted, and its limits), then **Add Server** to save it. A server on plain HTTP to another machine is asked about first (**Connection Not Secure**): **Save Anyway** saves it, and **Cancel** saves nothing ([tests](../tests/integration/desktop/plain-http.spec.mjs)). The first server you add is the default, where new uploads go. In its row, under **New uploads to this server**, set the file lifetime and max downloads each new upload starts with, within what the server allows.
2. **Add files** on **Upload**: drag and drop them into the window, or choose **Add Files**. The files added together are one upload, with one link, and it waits on its own, **Ready**, on the default server, with that server's settings for new uploads. With no server saved yet it says **No Servers Configured**, with no **To**, and its **Upload** is greyed out until you add one; then it takes that server. Files dropped onto an upload that's waiting join it; a file already in it is skipped. Dropped onto one that has started, they're a new upload. Folders and empty files are skipped, and the app says so.
3. **Choose its server**, if not the default: an upload's **To** lists every server you've saved, by name (with its address where another could be taken for it by name), and **Upload all to** on the bar above (**Upload selected to** with some selected) sets several at once. An upload moved to another server takes that server's settings for new uploads, and its line, its Advanced Options, its encryption and its Pause follow that server. A server is checked when an upload is moved to it, unless the app has already found it since it started. Once an upload starts, its server can't be changed ([tests](../tests/integration/desktop/upload-servers.spec.mjs)).
4. **Hit Upload** on it, or **Upload All** for every one that can go (**Upload 2 Selected** with some selected). Each goes to its own server, checked again first. An upload's **Upload** is greyed out while its server's last check says it never takes uploads (not a Dropgate server, uploads off, or a version this app can't work with), its status saying why, unless it allows fallback ([tests](../tests/integration/desktop/first-run.spec.mjs)). An upload is end-to-end encrypted whenever its server supports it: over HTTPS, on this machine (`localhost`, `127.0.0.1` or `[::1]`), or over plain HTTP once you've chosen **Save Anyway** for the server. Its card then says when the server is on plain HTTP. When an upload can't be encrypted, Upload asks first (the **Upload Security Warning**, once for each such server's uploads it starts). When it finishes, the **download link is copied to your clipboard**, and the upload shows it, with **Copy Link** to copy it again and a button that shows it as a QR code.

Files opened with the app (**Open with**, files dropped on its icon, or opened while it's running) are added to **Upload**, every one of them: the files of one opening are one upload, waiting. On a Wayland desktop (such as GNOME's), a file opened while the app is running is added, but the desktop may only mark the app's icon as wanting attention instead of bringing its window forward.

### Downloading

1. **Paste a Dropgate link** into the box on **Download**, and choose **Add** (or press **Enter**). The app reads the upload's list of files first, which counts as no download, and shows its name and size (or how many files it has), waiting, **Ready**. The same box takes a direct transfer's link or code: see [Direct Transfer (P2P)](#direct-transfer-p2p).
2. **Save to** on it says where it's saved: the folder in **Settings**, under **Transfers** (your system's Downloads folder unless you've chosen another), or **Choose Folder…** to pick one for it. **Save all to**, on the bar above, sets it for every download waiting, or those selected.
3. **Hit Download** on it, or **Download All** (**Download 2 Selected** with some selected). The file is decrypted on your device as it comes, and its status line says **Saving…** as it's put in place, then where it was saved.

A file is never saved over one already there: if its name is taken, it's saved as `name (1).ext`, and so on. Its name is made safe for every system first (a name such as `CON.txt` is saved as `_CON.txt`, and a character that would hide part of a name is shown, as `[U+202E]`). Until it's whole, it's written in a folder in the app's own data folder, `Partial Downloads`, under a random name, and only then moved into its folder; that folder is emptied whenever the app starts and quits, so a download that didn't finish (cancelled, failed, or cut off by a crash) leaves nothing behind.

Or open the link in your web browser, and download it there. Either way, an end-to-end encrypted file is decrypted on your device.

### A Link to Several Files: As Files or One ZIP

A link to several files is downloaded all at once, as one download, counted once. Its **Advanced Options** lists its files, each ticked to download or not, and **Save as one ZIP**:

* **Saved as files** (the default), they go into a new folder of their own in its Save to folder, named for when they're saved (`dropgate-bundle-20261010-143205`, the date and time), and only once every one is whole: one cancelled part-way leaves no file and no folder. A single file chosen of them is saved on its own, as a link to one file is.
* **Saved as one ZIP**, it's one file in its Save to folder, named the same way (`dropgate-bundle-20261010-143205.zip`), holding only the files chosen; a ZIP of any size, written as ZIP64 where it needs it.

The line under its name says what's set ("3 of 8 Files · As One ZIP"), and while it downloads, which file it's on ("Downloading · 41% Complete · File 2 of 8"). **Bulk Edit**, on the bar above, sets **Save as one ZIP** for every one selected.

### Show in Folder and Open Folder

A finished download has **Show in Folder**, which opens the folder it was saved in with it selected, or, for files saved in a folder of their own, **Open Folder**, which opens that folder. The app never opens a file it has received.

### The Mark of the Web (Windows)

On Windows, every file the app saves, a ZIP and each of a bundle's files, is marked as having come from the internet, as your browser's downloads are: the Mark of the Web, which says only that, with no address in it. So Windows checks a program before it runs, and Office opens a document in Protected View. A drive that can't hold the mark (FAT, exFAT, some network shares) gets the file unmarked, as it would from your browser. On Linux, nothing is added.

### Advanced Options and Bulk Edit

An upload that's waiting has its own **Advanced Options**, and **Bulk Edit**, on the bar above, sets them for every one selected: the file lifetime and max downloads, offering only what its server allows (**Apply** is off, with the reason under the field, for a value outside it; uploads selected for different servers are held to the tightest of their limits, and the help line names the server that sets each), and for one upload of several files, its files, each of which can be taken out. They also say whether it will be end-to-end encrypted, which they can't turn off, and have its **Allow Fallback** ([below](#allow-fallback)), which starts as its server's. Where the uploads selected differ, a field says **(Mixed)** and Allow Fallback shows a dash, and **Apply** changes only what you changed. The line under an upload's name says what it has that differs from its server's settings for new uploads ("3 Days · 10 Downloads · No Fallback"). An upload whose settings are outside what its server allows as it starts (`config.json` edited by hand, or a server that has lowered its limits since) stops and asks first: **Use the Server's Limits** goes on with them, and **Cancel** leaves it waiting.

A download's Advanced Options are for a link to several files ([above](#a-link-to-several-files-as-files-or-one-zip)): a link to one file has nothing more to choose but its Save to.

### Signing In

Some servers take uploads only from people with an account ([Accounts](../server/README.md#accounts)). In **Settings**, under **Servers**, each server's **Account** says whether it uses accounts, and who is signed in:

* **Sign In** takes your account number, 16 digits. An upload to a server you aren't signed in to asks for it as it starts, and waits. Cancelled, it fails with **Retry**, or goes to the next server with **Allow Fallback** on. Share with Dropgate opens the window to ask.
* **Redeem Invite** takes an invite's link, or the `/invite#<secret>` path from the server's log, and makes your account. Its number is shown once, so save it. You're then signed in.
* **Rotate Account Number** gives you a new number, shown once. The old one stops working, and your other devices are signed out.
* **Sign Out** ends your sign-in on this device, at the server too. So does removing the server.

You stay signed in when the app closes, until the sign-in ends (30 days, unless the server sets another), the server restarts, or you sign out. The app keeps your sign-ins in one file, `sign-ins`, encrypted by your system: with your account on Windows, and with the keyring on Linux (GNOME Keyring or KWallet). A Linux system without one keeps nothing, so you're signed out when the app closes. Your account number is never kept. On a server on plain HTTP, the app asks before each sign-in, as someone on the network could read the number ([tests](../tests/integration/desktop/accounts.spec.mjs)).

For a server you haven't saved, paste the invite's link into **Add Server**. **Add and Sign In** redeems it and saves the server; an invite that doesn't work saves nothing. An invite is never kept, and on plain HTTP the app asks before it's sent ([tests](../tests/integration/desktop/invites.spec.mjs)).

**Managing accounts.** An admin also has **Manage Accounts**, which works with the server's web admin page off. It lists the server's accounts and waiting invites. **New Invite** gives a link to send, shown once, with a QR code of it. An account can be renamed, made an admin or a user, disabled or removed, and an invite withdrawn. The app keeps none of it.

### Allow Fallback

**Allow Fallback** is off unless you turn it on: for a server, in its row in **Settings > Servers**, for every new upload to it, or for one upload, in its **Advanced Options**. With it on, an upload its server can't take before any of it is sent (the server can't be reached, has uploads turned off, is full, is too small for it, doesn't allow its file lifetime or download limit, or needs a newer app) goes to the next server below it in **Settings > Servers**, in that order, and then the next. Each of those servers is checked only when the upload gets to it ([tests](../tests/integration/desktop/fallback.spec.mjs)).

* A server that's no less private takes it straight away. Its **To** then names that server, the line under its name says "Moved From" the server it was going to, and once it's done it says "Uploaded to" that server. Where two saved servers could be taken for each other by name, or a name has "(Default)" in it as the list marks the default, the address follows in brackets.
* A server that would be a step down is never used without asking first: one on plain HTTP after HTTPS, one that won't end-to-end encrypt it, or one that keeps files for less time or allows fewer downloads than the upload asks for. **Upload There** sends it there, held to that server's limits, and **Cancel** stops it, on its own server, saying why that server couldn't take it.
* Once a server has taken the upload's start, it stays there: a failure from then on fails it, with **Retry**. No file's contents are ever sent to two servers.
* With it off, an upload its server can't take stops and says why.

Each server an upload falls back to learns your IP address and the upload's size as it's checked and tried, as the server you chose would. A server that turns down an upload's start has been sent that start, as any server is: its size, and for an upload that isn't end-to-end encrypted, its files' names. **Share with Dropgate** takes the default server's Allow Fallback.

### Pause and Resume

On a server that allows it, **Pause** sits beside **Cancel** on an upload or a download while it runs. Paused, its status line says until when the server keeps it ("Paused. Kept until 14:32."), as long as the server's operator allows (an hour by default). **Resume** carries on from where it stopped; a download is still counted as one. Nothing resumes by itself: 5 minutes before that time (or as it pauses, if the server keeps it for less), a notification says so ("Upload Still Paused" or "Download Still Paused"), naming no file, and one still paused then ends with "The server dropped this paused upload." (or download). A file changed while its upload runs or is paused can't be read on, so the upload fails rather than send part of the old file and part of the new one. A paused download's part-written file waits in `Partial Downloads`.

If a running one loses its server, its status line counts down how long the server waits ("Reconnecting… 4:32 left."), and it carries on by itself once the server answers.

### Deleting an Upload

A finished upload has **Delete**, which asks first, then deletes it from the server at once: its link stops working, and the upload says "Deleted". You can delete it until you remove it from the list or quit: what deletes it, its manage token, is kept in the app's memory until then, and never written anywhere.

### Several at Once

Up to 3 transfers run at once, uploads and downloads together (**Settings**, under **Transfers**, sets it from 1 to 6); any more wait as queued ("Queued"), and start in the order they were added as one finishes. A paused one doesn't hold a place: resumed while the others take every place, it waits for one. When transfers end while the window isn't in front of you, one notification tells of those ending together ("3 Uploads Finished", "2 Downloads Finished"), with counts and never a file's name, and after uploads the latest link is the one on the clipboard. A direct transfer's end is told of too ("Transfer Successful"), even when the other device cancelled or declined it, and so are files offered to you ("Files Ready to Accept"). Clicking a notification opens the window on the view it's about. While a transfer runs, your computer isn't let suspend the app.

### The Tray and Quitting

With uploads or downloads running, paused or queued, or a direct transfer going or waiting for the other device, closing the window keeps them going: it hides, and Dropgate's icon shows in the notification area (or your Linux desktop's tray, where it has one), with **Open Dropgate Client**, how many are going ("2 Uploading · 1 Sending · 1 Waiting"), and **Quit**. The first time, a notification says so. Once they've all ended, the app quits, as it would have when you closed it. With nothing going, closing the window quits.

On Linux, a copied link leaves the clipboard when the app that copied it quits. So if an upload has finished, the app stays in the tray until you open or quit it, with the link on its card. On a Wayland desktop, an app can only copy as you click or type in its window: when an upload finishes out of sight, the notification says to open the app, and your first click there copies the link.

**Quitting**, from the tray or the menu, cancels every upload, each server told to drop it, and every download, its part-written file deleted: nothing of them is kept, and every link and manage token the app held goes with it. A direct transfer's other device is told that Dropgate closed.

### Share with Dropgate (Windows)

Right-click a file, or several, and choose **"Share with Dropgate"** to upload them in the background, several files as one upload with one link, to the default server in **Settings > Servers**, with its settings for new uploads (held to what the server allows), and its Allow Fallback; no other server is asked anything, unless it falls back ([tests](../tests/integration/desktop/upload-servers.spec.mjs), [its fallback](../tests/integration/desktop/fallback.spec.mjs)). (On Windows 11, it's under **Show more options**.) It's end-to-end encrypted when the server supports it, as with **Upload**; if it can't be, the window opens to ask first (the **Upload Security Warning**). Notifications say how it goes, counting the files and never naming them, and its link is copied once it's done. If the app wasn't open, it quits once the upload has ended and its link is on the clipboard; share again while one is going and they upload side by side.

### Settings and Updates

**Settings** is at the bottom of the sidebar, and in the menu (`Ctrl+,`). Its tabs are:

* **Servers**: the servers you upload to, in order, a row each, with its name and its address under it (many servers keep the name "Dropgate Server", so the app's messages about security, signing in and removing a server give its address), what its last check found ("Online · Dropgate 4.0.0 · End-to-End Encrypted", "Online · Dropgate 4.0.0 · Plain HTTP" in amber, with "· Not Encrypted" after it when the server doesn't encrypt, "Not Reachable", or "Not Checked"; a server on this machine shows as one on HTTPS does), and its limits once it's been checked ("Keeps Files Up to 24 Hours · Up to 5 Downloads · Up to 100 MB"). **Default** marks the one new uploads and **Share with Dropgate** start on. A click on a row's header bar, or its arrow, shows its settings for **New uploads to this server**: the file lifetime and max downloads each new upload to it starts with, offering only what the server allows (a value outside it says why under the field, and isn't saved), and off until the server has been checked. A server added starts at 24 hours (or its shorter limit) and 1 download, with **Allow Fallback** off; its switch there turns it on for new uploads to it, its help line saying what it does as it's flipped ([Allow Fallback](#allow-fallback)). **Test** checks it again, **Set as Default** makes it the default, **Move Up** and **Move Down** change the order (the order an upload falls back in), and **Remove** forgets it, with its settings, after asking (not while an upload uses it, waiting or under way; if it was the default, the first left takes its place). **Add Server** checks an address before saving it, as above, and takes an invite's link too ([Signing In](#signing-in)). As the app starts it checks only the default server; another is checked when you add it or test it, when an upload is moved to it (unless it's been found since the app started), as an upload starts on it, and as an upload falls back to it. What a check found is kept in the app's memory only; the list itself is in its settings, and nothing else on disk names a server but the encrypted sign-ins ([Signing In](#signing-in)), so one removed leaves nothing ([tests](../tests/integration/desktop/servers.spec.mjs), [each upload's server](../tests/integration/desktop/upload-servers.spec.mjs), [the fallback](../tests/integration/desktop/fallback.spec.mjs)).
* **Transfers**: **Save downloads to**, the folder new downloads are saved in (your system's Downloads folder unless you choose another with **Browse**), and **Transfers at once**, how many uploads and downloads run at once, from 1 to 6 (3 by default). **Direct Transfers** has **Pause limit** and **Reconnect time** ([below](#pausing-and-reconnecting)).
* **Privacy**: **Keep log on disk for troubleshooting**, off by default: the app's log is kept in memory only, and goes when the app closes. Turned on, it's also kept in `debug.log` in its user data folder, with none of your file names, folders or links in it, to send with a bug report; turning it off deletes the file. **Don't use a STUN server**, off by default: turned on, direct transfers ask none, and may not work between different networks. **Check my External IP** has its own switch ([Network](#network)).
* **Network**: the connection's health, your External IP, the network adapter Dropgate uses, and the location data ([Network](#network), below).
* **Update**: the version you're running, **Check for Updates**, and whether updates download by themselves (on by default; an update downloaded is installed when you close the app). The update channel is **Stable**, **Beta** or **Alpha**: a new install starts on its own version's channel, and your choice is kept from then on. The app never offers an older version than the one you have.
* **Credits**.

The app checks GitHub for updates a few seconds after it starts, and sends nothing that identifies your installation. Its log is kept in memory, and on disk only if you turn that on. A link it copies is left out of Windows' clipboard history and cloud clipboard, since it holds the key, and so is an account number. What it stores and sends is in [Data Processing](../docs/technical/DATA-PROCESSING.md#25-dropgate-client-electron), and what to do when something goes wrong in [Troubleshooting](../docs/TROUBLESHOOTING.md#7-the-desktop-app).

### Network

**Settings**, under **Network**, has four parts:

* **Connection**: the connection's health, as a dot and a line (hover it for what the colour means): green when it's connected (and, with **Check my External IP** on, your External IP has been found), yellow when it's online but your External IP couldn't be found or hasn't been checked yet, and red when the computer is offline or the adapter Dropgate is held to isn't connected. With the check on, it shows your External IPs, each with its country's flag (hover the flag for the country code), then the country, the ISP and the latency ("Netherlands · Example Hosting B.V. (AS64500) · Latency 18 ms"), when it was checked and which server it asked (and through which adapter, with one chosen), and **Check Again**. **Show the connection in the bottom bar** is here too.
* **Adapter**: **Network interface**, the one network adapter Dropgate uses. **Any interface** (the default) lets your OS choose for each connection, as any app does.
* **External IP**: **Check my External IP**, off by default, and **Show IPv4** and **Show IPv6**, which choose the addresses the bottom bar shows (the card and the details always show both).
* **Location Data**: which month's location data names your External IP's country and ISP, and **Refresh location data monthly**, off by default.

**Holding Dropgate to one adapter.** Choose an adapter under **Network interface** (each is listed by its name and address), such as your VPN's, and every connection Dropgate makes goes only through it: every request to a server (checks, uploads, downloads, deletes, and the checks Allow Fallback makes), update checks and their downloads, your External IP's check and the location data's refresh. Their names are looked up through it too, from its own DNS servers (Windows' settings for it, or systemd-resolved's on Linux), else your system's; a DNS server on your own computer, such as a local DNS proxy, isn't asked while an adapter is chosen. On Linux, each connection is also checked to go out of that adapter by the system's routes, and refused if it wouldn't. While one is chosen, your OS's proxy settings are set aside for Dropgate, and direct transfers are off, as they can't be held to one adapter ([below](#direct-transfer-p2p)). It covers Dropgate alone: a link you open in your browser, from Credits say, goes as your browser sends it.

If that adapter disconnects (your VPN drops, say), nothing connects until it's back, and nothing is ever sent through another adapter: uploads and downloads running fail at once ("Failed: wg-amsterdam isn't connected."), each with **Retry**; one queued fails at its turn; a paused one stays paused, its **Resume** refused until the adapter's back; nothing moves to another server through Allow Fallback; a server's **Test** says **Can't connect**; and an update check fails. The bottom bar and the tab turn red, "wg-amsterdam isn't connected", and **Network interface** keeps it chosen, "wg-amsterdam (Not connected)", until you choose otherwise: nothing changes it by itself, and nothing starts again by itself ([tests](../tests/integration/desktop/network.spec.mjs)). Changing the adapter while transfers run asks first (**Change the Network Interface?**), and stops them, since they can't carry on along their old route: **Retry** starts them again.

An adapter is chosen by its name, so one renamed or reinstalled reads as not connected, and so does a VPN's that gets a new name each time it connects: choose it again. A VPN's adapter usually can't reach a server on your own network (a home server or NAS at an address such as `192.168.1.20`): for that, choose **Any interface**, or your own network's adapter ([Troubleshooting](../docs/TROUBLESHOOTING.md#7-the-desktop-app)).

**Your External IP.** **Check my External IP** is off by default. Turned on, it asks at once, and then at launch, when your network changes (once it settles, so a VPN coming up asks once), and when you choose **Check Again**, never on a timer; a launch made only to share a file asks nothing. Each check is one STUN request, and one more over IPv6 where you have an IPv6 address, to the STUN server your default saved server lists (Cloudflare's unless its operator changed it), through the chosen adapter; that server sees your IP address. **Check Again** checks your default server again first if its last check failed, or it hasn't been checked since the app started; that server sees your IP address, as any check of it does. The country and ISP are looked up on your computer, in DB-IP's free location data that comes with the app, and the flags are pictures in the app: nothing is sent anywhere for them. When your IPv4 and IPv6 addresses are in different countries, the details say so, since one of them may not be going through your VPN ([tests](../tests/integration/desktop/external-ip.spec.mjs), [country, ISP and flags](../tests/integration/desktop/location.spec.mjs)).

**The bottom bar.** **Show the connection in the bottom bar** (off by default) shows a bar along the bottom of the window: the health's dot and a word (the adapter's name, "Connected", "Checking…", "Not Checked", "External IP Unavailable", "Offline" or "<adapter> isn't connected"), then each External IP **Show IPv4** and **Show IPv6** allow, with its flag. Click it for the details: the health, External IP, Country and ISP (each address's, where they differ), Adapter, Latency and Checked, the country warning, **Check Again**, **Network Settings**, and the location data's month. **Escape** or a click outside closes them. The bar only shows what the app already knows: it asks nothing of anyone ([tests](../tests/integration/desktop/network-bar.spec.mjs)).

**The location data.** Country and ISP come from DB-IP's free IP to Country Lite and IP to ASN Lite, each version of Dropgate bringing that month's. **Refresh location data monthly** (off by default) keeps them current between versions: once it's on, as you turn it on and as you open Dropgate (not when it starts for **Share with Dropgate**), if the data it has is from an earlier month, it downloads this month's two files from db-ip.com, through the chosen adapter if there is one, and keeps them in `Location Data` in its user data folder, only if both are DB-IP's of that month. db-ip.com sees your IP address, once a month. A download that fails is tried again the next time you open Dropgate, never sooner. A newer version of Dropgate whose own data is as new uses its own, and deletes the downloaded files, as turning the switch off does ([tests](../tests/integration/desktop/location-refresh.spec.mjs)).

Nothing of what a check finds (an External IP, its country, its ISP) is written to disk or to the log: it's kept in the app's memory, and goes when you turn the check off, when the chosen adapter goes, and when you quit. Of all this, the app keeps the adapter's name and the switches in its settings, and, with the refresh on, DB-IP's files ([tests](../tests/integration/desktop/network-kept.spec.mjs)). What each part sends and keeps is in [Privacy](../docs/PRIVACY.md#%EF%B8%8F-the-desktop-app).


## Direct Transfer (P2P)

On a server with **Direct Transfer (P2P)** enabled, the desktop app can send files straight to the other device, and receive them. The server only helps the two find each other ([PRIVACY](../docs/PRIVACY.md#-direct-transfers)).

### Sending Directly

1. **Choose Direct Transfer** from the **Upload Mode** menu beside an upload's **To**, or in **Bulk Edit** for several. **Standard** uploads to the server, as before.
2. **Hit Start Transfer**, or **Upload All**, which starts each upload in its own mode. A server with accounts asks you to sign in, as for an upload.
3. **Share the code or the link.** Each has a **Copy** button, and the link has a QR code. The recipient types the code on the server's home page, or opens the link. A code works once: if someone gets it wrong, a new one takes its place. Both go from the window once someone connects.
4. **Keep the app open** until it says the recipient has the files. Closing the window leaves it going in the tray. Either device can pause.

* **The mode can switch by itself.** Files over the server's upload limit switch to Direct Transfer, and an upload moved to a server without direct transfers goes back to Standard. The upload says so, and nothing is sent until you start it. Choose **Standard** again and it stays there until its files or server change. With **Allow Fallback** on, an upload stays on Standard, as the next server may take it.
* **A direct transfer has no time limit, download limit or fallback,** so its **Advanced Options** has only its files, its pause limit and its reconnect time.
* **Retry** gives a new code and a new link.
* **It can't be held to a chosen network adapter:** with one chosen under **Settings**, in **Network**, a direct transfer won't start. It says so, with a button to that setting.

### Receiving Directly

1. **Type or paste the sender's code, or their link,** into the box on **Download**. For a code with more than one server saved, choose the sender's server beside it: a code only works on its own server. A link's server needn't be saved.
2. **Choose Add** to connect. Nothing is sent before that. The sender sees your IP address as you connect, before you see the files. A code works once: if it's wrong, ask the sender for the new one.
3. **Check the files.** Their names and sizes are listed before anything is saved. Until you hit **Download**, you can change **Save to**, or choose **Save as one ZIP** in **Advanced Options**. You get all the files or none.
4. **Hit Download,** or **Decline**. An offer ends after 10 minutes.

* **Several files** go into a new folder of their own, under names made safe, as a download's do.
* **Either device can pause.** Cancelling deletes what has arrived.
* **Receiving never asks you to sign in.**
* **Retry** shows only where a link failed before its files were listed. After that, ask the sender for a new one.

### Pausing and Reconnecting

Both are in **Settings**, under **Transfers**, and a send can have its own in **Advanced Options** until it starts.

* **Pause limit** is how long a transfer can stay paused before it ends: 1 minute to 1 week, or no limit (the default). 5 minutes before, or as it pauses if the limit is shorter, a notification says when it ends.
* **Reconnect time** is how long your device waits if the connection drops: 10 seconds to 1 hour, 2 minutes by default. If it comes back in time, the transfer carries on from where it stopped.

Each device has its own, and the shorter of the two is used ([tests](../tests/integration/desktop/direct-pause.spec.mjs)).


## Development

To set up a development environment:

```bash
git clone https://github.com/diamonddigitaldev/Dropgate.git
cd Dropgate/client
npm ci
npm start
```

The app is built on [electron-kit](https://github.com/diamonddigitaldev/electron-kit), Diamond Digital Development's shared library for its desktop apps: the window and its sidebar, Settings with its Update and Credits tabs, the updater, the menu, prompts and notifications in the window, and the log. Dropgate's own parts are its Upload and Download sections, its Servers, Transfers, Privacy and Network tabs, the connection's item in electron-kit's bottom bar, and Share with Dropgate.

It runs on [`@dropgate/core`](../packages/dropgate-core/README.md), loaded from [`src/dropgate-core.js`](src/dropgate-core.js) by its transfer window: a hidden window, in a session of its own, that makes every request the app makes to a server, and reads the files it uploads from a file service, a utility process, which also writes the files it downloads, so neither the app's window nor its main process ever holds a file's bytes. That file is core's build, written by `npm run build` in `packages/dropgate-core` and committed, so the app runs and packages without building core first. Don't edit it: change core's source and build it again ([Building and Testing](../docs/core/building-and-testing.md)). GitHub Actions fails if it isn't core's build.

The main process keeps every upload, the window's and Share with Dropgate's, and every download, in a registry, in memory only ([`src/core/transfers.js`](src/core/transfers.js)): it decides which run (3 at once, unless **Transfers at once** says otherwise) and which wait, and tells the window of a change at once, and of progress alone at most 4 times a second. The transfer window works out each transfer's speed and ETA once a second, with core's `TransferStats` as the Web UI does, from what it already knows; they're kept nowhere and sent nowhere else. The transfer window and the file service start together with the first server check, upload or link pasted into Download, and close 30 seconds after the transfer window's last work ends, unless it still holds a finished upload's manage token or a download's link; the file service holds a file only while its upload runs or is paused, and writes one only while its download runs or is paused. The tray icon is the app's own ([`src/tray.js`](src/tray.js)).

**Settings**, under **Network**, has a utility process of its own, the network service ([`src/network-service.js`](src/network-service.js), its logic in [`src/core/network-service.js`](src/core/network-service.js)), the only part of the app that opens a socket for it: the SOCKS5 proxy, on loopback, that the transfer window's session and the updater go through while an adapter is chosen, binding each connection to the adapter's address and looking names up through it; the watch on the adapters, every second; the External IP's STUN requests; the country and ISP lookups; and the location data's refresh. It runs while an adapter is chosen, the External IP check is on, the tab is shown (and 30 seconds after), or a refresh is under way, and not otherwise. The main process holds the setting and what a check found, in memory ([`src/network-host.js`](src/network-host.js)).


## Building

To build the client for your platform:

```bash
npm run build
```

The build config is [`electron-builder.cjs`](electron-builder.cjs), made by electron-kit's `config()`: its shared base, the installer that asks who it's for and about the right-click entry, and Linux's desktop entry. Distributable binaries will appear in the `dist` folder: the NSIS installer on Windows, or an AppImage, a `.deb` and a `.rpm` on Linux. The `.rpm` needs `rpmbuild`, from the `rpm` package on Debian and Ubuntu, or `rpm-build` on Fedora.

The build also downloads this month's location data from db-ip.com, unless it's already there: [DB-IP's](https://db-ip.com) IP to Country Lite and IP to ASN Lite, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), about 18 MB, into `location-data/`, which is never committed ([`scripts/location-data.cjs`](scripts/location-data.cjs)). It takes them only if they open as DB-IP's, and the build fails if it can't get them. They go in the app's resources. Run from source without them (`npm run location-data` fetches them), the External IP shows no flag, country or ISP.

GitHub Actions builds all four packages ([`client-build.yml`](../.github/workflows/client-build.yml)): the installer on Windows, and the AppImage, `.deb` and `.rpm` on Ubuntu. It lists each file with its size, checks that the app holds only what `files` in [`electron-builder.cjs`](electron-builder.cjs) keeps (the app's `src/`, and only the files of electron-kit, Bootstrap, Material Icons, flag-icons and qr-code-styling its pages load), that it carries core's build as it is, and that the location data in it opens as DB-IP's, and doesn't publish or upload anything. CI's own builds keep the location data for the month, so each push doesn't ask db-ip.com, and take last month's in the first hours of a month, before this month's is out; a release downloads it afresh, and fails without this month's. The release workflow builds them the same way, lists the files a release attaches, with the update files, `latest.yml` and `latest-linux.yml`, checked against them, and attaches them to the release from the same build. Every release has the update files, pre-releases too, since the app's Beta and Alpha channels read a pre-release's. They go up last, after every other file of the release; its dry run only lists them ([Releases](../README.md#releases)).

The client shares its version with the server and core, and they're released together ([Releases](../README.md#releases)). Change it in `package.json`, `package-lock.json` and the badge at the top of this README together, or GitHub Actions fails.


## Running the Tests

Requires Node.js 26 or later.

```bash
npm ci
npm test
```

These tests read the app's source rather than launching it, so they don't need a display and don't download Electron. (The app itself is tested end to end, [below](#the-app-end-to-end).) Several use electron-kit's own test helpers. They guard the things that break quietly:

* **The preload contract.** The preload is run as a sandboxed preload would be, and only loads what one can. Every call of its bridge reaches a channel in `src/constants.js`, every channel the page asks is answered in `window-channels.js` through electron-kit (which answers the app's own page only), and every message `main.js` sends reaches the page. Only one channel takes a file's path, `files:add`: from then on the page holds a handle. A mistake in any of these leaves the app doing nothing, with no error in the main process.
* **The transfer window's contract.** Uploads, downloads and server checks run in a hidden transfer window, in a session of its own, and its files are read and written by a file service, a utility process, never by the page or `main.js`. Its preload loads only what a sandboxed one can, and gives its page `window.engine` alone; every engine channel is answered for its session only; its page has no Node and no bridge but its own, and a CSP allowing nothing but its own scripts and requests to servers; it can't navigate or open a window; and the page of the app's window imports no core and makes no request.
* **Every channel's session and shape.** The handlers are loaded as the app registers them, with electron-kit's own check on who's asking and a stand-in for Electron: the app's window is refused every channel of the transfer window's, and the transfer window every one of the app's window's; and every channel refuses a value of the wrong kind, an unsafe number, a path where a handle or an ID goes, and a handle or an upload the main process never made (or made for another window), before it does anything.
* **Share with Dropgate's upload.** The main process makes it with no window, from the server's check: the settings for new uploads held to the server's limits, end-to-end encrypted when the server supports it over HTTPS, at loopback, or over plain HTTP it was saved for, and Upload's own message when it can't go.
* **Upload and Download.** The page is built on electron-kit's page components (`card()`, `cardGrid()`, `bulkBar()`, `actionBar()`, `busy()`, `switchField()`, `settingsCard()` and `stepSlider()`), and lights a waiting upload files are dragged over but never reads what's dropped itself (the drop zone does). A new upload takes the default server's settings for new uploads from the main process, and its To (a saved server by its ID, never an address) another's; the main process alone changes the saved servers (`core/servers.js`: saved once checked, nothing a check found written, each one's last check held in memory for Settings > Servers, and checked again only at its saved address, by its ID), which also adds files to one only while it waits (each file once, by its path), sets a waiting one's Advanced Options (a lifetime in a known unit, a whole download limit, whether it allows fallback, the files it keeps by their place in it, nothing else), removes only those waiting or ended, makes a failed or cancelled one wait again, and takes whether an upload is encrypted only as the page starts its own, held to its server's last check: "not encrypted" only for a server that check found takes uploads and has no end-to-end encryption. The fallback is the main process's alone, from its own checks (`core/servers.js`: which failures move an upload on, only before its server has taken its start; which servers can take it; which would be a step down, asked first), never from the page ([`test/fallback.test.mjs`](test/fallback.test.mjs)). A finished upload's Delete is the transfer window's, with the manage token the main process never holds.
* **Signing in** ([`test/accounts.test.mjs`](test/accounts.test.mjs), [`test/sign-ins.test.mjs`](test/sign-ins.test.mjs)). The sign-ins' file is encrypted whole, holds only each one's server, token, expiry, role and name, goes with the last of them, and is never written without a keyring. A number goes to the transfer window and is kept nowhere, and the page is never given a token. Every upload waiting on a server shares one question, and an answer that comes after a sign-out, or after the server is removed, signs nobody in. An invite saves its server only once it's redeemed, its number is given to the page once, and nothing an admin's calls give is kept.
* **Window security.** Every window the app makes itself, the transfer window, keeps `contextIsolation` on, `nodeIntegration` off and the sandbox on, as the main window (electron-kit's) does; Share with Dropgate makes none. The main window's page has a CSP too: only its own scripts, styles, fonts and images, and no request at all; nothing in it is inline.
* **Several at once.** The main process's registry runs 3 transfers at once (or as many as **Transfers at once** says), uploads and downloads together, queues the rest in the order added and starts them as places free, gives a paused one no place (resumed with none free, it waits as queued; while its resume is asked of the server, it keeps its place), answers Restart Now's question while any runs, is paused or is queued, and starts nothing once the app is quitting. One that has ended keeps its link or its reason until it's removed, and takes no place. The window gets each transfer's names and sizes, never a path: a change of state at once, and progress at most 4 times a second.
* **Upload Mode, and a direct send's card** ([`test/upload-mode.test.mjs`](test/upload-mode.test.mjs)). When a server's check switches an upload's mode, and when it doesn't; the words for each step of a direct send; and its code and link, gone from the page once someone connects.
* **A direct receive's card** ([`test/direct-receive.test.mjs`](test/direct-receive.test.mjs)). The words for each step of a direct receive, and the files offered, listed by name and size.
* **Download's box** ([`test/download-entry.test.mjs`](test/download-entry.test.mjs)). What it takes what's typed for (an upload's link, a direct one, a code, a link an older Dropgate made, or none), how a code is shown, when **Add** can be pressed, and what a paste puts in.
* **Direct transfers, under the window.** A direct transfer is in no place while it waits for the other device, and isn't queued; accepted, it runs even with every place taken, and counts in them; paused, it gives its place up; resumed on either device, it runs at once ([`test/transfers.test.mjs`](test/transfers.test.mjs)). Its link and code come from the transfer window in a message of their own, never with its progress, and are gone the moment a recipient is accepted; every message of one is checked both ways, and a direct one's is refused for a transfer through a server, and the reverse ([`test/channels.test.mjs`](test/channels.test.mjs)).
* **The transfer window's page** ([`test/transfer-page.test.mjs`](test/transfer-page.test.mjs)). The page's own script, on a stand-in for core: a transfer of any kind cancelled at any step from the moment the page hears of it ends cancelled, once, with nothing left going in core; and quitting tells a direct transfer's other device that the app closed, whatever its step.
* **When the transfer window and the file service run.** On a stand-in Electron with its clock mocked: the transfer window closes 30 seconds after its last work ends, and not while any runs or it holds a finished upload's manage token (which it forgets as its upload is removed or deleted, or the app quits), and the file service with it; the transfer window gets its port to the file service once its page is ready, before any upload's work, and each upload's grants are revoked as it ends; quitting asks the transfer window to cancel everything, and waits 5 seconds for it at most.
* **A finished upload's link** ([`test/link-copies.test.mjs`](test/link-copies.test.mjs)). It's said to be copied only if it was. One that couldn't be is copied as the window is next opened, or on Wayland at the first press in it that isn't a shortcut or a right-click; only the latest waits, and not once something else is copied.
* **What notifications and the tray say.** Uploads ending together are one notification ("3 Uploads Finished", a failure counted), downloads likewise, and both together "Transfers", a cancelled one none, every title in Title Case, and nothing but counts and core's reason; the tray gives counts only ("2 Uploading · 1 Downloading · 1 Queued").
* **The house's copy.** Every word the app can show, read from its source: one-character ellipses, never "card", a capital after a colon, items between bullets in Title Case, file names and addresses never recased, and every button that says it's doing something electron-kit's busy button.
* **Menu shortcuts.** Every shortcut has a modifier, so none of them fires while you're typing.
* **Reading files.** The file service reads only the files granted for an upload, by grant and never by path, a whole-number range inside the file at a time, and none that has changed since it was handed over (its size or its modification time), checked on real files. A window's handle works only for that window.
* **Writing downloads.** On real files: the file service writes only into the folder granted for a download, by the output's ID and never by a path, first in the partial folder under a random name, then moved into place under the name core makes safe and unique there, never replacing a file or following a link planted under the name, and copied where a hard link can't be made; a deep folder and a long name work; one aborted, closed before it's whole or revoked, or whose folder is gone, leaves nothing. A bundle's files are kept whole until the last is, then all moved into a new folder of their own named for when (made unique), or none of them; a ZIP is one file named the same way; and on Windows every file saved gets the Mark of the Web, the zone alone, and no other stream.
* **Downloads' channels and settings.** A pasted link is taken only in the shape Dropgate makes (the main process is told where it points, and passes the link on to the transfer window); a bundle's choice is only of its own files, by their place in it, and whether as one ZIP; a folder is only one the window chose with the system's picker, by an ID; the page can't set the downloads folder or the saved servers itself, and Transfers at once is held to 1 to 6 (electron-kit's settings only the main process changes, and its checks, run with the app's own). A version 1 profile's settings are kept as version 2 adds the downloads folder and Transfers at once, and version 2's server, with its settings for new uploads, becomes the first saved server and the default as version 3 makes them a list, once, and version 4 adds **Settings**, under **Network**'s at their defaults, once, keeping everything else; the list keeps each server's own settings only, never anything a check found.
* **What comes from electron-kit.** The accent colour meets WCAG 2.2 AA in both themes, the page loads electron-kit's styles and scripts in order, the shared parts (prompts, form dialogs such as Advanced Options and Add Server, a server's status line, notifications in the window, the drop zone, the progress bar) are electron-kit's, Settings' tabs fill the pane and every scrollbar is electron-kit's thin one (the app's stylesheet has no scrollbar rules), the log is kept in memory, the updater is electron-kit's, and the build extends electron-kit's and packs only what the pages load.
* **The network service** ([`test/network-service.test.mjs`](test/network-service.test.mjs)). The utility process that holds every connection to a chosen network adapter ([`src/core/network-service.js`](src/core/network-service.js)), tested in Node on this machine alone: the adapter is stood in by a loopback address (127.0.0.3), the server is on another, and the DNS servers are local responders, so each connection's and each query's source tells a bound one from any other. Through its SOCKS5 proxy, a request by name, by an IP address sent as a name (never looked up), over TLS and over a WebSocket comes from the adapter's address only; a destination of a family the adapter hasn't got is refused, and with no adapter chosen nothing connects. Names are asked of the adapter's own DNS servers (Windows' registry, `resolvectl` on Linux), else the system's, from its address, and one it can't reach fails the name with no other server asked. The adapter leaving the list closes a download and a WebSocket through it within 1.5 seconds, and refuses everything after; an address change closes what was open on the old address. Linux's route check (`ip route get … from …`) refuses a destination or a DNS server the kernel would send out of another adapter, before anything is sent.
* **A chosen adapter, in the main process** ([`test/network-host.test.mjs`](test/network-host.test.mjs)). On a stand-in Electron with its clock mocked: with none chosen, the service never starts until Settings, under Network, asks for its list, and stops 30 seconds after the tab goes; a launch with one chosen points the transfer session at nothing, then at the service, and holds the transfer window's work until it has said the adapter's there; never heard from, it's taken as gone. The kit's updater is given the same proxy, as the host starts and at every change, and with none chosen it's left as it was launched. The adapter going, or the service exiting, is told once, the setting left as it was; the service is started again. Only a name the service lists now, or none, is taken; a stored name of the wrong kind is no adapter's, never "any". `INTERFACE_UNAVAILABLE` is no fallback code.
* **The External IP and the connection's health** ([`test/external-ip.test.mjs`](test/external-ip.test.mjs), and the network service's and the main process's tests above). Green, yellow and red exactly as designed, the first `stun:` URL the default server's last check listed, or why there's none, and a binding request on the wire: a header and nothing else, sent once, and an answer taken only with its own ID, of the family asked. The request held to a chosen adapter as a connection is: from its address, its name looked up through it, on Linux its route checked first, and called off the moment the adapter goes or changes. In the main process, with its clock mocked: nothing with the switch off, or for a launch with no window; once on, once at launch, once for a change of the network, however many changes make it, once per **Check Again**, never on a timer; and what it finds never reaches the settings or the log.
* **Country, ISP and flags** ([`test/location.test.mjs`](test/location.test.mjs), with the IPv4/IPv6 warning in `test/external-ip.test.mjs`). Lookups in a small test database the tests make as they run ([`test/helpers/mmdb.mjs`](test/helpers/mmdb.mjs)), so no database is committed: the country, its code, and the AS's number and organisation, with every way off the machine watched as they run. And the build, from a stand-in for db-ip.com: this month's two files taken and written only if both open as DB-IP's, refusing an error page, another's database, the wrong one of the two, another month, a small file calling itself DB-IP's, and nothing packed without good data.
* **The location data's month and its monthly refresh** (`test/location.test.mjs`, and the network service's and the main process's tests above). The month read from the end of each file alone, and a folder whole only with both files, of one month. In the network service, from a local HTTPS stand-in for db-ip.com: this month's two files downloaded from the adapter's address, its name looked up through it (or with none, as the OS routes it), a redirect followed only to HTTPS, three at most, both checked as the build checks its own and kept only if both pass; called off if the adapter goes mid-download. In the main process, with its clock mocked: nothing with the switch off; on, asked once a launch as the first window opens (never for a share), or as the switch is turned on, only with the data from an earlier month; with an adapter chosen, only once it's there; a failure tried again at the next launch, never sooner; the newest month used, the app's own on a tie, and the downloaded files deleted once the app's own are as new, or the switch goes off.

Tests for known issues are marked as expected failures, and there are none today. To see each test's name and label, run the tests with the TAP reporter:

```bash
node --test --test-reporter=tap "test/*.test.mjs"
```


GitHub Actions runs the tests this way on Ubuntu and Windows ([`ci.yml`](../.github/workflows/ci.yml)). On Ubuntu it first gives the route check two real adapters, each a veth pair to a network namespace of its own ([`test/helpers/route-netns.sh`](test/helpers/route-netns.sh)), so the route check is tested against the kernel's own routes, with nothing leaving the machine. To run that test on Linux yourself (it needs `sudo`):

```bash
sudo bash test/helpers/route-netns.sh
DROPGATE_ROUTE_NETNS=1 node --test test/network-service.test.mjs
sudo bash test/helpers/route-netns.sh down
```

### The App, End to End

The app itself is tested with the [integration tests](../tests/integration/README.md), which launch it from this folder with a throwaway profile, against a Dropgate Server started on your machine just for the test. They check its settings, its Settings view, Settings > Servers (Add Server's check before a server is saved, Set as Default, Move Up and Move Down, Remove asking first and refused while an upload uses the server, each server's settings for new uploads bounded by its limits and a new upload taking the default's, each row's status line, limits and account's place, and the profile naming a saved server in its settings alone, and one only checked or removed nowhere), each upload's server (its To and Upload all to, and a server checked only when it's used), Allow Fallback (an upload its server can't take before it starts moving to the next server below, checked only then, asking first before a step down, a failure after it began failing with Retry, Share with Dropgate taking the default's), a server on plain HTTP (Add Server asking first, the answer kept in its settings, uploads to it end-to-end encrypted and stored as ciphertext, and a server at loopback encrypted to with no question), signing in (from a server's row, and as an upload or a share needs it, the sign-ins encrypted and the account number nowhere in the profile), invites (from a server's row and in Add Server, one that's invalid saving nothing) and an admin's Manage Accounts, that it keeps no log on disk and downloads no spell-check dictionaries, that nothing in its profile holds a file's name, folder or bytes, a link or an upload's ID after an upload or with one paused, and **"Share with Dropgate"**: that a shared file uploads, end-to-end encrypted on a server with HTTPS, and that its link downloads intact; and pausing an upload: the deadline it shows, the notification before it, that nothing resumes by itself, the upload ending at the deadline, and a file edited while paused refused. Several at once: five shares, three running and two queued, a paused one taking no place, and the power-save blocker on only while one runs; the tray: closing the window with an upload running, the notifications when uploads end out of sight, and Quit from the tray leaving the server and the profile holding nothing of them; the main window's CSP; Advanced Options, bounded by the server, and the warning at the start of an upload outside its limits; **Delete**, and that an upload's manage token never passes through the main process and isn't in the profile, after a Delete or after quitting with an upload finished; the house's controls and copy on screen (every button on an upload one size, busy buttons with their spinner, each switch's help following it); and **Download**: a pasted link read with no lease, the file saved byte for byte into its folder under its made-safe, unique name (every awkward name, and a deep folder), Show in Folder, codes and links that aren't an upload's turned away, pausing (the file held in the partial folder, the deadline and its notification), quitting with one paused leaving the partial folder empty and nothing of it in the profile, a link to several files saved as files in a folder of their own (Open Folder) or as one ZIP read back whole, its files chosen, a download cancelled part-way or cut off by a crash leaving nothing, the Mark of the Web on Windows, the kept log naming nothing of a download, and the whole profile holding nothing after uploads, a Delete and downloads, Settings > Transfers kept after a restart, and uploads and downloads counted together; and **Settings > Network**, on a stand-in adapter at 127.0.0.3 with a local DNS server, a local STUN server, a small test database and a stand-in for db-ip.com: every request of an upload, a download, a delete and a check coming from the adapter's address, with nothing looked up past it, transfers failing at once when it goes and nothing going another way, the network service stopping with nothing going direct, the External IP asked only when it should be, its flag, country and ISP, the bottom bar and its details, every sentence naming the OS it runs on, the location data's month and its monthly refresh, and the profile holding the adapter's name and the switches, DB-IP's files, and nothing of an External IP, a country, an ISP or an adapter's address. A packaged build's update checks are tested too, for anything that could identify an installation, and through a chosen adapter. Off CI they leave your clipboard alone, and they never touch your own settings.

They need this folder's and the server's dependencies. From the repository root:

```bash
cd server
npm ci
cd ../client
npm ci
cd ../tests/integration
npm ci
npx playwright install chromium
npx playwright test --project=desktop
```

The app opens real windows while they run, so on Linux without a desktop, run the last command under `xvfb-run`. GitHub Actions runs them on Ubuntu and Windows.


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
