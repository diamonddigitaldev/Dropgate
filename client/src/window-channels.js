'use strict';

const fs = require('fs');
const { IPC } = require('./constants');
const {
    accountToChange, accountToRemove, codeToConnect, defaultFolderOf, downloadLink, downloadOptionsOf, failureOf, filesToAdd, handleOf, interfaceOf, inviteToMake, inviteToWithdraw, isId, linkOf, newUpload,
    nothingWith, offerOf, optionsOf, pathList, redeemRequest, saveToOf, savedServerOf, serverAddress, serverMoveOf, serverOptionsOf, serverToAdd, shownCodeOf, signInRequest, numberOf, transfersOf, uploadOf, uploadsToStart, watchingOf,
} = require('./core/payloads');
const { limits } = require('./core/direct-settings');
const { NEW_SERVER, canTake, encryptsBy, hostOf, modeInstead, neverEncrypts, plainHttpOf, serverOf, uploadServerOf } = require('./core/servers');
const { ENDED, canSaveTo, isDirect, view } = require('./core/transfers');

// The window's channels: what its page asks main, through window.electronAPI.
// Each is answered through kit.ipc.handle(), for the app's own page in the UI
// session only, so the transfer window's page is refused every one of them.
// Each payload is checked first (core/payloads.js): a value of the wrong kind,
// an unsafe number, or a handle or an upload main never made, or never made
// for this window, is refused before anything is done. The page holds no
// path but the ones it hands main once, on files:add: a file is a handle from
// then on.
//
// Kept apart from main.js, with what they act on passed in, so the client's
// tests can load them without Electron.

/**
 * Answer the window's channels.
 * @param {object} main - What they act on, from main.js.
 * @param {any} main.kit - The kit, from start(): its ipc and settings.
 * @param {import('./core/handles').Handles} main.handles - The files handed to each window.
 * @param {import('./core/servers').Servers} main.servers - The saved servers, and the default.
 * @param {import('./core/servers').ServerChecks} main.checks - What each saved server's last check found, in memory.
 * @param {import('./core/accounts').Accounts} main.accounts - Who is signed in to each saved server, and the sign-ins uploads wait for.
 * @param {import('./core/transfers').Transfers} main.transfers
 *   Main's registry of transfers, by the ID it made: a window's own (owner), or a share's (no owner), which may be waiting on a window's answer (ask).
 * @param {() => any} main.host - The transfer host (transfer-host.js), once the app is ready.
 * @param {() => any} main.network - The chosen adapter's host (network-host.js), once the app is ready.
 * @param {(contents: Electron.WebContents) => void} main.windowReady - A window's page has set itself up.
 * @param {(id: string, server: { url: string, allowInsecure: boolean }) => void} main.start - Start an upload: it's queued, and runs as soon as it has a place.
 * @param {(id: string) => Promise<{ message?: string }>} main.pause - Pause an upload, in the transfer window.
 * @param {(id: string) => Promise<{ message?: string }>} main.resume - Resume one, now or once it has a place.
 * @param {(id: string) => void} main.cancel - Cancel an upload, or decline a share's question.
 * @param {(id: string) => Promise<{ message?: string }>} main.delete - Delete a finished upload from its server, in the transfer window.
 * @param {() => boolean} main.busy - Whether any transfer runs, is paused or is queued (or a share is under way).
 * @param {(result: { status: 'error', error: string }) => void} main.failed - An upload the page made never started.
 * @param {(link: string) => Promise<void>} main.copyLink - Copy a link, kept out of the clipboard's history.
 * @param {(code: string) => Promise<void>} main.copyCode - Copy a direct transfer's code, the same way.
 * @param {(contents: Electron.WebContents) => void} main.numberShown - A window's page shows an account's new number.
 * @param {(number: string) => Promise<void>} main.copyNumber - Copy an account number, the same way.
 * @param {(owner: number, download: { link: string, server: object, host: string }) => { id: string }} main.addDownload - A download of a link: its list of files read in the transfer window.
 * @param {(owner: number, by: { server: { url: string, allowInsecure: boolean }, host: string, code: string }) => Promise<{ id: string } | { cancelled: true } | { message: string, code?: string }>} main.connectByCode - Connect to a direct transfer's sender by its code: the download, once its files are offered.
 * @param {(owner: number) => void} main.cancelCode - Stop this window's connecting by code.
 * @param {(id: string) => void} main.decline - Turn down the files a direct transfer's sender offers.
 * @param {(ids: string[], folder: string, owner: number) => void} main.saveTo - Where downloads waiting are saved.
 * @param {(id: string) => void} main.show - Show a finished download in its folder.
 * @param {(sender: Electron.WebContents) => Promise<{ folder: string, label: string } | null>} main.chooseFolder - The system's folder picker.
 * @param {(owner: number, folder: string) => boolean} main.chose - Whether this window chose this folder (folder:choose).
 * @param {() => boolean} main.adapterChosen - Whether Settings > Network has an adapter chosen, which no direct transfer can use.
 * @param {() => { path: string, label: string, chosen: boolean }} main.defaultFolder - Where new downloads are saved.
 * @param {(owner: number, folder: string | null) => { path: string, label: string, chosen: boolean }} main.setDefaultFolder - Settings > Transfers' Browse or Reset.
 */
function answerWindowChannels(main) {
    const { kit, handles, transfers, servers, checks, accounts } = main;
    const has = (id) => transfers.has(id);
    /** An upload's files, server or options have changed: one its server can't take in its mode now takes the other. A check does the same as it's kept (main.js). */
    const switchModes = () => transfers.switchModes((card) => modeInstead(card, checks.get(card.savedServer?.id), { adapterChosen: main.adapterChosen() }));

    // A window's page has set itself up: a share's question waiting for it is sent now.
    kit.ipc.handle(IPC.WINDOW_READY, (event) => main.windowReady(event.sender));

    // Files dropped on Upload, picked with its file input, or opened with the app:
    // the page has their paths from the kit (kitAPI.getPathForFile, from the File
    // the person dropped or picked), and gets a handle for each. This is the one
    // channel that takes a path. Folders aren't uploaded, and are counted so the
    // page can say so.
    kit.ipc.handle(IPC.FILES_ADD, (event, paths) => {
        const files = [];
        let folders = 0;
        for (const filePath of pathList(paths)) {
            try {
                if (fs.statSync(filePath).isDirectory()) folders++;
                else files.push(handles.add(event.sender.id, filePath));
            } catch {
                // Gone since it was dropped: nothing to add.
            }
        }
        return { files, folders };
    });

    // The window is done with a file: removed from its list, or uploaded.
    kit.ipc.handle(IPC.FILE_REVOKE, (event, handle) => {
        if (!handles.get(event.sender.id, handleOf(handle))) throw new Error('Expected a file handed to this window.');
        handles.revoke(event.sender.id, handle);
    });

    // Add Server's Check: an address not saved, asked of the server by the
    // transfer window, before the person chooses to add it. What it found is
    // the page's to show, and kept nowhere.
    kit.ipc.handle(IPC.SERVER_CHECK, (_event, url) => main.host().check(serverOf(serverAddress(url))));

    // The saved servers (Settings > Servers). Each change is main's: the page
    // asks, and is answered with the list as it is now, with what each one's
    // last check found (main's memory only: checks). A server is checked by
    // the transfer window before it's saved, and saved once it answered as a
    // Dropgate server, under its address as the client read it, with the
    // settings for new uploads a new server starts with. Nothing a check found
    // is saved.
    const saved = (id) => Boolean(servers.get(id));
    const listed = () => {
        const list = servers.list();
        return { ...list, checks: checks.of(list.servers), ...accounts.of(list.servers) };
    };

    /** A saved server's settings for new uploads, as an upload takes them: Unlimited is a lifetime of 0, whatever value was kept beside it. */
    const settingsFor = ({ lifetime, maxDownloads, allowFallback }) => ({
        lifetime: { value: lifetime.unit === 'unlimited' ? 0 : lifetime.value, unit: lifetime.unit }, maxDownloads, allowFallback: allowFallback === true,
    });

    /**
     * A window's uploads waiting whose server isn't saved any more (removed),
     * or that were made with none saved, go to the default, with its settings
     * for new uploads. A share's, and those under way, keep theirs.
     */
    const rehome = () => {
        const fallback = servers.default();
        if (!fallback) return;
        for (const card of transfers.list()) {
            if (card.kind !== 'upload' || card.state !== 'waiting' || card.owner === null || card.ask || saved(card.savedServer?.id)) continue;
            transfers.setServer(card.id, uploadServerOf(fallback), settingsFor(fallback));
        }
        switchModes();
    };
    // One on plain HTTP is saved only once the person said to (Save Anyway), and kept as so.
    // With an invite, only once that's been redeemed there: one that's refused saves nothing.
    kit.ipc.handle(IPC.SERVER_ADD, async (_event, request) => {
        const { url, plainHttpAccepted, invite } = serverToAdd(request);
        const { page } = accounts;
        const check = await main.host().check(serverOf(url));
        // The transfer window's answer is checked too: the address it found must be one.
        let found = null;
        try {
            found = check.ok && check.serverInfo?.version && check.serverInfo?.capabilities ? serverAddress(check.baseUrl) : null;
        } catch {
            found = null;
        }
        if (found && plainHttpOf(found) && !plainHttpAccepted) found = null;
        let server = null;
        const save = () => {
            ({ server } = servers.add(found, check.serverInfo, { plainHttpAccepted }));
            return server;
        };
        const joined = found && invite ? await accounts.join(found, invite, page, save) : null;
        if (found && !invite) save();
        if (server) checks.set(server.id, check);
        // The first saved: uploads made with none saved go to it.
        rehome();
        return { check, ...(server ? { server } : {}), ...(joined?.number ? { number: joined.number } : joined ? { refused: joined } : {}), ...listed() };
    });
    // Test, the default server as the window opens, and the default again
    // before an upload starts on it: a saved server checked at its address.
    // Its check is kept in memory, unless it was removed meanwhile.
    kit.ipc.handle(IPC.SERVER_TEST, async (_event, request) => {
        const id = savedServerOf(request, saved);
        const check = await main.host().check(serverOf(servers.get(id).url));
        if (saved(id)) checks.set(id, check);
        return { check, ...listed() };
    });
    // A server an upload uses, waiting or going, isn't removed: one waiting
    // left with no server to go to (the last one removed) could never start.
    // Once its uploads end or are removed, it can go. Removing it signs out of it.
    kit.ipc.handle(IPC.SERVER_REMOVE, (_event, request) => {
        const id = savedServerOf(request, saved);
        const using = transfers.list().some((card) => card.kind === 'upload' && !ENDED.includes(card.state) && card.savedServer?.id === id);
        if (using) throw new Error('An upload uses this server.');
        accounts.signOut(id);
        servers.remove(id);
        checks.forget(id);
        rehome();
        return listed();
    });
    kit.ipc.handle(IPC.SERVER_MOVE, (_event, request) => {
        const { id, by } = serverMoveOf(request, saved);
        servers.move(id, by);
        return listed();
    });
    kit.ipc.handle(IPC.SERVER_SET_DEFAULT, (_event, request) => {
        servers.setDefault(savedServerOf(request, saved));
        return listed();
    });
    kit.ipc.handle(IPC.SERVER_SET_OPTIONS, (_event, request) => {
        const { id, options } = serverOptionsOf(request, saved);
        servers.setOptions(id, options);
        return listed();
    });

    // Accounts, on a saved server that has them on (its box in Settings >
    // Servers, and Sign In as an upload needs one). The page sends the number
    // it was typed, and hears who signed in: never a token. A server on plain
    // HTTP takes a sign-in only once the person said to, each time.
    kit.ipc.handle(IPC.ACCOUNT_SIGN_IN, async (_event, request) => {
        const { id, number, plainHttpAccepted } = signInRequest(request, saved);
        const failed = await accounts.signIn(id, number, { plainHttpAccepted });
        return { ...(failed ?? {}), ...listed() };
    });
    kit.ipc.handle(IPC.ACCOUNT_DECLINE, (_event, request) => accounts.decline(savedServerOf(request, saved)));
    kit.ipc.handle(IPC.ACCOUNT_SIGN_OUT, (_event, request) => {
        accounts.signOut(savedServerOf(request, saved));
        return listed();
    });
    // The new number goes to the page this once, to be shown: main keeps none.
    kit.ipc.handle(IPC.ACCOUNT_ROTATE, async (_event, request) => {
        const answer = await accounts.rotate(savedServerOf(request, saved));
        return { ...answer, ...listed() };
    });
    // So does a new account's, as its invite is redeemed.
    kit.ipc.handle(IPC.ACCOUNT_REDEEM, async (_event, request) => {
        const { id, invite, plainHttpAccepted } = redeemRequest(request, saved);
        const answer = await accounts.redeem(id, invite, { plainHttpAccepted });
        return { ...answer, ...listed() };
    });
    kit.ipc.handle(IPC.ACCOUNT_NUMBER_SHOWN, (event) => main.numberShown(event.sender));
    kit.ipc.handle(IPC.ACCOUNT_COPY_NUMBER, (_event, number) => main.copyNumber(numberOf(number)));

    // Manage Accounts: what an admin signed in to a saved server asks of it.
    // Whether they're an admin is the server's to say, each time.
    /** An answer for the page: what the call gave, as `as` puts it, or why it couldn't, and the list, as it may have signed someone out here. */
    const managed = async (asked, as = () => ({})) => {
        const answer = await asked;
        return { ...(answer.message === undefined ? as(answer) : answer), ...listed() };
    };
    kit.ipc.handle(IPC.ACCOUNTS_LIST, (_event, request) => managed(accounts.list(savedServerOf(request, saved)), ({ accounts: all, invites }) => ({ accounts: all, invites })));
    kit.ipc.handle(IPC.ACCOUNTS_INVITE, (_event, request) => {
        const { id, role, name } = inviteToMake(request, saved);
        return managed(accounts.invite(id, { role, name }), (invite) => ({ invite }));
    });
    kit.ipc.handle(IPC.ACCOUNTS_WITHDRAW, (_event, request) => {
        const { id, invite } = inviteToWithdraw(request, saved);
        return managed(accounts.withdraw(id, invite));
    });
    kit.ipc.handle(IPC.ACCOUNTS_CHANGE, (_event, request) => {
        const { id, account, changes } = accountToChange(request, saved);
        return managed(accounts.change(id, account, changes), (now) => ({ account: now }));
    });
    kit.ipc.handle(IPC.ACCOUNTS_REMOVE, (_event, request) => {
        const { id, account, you } = accountToRemove(request, saved);
        return managed(accounts.remove(id, account, you));
    });

    /** The files handed to this window, as the registry keeps them: each one's path, name, size and modification time. */
    const heldFiles = (sender, list) => {
        const held = list.map((handle) => handles.get(sender, handle));
        if (held.some((file) => !file)) throw new Error('Expected files handed to this window.');
        return held.map(({ path: filePath, name, size, mtimeMs }) => ({ path: filePath, name, size, mtimeMs }));
    };

    // An upload of files handed to this window, waiting to start, on the
    // default server or the saved one given, with that server's settings for
    // new uploads: its lifetime, download limit and Allow Fallback (a new
    // server's, with none saved). Whether it's encrypted is decided as it starts.
    kit.ipc.handle(IPC.TRANSFER_ADD_UPLOAD, (event, request) => {
        const { files, server: chosen } = newUpload(request, saved);
        const target = chosen ? servers.get(chosen) : servers.default();
        const { id } = transfers.add({
            owner: event.sender.id,
            files: heldFiles(event.sender.id, files),
            savedServer: target ? uploadServerOf(target) : null,
            options: settingsFor(target ?? NEW_SERVER),
        });
        switchModes();
        return { id };
    });

    // Files dropped onto an upload of this window's that's waiting: each not
    // in it already joins it. One that has started takes none (its files are
    // sealed): the answer says so, and the window makes a new upload of them.
    kit.ipc.handle(IPC.TRANSFER_ADD_FILES, (event, request) => {
        const { id, files } = filesToAdd(request, (upload) => transfers.get(upload)?.owner === event.sender.id);
        const added = transfers.addFiles(id, heldFiles(event.sender.id, files));
        switchModes();
        return added ?? { started: true };
    });

    // Start uploads waiting: this window's own, each to its own saved server
    // (the default, for one made with none saved), end-to-end encrypted or
    // not as the window says of one server (encrypt, server), or a share it was
    // asked about (Upload Anyway), to the share's server, as the share decided.
    // The window's word on encryption is taken only for an upload going to the
    // server it names, and held to main's last check of it. "Not encrypted" is
    // what the person said of that server, so it's taken only for one found to
    // take uploads and never encrypt them; "encrypted" is refused there, and
    // goes nowhere plain. Each is queued, and runs as soon as it has a place.
    // One that allows fallback, and that its server can't take by main's last
    // check of it (not reached, uploads off, too small, or outside its limits),
    // moves down the saved order instead as it gets its place
    // (main.fallBack()), with no word on encryption of the window's: none was
    // asked for it, so it goes encrypted, or the window is asked first. One the
    // fallback asked about does too, whatever was said, and goes encrypted if
    // its server was found to encrypt since.
    //
    // A direct one needs no word on encryption, as every one is encrypted, and
    // never moves to another server. A direct download's link connects now, and
    // one whose files are offered is accepted.
    //
    // One whose mode a check has switched since the window last saw it is left
    // waiting, and the rest start. Its card says why, but for uploads turned
    // off on its server, which the answer says ({ message }, or null).
    kit.ipc.handle(IPC.TRANSFER_START, (event, request) => {
        const sender = event.sender.id;
        const startable = (id) => {
            const upload = transfers.get(id);
            return Boolean(upload) && (upload.state === 'waiting' || transfers.canAccept(id)) && (upload.owner === sender || upload.ask?.owner === sender);
        };
        const { ids: asked, encrypt, server: saidOf } = uploadsToStart(request, startable);
        // A download needs no word on encryption: its upload decided that.
        const isOwn = (id) => transfers.get(id).owner === sender && transfers.get(id).kind === 'upload';
        const direct = (id) => isDirect(transfers.get(id));
        // The word on encryption is for those the window saw as standard, and none is for those it saw as direct.
        const turned = (id) => isOwn(id) && (encrypt === undefined ? !direct(id) && transfers.get(id).switched : direct(id));
        const ids = asked.filter((id) => !turned(id));
        const own = ids.filter(isOwn);
        if (own.some((id) => !direct(id)) && encrypt === undefined) throw new Error('Expected whether to encrypt.');
        // One the window was asked about as it fell back goes to the server it was asked about, or nowhere.
        const targetOf = (upload) => servers.get(upload.savedServer?.id) ?? (upload.ask ? null : servers.default());
        const targets = new Map(own.map((id) => [id, targetOf(transfers.get(id))]));
        if ([...targets.values()].some((target) => !target) || ids.some((id) => !targets.has(id) && !transfers.get(id).server)) {
            throw new Error('No server. Add one in Settings › Servers.');
        }
        const uploadsOff = (check) => check?.serverInfo?.capabilities?.upload?.enabled === false;
        /** Whether its server can take it, by main's last check: one that can't, and allows fallback, moves on. */
        const canGo = (id) => {
            const upload = transfers.get(id);
            return upload.options.allowFallback ? canTake(checks.get(targets.get(id).id), upload, { limits: true }) : { ok: true };
        };
        /** Whether one goes encrypted: as the window said, or, one the fallback asked about, because its server was found to encrypt since. */
        const encryptedTo = (id, target) => encrypt || (Boolean(transfers.get(id).ask) && encryptsBy(checks.get(target.id), target));
        for (const [id, target] of targets) {
            if (direct(id)) continue;
            const check = checks.get(target.id);
            // One that moves on isn't sent there, so it needs nothing of that server: one to go encrypted, or one the fallback asked about.
            const movesOn = (encrypt || transfers.get(id).ask) && !canGo(id).ok;
            const agrees = movesOn || (encryptedTo(id, target) ? !check?.ok || encryptsBy(check, target) : neverEncrypts(check, target));
            // Nor is the word on one server ever taken for another.
            if (target.id !== saidOf || !agrees) throw new Error(`${hostOf(target.url)} was checked again since: Try again.`);
        }
        for (const [id, target] of targets) {
            const upload = transfers.get(id);
            upload.savedServer = uploadServerOf(target);
            // Where it goes, read from its saved server now: never an address from the page.
            upload.server = serverOf(target.url);
            if (direct(id)) {
                delete upload.fallFrom;
                continue;
            }
            const can = canGo(id);
            if (can.ok) {
                upload.options.encrypt = encryptedTo(id, target);
                delete upload.fallFrom;
            } else {
                delete upload.options.encrypt;
                upload.fallFrom = can.reason;
            }
        }
        // A share the window was asked about goes as the share decided, but encrypted if its server was found to encrypt since.
        for (const id of ids) {
            const upload = transfers.get(id);
            const server = upload.ask && !targets.has(id) ? servers.get(upload.savedServer?.id) : null;
            if (server && encryptsBy(checks.get(server.id), server)) upload.options = { ...upload.options, encrypt: true };
        }
        for (const id of ids) main.start(id, transfers.get(id).server);
        const unsaid = encrypt !== undefined && asked.some((id) => turned(id) && !transfers.get(id).switched && uploadsOff(checks.get(transfers.get(id).savedServer?.id)));
        return unsaid ? { message: 'File uploads are disabled on this server.' } : null;
    });

    // A link pasted into Download, as the page holds it until now: main checks
    // its shape and passes it to the transfer window, which reads its list of
    // files (no lease: the server counts nothing). Main keeps where it points
    // (the server's address and host), never the link: not stored, not logged.
    kit.ipc.handle(IPC.TRANSFER_ADD_DOWNLOAD, (event, request) => main.addDownload(event.sender.id, downloadLink(request)));

    // A direct transfer's code, on a saved server: passed to the transfer
    // window to connect with, once, and not kept. Its card is made once the
    // sender's files are offered.
    kit.ipc.handle(IPC.TRANSFER_CONNECT_CODE, (event, request) => {
        const { server: id, code } = codeToConnect(request, saved);
        const { url } = servers.get(id);
        return main.connectByCode(event.sender.id, { server: serverOf(url), host: new URL(url).host, code });
    });
    kit.ipc.handle(IPC.TRANSFER_CANCEL_CODE, (event, request) => {
        nothingWith(request);
        main.cancelCode(event.sender.id);
    });

    // Decline, on a direct transfer's files offered to this window.
    kit.ipc.handle(IPC.TRANSFER_DECLINE, (event, request) => main.decline(offerOf(request, (id) => transfers.canAccept(id) && transfers.get(id).owner === event.sender.id)));

    // Save to, on downloads of this window's waiting (or reading their list, or connecting to their sender, or offered by it):
    // Settings > Transfers' folder, or one this window chose with the system's
    // picker, by the ID main made for it. Never a path from the page.
    kit.ipc.handle(IPC.TRANSFER_SAVE_TO, (event, request) => {
        const owner = event.sender.id;
        const own = (id) => {
            const download = transfers.get(id);
            return download?.kind === 'download' && download.owner === owner && canSaveTo(download);
        };
        const { ids, folder } = saveToOf(request, own, (chosen) => main.chose(owner, chosen));
        main.saveTo(ids, folder, owner);
    });

    // Show in Folder, on a finished download: its folder, with it selected; Open
    // Folder, on a bundle saved as files: its own folder. Nothing received is ever opened.
    kit.ipc.handle(IPC.TRANSFER_SHOW, (_event, request) => {
        const id = uploadOf(request, has);
        if (!transfers.get(id).saved || transfers.get(id).state !== 'done') throw new Error('Expected a finished download.');
        main.show(id);
    });

    // The system's folder picker, for Save to and Settings > Transfers: the
    // page gets an ID for the folder (this window's, for this run) and the
    // folder's own name, never its path.
    kit.ipc.handle(IPC.FOLDER_CHOOSE, (event) => main.chooseFolder(event.sender));

    // Where new downloads are saved, for Settings > Transfers to show.
    kit.ipc.handle(IPC.FOLDER_DEFAULT, () => main.defaultFolder());

    // Settings > Transfers' Browse (a folder this window chose) or Reset (null: the system's Downloads).
    kit.ipc.handle(IPC.FOLDER_SET_DEFAULT, (event, request) => {
        const owner = event.sender.id;
        return main.setDefaultFolder(owner, defaultFolderOf(request, (chosen) => main.chose(owner, chosen)));
    });

    // Advanced Options (and Bulk Edit, one call each) on a transfer of this
    // window's waiting: an upload's lifetime, download limit, Allow Fallback, mode,
    // a direct one's two limits, and the files it keeps (a share's, or one being asked about, is the
    // share's own, or the fallback's), or its
    // "To" (and the bulk bar's "Upload all to"): a saved server, by its ID,
    // whose settings for new uploads it takes; a download's files it saves and
    // whether as one ZIP.
    kit.ipc.handle(IPC.TRANSFER_SET_OPTIONS, (event, request) => {
        const own = (kind) => (id) => {
            const transfer = transfers.get(id);
            return Boolean(transfer) && transfer.kind === kind && transfer.state === 'waiting' && transfer.owner === event.sender.id && !transfer.ask;
        };
        const fileCount = (id) => transfers.get(id).files.length;
        if (isId(request?.id) && transfers.get(request.id)?.kind === 'download') {
            // A direct one's can change until it's accepted.
            const ownDownload = (id) => own('download')(id) || (isDirect(transfers.get(id)) && canSaveTo(transfers.get(id)) && transfers.get(id).owner === event.sender.id);
            const { id, options } = downloadOptionsOf(request, ownDownload, fileCount);
            if (!transfers.choose(id, options)) throw new Error('Expected a download of this window\'s waiting to start.');
            return;
        }
        const { id, options } = optionsOf(request, own('upload'), fileCount, saved);
        const target = options.server ? servers.get(options.server) : null;
        const done = target ? transfers.setServer(id, uploadServerOf(target), settingsFor(target)) : transfers.setOptions(id, options);
        if (!done) throw new Error('Expected an upload of this window\'s waiting to start.');
        switchModes();
    });

    // Remove uploads waiting or ended (Remove, Clear Finished): one going is cancelled first.
    kit.ipc.handle(IPC.TRANSFER_REMOVE, (_event, request) => {
        transfers.remove(transfersOf(request, has));
    });

    // Try a failed or cancelled upload again: it waits for this window's Upload
    // once more, on its server, or the default if its server was removed since.
    // A direct download connects again at once, as it did when its link was added.
    kit.ipc.handle(IPC.TRANSFER_RETRY, (event, request) => {
        if (!transfers.retry(uploadOf(request, has), event.sender.id)) throw new Error('Expected an upload or a download that failed or was cancelled.');
        rehome();
        const again = transfers.get(request.id);
        if (again.kind === 'download' && again.direct) main.start(again.id, again.server);
    });

    // Pause Upload and Resume Upload, from any window. The answer is core's reason
    // when it couldn't, which the window shows. Resumed with no place free, an
    // upload waits as queued.
    kit.ipc.handle(IPC.TRANSFER_PAUSE, (_event, request) => main.pause(uploadOf(request, has)));
    kit.ipc.handle(IPC.TRANSFER_RESUME, (_event, request) => main.resume(uploadOf(request, has)));

    // What a direct transfer's two limits may be, for the window's fields.
    kit.ipc.handle(IPC.DIRECT_LIMITS, () => limits());

    // Cancel, from any window: an upload may run for Share with Dropgate while the
    // person clicks Cancel in the main window. A share waiting on its question is
    // declined.
    kit.ipc.handle(IPC.TRANSFER_CANCEL, (_event, request) => main.cancel(uploadOf(request, has)));

    // Delete, on a finished upload, from any window, once the window has asked
    // the person: the transfer window deletes it with the upload's manage
    // token, which only it holds. The answer is the reason when it couldn't.
    kit.ipc.handle(IPC.TRANSFER_DELETE, (_event, request) => main.delete(uploadOf(request, has)));

    // Restart Now asks first while any transfer runs, is paused or is queued.
    kit.ipc.handle(IPC.TRANSFER_BUSY, () => main.busy());

    // Every transfer, as the window draws it: names and sizes, never a path.
    kit.ipc.handle(IPC.TRANSFERS_LIST, () => transfers.list().map(view));

    // The window stopped an upload before it started: no server, or the security warning declined.
    kit.ipc.handle(IPC.UPLOAD_FINISHED, (_event, result) => main.failed(failureOf(result)));

    // The page's Copy button: the same copy as an upload's.
    kit.ipc.handle(IPC.LINK_COPY, (_event, link) => main.copyLink(linkOf(link)));
    kit.ipc.handle(IPC.CODE_COPY, (_event, code) => main.copyCode(shownCodeOf(code)));

    // Settings > Network, shown or not: while it is, the network service runs,
    // and its adapters reach the page.
    kit.ipc.handle(IPC.NETWORK_WATCH, (_event, request) => main.network().watch(watchingOf(request)));

    // The adapter every connection is held to: main's alone, a name the network
    // service lists now, or none. A page can't choose one that isn't there.
    kit.ipc.handle(IPC.NETWORK_SET_INTERFACE, async (_event, request) => {
        const state = await main.network().setInterface(interfaceOf(request));
        // With none, direct ones can go again.
        switchModes();
        return state;
    });

    // Check Again: the External IP, asked now. A default server whose last check
    // failed, or that has none yet, is checked first, as the person pressing it
    // would otherwise get the same answer for as long as it says so.
    kit.ipc.handle(IPC.NETWORK_CHECK_IP, async (event) => {
        const network = main.network();
        const fallback = servers.default();
        if (network.state().connection.on && fallback && !checks.get(fallback.id)?.ok && !network.refusal()) {
            const check = await main.host().check(serverOf(fallback.url));
            if (saved(fallback.id)) {
                checks.set(fallback.id, check);
                event.sender.send(IPC.SERVERS_CHANGED, listed());
            }
        }
        return network.checkAgain();
    });
}

module.exports = { answerWindowChannels };
