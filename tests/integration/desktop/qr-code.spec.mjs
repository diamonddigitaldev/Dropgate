// The QR code button on the end of the desktop app's two link boxes, and its
// popup, which looks and moves as the web pages' does. The link can hold a
// file's key: its code is drawn in the page, asks nothing of anywhere, and has
// left the page once the popup has closed.
import { ACCOUNTS_ON, newAccount } from '../helpers/accounts.mjs';
import { accountBox, launchWith, signIn } from '../helpers/desktop-accounts.mjs';
import { cardButton, expect, test, uploadCard, uploadLink } from '../helpers/desktop.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { DESKTOP_POPUP, dotsNotOf, looksOf, movesOf, movesOver, watchMoves, WEB_POPUP, wordsOf } from '../helpers/qr-code.mjs';
import { uploadFromHomePage } from '../helpers/webui.mjs';

const popup = (window) => window.getByRole('dialog', { name: 'Share via QR Code' });
const qrButton = (scope) => scope.getByRole('button', { name: 'Show QR Code' });
/** Its box, as drawn: [width, height]. */
const sizeOf = (button) => button.evaluate((el) => [el.offsetWidth, el.offsetHeight]);

/** Upload one made-up file, and return its card and its link. */
async function uploaded(desktop, window) {
    const file = madeUpFile('notes.txt', 20_000, 220);
    desktop.secrets.addFiles([file]);
    await window.locator('#file-input').setInputFiles([desktop.addFile(file)]);
    const card = uploadCard(window);
    await cardButton(card, 'Upload').click();
    await expect(card.locator('.kit-card-status')).toHaveText('Uploaded · End-to-End Encrypted', { timeout: 30_000 });
    const link = await uploadLink(window).inputValue();
    desktop.secrets.addLink(link);
    return { card, link };
}

test('an upload\'s QR code is its link\'s, asks nothing of anywhere, and leaves the page however its popup closes', async ({ desktop, page, server }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    await window.emulateMedia({ reducedMotion: 'reduce' });
    const { card, link } = await uploaded(desktop, window);
    const button = qrButton(card);
    expect(await sizeOf(button), 'the button, square').toEqual([28, 28]);
    expect(await uploadLink(window).evaluate((el) => el.offsetHeight), 'the box, as tall').toBe(28);

    const said = [];
    window.on('console', (message) => said.push(message.text()));
    const asked = server.requests().length;
    const sent = app.eventsOf('request').length;
    const waysToClose = {
        Escape: () => window.keyboard.press('Escape'),
        Close: () => popup(window).getByRole('button', { name: 'Close' }).click(),
        'a click beside it': () => window.mouse.click(5, 5),
        'Escape twice': async () => {
            await window.emulateMedia({ reducedMotion: 'no-preference' });
            await window.keyboard.press('Escape');
            await window.keyboard.press('Escape');
        },
    };
    for (const [how, close] of Object.entries(waysToClose)) {
        await test.step(how, async () => {
            await button.click();
            await expect(popup(window)).toBeVisible();
            await expect(popup(window), 'the focus, on the popup').toBeFocused();
            expect(await dotsNotOf(page, await window.locator(DESKTOP_POPUP.code).screenshot(), link), "the code's dots that aren't the link's").toBe(0);
            await window.mouse.click(...await popup(window).boundingBox().then(({ x, y, width }) => [x + width / 2, y + 30]));
            await expect(popup(window), 'after a click on it').toBeVisible();
            await close();
            await expect(window.locator('.qr-dialog'), 'the popup, gone from the page').toHaveCount(0);
            await expect(button, 'the focus, back on its button').toBeFocused();
            await expect(uploadLink(window)).toHaveValue(link);
        });
    }
    await expect(card.getByRole('checkbox'), "the card, not picked by its button's clicks").not.toBeChecked();
    expect(app.eventsOf('csp'), "what the page's CSP refused").toEqual([]);
    expect(said, 'what the console said').toEqual([]);
    expect(server.requests().slice(asked), 'asked of the server').toEqual([]);
    expect(app.eventsOf('request').slice(sent), 'asked of anywhere').toEqual([]);
});

test('the popup looks and moves as the web pages\' does, in both themes, and doesn\'t move with reduced motion', async ({ desktop, page }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    const { card } = await uploaded(desktop, window);
    await uploadFromHomePage(page, [madeUpFile('notes.txt', 20_000, 221)], { encrypted: true });

    for (const colorScheme of ['light', 'dark']) {
        const seen = {};
        for (const [which, view, button, parts] of [['web', page, page.locator('#qrShare'), WEB_POPUP], ['desktop', window, qrButton(card), DESKTOP_POPUP]]) {
            await view.emulateMedia({ colorScheme, reducedMotion: 'no-preference' });
            await view.mouse.move(1, 1);
            await watchMoves(view);
            const settled = () => expect.poll(() => movesOver(view), { message: `${which}: its three moves, over` }).toBe(3);
            await button.click();
            await settled();
            const opening = await movesOf(view);
            const looks = await looksOf(view, parts);
            const words = await wordsOf(view, parts);
            await view.keyboard.press('Escape');
            await settled();
            seen[which] = { looks, words, opening, closing: await movesOf(view) };
            await expect(view.locator(parts.popup)).toBeHidden();
        }
        expect(seen.desktop.looks, `its looks, ${colorScheme}`).toEqual(seen.web.looks);
        expect(seen.desktop.words).toEqual(seen.web.words);
        for (const way of ['opening', 'closing']) {
            const steps = (moves) => moves.map(({ at, ...move }) => move);
            expect(steps(seen.desktop[way]), `its moves, ${way}`).toEqual(steps(seen.web[way]));
            // Bootstrap waits for one move to end before the next, so its times are a little late, never early.
            for (const [i, { at }] of seen.web[way].entries()) {
                expect(at, `${way}: when move ${i + 1} begins on the web pages`).toBeGreaterThanOrEqual(seen.desktop[way][i].at - 2);
            }
        }
        expect(seen.desktop.opening.map(({ at }) => at), 'opening: the shade, then the popup').toEqual([0, 150, 150]);
        expect(seen.desktop.closing.map(({ at }) => at), 'closing: the popup, then the shade').toEqual([0, 0, 150]);
    }

    await window.emulateMedia({ reducedMotion: 'reduce' });
    await watchMoves(window);
    await qrButton(card).click();
    await expect(popup(window)).toBeVisible();
    await window.keyboard.press('Escape');
    await expect(window.locator('.qr-dialog')).toHaveCount(0);
    expect(await window.evaluate(() => globalThis.__qrMoves.length), 'its moves, with reduced motion').toBe(0);
});

test('a code that can\'t be drawn says so', async ({ desktop }) => {
    const app = await desktop.launch();
    const window = await app.window();
    await desktop.setUp(window);
    const { card } = await uploaded(desktop, window);
    await window.evaluate(() => { globalThis.QRCodeStyling = undefined; });
    await qrButton(card).click();
    await expect(window.getByText("The QR code couldn't be shown.")).toBeVisible();
    await expect(window.locator('.qr-dialog')).toHaveCount(0);
});

test.describe('with accounts', () => {
    test.use({ serverEnv: ACCOUNTS_ON });

    test('Invite Ready has the button after Copy, both square; its popup closes on its own, and an account number has none', async ({ desktop, page, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { name: 'Will', role: 'admin' });
        const { window, box } = await launchWith(desktop);
        await signIn(window, box, number);
        await box.getByRole('button', { name: 'Manage Accounts' }).click();
        await window.getByRole('dialog', { name: 'Manage Accounts' }).getByRole('button', { name: 'New Invite' }).click();
        await window.getByRole('dialog', { name: 'New Invite' }).getByRole('button', { name: 'Make Invite' }).click();
        const ready = window.getByRole('dialog', { name: 'Invite Ready' });
        const link = await ready.getByRole('textbox', { name: 'Invite link' }).inputValue();
        secrets.addInvite(link);
        const buttons = ready.locator('.input-group').getByRole('button');
        expect(await buttons.evaluateAll((all) => all.map((el) => [el.getAttribute('aria-label'), el.offsetWidth, el.offsetHeight])))
            .toEqual([['Copy Link', 38, 38], ['Show QR Code', 38, 38]]);

        // Invite Ready holds itself open, Escape and all, for its first half second.
        await expect(ready.getByRole('button', { name: 'Done' })).toBeEnabled();
        await qrButton(ready).click();
        await expect(popup(window)).toBeVisible();
        expect(await dotsNotOf(page, await window.locator(DESKTOP_POPUP.code).screenshot({ animations: 'disabled' }), link), "the code's dots that aren't the invite's").toBe(0);
        await window.keyboard.press('Escape');
        await expect(window.locator('.qr-dialog')).toHaveCount(0);
        await expect(ready).toBeVisible();
        await expect(qrButton(ready)).toBeFocused();
        await ready.getByRole('button', { name: 'Done' }).click();
        await window.getByRole('dialog', { name: 'Manage Accounts' }).getByRole('button', { name: 'Close', exact: true }).last().click();

        await box.getByRole('button', { name: 'Rotate Account Number' }).click();
        await window.locator('dialog[open]').getByRole('button', { name: 'Rotate' }).click();
        const shown = window.getByRole('dialog', { name: 'Your Account Number' });
        secrets.addNumber((await shown.getByRole('textbox').inputValue()).replaceAll(' ', ''));
        const [copy, ...others] = await shown.locator('.input-group').getByRole('button').evaluateAll((all) => all.map((el) => ({ name: el.getAttribute('aria-label'), off: Math.abs(el.offsetWidth - el.offsetHeight) })));
        expect(others).toEqual([]);
        expect(copy.name).toBe('Copy Number');
        expect(copy.off, 'how far Copy Number is from square').toBeLessThanOrEqual(1);
        await shown.getByRole('button', { name: 'Done' }).click();
        await expect(shown).toBeHidden();
    });
});
