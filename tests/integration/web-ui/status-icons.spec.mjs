// Every status card's icon is one size, 48 px, on every page and in every
// status, whatever its colour, and the card still has as much space below its
// last line as above its icon.
import crypto from 'node:crypto';
import { ACCOUNTS_ON, newInvite } from '../helpers/accounts.mjs';
import { expectEvenSpace } from '../helpers/even-space.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { uploadWithCore } from '../helpers/hosted.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';
import { openDirectLink, openLink, sendDirectFromHomePage, uploadFromHomePage } from '../helpers/webui.mjs';

const SIZE = { fontSize: '48px', width: 48, height: 48 };
const HOME = ['#progressCard', '#p2pWaitCard', '#shareCard', '#inviteCard', '#numberCard', '#inviteInvalidCard'];
/** Every colour a page gives an icon. */
const COLOURS = ['text-primary', 'text-success', 'text-warning', 'text-danger', 'text-secondary', 'text-body-secondary'];

/** A card's icon: the first thing in it. */
const iconOf = (card) => card.locator('.card-body > :first-child > .material-icons-round');

/** The icon's size as it's drawn, once its font is there. */
const sizeOf = (icon) => icon.evaluate(async (el) => {
    await document.fonts.load('48px "Material Icons Round"');
    const { width, height } = el.getBoundingClientRect();
    return { fontSize: getComputedStyle(el).fontSize, width: Math.round(width), height: Math.round(height) };
});

async function expectIcon(card, what) {
    await expect(card).toBeVisible();
    expect(await sizeOf(iconOf(card)), `${what}: its icon`).toEqual(SIZE);
    await expectEvenSpace(card, what);
}

/** Shows a card, and checks its icon in each colour. */
async function expectOneSize(page, selector, what) {
    const icon = iconOf(page.locator(selector));
    await page.locator(selector).evaluate((el) => { el.hidden = false; });
    for (const colour of COLOURS) {
        await icon.evaluate((el, name) => { el.parentElement.className = name; }, colour);
        expect.soft(await sizeOf(icon), `${what}, ${colour}`).toEqual(SIZE);
    }
}

test('one size in every colour, on every page', async ({ page, server }) => {
    await page.goto('/');
    for (const card of HOME) await expectOneSize(page, card, card);

    const { link } = await uploadWithCore(server, [madeUpFile('One size é.bin', 1000, 991)]);
    secretsOf(page).addLink(link);
    await openLink(page, link);
    await expect(page.locator('#download-button')).toBeVisible();
    await expectOneSize(page, '#status-card', 'the download page');

    await page.goto('/p2p');
    await expect(page.locator('#title')).not.toHaveText('Direct Transfer');
    await expectOneSize(page, '#status-card', 'the direct transfer page');

    await openLink(page, `/${crypto.randomUUID()}`);
    await expectOneSize(page, '#status-card', 'the not-found page');
    await openLink(page, `/b/${crypto.randomUUID()}`);
    await expectOneSize(page, '#status-card', 'the older-version page');
});

test('an upload complete, then deleted', async ({ page }) => {
    await uploadFromHomePage(page, [madeUpFile('Deleted evenly é.bin', 2_000, 992)], { encrypted: true });
    await expectIcon(page.locator('#shareCard'), 'upload complete');
    await page.locator('#deleteUpload').click();
    await page.locator('#confirmDeleteUpload').click();
    await expect(page.locator('#shareTitle')).toHaveText('Upload Deleted');
    await expectIcon(page.locator('#shareCard'), 'upload deleted');
});

test.describe('a direct transfer', () => {
    test.use({ localStun: true });
    test.beforeEach(({ browserName }) => {
        test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    });

    test('waiting, then declined, on both pages', async ({ page, otherContext }) => {
        const sent = await sendDirectFromHomePage(page, [madeUpFile('Declined at one size.bin', 1_000, 993)]);
        await expectIcon(page.locator('#p2pWaitCard'), 'the sender, waiting');
        const receiver = await otherContext.newPage();
        await openDirectLink(receiver, sent.link);
        await expect(receiver.locator('#decline-button')).toBeVisible({ timeout: 30_000 });
        await expectIcon(receiver.locator('#status-card'), 'the receiver, offered the file');
        await receiver.locator('#decline-button').click();
        await expect(receiver.locator('#title')).toHaveText('Transfer Declined', { timeout: 30_000 });
        await expectIcon(receiver.locator('#status-card'), 'the receiver, declined');
        await expect(page.locator('#shareTitle')).toHaveText('Transfer Declined', { timeout: 30_000 });
        await expectIcon(page.locator('#shareCard'), 'the sender, declined');
    });
});

test.describe('an invite', () => {
    test.use({ serverEnv: ACCOUNTS_ON });

    test("You're Invited, then Your Account Number", async ({ page, server, secrets }) => {
        await page.goto(`/invite#${await newInvite(server, secrets, { name: 'Jordan' })}`);
        await expectIcon(page.locator('#inviteCard'), "You're Invited");
        await page.locator('#inviteAccept').click();
        await expectIcon(page.locator('#numberCard'), 'Your Account Number');
    });

    test('Invite Invalid', async ({ page }) => {
        await page.goto('/invite#not-an-invite');
        await page.locator('#inviteAccept').click();
        await expectIcon(page.locator('#inviteInvalidCard'), 'Invite Invalid');
    });
});
