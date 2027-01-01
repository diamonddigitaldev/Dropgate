// How the app names its servers. A server gives itself its name, so messages
// about security, signing in and removing a server give its address, and lists
// and cards give its name, with the address in brackets where another saved
// server has the same name, or where its name is another's address
// (src/server-names.js, whose rules client/test/server-names.test.mjs checks).
//
// - Two servers with one name, and one named like another's address, in an
//   upload's "To" list, and once one of them is removed.
// - A name written from right to left, which its address follows as drawn, and
//   one with "(Default)" in it, as the list marks the default server.
// - Two such names that are drawn the same, though written in another order.
// - A server whose address is as long as a browser takes, in every dialog and
//   toast that names it, in the smallest window: whole, and in a dialog, inside
//   it. A card's status line has all of it in its tooltip.
import { startServer } from '../../../server/test/helpers/harness.mjs';
import { ACCOUNTS_ON, newAccount } from '../helpers/accounts.mjs';
import { enter, NO_KEYRING, signInDialog } from '../helpers/desktop-accounts.mjs';
import {
    addServer, addServerDialog, cardButton, expect, openServers, plainHttpQuestion, serverRow, test, uploadCard, uploadCards, uploadStatus,
} from '../helpers/desktop.mjs';
import { madeUpFile } from '../helpers/files.mjs';

const hostOf = (url) => new URL(url).host;

/** A new upload of one made-up file, waiting. */
async function newUpload(desktop, window, name, seed) {
    const file = madeUpFile(name, 30_000, seed);
    desktop.secrets.addFiles([file]);
    const before = await uploadCards(window).count();
    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
    await window.locator('#file-input').setInputFiles([desktop.addFile(file)]);
    await expect(uploadCards(window)).toHaveCount(before + 1);
    return uploadCard(window);
}

/** Remove a saved server, from its row. */
async function remove(window, url) {
    await openServers(window);
    await serverRow(window, url).getByRole('button', { name: 'Remove' }).click();
    const asks = window.getByRole('alertdialog', { name: 'Remove This Server?' });
    await expect(asks.locator('.kit-dialog-text')).toHaveText(`${hostOf(url)} and its settings are removed.`);
    await asks.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(serverRow(window, url)).toHaveCount(0);
}

test.describe('names that could be taken for another server', () => {
    test.use({ serverEnv: { SERVER_NAME: 'Share Space' } });

    test("two servers with one name, and one named like another's address, have their own address in an upload's list; one whose name is its own again doesn't", async ({ desktop }) => {
        const host = hostOf(desktop.serverUrl);
        const others = [];
        try {
            for (const SERVER_NAME of ['SHARE  space', host]) others.push(await startServer({ env: { ENABLE_UPLOAD: 'true', SERVER_NAME } }));
            const [twin, named] = others.map(({ baseUrl }) => baseUrl);
            desktop.alsoAllowed.push(...[twin, named].map((url) => new URL(url).origin));
            const app = await desktop.launch();
            const window = await app.window();
            for (const url of [desktop.serverUrl, twin, named]) await addServer(window, url);

            let card = await newUpload(desktop, window, 'To which é.bin', 901);
            // By its file: another card comes after it.
            card = uploadCards(window).filter({ hasText: 'To which' });
            const options = card.getByRole('combobox', { name: 'Upload to' }).locator('option');
            await expect(options).toHaveText([`Share Space (${host}) (Default)`, `SHARE space (${hostOf(twin)})`, `${host} (${hostOf(named)})`]);

            // One sent to the twin, which is removed once it's done: the card's list still has it, with the address the upload kept.
            const sent = await newUpload(desktop, window, 'To the twin é.bin', 903);
            await sent.locator('select').first().selectOption({ label: `SHARE space (${hostOf(twin)})` });
            await cardButton(sent, 'Upload').click();
            await expect(sent.getByRole('textbox', { name: 'Link' })).toBeVisible({ timeout: 30_000 });
            desktop.secrets.addLink(await sent.getByRole('textbox', { name: 'Link' }).inputValue());
            await remove(window, twin);
            await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
            await expect(options).toHaveText(['Share Space (Default)', `${host} (${hostOf(named)})`]);
            await expect(sent.locator('select').first().locator('option:checked')).toHaveText(`SHARE space (${hostOf(twin)})`);
        } finally {
            for (const other of others) await other.stop();
        }
    });
});

test("a name written from right to left has its address after it, and one with (Default) in it isn't taken for the default", async ({ desktop }) => {
    const others = [];
    try {
        for (const SERVER_NAME of ['שרת', 'שרת', 'Home (Default)']) others.push(await startServer({ env: { ENABLE_UPLOAD: 'true', SERVER_NAME } }));
        const urls = others.map(({ baseUrl }) => baseUrl);
        desktop.alsoAllowed.push(...urls.map((url) => new URL(url).origin));
        const app = await desktop.launch();
        const window = await app.window();
        for (const url of urls) await addServer(window, url);
        const card = await newUpload(desktop, window, 'Right to left é.bin', 904);
        const options = card.getByRole('combobox', { name: 'Upload to' }).locator('option');
        await expect(options).toHaveCount(3);
        await expect(options.nth(0)).toContainText(`(${hostOf(urls[0])}) (Default)`);
        await expect(options.nth(2)).toHaveText(`Home (Default) (${hostOf(urls[2])})`);
        // An option of a closed list isn't laid out, so its words are, on a line of their own.
        const gap = await options.nth(1).evaluate((option, host) => {
            const line = document.createElement('div');
            line.textContent = option.textContent;
            document.body.append(line);
            const at = (part) => {
                const range = document.createRange();
                const start = line.textContent.indexOf(part);
                range.setStart(line.firstChild, start);
                range.setEnd(line.firstChild, start + part.length);
                return range.getBoundingClientRect();
            };
            const between = at(host).left - at('שרת').right;
            line.remove();
            return between;
        }, hostOf(urls[1]));
        expect(gap, 'how far the address starts after the name ends, in pixels').toBeGreaterThan(0);
        // Typing its first letter finds it, as it does any other name.
        const list = card.getByRole('combobox', { name: 'Upload to' });
        await list.selectOption({ index: 2 });
        await list.focus();
        const keys = await window.context().newCDPSession(window);
        await keys.send('Input.dispatchKeyEvent', { type: 'char', text: 'ש' });
        await expect(list.locator('option:checked')).toContainText('שרת');
    } finally {
        for (const other of others) await other.stop();
    }
});

test('two names drawn the same each have their address, though they were written in another order', async ({ desktop }) => {
    const names = ['שרת 2', '2 שרת'];
    const others = [];
    try {
        for (const SERVER_NAME of names) others.push(await startServer({ env: { ENABLE_UPLOAD: 'true', SERVER_NAME } }));
        const urls = others.map(({ baseUrl }) => baseUrl);
        desktop.alsoAllowed.push(...urls.map((url) => new URL(url).origin));
        const app = await desktop.launch();
        const window = await app.window();
        for (const url of urls) await addServer(window, url);
        const card = await newUpload(desktop, window, 'Drawn the same é.bin', 905);
        const list = card.getByRole('combobox', { name: 'Upload to' });
        await expect(list.locator('option')).toHaveCount(2);

        // The names alone, as the window draws them: one picture.
        const pictures = [];
        for (const name of names) {
            await window.evaluate((text) => {
                const line = document.getElementById('drawn') ?? document.body.appendChild(document.createElement('div'));
                line.id = 'drawn';
                line.textContent = text;
            }, name);
            pictures.push((await window.locator('#drawn').screenshot()).toString('base64'));
        }
        await window.locator('#drawn').evaluate((line) => line.remove());
        expect(pictures[0] === pictures[1], 'whether the two names are drawn the same').toBe(true);

        for (const [index, url] of urls.entries()) await expect(list.locator('option').nth(index)).toContainText(`(${hostOf(url)})`);
    } finally {
        for (const other of others) await other.stop();
    }
});

test.describe('a long address', () => {
    test.use({ serverEnv: { ...ACCOUNTS_ON, SERVER_NAME: 'Share Space' } });

    /** The element's words are all inside its dialog, and that inside the window. */
    async function expectFits(element, box, what) {
        const over = await element.evaluate((el, selector) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const text = range.getBoundingClientRect();
            const around = el.closest(selector).getBoundingClientRect();
            return { left: text.left < around.left, right: text.right > around.right, box: around.left < 0 || around.right > document.documentElement.clientWidth };
        }, box);
        expect(over, `${what}: what runs over`).toEqual({ left: false, right: false, box: false });
    }

    test('is whole in every dialog and toast that names it, and wraps inside each dialog', async ({ desktop, server, secrets }) => {
        // *.localhost is this machine, which Chromium finds with no lookup; to the app it's another machine on plain HTTP.
        const long = `http://${['a', 'b', 'c'].map((letter) => letter.repeat(63)).join('.')}.localhost:${new URL(server.baseUrl).port}`;
        const host = hostOf(long);
        desktop.alsoAllowed.push(long);
        const { number } = await newAccount(server, secrets, { name: 'Will' });
        const app = await desktop.launch(...NO_KEYRING);
        const window = await app.window();
        const main = await app.app.browserWindow(window);
        await main.evaluate((win) => {
            win.unmaximize();
            win.setSize(...win.getMinimumSize());
        });

        const dialogText = (dialog) => dialog.locator('.kit-dialog-text');
        const toast = (text) => window.locator('#toast-host .toast-body').filter({ hasText: text });
        /** Add Server, up to its button once the server is found. */
        const addLong = async () => {
            await openServers(window);
            await window.locator('#add-server-btn').click();
            const dialog = addServerDialog(window);
            await dialog.getByLabel('Server address').fill(long);
            await dialog.getByRole('button', { name: 'Check', exact: true }).click();
            await dialog.getByRole('button', { name: 'Add Server', exact: true }).click();
        };

        await addLong();
        const question = plainHttpQuestion(window);
        await expect(dialogText(question)).toHaveText(`${host} isn't using HTTPS. Use it only on a network you trust.`);
        await expectFits(dialogText(question), '.kit-dialog', 'Connection Not Secure');
        await question.getByRole('button', { name: 'Save Anyway' }).click();
        const row = serverRow(window, long);
        await expect(row).toHaveCount(1);

        // Saved already.
        await addLong();
        await question.getByRole('button', { name: 'Save Anyway' }).click();
        await expect(toast(`${host} is saved already.`)).toBeVisible();

        // An upload that needs a sign-in asks for one, and says so where it's cancelled.
        const card = await newUpload(desktop, window, 'Signed out é.bin', 902);
        await cardButton(card, 'Upload').click();
        const plain = window.getByRole('alertdialog', { name: 'Connection Not Secure' });
        await plain.getByRole('button', { name: 'Sign In Anyway' }).click();
        const why = signInDialog(window).getByText(`Sign in to ${host} to start your upload.`);
        await expect(why).toBeVisible();
        await expectFits(why, '.kit-dialog', 'Sign In');
        await signInDialog(window).getByRole('button', { name: 'Cancel' }).click();
        await expect(uploadStatus(window)).toContainText(`${host} needs a sign-in.`);
        // A card's status is one line, cut short, with all of it in its tooltip.
        await expect(uploadStatus(window).locator('.kit-status-text')).toHaveAttribute('title', `Failed: ${host} needs a sign-in.`);

        // Signed in from its row, then out.
        await openServers(window);
        const box = row.locator('.server-slot');
        await box.getByRole('button', { name: 'Sign In', exact: true }).click();
        await plain.getByRole('button', { name: 'Sign In Anyway' }).click();
        await expect(signInDialog(window)).toContainText(`Sign in to ${host}.`);
        await expect(await enter(window, number)).toBeHidden();
        await box.getByRole('button', { name: 'Sign Out', exact: true }).click();
        await expect(toast(`Signed out of ${host}.`)).toBeVisible();

        // Removed.
        await row.getByRole('button', { name: 'Remove' }).click();
        const asks = window.getByRole('alertdialog', { name: 'Remove This Server?' });
        await expect(dialogText(asks)).toHaveText(`${host} and its settings are removed.`);
        await expectFits(dialogText(asks), '.kit-dialog', 'Remove This Server?');
        await asks.getByRole('button', { name: 'Remove', exact: true }).click();
        await expect(row).toHaveCount(0);
    });
});
