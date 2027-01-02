// The home page signed in, on a server with accounts on, where uploading and
// starting a direct send need a sign-in. The words are checked exactly.
//
// - Start Upload or Start Transfer while signed out opens Sign In first, with
//   its own first line; Cancel leaves the page as it was. Its one field is
//   marked for password managers, with the server's address as the username.
// - One sign-in covers every upload and direct send in the visit; a reload
//   asks again.
// - The corner shows Sign In, or once signed in the account's name (cut short
//   past 10rem, whole in its menu), or "Account".
// - Rotate Account Number asks first, shows the new number once with Copy, and
//   the page stays signed in; Sign Out signs out here and on the server.
// - Redeem Invite takes a whole link on this server, and the path the server's
//   log gives; an upload waiting for the sign-in starts once Continue is pressed.
// - Sign In and Redeem can't be pressed, and Enter does nothing, until there's
//   something in the box.
// - Every error shows in red in the help line's place, the field marked
//   invalid and the error said aloud.
// - Over plain HTTP, the corner's Sign In asks first, and an upload's warning
//   names the account number. A warning that named only the number doesn't
//   cover an upload.
//
// After each test, besides what every test checks, the number went only in a
// sign-in's body, an invite only in a redeem's, and a token only in
// Authorization headers (helpers/privacy.mjs).
import { madeUpFile } from '../helpers/files.mjs';
import { account, ACCOUNTS_ON, enterNumber, fieldLine, firstAdminPath, holdStep, MAX_FAILED_TRIES, menuItems, newAccount, newInvite, NO_SUCH_NUMBER, NUMBER_SHOWN, openHome, openMenu, recordSelections, redeemRequests, secretsInPage, signInDialog, signInFromCorner, signInRequests, withAccounts } from '../helpers/accounts.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expectTicked, watchCopy } from '../helpers/copy-press.mjs';
import { expect, test } from '../helpers/test.mjs';
import { DIRECT_LINK } from '../helpers/webui.mjs';

test.use({ serverEnv: ACCOUNTS_ON });

const SIGN_IN_HELP = 'An account number is 16 digits.';
const REDEEM_HELP = 'Paste the link you were sent.';
const SIGN_IN_FIELD = { input: 'signInNumber', help: 'signInHelp', alert: 'signInAlert' };
const REDEEM_FIELD = { input: 'redeemLink', help: 'redeemHelp', alert: 'redeemAlert' };

/** Choose files and press Start Upload, on the page as it is. */
async function startUpload(page, name, seed) {
    const file = madeUpFile(name, 2_000, seed);
    secretsOf(page).addFiles([file]);
    await page.locator('#fileInput').setInputFiles([file]);
    await page.locator('#startBtn').click();
}

/** The upload's share card, done. */
async function expectUploaded(page) {
    await expect(page.locator('#shareCard')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#shareTitle')).toHaveText('Upload Complete');
    await expect(page.locator('#shareLink')).toHaveValue(/^http/);
    secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
}

/** The Sign In dialog's first line: hidden when there's none. */
async function expectFirstLine(page, line) {
    const reason = signInDialog(page).locator('#signInReason');
    if (line) await expect(reason).toHaveText(line);
    else await expect(reason).toBeHidden();
}

test('an upload asks for the number first; one sign-in covers several uploads and a direct send; a reload asks again', async ({ page, server, secrets, baseURL }) => {
    const sam = await newAccount(server, secrets, { name: 'Sam' });
    await openHome(page);
    await expect(page.locator('#signInBtn')).toHaveAccessibleName('Sign In');
    await expect(page.locator('#accountBtn')).toBeHidden();

    // Signed out, Start Upload opens Sign In first, and Cancel leaves the page as it was.
    await startUpload(page, 'First é.bin', 1);
    const dialog = signInDialog(page);
    await expect(dialog).toBeVisible();
    await expectFirstLine(page, 'Sign in to start your upload.');
    const field = dialog.getByLabel('Account number');
    await expect(field).toHaveAttribute('type', 'password');
    await expect(field).toHaveAttribute('autocomplete', 'current-password');
    await expect(dialog.locator('#signInServer')).toHaveAttribute('autocomplete', 'username');
    await expect(dialog.locator('#signInServer')).toHaveValue(new URL(baseURL).host);
    await expect(dialog.locator('#signInHelp')).toHaveText(SIGN_IN_HELP);
    await expect(dialog.locator('.modal-footer button')).toHaveText(['Redeem Invite', 'Cancel', 'Sign In'], { useInnerText: true });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#startBtn')).toBeFocused();
    expect(server.requests().filter((r) => r.url.startsWith('/api/v4/upload')), 'upload requests after Cancel').toEqual([]);

    // Show Number shows it, and Hide Number hides it again.
    await page.locator('#startBtn').click();
    await expect(dialog).toBeVisible();
    await field.fill(sam.number);
    await dialog.getByRole('button', { name: 'Show Number' }).click();
    await expect(field).toHaveAttribute('type', 'text');
    await dialog.getByRole('button', { name: 'Hide Number' }).click();
    await expect(field).toHaveAttribute('type', 'password');

    // Signing in starts the upload, and the corner shows the name.
    await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expectUploaded(page);
    await expect(page.locator('#accountName')).toHaveText('Sam');
    expect(signInRequests(server)).toHaveLength(1);

    // Another upload, and a direct send, in the same visit: nobody asks again.
    await page.locator('#newUpload').click();
    await startUpload(page, 'Second é.bin', 2);
    await expectUploaded(page);
    await page.locator('#newUpload').click();
    // Playwright's WebKit on Windows has no RTCPeerConnection, so no direct send.
    if (await page.evaluate(() => typeof window.RTCPeerConnection === 'function')) {
        await page.locator('#modeP2P').click();
        await startUpload(page, 'Sent é.bin', 3);
        await expect(page.locator('#p2pLink')).toHaveValue(DIRECT_LINK, { timeout: 15_000 });
        secretsOf(page).addLink(await page.locator('#p2pLink').inputValue());
        secretsOf(page).addCode(await page.locator('#p2pCode').innerText());
        await expect(dialog).toBeHidden();
        await page.locator('#cancelP2P').click();
        await expect(page.locator('#panels')).toBeVisible();
    }
    expect(signInRequests(server), 'sign-ins in the visit').toHaveLength(1);

    // A reload has forgotten the sign-in.
    await page.reload();
    await expect(page.locator('#signInBtn')).toBeVisible();
    await expect(page.locator('#accountBtn')).toBeHidden();
    await page.locator('#modeStandard').click();
    await startUpload(page, 'Third é.bin', 4);
    await expect(dialog).toBeVisible();
    await expectFirstLine(page, 'Sign in to start your upload.');
    await enterNumber(page, sam.number);
    await expectUploaded(page);
    expect(signInRequests(server)).toHaveLength(2);
});

test('a direct send while signed out asks first, with its own line', async ({ page, server, secrets, browserName }) => {
    test.skip(browserName === 'webkit' && process.platform === 'win32', "Playwright's WebKit on Windows has no RTCPeerConnection");
    const { number } = await newAccount(server, secrets);
    await openHome(page);
    await page.locator('#modeP2P').click();
    await startUpload(page, 'Direct é.bin', 5);
    await expect(signInDialog(page)).toBeVisible();
    await expectFirstLine(page, 'Sign in to start sending.');
    await signInDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#p2pWaitCard')).toBeHidden();

    await page.locator('#startBtn').click();
    await enterNumber(page, number);
    await expect(page.locator('#p2pLink')).toHaveValue(DIRECT_LINK, { timeout: 15_000 });
    secretsOf(page).addLink(await page.locator('#p2pLink').inputValue());
    secretsOf(page).addCode(await page.locator('#p2pCode').innerText());
    await page.locator('#cancelP2P').click();
});

test('the corner shows the name, cut short past 10rem and whole in its menu, or "Account"', async ({ page, server, secrets }) => {
    const long = await newAccount(server, secrets, { name: 'Alexandra at the Northern Design Studio' });
    const unnamed = await newAccount(server, secrets);
    const admin = await newAccount(server, secrets, { role: 'admin' });
    await openHome(page);

    // From the corner, Sign In has no first line.
    await page.locator('#signInBtn').click();
    await expectFirstLine(page, '');
    await enterNumber(page, long.number);
    await expect(page.locator('#accountName')).toHaveText('Alexandra at the Northern Design Studio');
    await expect(page.locator('#accountBtn')).toBeFocused();
    const cut = await page.locator('#accountName').evaluate((el) => ({
        width: el.getBoundingClientRect().width,
        rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
        cut: el.scrollWidth > el.clientWidth,
        ellipsis: getComputedStyle(el).textOverflow,
    }));
    expect(cut.width, 'the name in the corner, in px').toBeLessThanOrEqual(10 * cut.rem + 0.5);
    expect(cut, 'the name in the corner').toMatchObject({ cut: true, ellipsis: 'ellipsis' });
    await openMenu(page);
    await expect(page.locator('#accountSignedInAs')).toHaveText('Signed in as Alexandra at the Northern Design Studio');
    expect(await menuItems(page)).toEqual(['Rotate Account Number', 'Sign Out']);
    // Its items are reached with the arrow keys, and Escape closes it, back on its button.
    await expect(page.getByRole('menuitem', { name: 'Rotate Account Number' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Sign Out' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Rotate Account Number' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(page.locator('#accountBtn')).toBeFocused();
    await expect(page.locator('#accountBtn')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#panels')).toBeVisible();

    // With no name: "Account", and the menu says who without one.
    for (const [who, line] of [[unnamed, 'Signed in'], [admin, 'Signed in as an admin']]) {
        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Sign Out' }).click();
        await signInFromCorner(page, who.number);
        await expect(page.locator('#accountName')).toHaveText('Account');
        await openMenu(page);
        await expect(page.locator('#accountSignedInAs')).toHaveText(line);
        // A click elsewhere closes it.
        await page.locator('#tagline').click();
        await expect(page.getByRole('menu')).toBeHidden();
    }
});

test("the account menu's keys leave no error, each going where it should", async ({ page, server, secrets }) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    /** No error, given the moment after a key in which one is told. */
    const expectNoError = async (key) => {
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
        expect(errors, `the page's errors after ${key}`).toEqual([]);
    };
    const { number } = await newAccount(server, secrets);
    await openHome(page);
    await signInFromCorner(page, number);
    const button = page.locator('#accountBtn');
    const rotate = page.getByRole('menuitem', { name: 'Rotate Account Number' });
    const signOut = page.getByRole('menuitem', { name: 'Sign Out' });

    await openMenu(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(button).toBeFocused();
    await expectNoError('Escape');

    await openMenu(page);
    for (const [key, item] of [['ArrowDown', signOut], ['ArrowUp', rotate], ['End', signOut], ['Home', rotate]]) {
        await page.keyboard.press(key);
        await expect(item, `after ${key}`).toBeFocused();
        await expectNoError(key);
    }
});

test('Rotate Account Number asks first and shows the new number once, and the page stays signed in', async ({ page, server, secrets }) => {
    const old = await newAccount(server, secrets, { name: 'Sam' });
    await page.addInitScript(() => {
        // What's copied, as the page gives it to the clipboard.
        window.copied = [];
        if (navigator.clipboard) navigator.clipboard.writeText = async (text) => { window.copied.push(text); };
    });
    await openHome(page);
    await signInFromCorner(page, old.number);

    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
    const dialog = page.getByRole('dialog', { name: 'Rotate Account Number?' });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#rotateAsk')).toHaveText('Your old number stops working. Your other devices are signed out.');
    await expect(dialog.locator('#rotateAskButtons button')).toHaveText(['Cancel', 'Rotate'], { useInnerText: true });
    // Cancel changes nothing.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    expect(server.requests().filter((r) => r.url === '/api/v4/account/number'), 'rotations after Cancel').toEqual([]);

    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
    await dialog.getByRole('button', { name: 'Rotate' }).click();
    const shown = page.getByRole('dialog', { name: 'Your Account Number' });
    await expect(shown.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
    await expect(shown.getByText("Save it somewhere safe. It won't be shown again.")).toBeVisible();
    await expect(shown.locator('#rotateNumber')).toHaveAttribute('autocomplete', 'new-password');
    const number = await shown.locator('#rotateNumber').inputValue();

    // Copy Number: a tick for 1.5 s, with the toast.
    const copy = shown.getByRole('button', { name: 'Copy Number' });
    await watchCopy(copy);
    await copy.click();
    await expect(page.locator('#toast-host .toast-body').last()).toHaveText('Number copied.');
    await expectTicked(copy, 'Copy Number');
    if (await page.evaluate(() => Boolean(navigator.clipboard))) expect(await page.evaluate(() => window.copied)).toEqual([number]);

    await shown.getByRole('button', { name: 'Done' }).click();
    await expect(shown).toBeHidden();
    await expect.poll(() => secretsInPage(page, secrets), { message: 'the page, once Done' }).toEqual([]);

    // The old number no longer signs in, and the new one does.
    expect((await account.signIn(server, old.number)).status, 'signing in with the old number').toBe(401);
    expect((await account.who(server, { Authorization: `Bearer ${old.token}` })).status, "the old number's other sign-in").toBe(401);
    // This page is still signed in: an upload goes without asking.
    await startUpload(page, 'After rotating é.bin', 6);
    await expectUploaded(page);
    await expect(signInDialog(page)).toBeHidden();
    const res = await account.signIn(server, number);
    expect(res.status, 'signing in with the new number').toBe(201);
    secrets.addAccount(await res.json());
});

test('Sign Out signs out here and on the server', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Sam' });
    await openHome(page);
    const answered = page.waitForResponse((r) => r.url().endsWith('/api/v4/account/sign-in'));
    await signInFromCorner(page, number);
    const { token } = await (await answered).json();
    expect((await account.who(server, { Authorization: `Bearer ${token}` })).status).toBe(200);

    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Sign Out' }).click();
    await expect(page.locator('#toast-host .toast-body').last()).toHaveText('Signed out.');
    await expect(page.locator('#signInBtn')).toBeVisible();
    await expect(page.locator('#signInBtn')).toBeFocused();
    await expect(page.locator('#accountBtn')).toBeHidden();
    await expect.poll(async () => (await account.who(server, { Authorization: `Bearer ${token}` })).status, 'the token, once signed out').toBe(401);

    // An upload asks again.
    await startUpload(page, 'Signed out é.bin', 7);
    await expect(signInDialog(page)).toBeVisible();
});

test('Redeem Invite takes a whole link, and the path in the server\'s log, and an upload waiting starts after Continue', async ({ page, server, secrets, baseURL }) => {
    const secret = await newInvite(server, secrets, { name: 'Jordan' });
    await openHome(page);

    // From an upload, signed out: Sign In, then Redeem Invite.
    await startUpload(page, 'Redeemed é.bin', 8);
    await signInDialog(page).getByRole('button', { name: 'Redeem Invite' }).click();
    const dialog = page.getByRole('dialog', { name: 'Redeem Invite' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Invite link')).toBeFocused();
    await expect(dialog.locator('#redeemHelp')).toHaveText(REDEEM_HELP);
    await expect(dialog.locator('.modal-footer button')).toHaveText(['Cancel', 'Redeem'], { useInnerText: true });
    await dialog.getByLabel('Invite link').fill(`${baseURL}/invite#${secret}`);
    await dialog.getByRole('button', { name: 'Redeem' }).click();

    // The number, once, in the invite view; the upload waits for Continue.
    const card = page.locator('#numberCard');
    await expect(card.getByRole('heading')).toHaveText('Your Account Number');
    await expect(card.locator('#newNumber')).toHaveValue(NUMBER_SHOWN);
    await expect(card.locator('#numberAdmin')).toBeHidden();
    await expect(page.locator('#panels')).toBeHidden();
    await expect(page.locator('#accountName')).toHaveText('Jordan');
    expect(server.requests().filter((r) => r.url === '/api/v4/uploads'), 'uploads started before Continue').toEqual([]);
    await card.getByRole('button', { name: 'Continue' }).click();
    await expectUploaded(page);
    await expect.poll(() => secretsInPage(page, secrets), { message: 'the page, once Continue' }).toEqual([]);

    // The path from the log: the first admin.
    const path = await firstAdminPath(server, secrets);
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Sign Out' }).click();
    await page.locator('#signInBtn').click();
    await signInDialog(page).getByRole('button', { name: 'Redeem Invite' }).click();
    await dialog.getByLabel('Invite link').fill(path);
    await dialog.getByRole('button', { name: 'Redeem' }).click();
    await expect(card.locator('#numberAdmin')).toHaveText("You're an admin of this server.");
    await card.getByRole('button', { name: 'Continue' }).click();
    // Back to the card it left: the finished upload's.
    await expect(page.locator('#shareCard')).toBeVisible();
    await openMenu(page);
    await expect(page.locator('#accountSignedInAs')).toHaveText('Signed in as an admin');
    expect(redeemRequests(server), 'redeems from the page').toHaveLength(2);
});

test("every error says what's wrong in the help line's place, marked invalid and said aloud", async ({ page, server, secrets, baseURL }) => {
    const used = await newInvite(server, secrets);
    secrets.addAccount(await (await account.redeem(server, used)).json());
    const disabled = await newAccount(server, secrets, { name: 'Off' });
    await withAccounts(server, (accounts) => {
        const { id } = accounts.listAccounts().find((a) => a.name === 'Off');
        accounts.changeAccount(id, { disabled: true });
    });
    await openHome(page);

    const expectError = async (ids, text) => {
        await expect.poll(() => fieldLine(page, ids), { message: text }).toEqual({ text, red: true, invalid: true, describedBy: true, said: text });
    };
    const expectHelp = async (ids, text) => {
        await expect.poll(() => fieldLine(page, ids), { message: text }).toEqual({ text, red: false, invalid: false, describedBy: true, said: '' });
    };

    // Redeem Invite: a link to another server is refused before anything is sent.
    await page.locator('#signInBtn').click();
    await signInDialog(page).getByRole('button', { name: 'Redeem Invite' }).click();
    const redeem = page.getByRole('dialog', { name: 'Redeem Invite' });
    const link = redeem.getByLabel('Invite link');
    const redeemsBefore = redeemRequests(server).length;
    await link.fill(`https://elsewhere.example/invite#${used}`);
    await redeem.getByRole('button', { name: 'Redeem' }).click();
    await expectError(REDEEM_FIELD, "That isn't an invite link for this server.");
    expect(redeemRequests(server), 'redeems sent').toHaveLength(redeemsBefore);
    // Typing clears it.
    await link.fill(`${baseURL}/invite#${used}`);
    await expectHelp(REDEEM_FIELD, REDEEM_HELP);
    await redeem.getByRole('button', { name: 'Redeem' }).click();
    await expectError(REDEEM_FIELD, 'This invite is invalid. Ask for a new one.');
    await expect(link).toBeFocused();
    await redeem.getByRole('button', { name: 'Cancel' }).click();
    await expect(redeem).toBeHidden();

    // Sign In: a number that isn't 16 digits, before anything is sent.
    await page.locator('#signInBtn').click();
    const field = signInDialog(page).getByLabel('Account number');
    await field.fill('1234 5678');
    await signInDialog(page).getByRole('button', { name: 'Sign In', exact: true }).click();
    await expectError(SIGN_IN_FIELD, SIGN_IN_HELP);
    expect(signInRequests(server), 'sign-ins sent').toEqual([]);
    await field.fill(NO_SUCH_NUMBER);
    await expectHelp(SIGN_IN_FIELD, SIGN_IN_HELP);
    await signInDialog(page).getByRole('button', { name: 'Sign In', exact: true }).click();
    await expectError(SIGN_IN_FIELD, 'No account has that number.');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(NO_SUCH_NUMBER);
    await field.fill(disabled.number);
    await signInDialog(page).getByRole('button', { name: 'Sign In', exact: true }).click();
    await expectError(SIGN_IN_FIELD, "This account is disabled. Ask the server's admin.");

    // Too many: the address has failed as often as it may.
    for (let i = 0; i < MAX_FAILED_TRIES; i++) {
        if ((await account.signIn(server, NO_SUCH_NUMBER)).status === 429) break;
    }
    await field.fill(NO_SUCH_NUMBER);
    await signInDialog(page).getByRole('button', { name: 'Sign In', exact: true }).click();
    await expectError(SIGN_IN_FIELD, 'Too many attempts. Try again in 15 minutes.');
    // Redeem Invite says the same.
    await signInDialog(page).getByRole('button', { name: 'Redeem Invite' }).click();
    await link.fill(`${baseURL}/invite#${used}`);
    await redeem.getByRole('button', { name: 'Redeem' }).click();
    await expectError(REDEEM_FIELD, 'Too many attempts. Try again in 15 minutes.');
    // Once the dialogs have gone, nothing in the page holds what was typed in them.
    await redeem.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => secretsInPage(page, secrets), { message: 'the page, once the dialog has gone' }).toEqual([]);
});

for (const { name, field: ids, go, wrong, error, sent, open } of [
    {
        name: 'Sign In', field: SIGN_IN_FIELD, go: '#signInGo', wrong: '1234', error: SIGN_IN_HELP, sent: '**/api/v4/account/sign-in',
        open: async (page) => { await page.locator('#signInBtn').click(); },
    },
    {
        name: 'Redeem', field: REDEEM_FIELD, go: '#redeemGo', wrong: 'https://elsewhere.example/invite', error: "That isn't an invite link for this server.", sent: '**/api/v4/account/redeem',
        open: async (page) => {
            await page.locator('#signInBtn').click();
            await signInDialog(page).getByRole('button', { name: 'Redeem Invite' }).click();
        },
    },
]) {
    test(`${name} can't be pressed until its box has something in it, and Enter does nothing`, async ({ page }) => {
        await openHome(page);
        const button = page.locator(go);
        const field = page.locator(`#${ids.input}`);
        const help = (await fieldLine(page, ids)).text;
        const expectOff = async (what) => {
            await expect(button, what).toBeDisabled();
            await field.press('Enter');
            expect(await fieldLine(page, ids), `${what}, after Enter`).toMatchObject({ text: help, red: false, invalid: false, said: '' });
            await expect(button, `${what}, after Enter`).toHaveText(name);
        };

        await open(page);
        await expect(field).toBeFocused();
        await expect(field).toHaveAttribute('required');
        // Said outright, so no browser tells a screen reader that the empty box is wrong.
        await expect(field).toHaveAttribute('aria-invalid', 'false');
        await expectOff('opened');
        await field.fill('   ');
        await expectOff('only spaces');

        // A wrong value can be pressed, and says what's wrong. So can it again.
        await field.fill(wrong);
        await expect(button).toBeEnabled();
        await button.click();
        await expect.poll(() => fieldLine(page, ids)).toMatchObject({ text: error, red: true, invalid: true, said: error });
        await expect(button).toBeEnabled();
        await field.fill('');
        await expectOff('emptied');

        // Opened again after something was typed in it.
        await field.fill(wrong);
        await expect(button).toBeEnabled();
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(dialog).toBeHidden();
        await open(page);
        await expect(field).toBeFocused();
        await expectOff('opened again');

        // Filled by something that says only that it changed, as some password managers might.
        await field.evaluate((el, value) => {
            el.value = value;
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }, wrong);
        await expect(button).toBeEnabled();

        // Emptied by something else, such as a password manager, while it was busy.
        let answer;
        await page.route(sent, (route) => { answer = () => route.abort(); });
        await field.fill(name === 'Redeem' ? `${new URL(page.url()).origin}/invite#${'A'.repeat(43)}` : NO_SUCH_NUMBER);
        await button.click();
        await expect.poll(() => Boolean(answer)).toBe(true);
        await field.evaluate((el) => {
            el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await expect(button).toBeDisabled();
        answer();
        await expect(button).toHaveText(name);
        await expect(button, 'no longer busy, and empty').toBeDisabled();
    });
}

test('a double-click on Rotate leaves the new number showing', async ({ page, server, secrets }) => {
    await holdStep(page);
    const { number } = await newAccount(server, secrets, { name: 'Sam' });
    await openHome(page);
    await signInFromCorner(page, number);
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
    await expect(page.locator('#rotateGo')).toBeFocused();
    await page.evaluate(() => {
        window.closes = 0;
        document.addEventListener('hide.bs.modal', () => { window.closes += 1; });
    });
    const { x, y, width, height } = await page.locator('#rotateGo').boundingBox();
    await page.mouse.click(x + width / 2, y + height / 2);
    await expect(page.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
    // The second click, at once, where Done has come up.
    expect(await page.evaluate(([px, py]) => document.elementsFromPoint(px, py).some((el) => el.id === 'rotateShowButtons'), [x + width / 2, y + height / 2])).toBe(true);
    await page.mouse.click(x + width / 2, y + height / 2);
    expect(await page.evaluate(() => window.closes), 'times the dialog was closed').toBe(0);
    await expect(page.locator('#rotateDone')).toBeDisabled();
    await page.evaluate(() => window.stepOver());
    await expect(page.locator('#rotateDone')).toBeEnabled();
    await expect(page.locator('#rotateNumber')).toBeVisible();
    await expect(page.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
    await page.locator('#rotateDone').click();
    await expect(page.locator('#rotateModal')).toBeHidden();
});

test.describe('over plain HTTP from another machine', () => {
    const WARNING = 'Connection Not Secure';

    test("Rotate Account Number's Copy copies the new number, with no clipboard API", async ({ page, server, secrets, lanOrigin }) => {
        const { number } = await newAccount(server, secrets, { name: 'Sam' });
        await recordSelections(page);
        await openHome(page, lanOrigin);
        await page.locator('#signInBtn').click();
        await page.locator('#confirmPlainHttp').click();
        await enterNumber(page, number);
        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
        await page.locator('#rotateGo').click();
        await expect(page.locator('#rotateNumber')).toHaveValue(NUMBER_SHOWN);
        await page.locator('#rotateCopy').click();
        await expect(page.locator('#toast-host .toast-body').last()).toHaveText('Number copied.');
        expect(await page.evaluate(() => window.selections)).toEqual([await page.locator('#rotateNumber').inputValue()]);
    });

    test("the corner's Sign In asks first, and an upload's warning names the account number", async ({ page, server, secrets, lanOrigin }) => {
        const { number } = await newAccount(server, secrets, { name: 'Sam' });
        await openHome(page, lanOrigin);
        const warning = page.getByRole('dialog', { name: WARNING });

        await page.locator('#signInBtn').click();
        await expect(warning).toBeVisible();
        await expect(warning.locator('#plainHttpText')).toHaveText('Someone on this network could change this page to read your account number.');
        await expect(warning.locator('.modal-footer button')).toHaveText(['Cancel', 'Sign In Anyway'], { useInnerText: true });
        await warning.getByRole('button', { name: 'Cancel' }).click();
        await expect(warning).toBeHidden();
        await expect(signInDialog(page)).toBeHidden();

        await page.locator('#signInBtn').click();
        await warning.getByRole('button', { name: 'Sign In Anyway' }).click();
        await enterNumber(page, number);
        await expect(page.locator('#accountName')).toHaveText('Sam');

        // That warning named only the number, so an upload still asks, about both.
        await startUpload(page, 'Signed in é.bin', 8);
        await expect(warning).toBeVisible();
        await expect(warning.locator('#plainHttpText')).toHaveText('Someone on this network could change this page to read your files and account number.');
        await warning.getByRole('button', { name: 'Upload Anyway' }).click();
        await expectUploaded(page);
        await expect(signInDialog(page)).toBeHidden();

        // A new visit: Start Upload's warning names both, then Sign In, asked once.
        await openHome(page, lanOrigin);
        await startUpload(page, 'Plain é.bin', 9);
        await expect(warning).toBeVisible();
        await expect(warning.locator('#plainHttpText')).toHaveText('Someone on this network could change this page to read your files and account number.');
        await expect(warning.locator('.modal-footer button')).toHaveText(['Cancel', 'Upload Anyway'], { useInnerText: true });
        await warning.getByRole('button', { name: 'Upload Anyway' }).click();
        await expectFirstLine(page, 'Sign in to start your upload.');
        await enterNumber(page, number);
        await expectUploaded(page);
        await expect(warning).toBeHidden();
    });
});
