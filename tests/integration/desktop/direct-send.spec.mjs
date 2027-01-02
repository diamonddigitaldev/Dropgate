// Sending straight to another device from Upload, as a person does. Each
// upload's Upload Mode is a menu on its card, and Bulk Edit's for several: a
// mode its server doesn't take can't be chosen and says why, and a card over
// the upload limit, or moved to a server without direct transfers, switches
// by itself and says so, with nothing sent before it's started. A direct one
// shows its code and its link while it waits, each to copy and the link as a
// QR code, until someone is let in; a code used up brings a new one that says
// what became of the last. It goes byte for byte to a page of the web UI,
// says each of its steps, and asks for a sign-in as an upload does.
//
// The second server is the test's own at this machine's LAN address, whose
// /api/info is answered in the transfer window without direct transfers.
import { randomInt } from 'node:crypto';
import { ACCOUNTS_ON, newAccount } from '../helpers/accounts.mjs';
import { enter, launchWith, signInDialog } from '../helpers/desktop-accounts.mjs';
import { focus, notifications } from '../helpers/desktop-direct.mjs';
import { cardButton, expect, openServers, serverRow, test, transfersIn, uploadCards, uploadsStarted } from '../helpers/desktop.mjs';
import { madeUpFile, summary } from '../helpers/files.mjs';
import { download, openDirectLink, openReceivePage, slowWrites, typeTheCode } from '../helpers/webui.mjs';

test.use({ localStun: true, serverHeld: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0' } });

const MiB = 1024 * 1024;
const CODE = /^[A-HJ-NP-Z]{4}-\d{4}$/;
const NO_CODE = 'No code is free yet. Share the link, or wait for a code.';
const OVER_LIMIT = 'Over the upload limit. Switched to direct transfer.';
const NO_DIRECT = "Direct transfer isn't supported here. Switched to Standard.";

const status = (card) => card.locator('.kit-card-status');
const settingsLine = (card) => card.locator('.kit-card-settings');
const toOf = (card) => card.getByRole('combobox', { name: 'Upload to' });
const codeBox = (card) => card.getByRole('textbox', { name: 'Sharing code' });
const linkBox = (card) => card.getByRole('textbox', { name: 'Link', exact: true });
const note = (card) => card.locator('.share-note');
const modeButton = (card) => card.getByRole('button', { name: /^Upload Mode: / });
const advancedOptions = (window) => window.getByRole('dialog', { name: 'Advanced Options' });
const runAll = (window) => window.locator('#action-bar').getByRole('button', { name: 'Upload All', exact: true });
/** The connections to the rendezvous the server has had: a direct send opens one as it starts. */
const rendezvous = (server) => server.requests().filter(({ url }) => new URL(url, 'http://server').pathname === '/api/v4/rendezvous').length;

/** The app with the test's server saved, on Upload. */
async function launched(desktop) {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    return { app, window };
}

/** Pick files with Add Files, as one upload: its card, which stays its own as others come. */
async function pick(desktop, window, ...files) {
    desktop.secrets.addFiles(files);
    const before = await uploadCards(window).count();
    await window.locator('#file-input').setInputFiles(files.map((file) => desktop.addFile(file)));
    await expect(uploadCards(window)).toHaveCount(before + 1);
    // Several files' card has their first name on its meta line.
    return uploadCards(window).filter({ hasText: files[0].name });
}

/** Choose a card's Upload Mode from its menu. */
async function choose(card, name) {
    await modeButton(card).click();
    await card.getByRole('menuitemradio', { name }).click();
    await expect(modeButton(card)).toHaveAccessibleName(`Upload Mode: ${name}`);
}

/** The menu's choices: each one's name, its line, and whether it can be chosen. */
async function choices(window, card) {
    await modeButton(card).click();
    const items = await card.getByRole('menuitemradio').evaluateAll((all) => all.map((item) => [item.querySelector('.kit-menu-name').textContent, item.querySelector('.kit-menu-help').textContent, item.getAttribute('aria-disabled') !== 'true']));
    await window.keyboard.press('Escape');
    return items;
}

/** The code and link a card shows, noted as secrets. */
async function shared(desktop, card) {
    await expect(codeBox(card)).toHaveValue(CODE, { timeout: 15_000 });
    const [code, link] = [await codeBox(card).inputValue(), await linkBox(card).inputValue()];
    desktop.secrets.addCode(code);
    desktop.secrets.addLink(link);
    return { code, link };
}

/** Start a card as a direct send, and return what it gives out. */
async function sendDirect(desktop, card) {
    if ((await modeButton(card).getAttribute('title')) !== 'Upload Mode: Direct Transfer') await choose(card, 'Direct Transfer');
    await cardButton(card, 'Start Transfer').click();
    return shared(desktop, card);
}

/** Try a code that's wrong only in its password, so it reaches the send and spends its code. */
async function tryWrongCode(desktop, server, page, code) {
    const wrong = `${code.slice(0, -1)}${(Number(code.at(-1)) + randomInt(1, 10)) % 10}`;
    desktop.secrets.addCode(wrong);
    await openReceivePage(page, `${server.baseUrl}/p2p#${wrong}`);
    await expect(page.locator('#title')).toHaveText('Transfer Failed', { timeout: 30_000 });
}

/** Answer /api/info at the second address as a server without direct transfers does. */
const withoutDirect = (app, url) => app.app.context().route(`${url}/api/info`, async (route) => {
    const response = await route.fetch();
    const info = await response.json();
    info.capabilities.p2p = { enabled: false };
    await route.fulfill({ response, json: info });
});

/** The app with two servers: the default, which takes both, and one at the LAN address without direct transfers. */
async function launchedWithTwo(desktop, lanUrl) {
    const { app, window } = await launched(desktop);
    await withoutDirect(app, lanUrl);
    await desktop.setUp(window, { url: lanUrl });
    const { servers } = await window.evaluate(() => window.kitAPI.getSettings());
    const idOf = (url) => servers.find((server) => server.url === url).id;
    return { app, window, both: idOf(desktop.serverUrl), hostedOnly: idOf(lanUrl) };
}

test("Upload Mode is chosen on a card, says why one can't be, and is turned back on a server without direct transfers", async ({ desktop, server, lanUrl }) => {
    const { window, both, hostedOnly } = await launchedWithTwo(desktop, lanUrl);
    const card = await pick(desktop, window, madeUpFile('Chosen é.bin', 20_000, 300));
    await expect(modeButton(card)).toHaveAccessibleName('Upload Mode: Standard');
    expect(await choices(window, card)).toEqual([['Standard', 'Upload to the server, then share a link.', true], ['Direct Transfer', 'Send straight to the other device.', true]]);
    await expect(cardButton(card, 'Upload')).toBeEnabled();

    await choose(card, 'Direct Transfer');
    await expect(cardButton(card, 'Start Transfer')).toBeEnabled();
    await expect(cardButton(card, 'Upload')).toHaveCount(0);
    await expect(status(card)).toHaveText('Ready');
    await expect(settingsLine(card), 'chosen, not switched').toBeHidden();
    expect((await transfersIn(window))[0].mode).toBe('direct');

    // To the server without them: standard again, saying why, and the menu says so too.
    await toOf(card).selectOption(hostedOnly);
    await expect(modeButton(card)).toHaveAccessibleName('Upload Mode: Standard');
    await expect(note(card)).toHaveText(NO_DIRECT);
    await expect(settingsLine(card), 'still said of a plain-HTTP server').toHaveText('End-to-End Encrypted · Plain HTTP');
    expect(await choices(window, card)).toEqual([['Standard', 'Upload to the server, then share a link.', true], ['Direct Transfer', 'Not Supported', false]]);
    await modeButton(card).click();
    // Playwright waits for one that can be: a person's press lands on it all the same.
    await card.getByRole('menuitemradio', { name: 'Direct Transfer' }).click({ force: true });
    await window.keyboard.press('Escape');
    expect((await transfersIn(window))[0].mode, 'pressed, and not chosen').toBe('standard');

    // Back where both are taken: it stays as it is, with nothing to say.
    await toOf(card).selectOption(both);
    await expect(settingsLine(card)).toBeHidden();
    await expect(note(card)).toHaveCount(0);
    await expect(modeButton(card)).toHaveAccessibleName('Upload Mode: Standard');
    expect([rendezvous(server), uploadsStarted(server).length], 'nothing sent').toEqual([0, 0]);
});

test('Advanced Options shows only what fits the mode, and Bulk Edit sets it for several', async ({ desktop, lanUrl }) => {
    const { window, both, hostedOnly } = await launchedWithTwo(desktop, lanUrl);
    const one = await pick(desktop, window, madeUpFile('One é.bin', 20_000, 301));
    const two = await pick(desktop, window, madeUpFile('Two é.bin', 20_000, 302));
    const dialog = advancedOptions(window);
    const lifetime = dialog.getByLabel('File lifetime');
    const fallback = dialog.getByRole('switch', { name: 'Allow Fallback' });
    const files = dialog.getByRole('list', { name: 'Files' });
    const close = async (button) => {
        await dialog.getByRole('button', { name: button, exact: true }).click();
        await expect(dialog).toHaveCount(0);
    };

    await one.getByRole('button', { name: 'Advanced Options' }).click();
    await expect(lifetime).toBeVisible();
    await expect(fallback).toBeVisible();
    await expect(dialog.getByLabel('Upload Mode'), "one card's is on the card").toHaveCount(0);
    await close('Cancel');
    await choose(one, 'Direct Transfer');
    await one.getByRole('button', { name: 'Advanced Options' }).click();
    await expect(files).toBeVisible();
    for (const hosted of [lifetime, dialog.getByLabel('Max downloads'), fallback]) await expect(hosted).toHaveCount(0);
    await close('Cancel');

    /** Open Bulk Edit for both, by selecting them. */
    const bulk = async () => {
        await window.keyboard.press('Escape');
        await one.locator('.kit-card-meta').click();
        await two.locator('.kit-card-meta').click({ modifiers: ['Control'] });
        await window.locator('#upload-bulk').getByRole('button', { name: 'Bulk Edit', exact: true }).click();
        await expect(dialog).toBeVisible();
    };
    const mode = dialog.getByLabel('Upload Mode');
    const modes = async () => (await transfersIn(window)).map((card) => card.mode);
    const optionsOf = async () => (await transfersIn(window)).map(({ options }) => options);
    // The second's own, unlike the first's.
    await window.evaluate((id) => window.electronAPI.setTransferOptions(id, { maxDownloads: 4 }), (await transfersIn(window))[1].id);
    const before = await optionsOf();
    expect(before.map(({ maxDownloads }) => maxDownloads)).toEqual([1, 4]);
    await bulk();
    await expect(mode, 'as theirs differ').toHaveValue('');
    await expect(mode.locator('option:checked')).toHaveText('(Mixed)');
    await expect(lifetime).toBeHidden();
    await close('Apply');
    expect(await modes(), 'left as it is, each keeps its own').toEqual(['direct', 'standard']);
    expect(await optionsOf(), 'and its options').toEqual(before);

    await bulk();
    await mode.selectOption('standard');
    await expect(dialog.getByText('Upload to the server, then share a link.')).toBeVisible();
    await lifetime.fill('3');
    await mode.selectOption('direct');
    await expect(lifetime).toBeHidden();
    await expect(fallback).toBeHidden();
    await close('Apply');
    await expect.poll(modes).toEqual(['direct', 'direct']);

    await bulk();
    await expect(mode).toHaveValue('direct');
    await mode.selectOption('standard');
    await lifetime.fill('3');
    await close('Apply');
    await expect.poll(modes).toEqual(['standard', 'standard']);
    expect((await transfersIn(window)).map(({ options }) => options.lifetime.value)).toEqual([3, 3]);

    // One on the server without direct transfers: neither can be made direct together.
    await toOf(two).selectOption(hostedOnly);
    await expect.poll(async () => (await transfersIn(window))[1].server.id).toBe(hostedOnly);
    await bulk();
    await expect(mode.locator('option[value="direct"]')).toHaveText('Direct Transfer (Not Supported)');
    await expect(mode.locator('option[value="direct"]')).toBeDisabled();
    await close('Cancel');
    expect((await transfersIn(window))[0].server.id).toBe(both);
});

test("a start that can't go always says why: uploads turned off since, and a server that can't be reached", async ({ desktop, server }) => {
    const { app, window } = await launched(desktop);
    const toast = window.locator('#toast-host .toast-note');
    const card = await pick(desktop, window, madeUpFile('Turned off é.bin', 20_000, 317));
    let answer = async (route) => {
        const response = await route.fetch();
        const info = await response.json();
        info.capabilities.upload.enabled = false;
        await route.fulfill({ response, json: info });
    };
    await app.app.context().route(`${desktop.serverUrl}/api/info`, (route) => answer(route));
    await cardButton(card, 'Upload').click();
    await expect(toast).toContainText('File uploads are disabled on this server.');
    await expect(cardButton(card, 'Start Transfer'), 'direct now, and not started').toBeVisible();
    await toast.getByRole('button', { name: /Dismiss|Close/ }).click();
    await expect(toast).toHaveCount(0);

    // Not reached: its menus leave both open, on the card and in Bulk Edit.
    answer = (route) => route.abort();
    await cardButton(card, 'Start Transfer').click();
    await expect(toast).toContainText("Couldn't connect to the server.");
    await expect(status(card)).not.toHaveText('Starting…');
    expect((await choices(window, card)).map(([, , open]) => open)).toEqual([true, true]);
    const other = await pick(desktop, window, madeUpFile('Not reached é.bin', 20_000, 318));
    await choose(other, 'Direct Transfer');
    await window.locator('#upload-bulk').getByRole('checkbox', { name: 'Select all' }).check();
    await window.locator('#upload-bulk').getByRole('button', { name: 'Bulk Edit', exact: true }).click();
    await advancedOptions(window).getByLabel('Upload Mode').selectOption('standard');
    await advancedOptions(window).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect.poll(async () => (await transfersIn(window)).map(({ mode }) => mode)).toEqual(['standard', 'standard']);
    // One of each, for one reason: it's said once.
    await choose(card, 'Direct Transfer');
    // Those shown so far go by themselves.
    await expect(toast).toHaveCount(0, { timeout: 20_000 });
    await window.locator('#action-bar').getByRole('button', { name: /^Upload/ }).click();
    await expect(toast).toHaveText(/Upload failed: Couldn't connect to the server\./);
    await window.waitForTimeout(500);
    await expect(toast).toHaveCount(1);
    expect([rendezvous(server), uploadsStarted(server).length], 'nothing sent').toEqual([0, 0]);
});

test.describe('on a server with uploads off', () => {
    test.use({ serverEnv: { ENABLE_UPLOAD: 'false' } });

    test('an upload starts on Direct Transfer, the only one it can take, and goes', async ({ desktop }) => {
        const { window } = await launched(desktop);
        const card = await pick(desktop, window, madeUpFile('Only direct é.bin', 20_000, 303));
        await expect(modeButton(card)).toHaveAccessibleName('Upload Mode: Direct Transfer');
        expect(await choices(window, card)).toEqual([['Standard', 'Not Supported', false], ['Direct Transfer', 'Send straight to the other device.', true]]);
        await expect(settingsLine(card), 'nothing was switched').toBeHidden();
        await sendDirect(desktop, card);
        await expect(status(card)).toHaveText('Waiting for the recipient…');
    });
});

test.describe('over the upload limit', () => {
    test.use({ serverEnv: { UPLOAD_MAX_FILE_SIZE_MB: '1' } });

    test('a card switches to direct and says so, and nothing is sent before Start Transfer; not with Allow Fallback on, nor without direct transfers', async ({ desktop, server, lanUrl }) => {
        const { window, both, hostedOnly } = await launchedWithTwo(desktop, lanUrl);
        const card = await pick(desktop, window, madeUpFile('Fits é.bin', MiB, 304));
        await expect(modeButton(card)).toHaveAccessibleName('Upload Mode: Standard');
        const over = await pick(desktop, window, madeUpFile('Over é.bin', MiB + 1, 305));
        await expect(modeButton(over)).toHaveAccessibleName('Upload Mode: Direct Transfer');
        await expect(settingsLine(over)).toHaveText(OVER_LIMIT);
        await expect(status(over)).toHaveText('Ready');
        await expect(modeButton(card), 'the one that fits').toHaveAccessibleName('Upload Mode: Standard');

        // Where there are none, it stays standard, and its server's limit is what it says.
        await toOf(over).selectOption(hostedOnly);
        await expect(modeButton(over)).toHaveAccessibleName('Upload Mode: Standard');
        await expect.poll(async () => (await transfersIn(window))[1].switched).toBe('no-direct');
        expect([rendezvous(server), uploadsStarted(server).length], 'nothing sent').toEqual([0, 0]);

        // Back, over the limit again; then with Allow Fallback on for new uploads there.
        await toOf(over).selectOption(both);
        await expect(settingsLine(over)).toHaveText(OVER_LIMIT);
        await choose(over, 'Standard');
        await expect(settingsLine(over), 'put back by hand').toBeHidden();
        await expect(note(over)).toHaveText('Over the upload limit.');
        // Direct by hand, one press on Standard is enough too.
        await choose(over, 'Direct Transfer');
        await expect(note(over)).toHaveCount(0);
        await choose(over, 'Standard');
        await expect(note(over)).toHaveText('Over the upload limit.');
        expect((await transfersIn(window))[1]).toMatchObject({ mode: 'standard', switched: null });
        await choose(card, 'Direct Transfer');
        await choose(card, 'Standard');
        await expect(note(card), 'one that fits').toHaveCount(0);
        await over.getByRole('button', { name: 'Advanced Options' }).click();
        await expect(advancedOptions(window).getByRole('switch', { name: 'Allow Fallback' })).toBeVisible();
        // Made direct while that's open, as a check can: Apply leaves its mode as it is.
        await window.evaluate(async (id) => { await window.electronAPI.setTransferOptions(id, { mode: 'direct' }); }, (await transfersIn(window))[1].id);
        await advancedOptions(window).getByRole('spinbutton').first().fill('2');
        await advancedOptions(window).getByRole('button', { name: 'Apply', exact: true }).click();
        await expect(advancedOptions(window)).toHaveCount(0);
        await expect.poll(async () => JSON.stringify((await transfersIn(window))[1].options)).toMatch(/:2\b/);
        expect((await transfersIn(window))[1].mode).toBe('direct');

        await openServers(window);
        const row = serverRow(window, desktop.serverUrl);
        const allow = row.getByRole('switch', { name: 'Allow Fallback' });
        if (!await allow.isVisible()) await row.locator('.kit-settings-card-toggle').click();
        await allow.check();
        await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
        const falls = await pick(desktop, window, madeUpFile('Falls back é.bin', MiB + 1, 306));
        await expect(modeButton(falls)).toHaveAccessibleName('Upload Mode: Standard');
        expect((await transfersIn(window))[2]).toMatchObject({ mode: 'standard', switched: null, options: { allowFallback: true } });

        // Applied with nothing touched, or with only another option set, the one that can fall back isn't turned direct:
        // only its Allow Fallback keeps it standard, as nobody has put it back by hand.
        await choose(over, 'Standard');
        await window.keyboard.press('Escape');
        await over.locator('.kit-card-meta').click();
        await falls.locator('.kit-card-meta').click({ modifiers: ['Control'] });
        for (const lifetime of [null, '3']) {
            await window.locator('#upload-bulk').getByRole('button', { name: 'Bulk Edit', exact: true }).click();
            await expect(advancedOptions(window).getByLabel('Allow Fallback')).toHaveJSProperty('indeterminate', true);
            if (lifetime) await advancedOptions(window).getByLabel('File lifetime').fill(lifetime);
            await advancedOptions(window).getByRole('button', { name: 'Apply', exact: true }).click();
            await expect(advancedOptions(window)).toHaveCount(0);
            if (lifetime) await expect.poll(async () => (await transfersIn(window)).slice(1).map(({ options }) => options.lifetime.value)).toEqual([3, 3]);
            expect((await transfersIn(window)).slice(1).map(({ mode, switched, options }) => [mode, switched, options.allowFallback])).toEqual([['standard', null, false], ['standard', null, true]]);
        }
        await window.keyboard.press('Escape');
        await choose(over, 'Direct Transfer');

        // Standard picked in Bulk Edit is for every one, those that had it too, and changes nothing else of theirs.
        await window.keyboard.press('Escape');
        await over.locator('.kit-card-meta').click();
        await falls.locator('.kit-card-meta').click({ modifiers: ['Control'] });
        await window.locator('#upload-bulk').getByRole('button', { name: 'Bulk Edit', exact: true }).click();
        const mode = advancedOptions(window).getByLabel('Upload Mode');
        await expect(mode.locator('option:checked')).toHaveText('(Mixed)');
        await mode.selectOption('standard');
        await advancedOptions(window).getByRole('button', { name: 'Apply', exact: true }).click();
        await expect(advancedOptions(window)).toHaveCount(0);
        await expect.poll(async () => (await transfersIn(window))[1].mode).toBe('standard');
        for (const one of [over, falls]) {
            await expect(modeButton(one)).toHaveAccessibleName('Upload Mode: Standard');
            await expect(note(one)).toHaveText('Over the upload limit.');
        }
        expect((await transfersIn(window)).slice(1).map(({ options }) => options.allowFallback)).toEqual([false, true]);

        expect([rendezvous(server), uploadsStarted(server).length], 'nothing sent').toEqual([0, 0]);
        await window.keyboard.press('Escape');
        await sendDirect(desktop, over);
        await expect(settingsLine(over)).toBeHidden();
        expect([rendezvous(server), uploadsStarted(server).length]).toEqual([1, 0]);
    });
});

test('the code and link are shown and copied, and the link as a QR code; a wrong code brings a new one, and both go once someone is let in, byte for byte', async ({ desktop, server, page, otherContext }) => {
    const { app, window } = await launched(desktop);
    const file = madeUpFile('By its code é.bin', 3_000_000, 307);
    const card = await pick(desktop, window, file);
    const { code, link } = await sendDirect(desktop, card);
    await expect(status(card)).toHaveText('Waiting for the recipient…');
    await expect(note(card)).toHaveCount(0);
    await expect(card.locator('.kit-card-actions button')).toHaveText(['Cancel']);

    const copied = () => app.eventsOf('clipboard').map(({ text }) => text);
    await card.getByRole('button', { name: 'Copy Code' }).click();
    await expect.poll(copied).toEqual([code]);
    await card.getByRole('button', { name: 'Copy Link' }).click();
    await expect.poll(copied).toEqual([code, link]);
    await card.getByRole('button', { name: 'Show QR Code' }).click();
    const popup = window.getByRole('dialog', { name: 'Share via QR Code' });
    await expect(popup).toBeVisible();
    await window.keyboard.press('Escape');
    await expect(popup).toHaveCount(0);

    const guesser = await otherContext.newPage();
    const WRONG = "Someone entered the wrong code. Here's a new one.";
    await card.getByRole('button', { name: 'Copy Code' }).focus();
    await tryWrongCode(desktop, server, guesser, code);
    await expect(codeBox(card)).not.toHaveValue(code, { timeout: 15_000 });
    const second = await shared(desktop, card);
    await expect(note(card)).toHaveText(WRONG);
    await expect(window.locator('body > .share-said'), 'read out').toHaveText(WRONG);
    await expect(card, 'the focus stays with the card, not its new code').toBeFocused();
    expect(second.link, 'its link is the same').toBe(link);

    // Left open, as it is while the other device scans it.
    await card.getByRole('button', { name: 'Show QR Code' }).click();
    await expect(popup).toBeVisible();
    await tryWrongCode(desktop, server, guesser, second.code);
    await expect(codeBox(card)).not.toHaveValue(second.code, { timeout: 15_000 });
    const next = await shared(desktop, card);
    await expect(popup.locator('.share-said'), 'read out over the page').toHaveText(WRONG);
    await expect(popup).toBeVisible();
    await typeTheCode(page, server.baseUrl, next.code);
    await expect(page.locator('#download-button')).toBeVisible({ timeout: 30_000 });
    await expect(status(card)).toHaveText('Waiting for them to accept…');
    for (const gone of [popup, codeBox(card), linkBox(card), note(card)]) await expect(gone).toHaveCount(0);
    await expect(card, 'its button for the popup has gone').toBeFocused();
    await expect(window.locator('.share-said')).toHaveText('');
    const kept = await window.evaluate(() => JSON.stringify([...document.querySelectorAll('input')].map(({ value }) => value)) + document.documentElement.outerHTML);
    for (const secret of [next.code, link]) expect(kept.includes(secret), 'still in the page').toBe(false);

    const got = await download(page, page.locator('#download-button'));
    expect(summary(got.bytes)).toEqual(summary(file.buffer));
    await expect(status(card)).toHaveText(/^(Delivered to the recipient's browser|The recipient has the files)\.$/);
    await expect(card.locator('.kit-card-actions button')).toHaveCount(0);
});

test.describe('with one code for each address', () => {
    test.use({ serverEnv: { P2P_MAX_CODES_PER_IP: '1' } });

    test('no code free says so after 2 seconds, with the link to share, until one comes', async ({ desktop }) => {
        const { window } = await launched(desktop);
        const first = await pick(desktop, window, madeUpFile('Has the code é.bin', 20_000, 308));
        await sendDirect(desktop, first);
        const second = await pick(desktop, window, madeUpFile('Has none é.bin', 20_000, 309));
        await choose(second, 'Direct Transfer');
        await cardButton(second, 'Start Transfer').click();
        await expect(linkBox(second)).toBeVisible();
        const from = Date.now();
        desktop.secrets.addLink(await linkBox(second).inputValue());
        await expect(note(second), 'at once').toHaveCount(0);
        await expect(note(second)).toHaveText(NO_CODE);
        expect(Date.now() - from, 'how long it took to say so').toBeGreaterThan(1_500);
        await expect(codeBox(second)).toHaveCount(0);

        // The first ends, and core asks again within 15 s.
        await cardButton(first, 'Cancel').click();
        await expect(status(first)).toHaveText('Transfer cancelled.');
        await expect(codeBox(second)).toHaveValue(CODE, { timeout: 20_000 });
        desktop.secrets.addCode(await codeBox(second).inputValue());
        await expect(note(second)).toHaveCount(0);
    });
});

test.describe('with codes off', () => {
    test.use({ serverEnv: { P2P_MAX_CODES_PER_IP: '0' } });

    test('only the link shows, with nothing said of codes', async ({ desktop }) => {
        const { window } = await launched(desktop);
        const card = await pick(desktop, window, madeUpFile('No codes é.bin', 20_000, 310));
        await choose(card, 'Direct Transfer');
        await cardButton(card, 'Start Transfer').click();
        await expect(linkBox(card)).toBeVisible();
        desktop.secrets.addLink(await linkBox(card).inputValue());
        await window.waitForTimeout(3_000);
        await expect(status(card)).toHaveText('Waiting for the recipient…');
        await expect(codeBox(card)).toHaveCount(0);
        await expect(note(card)).toHaveCount(0);
    });
});

test('a send says each of its steps, is paused by either side, and once declined is tried again with a new code and link', async ({ desktop, server, page, otherContext }) => {
    test.setTimeout(120_000);
    await slowWrites(otherContext, 300);
    const { window } = await launched(desktop);
    const card = await pick(desktop, window, madeUpFile('Part one é.bin', 32 * MiB, 311), madeUpFile('Part two é.bin', 1000, 312));
    const before = await sendDirect(desktop, card);
    await openDirectLink(page, before.link);
    await page.locator('#decline-button').click({ timeout: 30_000 });
    await expect(status(card)).toHaveText('The recipient declined the transfer.');
    await expect(linkBox(card)).toHaveCount(0);

    await cardButton(card, 'Retry').click();
    await expect(modeButton(card)).toHaveAccessibleName('Upload Mode: Direct Transfer');
    await cardButton(card, 'Start Transfer').click();
    const after = await shared(desktop, card);
    expect([after.code === before.code, after.link === before.link], 'the same code, the same link').toEqual([false, false]);

    const receiver = await otherContext.newPage();
    await openDirectLink(receiver, after.link);
    await receiver.locator('#download-button').click({ timeout: 30_000 });
    await expect(status(card)).toHaveText(/^Sending · \d+% Complete · File 1 of 2$/);
    await expect(card.getByRole('progressbar')).toBeVisible();

    await cardButton(card, 'Pause').click();
    await expect(status(card)).toHaveText(/^You paused the transfer\./);
    await expect(card.locator('.kit-card-actions button')).toHaveText(['Resume', 'Cancel']);
    await receiver.locator('#pause-button').click();
    await expect(status(card)).toHaveText(/^Paused by both of you\./);
    await cardButton(card, 'Resume').click();
    await expect(status(card), 'the other side still holds it').toHaveText(/^The recipient paused the transfer\./);
    await expect(card.locator('.kit-card-actions button')).toHaveText(['Pause', 'Cancel']);
    await receiver.locator('#resume-button').click();
    await expect(status(card)).toHaveText(/^Sending · /);

    await cardButton(card, 'Cancel').click();
    await expect(status(card)).toHaveText('Transfer cancelled.');
    await expect(cardButton(card, 'Retry')).toBeVisible();
    await expect.poll(() => server.rendezvousHeld()).toMatchObject({ sockets: 0, rooms: 0 });
});

test('Upload All starts every card in its own mode', async ({ desktop, server }) => {
    const { window } = await launched(desktop);
    const direct = await pick(desktop, window, madeUpFile('Goes direct é.bin', 20_000, 313));
    const hosted = await pick(desktop, window, madeUpFile('Goes up é.bin', 20_000, 314));
    await choose(direct, 'Direct Transfer');
    await runAll(window).click();
    await shared(desktop, direct);
    await expect(status(hosted)).toHaveText('Uploaded · End-to-End Encrypted', { timeout: 30_000 });
    desktop.secrets.addLink(await linkBox(hosted).inputValue());
    await expect(status(direct)).toHaveText('Waiting for the recipient…');
    expect([rendezvous(server), uploadsStarted(server).length]).toEqual([1, 1]);
});

test.describe('on a server with accounts', () => {
    test.use({ serverEnv: { ...ACCOUNTS_ON, SERVER_NAME: 'share Space' } });

    test('a direct send asks for a sign-in as an upload does, uses one it has, and the page that receives it is never asked', async ({ desktop, server, secrets, page }) => {
        const { number } = await newAccount(server, secrets, { name: 'Will' });
        const { window, box } = await launchWith(desktop);
        await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
        const card = await pick(desktop, window, madeUpFile('Asks é.bin', 20_000, 315));
        await choose(card, 'Direct Transfer');
        await cardButton(card, 'Start Transfer').click();
        const dialog = signInDialog(window);
        await expect(dialog).toContainText(`Sign in to ${new URL(desktop.serverUrl).host} to start your upload.`);
        await expect(status(card)).toHaveText('Waiting for Sign-In…');
        await expect(card.locator('.kit-card-actions button')).toHaveText(['Cancel']);
        // Turned down with the window out of focus: the notification leaves out the server the card names.
        const app = desktop.runs.at(-1);
        await focus(app, false);
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(status(card)).toHaveText(`${new URL(desktop.serverUrl).host} needs a sign-in.`);
        await expect.poll(() => notifications(app)).toEqual([{ title: 'Transfer Failed', body: "You weren't signed in." }]);
        await focus(app, true);

        await cardButton(card, 'Retry').click();
        await cardButton(card, 'Start Transfer').click();
        await expect(await enter(window, number)).toBeHidden();
        const { link } = await shared(desktop, card);
        await openDirectLink(page, link);
        await expect(page.locator('#download-button'), 'no sign-in to receive').toBeVisible({ timeout: 30_000 });
        await cardButton(card, 'Cancel').click();

        // Signed in already: it isn't asked.
        await openServers(window);
        await expect(box).toContainText('Signed in as Will.');
        await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
        const next = await pick(desktop, window, madeUpFile('Not asked é.bin', 20_000, 316));
        await sendDirect(desktop, next);
        await expect(dialog).toBeHidden();
    });
});
