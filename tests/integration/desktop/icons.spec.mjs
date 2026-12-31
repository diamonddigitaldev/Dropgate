// The desktop app's icons, as drawn: each beside a line of text has its middle
// where the text's capitals have theirs, in the font this system gives the app,
// and each button that's an icon alone is square, with the icon in its middle.
// None can be selected.
import { ACCOUNTS_ON, newAccount } from '../helpers/accounts.mjs';
import { accountBox, NO_KEYRING, signIn } from '../helpers/desktop-accounts.mjs';
import { addServer, cardButton, expect, openServers, test, uploadCard, uploadLink } from '../helpers/desktop.mjs';
import { madeUpFile } from '../helpers/files.mjs';

test.use({ serverEnv: ACCOUNTS_ON });

/** How far off is off: text and icons are drawn on whole pixels, or halves. */
const OFF = 0.45;
/** A small icon's font puts it on a half pixel, whatever is done to it. */
const DRAWN_OFF = 0.75;

/** Every icon beside a line of text, with how far its middle is below the capitals', and every icon-only button's size and how far off its icon is. */
const iconsIn = (window) => window.evaluate(() => {
    const canvas = document.createElement('canvas').getContext('2d');
    const shown = (element) => element.checkVisibility({ visibilityProperty: true }) && element.getBoundingClientRect().height > 0;
    // Under a dialog, only the dialog's are looked at: the rest were before it opened.
    const root = [...document.querySelectorAll('dialog[open]:modal')].at(-1) ?? document;
    const beside = [];
    // An icon is a word its font draws as a picture: where it's drawn, not only its box.
    const astray = [...root.querySelectorAll('.material-icons-round')].filter((icon) => shown(icon) && icon.textContent.trim()).map((icon) => {
        const range = document.createRange();
        range.selectNodeContents(icon);
        const [drawn, box] = [range, icon].map((of) => of.getBoundingClientRect());
        return { icon: icon.textContent.trim(), below: Math.round(((drawn.top + drawn.bottom - box.top - box.bottom) / 2) * 100) / 100 };
    });
    for (const icon of root.querySelectorAll('.material-icons-round, .kit-status-dot')) {
        // Beside two lines, an icon is in the middle of both.
        if (!shown(icon) || icon.closest('.first-run-icon, .options-encryption, .network-warning')) continue;
        const box = icon.getBoundingClientRect();
        let nearest = null;
        const button = icon.closest('button');
        for (let around = icon.parentElement, i = 0; around && i < 2 && !nearest && (!button || button.contains(around)); around = around.parentElement, i++) {
            const texts = document.createTreeWalker(around, NodeFilter.SHOW_TEXT);
            while (texts.nextNode()) {
                const text = texts.currentNode;
                if (!text.data.trim() || !shown(text.parentElement) || text.parentElement.closest('.material-icons-round, select, .visually-hidden') || (!button && text.parentElement.closest('button'))) continue;
                const range = document.createRange();
                range.selectNodeContents(text);
                const [line] = range.getClientRects();
                const gap = line ? line.left - box.right : -1;
                if (gap < 0 || gap > 30 || line.bottom < box.top || line.top > box.bottom) continue;
                if (!nearest || gap < nearest.gap) nearest = { gap, text, line };
            }
        }
        if (!nearest) continue;
        const { text, line } = nearest;
        const style = getComputedStyle(text.parentElement);
        canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const { actualBoundingBoxAscent: capitals, fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = canvas.measureText('H');
        const baseline = line.top + (line.height * ascent) / (ascent + descent);
        beside.push({ icon: icon.textContent || 'status dot', text: text.data.trim().slice(0, 30), below: Math.round(((box.top + box.bottom) / 2 - (baseline - capitals / 2)) * 100) / 100 });
    }
    const alone = [...root.querySelectorAll('.btn')].filter((button) => shown(button) && button.childElementCount === 1 && button.firstElementChild.matches('.material-icons-round')
        && button.textContent === button.firstElementChild.textContent).map((button) => {
        const [outer, inner] = [button, button.firstElementChild].map((element) => element.getBoundingClientRect());
        return {
            name: button.getAttribute('aria-label') ?? button.title,
            square: outer.width - outer.height,
            across: (inner.left + inner.right - outer.left - outer.right) / 2,
            down: (inner.top + inner.bottom - outer.top - outer.bottom) / 2,
        };
    });
    // None can be picked out with text round it, and copied as its name.
    const selectable = [...root.querySelectorAll('.material-icons-round')].filter((icon) => shown(icon) && getComputedStyle(icon).userSelect !== 'none').map((icon) => icon.textContent.trim());
    return { beside, alone, astray, selectable };
});

test('every icon is level with the text beside it and can\'t be selected, and every button that\'s an icon alone is square', async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will', role: 'admin' });
    const app = await desktop.launch(...NO_KEYRING);
    const window = await app.window();
    await window.emulateMedia({ reducedMotion: 'reduce' });
    const seen = new Set();
    const look = async (where) => {
        await window.evaluate(() => document.fonts.ready);
        // Past what each view does as it opens.
        await window.waitForTimeout(350);
        const { beside, alone, astray, selectable } = await iconsIn(window);
        expect(selectable, `${where}: icons that can be selected`).toEqual([]);
        expect(astray.filter(({ below }) => Math.abs(below) > DRAWN_OFF), `${where}: icons drawn above (-) or below their own box, in px`).toEqual([]);
        expect(beside.filter(({ below }) => Math.abs(below) > OFF), `${where}: icons above (-) or below their text, in px`).toEqual([]);
        expect(alone.filter((button) => [button.square, button.across, button.down].some((off) => Math.abs(off) > OFF)), `${where}: buttons that aren't square, or whose icon isn't in the middle`).toEqual([]);
        for (const { icon } of beside) seen.add(icon);
        for (const { name } of alone) seen.add(name);
    };
    const dialog = (name) => window.getByRole('dialog', { name });

    await look('First run');
    await openServers(window);
    await window.locator('#add-server-btn').click();
    await look('Add Server');
    await window.keyboard.press('Escape');
    await expect(dialog('Add Server')).toBeHidden();
    await addServer(window, desktop.serverUrl);
    const box = accountBox(window, desktop.serverUrl);
    await signIn(window, box, number);
    await look('Servers');
    for (const tab of ['Transfers', 'Privacy', 'Network', 'Update', 'Credits']) {
        await window.getByRole('tab', { name: tab }).click();
        await look(tab);
    }

    await openServers(window);
    await box.getByRole('button', { name: 'Manage Accounts' }).click();
    await look('Manage Accounts');
    await dialog('Manage Accounts').getByRole('button', { name: 'New Invite' }).click();
    await look('New Invite');
    await dialog('New Invite').getByRole('button', { name: 'Make Invite' }).click();
    secrets.addInvite(await dialog('Invite Ready').getByRole('textbox', { name: 'Invite link' }).inputValue());
    await look('Invite Ready');
    await dialog('Invite Ready').getByRole('button', { name: 'Done' }).click();
    await expect(dialog('Manage Accounts')).toBeVisible();
    await window.keyboard.press('Escape');
    await expect(dialog('Manage Accounts')).toBeHidden();

    await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
    const file = madeUpFile('Holiday photos.zip', 20_000, 222);
    desktop.secrets.addFiles([file]);
    await window.locator('#file-input').setInputFiles([desktop.addFile(file)]);
    const card = uploadCard(window);
    await look('An upload, waiting');
    await card.getByRole('button', { name: 'Advanced Options' }).click();
    await look('Advanced Options');
    await window.keyboard.press('Escape');
    await cardButton(card, 'Upload').click();
    await expect(card.locator('.kit-card-status')).toHaveText('Uploaded · End-to-End Encrypted', { timeout: 30_000 });
    desktop.secrets.addLink(await uploadLink(window).inputValue());
    await look('An upload, done, and its toast');
    await cardButton(card, 'Delete').click();
    await look('Delete This Upload?');
    await window.keyboard.press('Escape');

    // A direct send's card, with its code and its link.
    const direct = madeUpFile('Straight across.zip', 20_000, 223);
    desktop.secrets.addFiles([direct]);
    await window.locator('#file-input').setInputFiles([desktop.addFile(direct)]);
    const sending = uploadCard(window);
    await expect(sending).toContainText('Straight across.zip');
    await sending.getByRole('button', { name: /^Upload Mode: / }).click();
    await sending.getByRole('menuitemradio', { name: 'Direct Transfer' }).click();
    await cardButton(sending, 'Start Transfer').click();
    const code = sending.getByRole('textbox', { name: 'Sharing code' });
    await expect(code).toHaveValue(/./, { timeout: 15_000 });
    desktop.secrets.addCode(await code.inputValue());
    desktop.secrets.addLink(await uploadLink(window).inputValue());
    await look('A direct send, waiting');

    // What was looked at, so that nothing above looked at nothing.
    expect([...seen]).toEqual(expect.arrayContaining(['settings', 'add', 'dns', 'group', 'person_add', 'link', 'admin_panel_settings', 'upload_file', 'tune', 'delete', 'check_circle', 'status dot',
        'Move Up', 'Move Down', 'Copy Link', 'Show QR Code', 'Copy Code']));
});
