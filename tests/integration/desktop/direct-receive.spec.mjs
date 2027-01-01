// Receiving straight from another device on Download, as a person does, from a
// page of the web UI that sends.
// - A code goes into eight boxes, the web pages' own: typed, pasted in any form,
//   corrected, and its eighth character connects. One that's wrong makes no
//   card, says why, and is kept, selected. Only the server chosen is asked.
// - A link makes a card that waits for Connect, with nothing asked of its
//   server until then, which needn't be saved. The page never has it again.
// - The files offered are listed before any is saved. Download saves them all,
//   byte for byte, in a folder or as one ZIP, under names made safe; Decline
//   tells the sender; and an offer left ten minutes ends.
// - Each step says what it is, either side can pause, and one cancelled leaves
//   nothing on disk.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { filenames } from '../../../client/src/dropgate-core.js';
import { startServer } from '../../../server/test/helpers/harness.mjs';
import { STAND_IN, STAND_IN_ADDRESS, addLink, addServer, cardButton, downloadCard, downloadCards, downloadStatus, expect, pickFolder, test, transfersIn } from '../helpers/desktop.mjs';
import { madeUpFile, readZip, sparseFile, summary } from '../helpers/files.mjs';
import { nextCode, pasteInto, sendDirectFromHomePage } from '../helpers/webui.mjs';

test.use({ localStun: true, serverHeld: true, serverEnv: { RATE_LIMIT_MAX_REQUESTS: '0' } });

const MISMATCH = "That code didn't match. Ask the sender for the new one.";
const HINT = 'Four letters, then four digits. You may also paste a code or a link.';

const boxes = (window) => window.getByRole('textbox', { name: 'Sharing code' });
/** What the boxes show, with a dot for an empty one. */
const shownIn = (window) => window.locator('#code-entry .code-cell').evaluateAll((cells) => cells.map(({ textContent }) => textContent || '.').join(''));
const line = (window) => window.locator('#code-status .code-status-text');
const cancelCode = (window) => window.locator('#code-entry').getByRole('button', { name: 'Cancel', exact: true });
const serverOf = (window) => window.locator('#code-entry').getByRole('combobox', { name: 'Server' });
const offered = (card) => card.locator('.offer-files > li');
const buttons = (card) => card.locator('.kit-card-actions button');
const saveTo = (card) => card.getByRole('combobox', { name: 'Save to' });
const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
/** The connections to the rendezvous a server has had: connecting by a code or a link opens one. */
const rendezvous = (server) => server.requests().filter(({ url }) => new URL(url, 'http://server').pathname === '/api/v4/rendezvous').length;
/** A code that reaches the send, and is wrong only in its password. */
const wrongly = (code) => `${code.slice(0, -1)}${(Number(code.at(-1)) + randomInt(1, 10)) % 10}`;

/** The app with the test's server saved, on Download. */
async function launched(desktop) {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
    return { app, window };
}

/** Add a direct link, connect, and wait for the files offered. */
async function connected(window, link) {
    await addLink(window, link);
    const card = downloadCard(window);
    await cardButton(card, 'Connect').click();
    await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
    return card;
}

test("the code boxes take typing, corrections and pasting as the web pages' do, and a link pasted into either box goes where it belongs", async ({ desktop, server }) => {
    const { window } = await launched(desktop);
    const input = boxes(window);
    const keys = (...pressed) => pressed.reduce((before, key) => before.then(() => window.keyboard.press(key)), Promise.resolve());
    await expect(window.locator('#code-hint')).toHaveText(HINT);
    await expect(window.locator('#download-empty')).toHaveText('Enter a code or paste a link above.');
    await expect(serverOf(window), 'with one server there is nothing to choose').toBeHidden();

    await input.click();
    await window.keyboard.type('ab1ic-d9x8');
    expect(await shownIn(window), 'letters first, never I or O, then digits').toBe('ABCD98..');
    await keys('Backspace', 'ArrowLeft', 'ArrowLeft', 'Backspace');
    expect(await shownIn(window), 'taken out from the middle').toBe('ABD9....');
    await window.keyboard.type('k');
    expect(await shownIn(window), 'and put in there').toBe('ABKD9...');
    await keys('Home', 'Delete', 'End');
    expect(await shownIn(window)).toBe('BKD9....');
    await keys('Control+a', 'Backspace');
    await pasteInto(input, 'not a code');
    await expect(line(window)).toHaveText("That isn't a code or a Dropgate link.");
    await pasteInto(input, 'wxyz');
    expect(await shownIn(window), 'a piece of one').toBe('WXYZ....');
    await expect(line(window)).toHaveText('');
    expect(rendezvous(server), 'nothing goes before the eighth').toBe(0);

    // A link into the boxes: added as if pasted into its own box.
    const link = `${server.baseUrl}/p2p#${'s'.repeat(43)}`;
    desktop.secrets.addLink(link);
    await pasteInto(input, link);
    await expect(downloadStatus(window)).toHaveText('Ready to Connect');
    await expect(window.locator('#link-input')).toHaveValue('');
    expect(rendezvous(server)).toBe(0);

    // A code into the link box, pasted or typed: to the boxes, which connect.
    const asked = () => rendezvous(server);
    for (const [typed, put] of [['QQQQ-1111', (code) => pasteInto(window.locator('#link-input'), code)], ['qqqq2222', (code) => addLink(window, code)]]) {
        const before = asked();
        await put(typed);
        await expect.poll(asked, { message: `connections once ${typed} is in` }).toBeGreaterThan(before);
        await expect(window.locator('#code-status'), 'nobody has that code').toHaveClass(/is-error/, { timeout: 30_000 });
        expect(await shownIn(window)).toBe(typed.replace('-', '').toUpperCase());
        await expect(window.locator('#link-input')).toHaveValue('');
    }
    await expect(downloadCards(window), 'no card for a code that fails').toHaveCount(1);
});

test('a code typed end to end brings the files, byte for byte; a wrong one makes no card, says why, and stays, selected', async ({ desktop, page, server }) => {
    const { window } = await launched(desktop);
    const file = madeUpFile('By code é.bin', 3_000_000, 400);
    const { code } = await sendDirectFromHomePage(page, [file]);
    const wrong = wrongly(code);
    desktop.secrets.addCode(wrong);

    await boxes(window).click();
    await boxes(window).pressSequentially(wrong.toLowerCase());
    await expect(line(window)).toHaveText(MISMATCH, { timeout: 30_000 });
    await expect(window.locator('#code-status')).toHaveClass(/is-error/);
    await expect(boxes(window)).toHaveAttribute('aria-invalid', 'true');
    await expect(downloadCards(window)).toHaveCount(0);
    await expect(window.locator('#code-entry .code-cell.is-selected')).toHaveCount(8);
    await expect(cancelCode(window)).toBeHidden();

    // The new one typed over it.
    const next = await nextCode(page, code);
    await window.keyboard.type(next);
    const card = downloadCard(window);
    await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
    expect(await shownIn(window), 'the page keeps no code that worked').toBe('........');
    await expect(boxes(window)).toHaveValue('');
    await expect(card, 'Tab goes on to its Download').toBeFocused();
    await expect(card.locator('.kit-card-name')).toHaveText(file.name);
    await expect(buttons(card)).toHaveText(['Download', 'Decline']);
    expect(listing(desktop.downloads), 'nothing is saved yet').toEqual([]);

    await cardButton(card, 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 30_000 });
    await expect(buttons(card)).toHaveText(['Show in Folder']);
    expect(summary(fs.readFileSync(path.join(desktop.downloads, file.name)))).toEqual(summary(file.buffer));
    await expect.poll(() => server.rendezvousHeld()).toMatchObject({ sockets: 0, rooms: 0 });
});

test('with two servers saved, a code is tried only on the one chosen, which starts as the default', async ({ desktop, server, page }) => {
    const other = await startServer({ requests: true, env: { SERVER_NAME: 'Other Space', RATE_LIMIT_MAX_REQUESTS: '0' } });
    try {
        desktop.alsoAllowed.push(new URL(other.baseUrl).origin);
        const { window } = await launched(desktop);
        await addServer(window, other.baseUrl);
        await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
        await expect(serverOf(window).locator('option:checked')).toHaveText(/\(Default\)$/);
        const { code } = await sendDirectFromHomePage(page, [madeUpFile('One server é.bin', 20_000, 401)]);
        const before = rendezvous(server);

        await serverOf(window).selectOption({ label: 'Other Space' });
        await pasteInto(boxes(window), code);
        await expect(window.locator('#code-status')).toHaveClass(/is-error/, { timeout: 30_000 });
        expect([rendezvous(server) - before, rendezvous(other)], 'connections to the default, and to the one chosen').toEqual([0, 1]);

        // So the code still works, where it's from.
        await serverOf(window).selectOption({ index: 0 });
        await pasteInto(boxes(window), code);
        await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
        expect(rendezvous(other)).toBe(1);
    } finally {
        await other.stop();
    }
});

test('connecting by a code can be cancelled, and with no server saved a code says where to add one', async ({ desktop, page }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
    await pasteInto(boxes(window), 'ABCD-1234');
    await expect(line(window)).toHaveText('Add a server in Settings › Servers to use a code.');

    // The sender's page hears nothing more once it waits, so connecting goes on.
    let deaf = false;
    await page.routeWebSocket(/\/api\/v4\/rendezvous/, (socket) => {
        const up = socket.connectToServer();
        up.onMessage((message) => { if (!deaf) socket.send(message); });
    });
    /** A new code for each try, as one try spends it. */
    const nextCode = async () => {
        deaf = false;
        const { code } = await sendDirectFromHomePage(page, [madeUpFile('Never comes é.bin', 20_000, 402)]);
        deaf = true;
        return code;
    };
    const first = await nextCode();
    await desktop.setUp(window);
    await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
    await pasteInto(boxes(window), first);
    await expect(line(window)).toHaveText('Connecting…');
    await expect(boxes(window)).toHaveAttribute('readonly', '');
    await cancelCode(window).click();
    await expect(line(window)).toHaveText('');
    await expect(cancelCode(window)).toBeHidden();
    await expect(boxes(window)).toBeEditable();
    await expect(boxes(window)).toBeFocused();
    await expect(downloadCards(window)).toHaveCount(0);

    // The focus gone elsewhere meanwhile stays there as the try ends.
    await pasteInto(boxes(window), await nextCode());
    await expect(line(window)).toHaveText('Connecting…');
    await window.locator('#link-input').click();
    await expect(line(window), 'still connecting').toHaveText('Connecting…');
    await window.evaluate(() => window.electronAPI.cancelCode());
    await expect(cancelCode(window)).toBeHidden();
    await expect(window.locator('#link-input')).toBeFocused();

    // Another adapter ends a try too, so it's asked about first.
    await pasteInto(boxes(window), await nextCode());
    await expect(line(window)).toHaveText('Connecting…');
    await window.getByRole('button', { name: 'Settings', exact: true }).click();
    await window.getByRole('tab', { name: 'Network' }).click();
    await window.locator('#network-interface').selectOption({ label: `${STAND_IN} · ${STAND_IN_ADDRESS}` });
    const question = window.getByRole('alertdialog', { name: 'Change the Network Interface?' });
    await expect(question).toContainText('This stops 1 transfer. Direct transfers need a new code or link to start again.');
    await question.getByRole('button', { name: 'Change and Stop' }).click();
    await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
    await expect(line(window)).toHaveText('The network interface changed.');
});

test('just opened, with its default server not answering yet, a link is added and a code connects on another saved server', async ({ desktop, server, page }) => {
    // The default: the test's server through a proxy of the test's own, which can be made to answer nothing.
    let silent = false;
    let asked = 0;
    let givenUp = 0;
    const proxy = http.createServer((request, response) => {
        if (silent) {
            asked++;
            response.on('close', () => { givenUp++; });
            return;
        }
        const on = http.request(`${server.baseUrl}${request.url}`, { method: request.method, headers: request.headers }, (answer) => {
            response.writeHead(answer.statusCode, answer.headers);
            answer.pipe(response);
        });
        on.on('error', () => response.destroy());
        request.pipe(on);
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const slow = `http://127.0.0.1:${proxy.address().port}`;
    try {
        desktop.alsoAllowed.push(slow);
        const first = await desktop.launch();
        const before = await first.window();
        await desktop.setUp(before, { url: slow });
        await addServer(before, desktop.serverUrl);
        await first.quit();

        const { code, link } = await sendDirectFromHomePage(page, [madeUpFile('Early é.bin', 20_000, 425)]);
        silent = true;
        // The window as soon as it's open: window() waits until it has set itself up, which that check holds up.
        const { app: again } = await desktop.launch();
        const isMain = (one) => one.url().endsWith('/index.html');
        await expect.poll(() => again.windows().some(isMain)).toBe(true);
        const window = again.windows().find(isMain);
        await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
        await serverOf(window).selectOption({ index: 1 });
        await addLink(window, link);
        await expect(downloadStatus(window)).toHaveText('Ready to Connect');
        await expect.poll(() => asked).toBe(1);
        expect(givenUp, 'whether the app has given up on the default').toBe(0);

        await pasteInto(boxes(window), code);
        await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
        await expect(downloadCard(window)).toBeFocused();
    } finally {
        proxy.closeAllConnections();
        proxy.close();
    }
});

test('a link waits for Connect with nothing asked of its server, saved or not, and the page never has it again', async ({ desktop, server, page }) => {
    const app = await desktop.launch();
    const window = await app.window();
    const file = madeUpFile('By link é.bin', 50_000, 403);
    const { link } = await sendDirectFromHomePage(page, [file]);
    const before = server.requests().length;
    await addLink(window, link);
    const card = downloadCard(window);
    await expect(downloadStatus(window)).toHaveText('Ready to Connect');
    await expect(card.locator('.kit-card-name')).toHaveText('Direct Transfer');
    await expect(card.locator('.kit-card-meta')).toHaveText(`From ${new URL(link).host}`);
    await expect(buttons(card)).toHaveText(['Connect']);
    await window.waitForTimeout(500);
    // The page that sends may ask for its own; the app has asked nothing.
    expect(server.requests().slice(before).filter(({ url }) => /rendezvous|\/api\/info/.test(url)), 'asked of the server since').toEqual([]);

    const secret = new URL(link).hash.slice(1);
    const holds = async () => [JSON.stringify(await transfersIn(window)), await window.evaluate(() => document.documentElement.outerHTML + [...document.querySelectorAll('input')].map(({ value }) => value).join())].some((text) => text.includes(secret));
    expect(await holds(), 'whether the page, or what main tells it, has the link').toBe(false);

    await cardButton(card, 'Connect').click();
    await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
    expect(await holds()).toBe(false);
    await cardButton(card, 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 30_000 });
    expect(summary(fs.readFileSync(path.join(desktop.downloads, file.name)))).toEqual(summary(file.buffer));
});

test('a link that never got as far as its files can be tried again; one that did, and a code, can not', async ({ desktop, page }) => {
    const { window } = await launched(desktop);
    const { link } = await sendDirectFromHomePage(page, [madeUpFile('Again é.bin', 20_000, 404)]);
    // Stopped before it connects.
    await addLink(window, link);
    const card = downloadCard(window);
    const { id } = (await transfersIn(window)).at(-1);
    await window.evaluate((one) => Promise.all([window.electronAPI.startTransfers([one]), window.electronAPI.cancelTransfer(one)]), id);
    await expect(downloadStatus(window)).toHaveText('Transfer cancelled.');
    await cardButton(card, 'Retry').click();
    await expect(downloadStatus(window)).toHaveText('Ready to Connect');
    await cardButton(card, 'Connect').click();
    await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
    await page.close();
    await expect(downloadStatus(window)).toHaveText(/sender/i, { timeout: 30_000 });
    await expect(buttons(card)).toHaveCount(0);
});

test('files offered are listed before any is saved, and all of them go into one new folder under safe names', async ({ desktop, page }) => {
    const { app, window } = await launched(desktop);
    const names = ['CON.txt', 'photo\u202Egnp.exe', 'Three.bin', 'Four.bin', 'Five.bin', 'Six.bin', 'Seven.bin'];
    const files = names.map((name, i) => madeUpFile(name, 30_000 + i, 410 + i));
    const { link } = await sendDirectFromHomePage(page, files);
    const card = await connected(window, link);
    await expect(card.locator('.kit-card-name')).toHaveText('7 files');
    await expect(offered(card)).toHaveCount(6);
    await expect(card.locator('.offer-file-name'), 'as they are saved, so none reads as what it is not').toHaveText(['_CON.txt', 'photo[U+202E]gnp.exe', 'Three.bin', 'Four.bin', 'Five.bin']);
    await expect(offered(card).last()).toHaveText('and 2 more');
    expect(listing(desktop.downloads), 'nothing is saved yet').toEqual([]);

    // Where it goes can still change, and there's no choosing among its files.
    const chosen = path.join(desktop.root, 'Chosen Folder');
    fs.mkdirSync(chosen);
    await pickFolder(app, chosen);
    await saveTo(card).selectOption({ label: 'Choose Folder…' });
    await expect(saveTo(card).locator('option:checked')).toHaveText('Chosen Folder');
    await card.getByRole('button', { name: 'Advanced Options' }).click();
    const dialog = window.getByRole('dialog', { name: 'Advanced Options' });
    await expect(dialog.getByRole('switch', { name: 'Save as one ZIP' })).not.toBeChecked();
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await cardButton(card, 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Chosen Folder · In Its Own Folder', { timeout: 30_000 });
    await expect(buttons(card)).toHaveText(['Open Folder']);
    await expect(offered(card), 'the list goes with the offer').toHaveCount(0);
    expect(listing(desktop.downloads)).toEqual([]);
    const [folder] = listing(chosen);
    const safe = filenames.sanitize;
    expect(listing(path.join(chosen, folder))).toEqual(names.map(safe).sort());
    for (const { name, buffer } of files) expect(summary(fs.readFileSync(path.join(chosen, folder, safe(name)))), name).toEqual(summary(buffer));
});

test('Save as one ZIP, set before connecting, holds once the files are offered; Decline tells the sender, and saves nothing', async ({ desktop, page, otherContext }) => {
    const { window } = await launched(desktop);
    const files = [madeUpFile('Zipped é.bin', 200_000, 420), madeUpFile('CON.txt', 90, 421)];
    const { link } = await sendDirectFromHomePage(page, files);
    await addLink(window, link);
    const card = downloadCard(window);
    await card.getByRole('button', { name: 'Advanced Options' }).click();
    const dialog = window.getByRole('dialog', { name: 'Advanced Options' });
    await dialog.getByRole('switch', { name: 'Save as one ZIP' }).check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(card.locator('.kit-card-settings')).toHaveText('As One ZIP');
    await cardButton(card, 'Connect').click();
    await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
    await expect(card.locator('.kit-card-settings')).toHaveText('As One ZIP');
    await cardButton(card, 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 30_000 });
    const [zip, ...rest] = listing(desktop.downloads);
    expect([path.extname(zip), rest]).toEqual(['.zip', []]);
    expect(readZip(fs.readFileSync(path.join(desktop.downloads, zip))).map(({ name, bytes }) => ({ name, ...summary(bytes) })))
        .toEqual(files.map(({ name, buffer }) => ({ name: name.replace(/^CON/, '_CON'), ...summary(buffer) })));

    const sender = await otherContext.newPage();
    const { link: second } = await sendDirectFromHomePage(sender, [madeUpFile('Declined é.bin', 20_000, 422)]);
    const turned = await connected(window, second);
    await cardButton(turned, 'Decline').click();
    await expect(downloadStatus(window)).toHaveText('You declined the transfer.');
    await expect(buttons(turned)).toHaveCount(0);
    await expect(sender.locator('#shareTitle')).toHaveText(/declined/i);
    expect(listing(desktop.downloads)).toEqual([zip]);
});

test('an offer left ten minutes ends, and says so', async ({ desktop, page }) => {
    await page.clock.install();
    const { window } = await launched(desktop);
    const { link } = await sendDirectFromHomePage(page, [madeUpFile('Left é.bin', 20_000, 423)]);
    const card = await connected(window, link);
    // The sender's ten minutes: this device's are the same, and core's own tests have both.
    await page.clock.fastForward('10:01');
    await expect(downloadStatus(window)).toHaveText("The offer wasn't accepted within 10 minutes.", { timeout: 30_000 });
    await expect(buttons(card)).toHaveCount(0);
    expect(listing(desktop.downloads)).toEqual([]);
});

test('a receive says each of its steps, is paused by either side, and cancelled leaves nothing on disk', async ({ desktop, page, server }) => {
    test.setTimeout(120_000);
    const big = sparseFile('Big é.bin', 1_500_000_000);
    try {
        const { window } = await launched(desktop);
        const { link } = await sendDirectFromHomePage(page, [big.path, desktop.addFile(madeUpFile('Small é.bin', 1000, 424))]);
        const card = await connected(window, link);
        await cardButton(card, 'Download').click();
        await expect(downloadStatus(window)).toHaveText(/^Receiving · \d+% Complete · File 1 of 2$/);
        await expect(card.getByRole('progressbar')).toBeVisible();
        await expect(saveTo(card)).toBeDisabled();

        await cardButton(card, 'Pause').click();
        await expect(downloadStatus(window)).toHaveText(/^You paused the transfer\./);
        await expect(buttons(card)).toHaveText(['Resume', 'Cancel']);
        await page.locator('#pauseStandardUpload').click();
        await expect(downloadStatus(window)).toHaveText(/^Paused by both of you\./);
        await cardButton(card, 'Resume').click();
        await expect(downloadStatus(window), 'the other side still holds it').toHaveText(/^The sender paused the transfer\./);
        await expect(buttons(card)).toHaveText(['Pause', 'Cancel']);
        await page.locator('#resumeStandardUpload').click();
        await expect(downloadStatus(window)).toHaveText(/^Receiving · /);

        await cardButton(card, 'Cancel').click();
        await expect(downloadStatus(window)).toHaveText('Transfer cancelled.');
        await expect(buttons(card)).toHaveCount(0);
        expect(listing(desktop.downloads), 'the downloads folder').toEqual([]);
        await expect.poll(() => listing(path.join(desktop.profile, 'Partial Downloads')), { message: 'the partial folder' }).toEqual([]);
        await expect.poll(() => server.rendezvousHeld()).toMatchObject({ sockets: 0, rooms: 0 });
    } finally {
        big.remove();
    }
});

test("Download All presses each card's blue button once: Connect on a link, Download on an offer", async ({ desktop, page, otherContext }) => {
    const { window } = await launched(desktop);
    const first = madeUpFile('First é.bin', 30_000, 425);
    const second = madeUpFile('Second é.bin', 30_000, 426);
    await connected(window, (await sendDirectFromHomePage(page, [first])).link);
    const sender = await otherContext.newPage();
    await addLink(window, (await sendDirectFromHomePage(sender, [second])).link);
    const statuses = window.locator('#download-grid .kit-card .kit-card-status');
    await expect(statuses).toHaveText(['The sender is waiting.', 'Ready to Connect']);
    const all = window.locator('#download-action-bar').getByRole('button', { name: 'Download All', exact: true });
    await all.click();
    await expect(statuses, 'connected, and not accepted by the same press').toHaveText(['Saved to Downloads', 'The sender is waiting.'], { timeout: 30_000 });
    expect(listing(desktop.downloads)).toEqual([first.name]);
    await all.click();
    await expect(statuses).toHaveText(['Saved to Downloads', 'Saved to Downloads'], { timeout: 30_000 });
    expect(listing(desktop.downloads)).toEqual([first.name, second.name].sort());
    await expect(all).toBeDisabled();
});
