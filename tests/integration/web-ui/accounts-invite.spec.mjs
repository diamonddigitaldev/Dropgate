// An invite's link, /invite#<secret>, on a server with accounts on: the home
// page in its invite view. The words are checked exactly.
//
// - The secret is taken from the address bar as the page loads, and the
//   address is the home page's at once; nothing in the page holds it.
// - Accept shows the new number once, grouped, with Copy; Continue is the home
//   page, signed in. An admin is told they're one. A reload can't show the
//   number again.
// - A used or mistyped invite says so only after Accept, and Not Now goes home
//   with nothing sent.
// - Escape does nothing in the view.
// - A link with a slash after /invite, or in other letter cases, is read the same.
// - Accept while signed in replaces that sign-in, and signs it out on the server.
// - Over plain HTTP, Accept asks first.
//
// After each test, besides what every test checks, the secret reached the
// server only in a redeem's body, and the number nowhere (helpers/privacy.mjs).
import { madeUpFile } from '../helpers/files.mjs';
import { account, ACCOUNTS_ON, firstAdminPath, holdStep, newAccount, newInvite, NUMBER_SHOWN, openHome, redeemRequests, secretsInPage, signInDialog, signInFromCorner } from '../helpers/accounts.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expectTicked, watchCopy } from '../helpers/copy-press.mjs';
import { expect, test } from '../helpers/test.mjs';

test.use({ serverEnv: ACCOUNTS_ON });

/**
 * Open an invite's link, and check the address has already left it.
 * @param {import('@playwright/test').Page} page
 * @param {string} baseURL
 * @param {string} path - /invite#<secret>
 */
async function openInvite(page, baseURL, path) {
    await page.goto(path);
    await expect(page.locator('#inviteCard')).toBeVisible();
    expect(page.url(), 'the address').toBe(`${baseURL}/`);
    expect(await page.evaluate(() => location.href), "the page's own address").toBe(`${baseURL}/`);
}

/** The invite view's first card, in its words, with the home page's cards hidden. */
async function expectInvited(page) {
    const card = page.locator('#inviteCard');
    await expect(card.getByRole('heading')).toHaveText("You're Invited");
    await expect(card).toContainText('Accept to get an account on this server.');
    // The primary one first, on the page and for the keyboard.
    await expect(card.getByRole('button')).toHaveText(['Accept', 'Not Now']);
    await expect(card.getByRole('button')).toHaveClass(['btn btn-primary', 'btn btn-secondary']);
    for (const hidden of ['#panels', '#codeCard', '#numberCard', '#inviteInvalidCard']) await expect(page.locator(hidden), hidden).toBeHidden();
}

test('an invite opens the invite view, which leaves the address bar at once, and Accept shows the number once', async ({ page, server, secrets, baseURL }) => {
    const secret = await newInvite(server, secrets, { name: 'Jordan' });
    await page.addInitScript(() => {
        window.copied = [];
        if (navigator.clipboard) navigator.clipboard.writeText = async (text) => { window.copied.push(text); };
    });
    await openInvite(page, baseURL, `/invite#${secret}`);
    await expectInvited(page);
    await expect.poll(() => secretsInPage(page, secrets), { message: 'the page, before Accept' }).toEqual([]);

    // Escape does nothing here.
    await page.keyboard.press('Escape');
    await expect(page.locator('#inviteCard')).toBeVisible();

    await page.locator('#inviteAccept').click();
    const card = page.locator('#numberCard');
    await expect(card.getByRole('heading')).toHaveText('Your Account Number');
    await expect(page.locator('#tagline')).toHaveText('Your account is ready.');
    await expect(card.locator('#numberAdmin')).toBeHidden();
    const box = card.getByRole('textbox', { name: 'Account number' });
    await expect(box).toHaveValue(NUMBER_SHOWN);
    await expect(box).toHaveAttribute('readonly', '');
    await expect(card).toContainText("Save it somewhere safe. It won't be shown again.");
    // A password manager can keep it as this server's.
    await expect(box).toHaveAttribute('autocomplete', 'new-password');
    await expect(card.locator('input[autocomplete="username"]')).toHaveValue(new URL(baseURL).host);
    await expect(page.locator('#accountName')).toHaveText('Jordan');
    const number = await box.inputValue();
    expect(redeemRequests(server), 'redeems').toHaveLength(1);

    // Copy: a tick for 1.5 s, with the toast.
    const copy = card.getByRole('button', { name: 'Copy Number' });
    await watchCopy(copy);
    await copy.click();
    await expect(page.locator('#toast-host .toast-body').last()).toHaveText('Number copied.');
    await expectTicked(copy, 'Copy Number');
    if (await page.evaluate(() => Boolean(navigator.clipboard))) expect(await page.evaluate(() => window.copied)).toEqual([number]);

    // Continue: the home page, signed in.
    await card.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#codeCard')).toBeVisible();
    await expect(page.locator('#tagline')).toHaveText('Send files securely, or enter a sharing code to receive.');
    await expect(card).toBeHidden();
    await expect(page.locator('#accountBtn')).toBeFocused();
    await expect.poll(() => secretsInPage(page, secrets), { message: 'the page, once Continue' }).toEqual([]);
    const file = madeUpFile('Invited é.bin', 2_000, 11);
    secretsOf(page).addFiles([file]);
    await page.locator('#fileInput').setInputFiles([file]);
    await page.locator('#startBtn').click();
    await expect(page.locator('#shareLink')).toHaveValue(/^http/, { timeout: 30_000 });
    secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
    await expect(signInDialog(page)).toBeHidden();

    // A reload: signed out, and the number is nowhere.
    await page.reload();
    await expect(page.locator('#signInBtn')).toBeVisible();
    await expect(page.locator('#numberCard')).toBeHidden();
    await expect(page.locator('#inviteCard')).toBeHidden();
    await expect.poll(() => secretsInPage(page, secrets), { message: 'the page, reloaded' }).toEqual([]);
    expect(page.url()).toBe(`${baseURL}/`);
    // The number signs in.
    const res = await account.signIn(server, number);
    expect(res.status).toBe(201);
    secrets.addAccount(await res.json());
});

test("an invite's link isn't in the page's history, and one that couldn't be sent can be tried again", async ({ page, server, secrets, baseURL }) => {
    await openHome(page);
    const before = await page.evaluate(() => history.length);
    const secret = await newInvite(server, secrets, { name: 'Jordan' });
    await openInvite(page, baseURL, `/invite#${secret}`);
    expect(await page.evaluate(() => history.length), 'one more step of history than the home page').toBe(before + 1);

    await page.route('**/api/v4/account/redeem', (route) => route.abort());
    await page.locator('#inviteAccept').click();
    await expect(page.locator('#toast-host .toast-danger')).toHaveCount(1);
    await expect(page.locator('#inviteInvalidCard')).toBeHidden();
    await expect(page.locator('#inviteNotNow')).toBeEnabled();
    await page.unroute('**/api/v4/account/redeem');
    await page.locator('#inviteAccept').click();
    await expect(page.locator('#newNumber')).toHaveValue(NUMBER_SHOWN);
    await page.locator('#numberContinue').click();
    await expect(page.locator('#accountName')).toHaveText('Jordan');
});

test('a double-click on Accept leaves the number showing', async ({ page, server, secrets, baseURL }) => {
    await holdStep(page);
    await openInvite(page, baseURL, `/invite#${await newInvite(server, secrets)}`);
    const accept = await page.locator('#inviteAccept').boundingBox();
    // Near its corner, where Continue comes up.
    const at = { x: accept.x + accept.width - 6, y: accept.y + accept.height - 6 };
    await page.mouse.click(at.x, at.y);
    await expect(page.locator('#numberCard')).toBeVisible();
    const over = await page.locator('#numberContinue').boundingBox();
    expect([at.x > over.x && at.x < over.x + over.width, at.y > over.y && at.y < over.y + over.height], 'whether Continue is there').toEqual([true, true]);
    await page.mouse.click(at.x, at.y);
    await expect(page.locator('#numberContinue')).toBeDisabled();
    await page.evaluate(() => window.stepOver());
    await expect(page.locator('#numberContinue')).toBeEnabled();
    await expect(page.locator('#newNumber')).toHaveValue(NUMBER_SHOWN);
    await page.locator('#numberContinue').click();
    await expect(page.locator('#panels')).toBeVisible();
});

test('a double-click on Accept leaves Invite Invalid showing, and Continue then has the focus, unless it has moved on', async ({ page, baseURL }) => {
    await holdStep(page);
    // Mistyped, so it's refused at once, before the second click.
    await openInvite(page, baseURL, '/invite#not-an-invite');
    const accept = await page.locator('#inviteAccept').boundingBox();
    const at = { x: accept.x + accept.width - 6, y: accept.y + accept.height - 6 };
    await page.mouse.click(at.x, at.y);
    const invalid = page.locator('#inviteInvalidCard');
    await expect(invalid).toBeVisible();
    const next = page.locator('#inviteInvalidContinue');
    const over = await next.boundingBox();
    expect([at.x > over.x && at.x < over.x + over.width, at.y > over.y && at.y < over.y + over.height], 'whether Continue is there').toEqual([true, true]);
    await page.mouse.click(at.x, at.y);
    await expect(invalid).toBeVisible();
    await expect(next).toBeDisabled();
    await page.evaluate(() => window.stepOver());
    await expect(next).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#signInBtn')).toBeFocused();

    // Moved on meanwhile: left where it is.
    await openInvite(page, baseURL, '/invite#not-an-invite');
    await page.locator('#inviteAccept').click();
    await expect(next).toBeDisabled();
    await page.locator('#signInBtn').focus();
    await page.evaluate(() => window.stepOver());
    await expect(next).toBeEnabled();
    await expect(page.locator('#signInBtn')).toBeFocused();
});

test("an admin's invite says so", async ({ page, server, secrets, baseURL }) => {
    const path = await firstAdminPath(server, secrets);
    await openInvite(page, baseURL, path);
    await page.locator('#inviteAccept').click();
    await expect(page.locator('#numberAdmin')).toHaveText("You're an admin of this server.");
    await page.locator('#numberContinue').click();
    await page.locator('#accountBtn').click();
    await expect(page.locator('#accountSignedInAs')).toHaveText('Signed in as an admin');
});

test('a used invite says so only after Accept, and a mistyped one without sending it', async ({ page, server, secrets, baseURL }) => {
    const used = await newInvite(server, secrets);
    secrets.addAccount(await (await account.redeem(server, used)).json());
    const before = redeemRequests(server).length;

    await openInvite(page, baseURL, `/invite#${used}`);
    await expectInvited(page);
    await expect(page.locator('#tagline')).toHaveText('This link is an invite.');
    await page.locator('#inviteAccept').click();
    const invalid = page.locator('#inviteInvalidCard');
    await expect(invalid.getByRole('heading')).toHaveText('Invite Invalid');
    await expect(invalid).toContainText('Ask for a new one.');
    await expect(page.locator('#tagline')).toHaveText("This link can't be used.");
    await expect(page.locator('#inviteCard')).toBeHidden();
    await expect(invalid.getByRole('button', { name: 'Continue' })).toBeFocused();
    expect(redeemRequests(server), 'redeems').toHaveLength(before + 1);
    await invalid.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#signInBtn')).toBeVisible();

    // Mistyped: refused before anything is sent.
    await openInvite(page, baseURL, '/invite#not-an-invite');
    await page.locator('#inviteAccept').click();
    await expect(invalid).toBeVisible();
    expect(redeemRequests(server), 'redeems').toHaveLength(before + 1);
});

test('Not Now goes home, signed out, with nothing sent', async ({ page, server, secrets, baseURL }) => {
    const secret = await newInvite(server, secrets);
    await openInvite(page, baseURL, `/invite#${secret}`);
    await page.locator('#inviteNotNow').click();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#tagline')).toHaveText('Send files securely, or enter a sharing code to receive.');
    await expect(page.locator('#inviteCard')).toBeHidden();
    await expect(page.locator('#signInBtn')).toBeVisible();
    expect(redeemRequests(server), 'redeems').toEqual([]);
    // The invite still works.
    await openHome(page);
    await openInvite(page, baseURL, `/invite#${secret}`);
    await page.locator('#inviteAccept').click();
    await expect(page.locator('#newNumber')).toHaveValue(NUMBER_SHOWN);
});

for (const path of ['/invite/', '/Invite', '/INVITE/']) {
    test(`a link to ${path} opens the invite view, and leaves the address bar at once`, async ({ page, server, secrets, baseURL }) => {
        const secret = await newInvite(server, secrets);
        await openInvite(page, baseURL, `${path}#${secret}`);
        await expectInvited(page);
        await page.locator('#inviteAccept').click();
        await expect(page.locator('#newNumber')).toHaveValue(NUMBER_SHOWN);
        expect(redeemRequests(server), 'redeems').toHaveLength(1);
    });
}

test('Accept while signed in replaces that sign-in, and signs it out on the server', async ({ page, server, secrets, baseURL }) => {
    const sam = await newAccount(server, secrets, { name: 'Sam' });
    const secret = await newInvite(server, secrets, { name: 'Jordan' });
    await openInvite(page, baseURL, `/invite#${secret}`);
    const answered = page.waitForResponse((r) => r.url().endsWith('/api/v4/account/sign-in'));
    await signInFromCorner(page, sam.number);
    const { token } = await (await answered).json();
    await expect(page.locator('#accountName')).toHaveText('Sam');

    await page.locator('#inviteAccept').click();
    await expect(page.locator('#newNumber')).toHaveValue(NUMBER_SHOWN);
    await expect(page.locator('#accountName')).toHaveText('Jordan');
    await expect.poll(async () => (await account.who(server, { Authorization: `Bearer ${token}` })).status, "Sam's token, once replaced").toBe(401);
});

test.describe('over plain HTTP from another machine', () => {
    test('Accept asks first, and Cancel sends nothing', async ({ page, server, secrets, lanOrigin }) => {
        const secret = await newInvite(server, secrets);
        await openInvite(page, lanOrigin, `${lanOrigin}/invite#${secret}`);
        const warning = page.getByRole('dialog', { name: 'Connection Not Secure' });

        await page.locator('#inviteAccept').click();
        await expect(warning).toBeVisible();
        await expect(warning.locator('#plainHttpText')).toHaveText('Someone on this network could change this page to read your account number.');
        await expect(warning.locator('.modal-footer button')).toHaveText(['Cancel', 'Sign In Anyway'], { useInnerText: true });
        await warning.getByRole('button', { name: 'Cancel' }).click();
        await expect(warning).toBeHidden();
        await expect(page.locator('#inviteCard')).toBeVisible();
        expect(redeemRequests(server), 'redeems after Cancel').toEqual([]);

        await page.locator('#inviteAccept').click();
        await warning.getByRole('button', { name: 'Sign In Anyway' }).click();
        await expect(page.locator('#newNumber')).toHaveValue(NUMBER_SHOWN);
        expect(redeemRequests(server), 'redeems').toHaveLength(1);
    });
});

test.describe('with accounts off', () => {
    test.use({ serverEnv: {} });

    test('an invite link is the not-found page', async ({ page }) => {
        const res = await page.goto('/invite#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
        expect(res.status()).toBe(404);
        await expect(page.locator('#inviteCard')).toHaveCount(0);
    });
});
