// Receiving straight from another device on Download, as a person does, from a
// page of the web UI that sends.
// - One box takes a code or a link, and Add, or Enter, sends it. It's in the
//   middle while there are no downloads and a slim row over them after, with
//   the focus kept. A code that's wrong makes no card, says why, and is kept,
//   selected. Only the server chosen is asked.
// - A link connects as it's added, and nothing is asked of its server before.
//   That server needn't be saved. The page never has the link again.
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
const NOT_ONE = "That isn't a code or a Dropgate link.";

const box = (window) => window.getByRole('textbox', { name: 'Code or link' });
const add = (window) => window.locator('#download-entry').getByRole('button', { name: 'Add', exact: true });
const line = (window) => window.locator('#download-entry').getByRole('status');
const cancelCode = (window) => window.locator('#download-entry').getByRole('button', { name: 'Cancel', exact: true });
const serverOf = (window) => window.locator('#download-entry').getByRole('combobox', { name: 'Server' });
/** Paste a code over what's in the box, and add it. */
const addCode = async (window, code) => {
    await pasteInto(box(window), code);
    await add(window).click();
};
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

/** Add a direct link, and wait for the files offered. */
async function connected(window, link) {
    await addLink(window, link);
    const card = downloadCard(window);
    await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
    return card;
}

test('one box takes a code as it is typed or pasted, and a link, and sends nothing before Add', async ({ desktop, server }) => {
    const { window } = await launched(desktop);
    const input = box(window);
    await expect(window.locator('#download-entry')).toContainText('Enter a Code or Paste a Link');
    await expect(window.getByRole('button', { name: 'Add Files' }), "Add Files is Upload's").toBeHidden();
    await expect(add(window)).toBeDisabled();

    // A code: capitals and its dash from its first digit, as until then it may be a link.
    await input.click();
    await window.keyboard.type('kwtp');
    await expect(input).toHaveValue('kwtp');
    await window.keyboard.type('48');
    await expect(input).toHaveValue('KWTP-48');
    await expect(add(window), 'with only the start of a code').toBeDisabled();
    await window.keyboard.press('Enter');
    await expect(line(window)).toHaveText('');
    // Put right in the middle: the caret stays where it was.
    await window.keyboard.press('Home');
    await window.keyboard.press('Delete');
    await expect(input).toHaveValue('WTP-48');
    await window.keyboard.type('b');
    await expect(input).toHaveValue('BWTP-48');
    expect(await input.evaluate((el) => [el.selectionStart, el.selectionEnd])).toEqual([1, 1]);
    await window.keyboard.press('End');
    await window.keyboard.type('21');
    await expect(add(window)).toBeEnabled();
    await expect(serverOf(window), 'with one server there is nothing to choose').toBeHidden();

    // A paste takes the place of what was there: a code in any form, or the one in a message.
    for (const [text, shown] of [['abcd 1234', 'ABCD-1234'], ['The code is kwtp-4821, be quick.', 'KWTP-4821']]) {
        await pasteInto(input, text);
        await expect(input).toHaveValue(shown);
    }
    // An input method's text is put right once it's done, not before.
    await input.fill('');
    const session = await window.context().newCDPSession(window);
    await session.send('Input.imeSetComposition', { text: 'kwtp 4821', selectionStart: 9, selectionEnd: 9 });
    await expect(input).toHaveValue('kwtp 4821');
    await session.send('Input.insertText', { text: 'kwtp 4821' });
    await expect(input).toHaveValue('KWTP-4821');
    await input.fill('not a code');
    await window.keyboard.press('Enter');
    await expect(line(window)).toHaveText(NOT_ONE);
    await window.waitForTimeout(300);
    expect(rendezvous(server), 'connections before a code or a link is added').toBe(0);

    // The box, as a screen reader has it: one field, its problem said and tied to it.
    await expect(input).toHaveAccessibleName('Code or link');
    await expect(input).toHaveAccessibleDescription(NOT_ONE);
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(window.locator('#download-entry')).toMatchAriaSnapshot(`
        - paragraph: Enter a Code or Paste a Link
        - textbox "Code or link": not a code
        - button "Add"
        - status: ${NOT_ONE}
    `);
});

test('the box moves from the middle to a slim row over the first card, and back once the last goes, with the focus and what is typed kept', async ({ desktop, server }) => {
    const { window } = await launched(desktop);
    const input = box(window);
    const place = async () => {
        const [own, area] = await Promise.all([input.boundingBox(), window.locator('#download-area').boundingBox()]);
        return own.y > area.y + area.height / 4 ? 'middle' : own.y + own.height <= area.y ? 'top' : 'neither';
    };
    const link = `${server.baseUrl}/p2p#${'s'.repeat(43)}`;
    desktop.secrets.addLink(link);
    expect(await place()).toBe('middle');

    // By the keyboard alone: into the box, Enter, and on typing where it was.
    await input.focus();
    await window.keyboard.insertText(link);
    await window.keyboard.press('Enter');
    await expect(downloadCards(window)).toHaveCount(1);
    await expect.poll(place).toBe('top');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');
    await expect(window.getByText('Enter a Code or Paste a Link', { exact: true })).toBeHidden();
    await window.keyboard.type('kwtp4');
    await expect(input).toHaveValue('KWTP-4');

    // The last one removed while something is typed: back in the middle, as it was.
    await expect(downloadStatus(window)).not.toHaveText('Connecting to the sender…', { timeout: 30_000 });
    const { id } = (await transfersIn(window)).at(-1);
    await window.evaluate((one) => window.electronAPI.removeTransfers([one]), id);
    await expect(downloadCards(window)).toHaveCount(0);
    await expect.poll(place).toBe('middle');
    await expect(input).toBeFocused();
    await window.keyboard.type('8');
    await expect(input).toHaveValue('KWTP-48');

    // Added with Add, its button greyed out again, the box has the focus, and Tab goes on into the page.
    await input.fill(link);
    await window.keyboard.press('Tab');
    await expect(add(window)).toBeFocused();
    await window.keyboard.press('Space');
    await expect(downloadCards(window)).toHaveCount(1);
    await expect(input).toBeFocused();
    await window.keyboard.press('Tab');
    await expect(window.locator('#download-bulk').getByRole('checkbox')).toBeFocused();
});

test('a code typed end to end brings the files, byte for byte; a wrong one makes no card, says why, and stays, selected', async ({ desktop, page, server }) => {
    const { window } = await launched(desktop);
    const file = madeUpFile('By code é.bin', 3_000_000, 400);
    const { code } = await sendDirectFromHomePage(page, [file]);
    const wrong = wrongly(code);
    desktop.secrets.addCode(wrong);

    // With a space in it and a digit too many, then that one taken out: deleting changes nothing else.
    await box(window).click();
    await window.keyboard.insertText(`${wrong.toLowerCase().replace('-', ' ')}9`);
    await window.keyboard.press('Backspace');
    await expect(box(window)).toHaveValue(wrong.toLowerCase().replace('-', ' '));
    await window.waitForTimeout(300);
    expect(rendezvous(server), 'connections, with a whole code in and not added').toBe(1);
    await window.keyboard.press('Enter');
    await expect(line(window)).toHaveText(MISMATCH, { timeout: 30_000 });
    await expect(box(window)).toHaveAttribute('aria-invalid', 'true');
    await expect(box(window)).toHaveValue(wrong.toLowerCase().replace('-', ' '));
    await expect(downloadCards(window)).toHaveCount(0);
    expect(await box(window).evaluate((el) => [document.activeElement === el, el.selectionStart, el.selectionEnd]), 'selected, to be typed over').toEqual([true, 0, 9]);
    await expect(cancelCode(window)).toBeHidden();

    // The new one typed over it.
    const next = await nextCode(page, code);
    await window.keyboard.type(next);
    await expect(line(window), 'typing clears what it said').toHaveText('');
    await window.keyboard.press('Enter');
    const card = downloadCard(window);
    await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
    await expect(box(window), 'the page keeps no code that worked').toHaveValue('');
    await expect(box(window), 'the box keeps the focus as it moves').toBeFocused();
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
        await box(window).fill('https://drop.example.com');
        await expect(serverOf(window), 'a link names its own').toBeHidden();
        await box(window).fill('kwtp');
        await expect(serverOf(window), 'what may still be one').toBeHidden();
        await box(window).pressSequentially('4');
        await expect(serverOf(window)).toBeVisible();
        await expect(serverOf(window).locator('option:checked')).toHaveText(/\(Default\)$/);
        const { code } = await sendDirectFromHomePage(page, [madeUpFile('One server é.bin', 20_000, 401)]);
        const before = rendezvous(server);

        await serverOf(window).selectOption({ label: 'Other Space' });
        await addCode(window, code);
        await expect(line(window)).toHaveClass(/is-error/, { timeout: 30_000 });
        expect([rendezvous(server) - before, rendezvous(other)], 'connections to the default, and to the one chosen').toEqual([0, 1]);

        // So the code still works, where it's from.
        await serverOf(window).selectOption({ index: 0 });
        await add(window).click();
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
    await addCode(window, 'ABCD-1234');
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
    await box(window).fill(first);
    await window.keyboard.press('Enter');
    await expect(line(window)).toHaveText('Connecting…');
    await expect(box(window)).toHaveAttribute('readonly', '');
    await expect(box(window)).toBeFocused();
    await expect(add(window)).toBeHidden();
    // Enter again does nothing, and Tab goes to Cancel.
    await window.keyboard.press('Enter');
    await expect(line(window)).toHaveText('Connecting…');
    await window.keyboard.press('Tab');
    await expect(cancelCode(window)).toBeFocused();
    await window.keyboard.press('Space');
    await expect(line(window)).toHaveText('');
    await expect(cancelCode(window)).toBeHidden();
    await expect(box(window)).toBeEditable();
    await expect(box(window)).toBeFocused();
    await expect(downloadCards(window)).toHaveCount(0);

    // The focus gone elsewhere meanwhile stays there as the try ends.
    await addCode(window, await nextCode());
    await expect(line(window)).toHaveText('Connecting…');
    const upload = window.locator('#nav-rail').getByRole('button', { name: 'Upload' });
    await upload.focus();
    await expect(line(window), 'still connecting').toHaveText('Connecting…');
    await window.evaluate(() => window.electronAPI.cancelCode());
    await expect(cancelCode(window)).toBeHidden();
    await expect(upload).toBeFocused();

    // Another adapter ends a try too, so it's asked about first.
    await addCode(window, await nextCode());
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
        await pasteInto(box(window), code);
        await serverOf(window).selectOption({ index: 1 });
        await expect.poll(() => asked).toBe(1);
        expect(givenUp, 'whether the app has given up on the default').toBe(0);
        await add(window).click();
        await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
        await expect(box(window)).toBeFocused();

        // And a link: this one's send has its recipient, so it goes no further, but its card comes.
        await addLink(window, link);
        await expect(downloadCards(window)).toHaveCount(2);
    } finally {
        proxy.closeAllConnections();
        proxy.close();
    }
});

test('a link connects as it is added, with nothing asked of its server before, saved or not, and the page never has it again', async ({ desktop, server, page }) => {
    const app = await desktop.launch();
    const window = await app.window();
    const file = madeUpFile('By link é.bin', 50_000, 403);
    const { link } = await sendDirectFromHomePage(page, [file]);
    await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
    const before = server.requests().length;
    await pasteInto(box(window), link);
    await expect(box(window)).toHaveValue(link);
    await expect(downloadCards(window)).toHaveCount(0);
    await window.waitForTimeout(500);
    // The page that sends may ask for its own; the app has asked nothing.
    const askedSince = () => server.requests().slice(before).filter(({ url }) => /rendezvous|\/api\/info/.test(url));
    expect(askedSince(), 'asked of the server before Add').toEqual([]);

    // Each thing its card says on the way, from before it's there.
    await window.evaluate(() => {
        globalThis.__said = new Set();
        new MutationObserver(() => {
            for (const card of document.querySelectorAll('#download-grid .kit-card')) {
                globalThis.__said.add(['.kit-card-name', '.kit-card-meta', '.kit-card-status', '.kit-card-actions'].map((part) => card.querySelector(part)?.textContent.trim()).join(' | '));
            }
        }).observe(document.querySelector('#download-grid'), { childList: true, subtree: true, characterData: true });
    });
    await add(window).click();
    const card = downloadCard(window);
    await expect(downloadStatus(window)).toHaveText('The sender is waiting.', { timeout: 30_000 });
    const said = await window.evaluate(() => [...globalThis.__said]);
    expect(said, 'while it connects').toContain(`Direct Transfer | From ${new URL(link).host} | Connecting to the sender… | Cancel`);
    expect(said.join(), 'a Connect to press').not.toMatch(/Ready to Connect/);
    await expect(buttons(card)).toHaveText(['Download', 'Decline']);
    expect(listing(desktop.downloads), 'nothing is saved yet').toEqual([]);

    const secret = new URL(link).hash.slice(1);
    const holds = async () => [JSON.stringify(await transfersIn(window)), await window.evaluate(() => document.documentElement.outerHTML + [...document.querySelectorAll('input')].map(({ value }) => value).join())].some((text) => text.includes(secret));
    expect(await holds(), 'whether the page, or what main tells it, has the link').toBe(false);
    await cardButton(card, 'Download').click();
    await expect(downloadStatus(window)).toHaveText('Saved to Downloads', { timeout: 30_000 });
    expect(summary(fs.readFileSync(path.join(desktop.downloads, file.name)))).toEqual(summary(file.buffer));
});

test('a link that never got as far as its files can be tried again; one that did, and a code, can not', async ({ desktop, page }) => {
    const { window } = await launched(desktop);
    const { link } = await sendDirectFromHomePage(page, [madeUpFile('Again é.bin', 20_000, 404)]);
    // Stopped before it connects.
    await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
    await window.evaluate((value) => window.electronAPI.addDownload(value).then(({ id }) => window.electronAPI.cancelTransfer(id)), link);
    const card = downloadCard(window);
    await expect(downloadStatus(window)).toHaveText('Transfer cancelled.');
    await cardButton(card, 'Retry').click();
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

test('Save as one ZIP, set while it connects, holds once the files are offered; Decline tells the sender, and saves nothing', async ({ desktop, page, otherContext }) => {
    const { window } = await launched(desktop);
    const files = [madeUpFile('Zipped é.bin', 200_000, 420), madeUpFile('CON.txt', 90, 421)];
    // The sender's page answers only once the option is set.
    let held = true;
    const waiting = [];
    await page.routeWebSocket(/\/api\/v4\/rendezvous/, (socket) => {
        const up = socket.connectToServer();
        up.onMessage((message) => {
            if (held === 'from now') waiting.push(() => socket.send(message));
            else socket.send(message);
        });
    });
    const { link } = await sendDirectFromHomePage(page, files);
    held = 'from now';
    await addLink(window, link);
    const card = downloadCard(window);
    await expect(downloadStatus(window)).toHaveText('Connecting to the sender…');
    await card.getByRole('button', { name: 'Advanced Options' }).click();
    const dialog = window.getByRole('dialog', { name: 'Advanced Options' });
    await dialog.getByRole('switch', { name: 'Save as one ZIP' }).check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(card.locator('.kit-card-settings')).toHaveText('As One ZIP');
    held = false;
    for (const send of waiting) send();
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

test('a download just added is brought into view, by a link or a code, with the focus left in the box', async ({ desktop, server, page }) => {
    const { app, window } = await launched(desktop);
    await (await app.app.browserWindow(window)).evaluate((w) => { w.unmaximize(); w.setSize(...w.getMinimumSize()); });
    const nobody = `${server.baseUrl}/p2p#${'t'.repeat(43)}`;
    desktop.secrets.addLink(nobody);
    // Enough for the last to be well out of sight: on Linux the title bar is thinner, so the list is taller than on Windows.
    for (let n = 1; n <= 5; n++) {
        await addLink(window, nobody);
        await expect(downloadCards(window)).toHaveCount(n);
    }
    await expect(downloadCards(window).last(), 'all of it').toBeInViewport({ ratio: 0.99 });
    await window.locator('#download-area').evaluate((area) => { for (const el of [area, ...area.querySelectorAll('*')]) el.scrollTop = 0; });
    await expect(downloadCards(window).last()).not.toBeInViewport();
    const { code } = await sendDirectFromHomePage(page, [madeUpFile('Last é.bin', 20_000, 430)]);
    await addCode(window, code);
    await expect(downloadCards(window)).toHaveCount(6, { timeout: 30_000 });
    await expect(downloadCards(window).last()).toContainText('The sender is waiting.');
    await expect(downloadCards(window).last(), 'all of it').toBeInViewport({ ratio: 0.99 });
    await expect(box(window)).toBeFocused();
});

test('Download All accepts every offer, and only those', async ({ desktop, page, otherContext }) => {
    const { window } = await launched(desktop);
    const first = madeUpFile('First é.bin', 30_000, 425);
    const second = madeUpFile('Second é.bin', 30_000, 426);
    const all = window.locator('#download-action-bar').getByRole('button', { name: 'Download All', exact: true });
    await expect(all).toBeDisabled();
    await connected(window, (await sendDirectFromHomePage(page, [first])).link);
    const sender = await otherContext.newPage();
    const { link } = await sendDirectFromHomePage(sender, [second]);
    await addLink(window, link);
    const statuses = window.locator('#download-grid .kit-card .kit-card-status');
    await expect(statuses).toHaveText(['The sender is waiting.', 'The sender is waiting.'], { timeout: 30_000 });
    expect(listing(desktop.downloads), 'nothing is saved yet').toEqual([]);
    await all.click();
    await expect(statuses).toHaveText(['Saved to Downloads', 'Saved to Downloads'], { timeout: 30_000 });
    expect(listing(desktop.downloads)).toEqual([first.name, second.name].sort());
    await expect(all).toBeDisabled();
});
