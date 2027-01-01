// The home page's Accounts view, on a server with accounts on, for an admin
// signed in in the same visit. The words are checked exactly.
//
// - Accounts is in the account menu for an admin, never for a user. It lists
//   every account and every waiting invite, in place of the page's cards, which
//   are back as they were after Back; nothing it listed stays in the page.
// - New Invite makes a link that works once, with Copy and a QR code, shown
//   until its dialog closes; however it closes, the invite stays. Withdraw
//   stops one working.
// - Rename, Make Admin or Make User, Disable or Enable, and Remove each change
//   the account on the server. Admin invites the server withdraws with an admin
//   leave the list.
// - The last admin can't be made a user, disabled or removed.
// - An admin who disables or removes themself is signed out here; one who makes
//   themself a user has no Accounts any more.
// - An upload carries on behind the view.
// - A sign-in that has ended is asked for again, and the view opens after it.
// - With ACCOUNTS_ENABLE_WEB_ADMIN=false, neither the view nor its script is
//   served, while the admin routes still answer.
//
// After each test, besides what every test checks, an invite's secret reached
// the server only in a redeem's body, and nothing was stored (helpers/privacy.mjs).
import { runSql } from '../../../server/test/helpers/accounts.mjs';
import { account, ACCOUNTS_ON, enterNumber, firstAdminPath, holdStep, menuItems, newAccount, newInvite, openHome, openMenu, recordSelections, secretsInPage, signInDialog, signInFromCorner, withAccounts } from '../helpers/accounts.mjs';
import { madeUpFile } from '../helpers/files.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expectTicked, watchCopy } from '../helpers/copy-press.mjs';
import { expect, test } from '../helpers/test.mjs';

test.use({ serverEnv: ACCOUNTS_ON });

const LAST_ADMIN = 'A server needs at least one admin.';
const DAY_MS = 24 * 60 * 60_000;

/** Open the Accounts view from the menu, and wait for its lists. */
async function openAccounts(page) {
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Accounts' }).click();
    await expect(page.locator('#accountsLists')).toBeVisible();
}

/** The home page, signed in with `number`, with the Accounts view open. */
async function signedInToAccounts(page, number) {
    await openHome(page);
    await signInFromCorner(page, number);
    await openAccounts(page);
}

/** The row of the account or invite with exactly this name in one of the lists. */
const rowIn = (list) => (page, name) => page.locator(`${list} .acc-row`).filter({ has: page.getByText(name, { exact: true }).and(page.locator('.acc-name')) });
const accountRow = rowIn('#accountsList');
const inviteRow = rowIn('#invitesList');
const press = (row, name) => row.getByRole('button', { name, exact: true }).click();

/** A list's rows as they read: { name, tags, buttons }, by name. */
const rowsOf = (page, list) => page.locator(`${list} .acc-row`).evaluateAll((rows) => rows.map((row) => ({
    name: row.querySelector('.acc-name').textContent,
    tags: Array.from(row.querySelectorAll('.badge, .acc-meta'), (el) => el.textContent),
    buttons: Array.from(row.querySelectorAll('button'), (el) => el.textContent),
})).sort((a, b) => (a.name < b.name ? -1 : 1)));

/** What the server itself has: its accounts and its waiting invites, by name. */
const kept = (server) => withAccounts(server, (accounts) => {
    const byName = (list) => Object.fromEntries(list.map(({ role, name, disabled }) => [name ?? '', { role, disabled }]));
    return { accounts: byName(accounts.listAccounts()), invites: byName(accounts.listInvites()) };
});

const lastToast = (page) => page.locator('#toast-host .toast-body').last();
const lastDanger = (page) => page.locator('#toast-host .toast-danger .toast-body').last();
const adminRequests = (server, method, route) => server.requests().filter((r) => r.method === method && r.url === `/api/v4/admin${route}`);

/** Hold the page's requests to an admin route until the returned function is called, then let them go on, or answer them. */
async function hold(page, route, answer = (r) => r.continue()) {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route(`**/api/v4/admin${route}`, async (r) => { await held; await answer(r); });
    return release;
}

test('an admin opens Accounts from the menu: every account and invite, in place of the cards, and Back leaves nothing of them', async ({ page, server, secrets }) => {
    const will = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await newAccount(server, secrets, { name: 'Office scanner' });
    await newAccount(server, secrets);
    await newInvite(server, secrets, { name: 'Jordan' });
    await newInvite(server, secrets, { role: 'admin' });
    await withAccounts(server, (accounts) => accounts.changeAccount(accounts.listAccounts().find((a) => a.name === 'Office scanner').id, { disabled: true }));
    runSql(server, 'UPDATE invites SET expires_at = ? WHERE name IS NULL', Date.now() + 23.2 * 60 * 60_000);
    runSql(server, "UPDATE invites SET expires_at = ? WHERE name = 'Jordan'", Math.round(Date.now() + 6.2 * DAY_MS));

    await openHome(page);
    // A file chosen before is still chosen after.
    const file = madeUpFile('Chosen é.bin', 2_000, 21);
    secretsOf(page).addFiles([file]);
    await page.locator('#fileInput').setInputFiles([file]);
    await signInFromCorner(page, will.number);
    await openMenu(page);
    expect(await menuItems(page)).toEqual(['Accounts', 'Rotate Account Number', 'Sign Out']);
    await expect(page.getByRole('menuitem', { name: 'Accounts' })).toBeFocused();
    await page.keyboard.press('Enter');

    const card = page.locator('#accountsCard');
    await expect(page.locator('#accountsLists')).toBeVisible();
    await expect(card.getByRole('heading', { level: 2 })).toHaveText('Accounts');
    await expect(card.getByRole('heading', { level: 2 })).toBeFocused();
    await expect(card.getByRole('heading', { level: 3 })).toHaveText('Invites');
    await expect(card.getByRole('button', { name: 'Back' })).toBeVisible();
    await expect(card.getByRole('button', { name: 'New Invite' })).toBeVisible();
    for (const away of ['#panels', '#codeCard', '#accountsLoading', '#invitesNone']) await expect(page.locator(away), away).toBeHidden();
    await expect(page.locator('#tagline')).toHaveText("Manage this server's accounts and invites.");

    expect(await rowsOf(page, '#accountsList')).toEqual([
        { name: 'No name', tags: [], buttons: ['Rename', 'Make Admin', 'Disable', 'Remove'] },
        { name: 'Office scanner', tags: ['Disabled'], buttons: ['Rename', 'Make Admin', 'Enable', 'Remove'] },
        { name: 'Priya', tags: ['Admin'], buttons: ['Rename', 'Make User', 'Disable', 'Remove'] },
        { name: 'Will', tags: ['Admin', 'You'], buttons: ['Rename', 'Make User', 'Disable', 'Remove'] },
    ]);
    expect(await rowsOf(page, '#invitesList')).toEqual([
        { name: 'Jordan', tags: ['User', 'Ends in 6 days'], buttons: ['Withdraw'] },
        { name: 'No name', tags: ['Admin', 'Ends in 23 hours'], buttons: ['Withdraw'] },
    ]);
    // Alike buttons are told apart by the name they're described by.
    await expect(accountRow(page, 'Priya').getByRole('button', { name: 'Remove' })).toHaveAccessibleDescription('Priya');

    // Escape does nothing here, and Back shows the page as it was.
    await page.keyboard.press('Escape');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Back' }).click();
    await expect(card).toBeHidden();
    for (const shown of ['#panels', '#codeCard', '#tagline']) await expect(page.locator(shown), shown).toBeVisible();
    await expect(page.locator('#tagline')).toHaveText('Send files securely, or enter a sharing code to receive.');
    await expect(page.locator('#dzFileCount')).toBeVisible();
    await expect(page.locator('#dzFileCount')).toHaveText(/1 file selected/i);
    await expect(page.locator('#accountBtn')).toBeFocused();
    const html = await page.content();
    for (const name of ['Priya', 'Office scanner', 'Jordan']) expect(html, `the page, after Back, for ${name}`).not.toContain(name);
});

test('a user has no Accounts in the menu', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Sam' });
    await openHome(page);
    await signInFromCorner(page, number);
    await openMenu(page);
    expect(await menuItems(page)).toEqual(['Rotate Account Number', 'Sign Out']);
    // Nor in the way of its keys.
    await expect(page.getByRole('menuitem', { name: 'Rotate Account Number' })).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Rotate Account Number' })).toBeFocused();
});

test('New Invite gives a link that works once, with Copy and a QR code, and Withdraw stops one working', async ({ page, server, secrets, baseURL }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await page.addInitScript(() => {
        window.copied = [];
        if (navigator.clipboard) navigator.clipboard.writeText = async (text) => { window.copied.push(text); };
    });
    await signedInToAccounts(page, number);
    await expect(page.locator('#invitesNone')).toBeVisible();
    await expect(page.locator('#invitesNone')).toHaveText('No invites waiting.');

    await page.locator('#inviteNewBtn').click();
    const dialog = page.getByRole('dialog', { name: 'New Invite' });
    const name = dialog.getByLabel('Name (Optional)');
    await expect(name).toBeFocused();
    await expect(name).toHaveAccessibleDescription('Shown to them and to admins.');
    await expect(dialog.getByRole('radiogroup', { name: 'Role' })).toHaveAccessibleDescription('Admins can manage accounts.');
    await expect(dialog.getByRole('radio', { name: 'User' })).toBeChecked();
    await expect(dialog.locator('#inviteNewButtons button')).toHaveText(['Cancel', 'Make Invite']);
    // Cancel makes nothing.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('#inviteNewBtn')).toBeFocused();
    expect(adminRequests(server, 'POST', '/invites')).toEqual([]);

    // An admin's, with a name. The button says so while it's being made, and nothing closes the dialog.
    const release = await hold(page, '/invites');
    await page.locator('#inviteNewBtn').click();
    await expect(name).toBeFocused();
    await name.fill('  Alex é  ');
    await dialog.getByRole('radio', { name: 'Admin' }).check();
    await dialog.getByRole('button', { name: 'Make Invite' }).click();
    await expect(dialog.locator('#inviteNewGo')).toHaveText('Making Invite…');
    await expect(dialog.locator('#inviteNewGo')).toBeDisabled();
    await page.keyboard.press('Escape');
    release();
    const ready = page.getByRole('dialog', { name: 'Invite Ready' });
    await expect(ready).toBeVisible();
    await expect(ready.locator('#inviteReady')).toContainText('Send this link. It works once, within 7 days.');
    const box = ready.getByRole('textbox', { name: 'Invite link' });
    await expect(box).toHaveAttribute('readonly', '');
    const link = await box.inputValue();
    const secret = /#([A-Za-z0-9_-]{43})$/.exec(link)?.[1];
    expect(link, 'the link').toBe(`${baseURL}/invite#${secret}`);
    await expect.poll(() => [...secrets.invites], { message: "the invite's secret, noted" }).toContain(secret);
    await expect(ready.locator('#inviteReadyButtons button')).toHaveText(['Done']);

    const copy = ready.getByRole('button', { name: 'Copy Link' });
    await watchCopy(copy);
    await copy.click();
    await expect(lastToast(page)).toHaveText('Link copied.');
    await expectTicked(copy, 'Copy Link');
    if (await page.evaluate(() => Boolean(navigator.clipboard))) expect(await page.evaluate(() => window.copied)).toEqual([link]);

    // Its QR code takes Invite Ready's place, and gives it back.
    await ready.getByRole('button', { name: 'Show QR Code' }).click();
    const qr = page.getByRole('dialog', { name: 'Share via QR Code' });
    await expect(qr.locator('#qrCanvas svg')).toBeVisible();
    await expect(ready).toBeHidden();
    await qr.getByRole('button', { name: 'Close' }).click();
    await expect(ready).toBeVisible();
    await expect(qr).toBeHidden();
    await expect(box).toHaveValue(link);
    await expect(ready.getByRole('button', { name: 'Show QR Code' })).toBeFocused();
    await expect(page.locator('#qrCanvas > *'), 'the QR code, closed').toHaveCount(0);

    await ready.getByRole('button', { name: 'Done' }).click();
    await expect(page.locator('#inviteNewModal')).toBeHidden();
    await expect.poll(() => secretsInPage(page, secrets), { message: 'the page, once Done' }).toEqual([]);
    expect(await rowsOf(page, '#invitesList')).toEqual([{ name: 'Alex é', tags: ['Admin', 'Ends in 7 days'], buttons: ['Withdraw'] }]);

    // The link makes an admin called Alex é, once.
    const made = await account.redeem(server, secret);
    expect(made.status).toBe(201);
    const alex = await made.json();
    secrets.addAccount(alex);
    expect(alex).toMatchObject({ role: 'admin', name: 'Alex é' });
    expect((await account.redeem(server, secret)).status, 'redeeming it again').toBe(404);

    // Another, with no name; closed with its X, it's kept.
    await page.locator('#inviteNewBtn').click();
    await expect(name).toBeFocused();
    await expect(name).toHaveValue('');
    await expect(dialog.getByRole('radio', { name: 'User' })).toBeChecked();
    await dialog.getByRole('button', { name: 'Make Invite' }).click();
    await expect(ready).toBeVisible();
    const other = (await box.inputValue()).replace(/^.*#/, '');
    await ready.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('#inviteNewModal')).toBeHidden();
    await expect.poll(() => secretsInPage(page, secrets), { message: 'the page, once closed' }).toEqual([]);
    expect((await kept(server)).invites).toMatchObject({ '': { role: 'user' } });

    // Withdrawing one that has been used says so, and lists what there is.
    await press(inviteRow(page, 'Alex é'), 'Withdraw');
    await expect(lastDanger(page)).toHaveText('The server has no such invite.');
    await expect(inviteRow(page, 'Alex é')).toHaveCount(0);
    await expect(accountRow(page, 'Alex é')).toHaveCount(1);

    await press(inviteRow(page, 'No name'), 'Withdraw');
    await expect(lastToast(page)).toHaveText('Invite withdrawn.');
    await expect(page.locator('#invitesNone')).toBeVisible();
    await expect(page.locator('#invitesTitle')).toBeFocused();
    expect((await kept(server)).invites).toEqual({});
    expect((await account.redeem(server, other)).status, 'redeeming the withdrawn invite').toBe(404);
});

test("a double-click on Make Invite leaves its link showing, and the backdrop closes it after", async ({ page, server, secrets }) => {
    await holdStep(page);
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await signedInToAccounts(page, number);
    await page.locator('#inviteNewBtn').click();
    await expect(page.locator('#inviteNewName')).toBeFocused();
    await page.evaluate(() => {
        window.closes = 0;
        document.addEventListener('hide.bs.modal', () => { window.closes += 1; });
    });
    const { x, y, width, height } = await page.locator('#inviteNewGo').boundingBox();
    await page.mouse.click(x + width / 2, y + height / 2);
    await expect(page.locator('#inviteReady')).toBeVisible();
    // The second click, at once, where the shorter dialog has left its backdrop.
    expect(await page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.id, [x + width / 2, y + height / 2])).toBe('inviteNewModal');
    await page.mouse.click(x + width / 2, y + height / 2);
    expect(await page.evaluate(() => window.closes), 'times the dialog was closed').toBe(0);
    await expect(page.locator('#inviteReadyDone')).toBeDisabled();
    // On again a moment later, with the link still there.
    await page.evaluate(() => window.stepOver());
    await expect(page.locator('#inviteReadyDone')).toBeEnabled();
    await expect(page.locator('#inviteReadyLink')).toBeVisible();
    await expect(page.locator('#inviteReadyLink')).toHaveValue(/#[A-Za-z0-9_-]{43}$/);
    await page.mouse.click(x + width / 2, y + height / 2);
    await expect(page.locator('#inviteNewModal')).toBeHidden();
    await expect(inviteRow(page, 'No name')).toHaveCount(1);
});

test("a double-click's second press changes nothing in the lists", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will', role: 'admin' });
    await newInvite(server, secrets, { name: 'Ada' });
    await newInvite(server, secrets, { name: 'Bea' });
    await signedInToAccounts(page, number);
    const withdraw = page.getByRole('button', { name: 'Withdraw' });
    await expect(withdraw).toHaveCount(2);
    await withdraw.first().click();
    await expect(withdraw).toHaveCount(1);
    await expect(withdraw).toBeEnabled();
    await withdraw.scrollIntoViewIfNeeded();
    const { x, y, width, height } = await withdraw.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(500);
    await expect(withdraw).toHaveCount(1);
    expect(adminRequests(server, 'DELETE', '/invite')).toHaveLength(1);
});

test('an account is renamed, made an admin and a user, disabled, enabled and removed', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    const sam = await newAccount(server, secrets, { name: 'Sam' });
    await signedInToAccounts(page, number);

    // Rename: Cancel changes nothing, an empty name is none, and a tab pasted in is a space.
    const rename = page.getByRole('dialog', { name: 'Rename Account' });
    const name = rename.getByLabel('Name');
    const renameTo = async (from, to) => {
        await press(accountRow(page, from), 'Rename');
        await expect(name).toBeFocused();
        await expect(name).toHaveValue(from === 'No name' ? '' : from);
        await name.fill(to);
        await rename.getByRole('button', { name: 'Save' }).click();
        await expect(rename).toBeHidden();
    };
    await press(accountRow(page, 'Sam'), 'Rename');
    await expect(name).toBeFocused();
    await expect(name).toHaveAccessibleDescription('Up to 64 characters.');
    await expect(rename.locator('.modal-footer button')).toHaveText(['Cancel', 'Save']);
    await name.fill('Nobody');
    await rename.getByRole('button', { name: 'Cancel' }).click();
    await expect(rename).toBeHidden();
    await expect(accountRow(page, 'Sam').getByRole('button', { name: 'Rename' })).toBeFocused();
    expect(adminRequests(server, 'PATCH', '/account')).toEqual([]);
    await renameTo('Sam', '');
    await expect(accountRow(page, 'No name').getByRole('button', { name: 'Rename' })).toBeFocused();
    await renameTo('No name', 'Sam\tJones <b>é</b>');
    await renameTo('Sam Jones <b>é</b>', 'Sam');
    const row = accountRow(page, 'Sam');
    await expect(row).toHaveCount(1);
    expect((await kept(server)).accounts.Sam).toEqual({ role: 'user', disabled: false });

    await press(row, 'Make Admin');
    await expect(row.getByRole('button', { name: 'Make User' })).toBeFocused();
    await expect(row.locator('.badge')).toHaveText(['Admin']);
    expect((await kept(server)).accounts.Sam).toEqual({ role: 'admin', disabled: false });
    await press(row, 'Make User');
    await expect(row.getByRole('button', { name: 'Make Admin' })).toBeFocused();
    expect((await kept(server)).accounts.Sam).toEqual({ role: 'user', disabled: false });

    await press(row, 'Disable');
    await expect(row.locator('.badge')).toHaveText(['Disabled']);
    expect((await account.signIn(server, sam.number)).status, 'signing in, disabled').toBe(403);
    await press(row, 'Enable');
    await expect(row.locator('.badge')).toHaveCount(0);
    const again = await account.signIn(server, sam.number);
    expect(again.status, 'signing in, enabled').toBe(201);
    secrets.addAccount(await again.json());

    const remove = page.getByRole('dialog', { name: 'Remove This Account?' });
    await press(row, 'Remove');
    await expect(remove.locator('.modal-body')).toHaveText("Sam is signed out and can't sign in again.");
    await expect(remove.locator('.modal-footer button')).toHaveText(['Cancel', 'Remove']);
    await remove.getByRole('button', { name: 'Cancel' }).click();
    await expect(remove).toBeHidden();
    expect(adminRequests(server, 'DELETE', '/account')).toEqual([]);
    await press(row, 'Remove');
    await remove.getByRole('button', { name: 'Remove' }).click();
    await expect(row).toHaveCount(0);
    await expect(page.locator('#accountsTitle')).toBeFocused();
    expect(Object.keys((await kept(server)).accounts)).toEqual(['Will']);
    expect((await account.signIn(server, sam.number)).status, 'signing in, removed').toBe(401);

    // One with no name says so without one. Opened again, the view asks the server again.
    await newAccount(server, secrets);
    await page.locator('#accountsBack').click();
    await openAccounts(page);
    await press(accountRow(page, 'No name'), 'Remove');
    await expect(remove.locator('.modal-body')).toHaveText("This account is signed out and can't sign in again.");
});

test("the last admin can't be made a user, disabled or removed", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { name: 'Sam' });
    await signedInToAccounts(page, number);
    const row = accountRow(page, 'Will');
    for (const [i, name] of ['Make User', 'Disable', 'Remove'].entries()) {
        await press(row, name);
        if (name === 'Remove') await page.getByRole('dialog', { name: 'Remove Your Account?' }).getByRole('button', { name: 'Remove' }).click();
        await expect(page.locator('#toast-host .toast-danger')).toHaveCount(1);
        await expect(lastDanger(page)).toHaveText(LAST_ADMIN);
        await page.locator('#toast-host .toast-close').click();
        await expect(page.locator('#toast-host .toast-danger')).toHaveCount(0);
        await expect(page.locator('.modal.show')).toHaveCount(0);
        await expect(row.locator('.badge')).toHaveText(['Admin', 'You']);
        expect(adminRequests(server, 'PATCH', '/account').length + adminRequests(server, 'DELETE', '/account').length, name).toBe(i + 1);
    }
    expect((await kept(server)).accounts.Will).toEqual({ role: 'admin', disabled: false });
    await expect(page.locator('#accountName')).toHaveText('Will');
});

test('an admin who renames themself is renamed in the corner, and one who makes themself a user leaves the view', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await signedInToAccounts(page, number);
    await press(accountRow(page, 'Will'), 'Rename');
    await expect(page.locator('#renameName')).toBeFocused();
    await page.locator('#renameName').fill('William');
    // Enter saves too.
    await page.keyboard.press('Enter');
    await expect(accountRow(page, 'William').locator('.badge')).toHaveText(['Admin', 'You']);
    await expect(page.locator('#accountName')).toHaveText('William');

    await press(accountRow(page, 'William'), 'Make User');
    await expect(page.locator('#accountsCard')).toBeHidden();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#accountBtn')).toBeFocused();
    await openMenu(page);
    expect(await menuItems(page)).toEqual(['Rotate Account Number', 'Sign Out']);
    expect((await kept(server)).accounts.William.role).toBe('user');
});

for (const [how, name] of [['disables', 'Disable'], ['removes', 'Remove']]) {
    test(`an admin who ${how} themself is signed out`, async ({ page, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
        await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
        await signedInToAccounts(page, number);
        await press(accountRow(page, 'Will'), name);
        if (name === 'Remove') {
            const dialog = page.getByRole('dialog', { name: 'Remove Your Account?' });
            await expect(dialog.locator('.modal-body')).toHaveText("You're signed out at once.");
            await dialog.getByRole('button', { name: 'Remove' }).click();
        }
        await expect(page.locator('#signInBtn')).toBeVisible();
        await expect(page.locator('#signInBtn')).toBeFocused();
        await expect(page.locator('#accountsCard')).toBeHidden();
        await expect(page.locator('#panels')).toBeVisible();
        await expect(lastToast(page)).toHaveText('Signed out.');
        await expect(page.locator('.modal.show')).toHaveCount(0);
        expect((await account.signIn(server, number)).status).toBe(name === 'Remove' ? 401 : 403);
        expect(await page.content(), 'the page, signed out').not.toContain('Priya');
    });
}

test("admin invites the server withdraws with an admin leave the list, and users' stay", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await newInvite(server, secrets, { name: 'Jordan' });
    await signedInToAccounts(page, number);
    // Making someone an admin and enabling one, between them, withdraw none.
    for (const [name, back] of [['Make User', 'Make Admin'], ['Disable', 'Enable'], ['Remove', null]]) {
        await newInvite(server, secrets, { role: 'admin', name: 'Alex' });
        await page.locator('#accountsBack').click();
        await openAccounts(page);
        await expect(inviteRow(page, 'Alex')).toHaveCount(1);
        await press(accountRow(page, 'Priya'), name);
        if (name === 'Remove') await page.locator('#removeGo').click();
        await expect(inviteRow(page, 'Alex'), name).toHaveCount(0);
        await expect(inviteRow(page, 'Jordan'), name).toHaveCount(1);
        if (back) {
            await press(accountRow(page, 'Priya'), back);
            await expect(accountRow(page, 'Priya').getByRole('button', { name, exact: true })).toBeVisible();
        }
    }
});

test('a sign-in that has ended is asked for again, and the view opens after it', async ({ page, server, secrets }) => {
    const { number, token } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await signedInToAccounts(page, number);
    /** Rotate the number from another device, which ends this page's sign-in. */
    const rotate = async (with_) => {
        const rotated = await (await account.rotate(server, { Authorization: `Bearer ${with_}` })).json();
        secrets.addAccount(rotated);
        return rotated;
    };
    const rotated = await rotate(token);

    await page.locator('#inviteNewBtn').click();
    await expect(page.locator('#inviteNewName')).toBeFocused();
    await page.locator('#inviteNewGo').click();
    await expect(signInDialog(page).locator('#signInReason')).toHaveText('Your sign-in has expired. Sign in again to carry on.');
    await expect(page.locator('#inviteNewModal')).toBeHidden();
    await expect(page.locator('#accountsCard')).toBeHidden();
    await enterNumber(page, rotated.number);
    await expect(accountRow(page, 'Will')).toHaveCount(1);
    await expect(page.locator('#panels')).toBeHidden();
    expect((await kept(server)).invites).toEqual({});

    // Cancelled, it's the home page, signed out.
    await rotate(rotated.token);
    await press(accountRow(page, 'Will'), 'Disable');
    await signInDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(signInDialog(page)).toBeHidden();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#accountsCard')).toBeHidden();
    await expect(page.locator('#signInBtn')).toBeVisible();
});

test("a sign-in that has ended, asked for again and given a user's number, leaves the home page", async ({ page, server, secrets }) => {
    const { number, token } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    const sam = await newAccount(server, secrets, { name: 'Sam' });
    await signedInToAccounts(page, number);
    secrets.addAccount(await (await account.rotate(server, { Authorization: `Bearer ${token}` })).json());
    await press(accountRow(page, 'Sam'), 'Disable');
    await enterNumber(page, sam.number);
    await expect(signInDialog(page)).toBeHidden();
    await expect(page.locator('#accountName')).toHaveText('Sam');
    await expect(page.locator('#accountsCard')).toBeHidden();
    await expect(page.locator('#panels')).toBeVisible();
    // Looked for once: a toast goes by itself.
    expect(await page.locator('#toast-host .toast-danger').count(), 'what went wrong').toBe(0);
    expect(adminRequests(server, 'GET', '/accounts'), 'lists asked for').toHaveLength(1);
});

test("lists that can't be had again under Rotate Account Number close the view, and leave the focus on Copy", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await openHome(page);
    await signInFromCorner(page, number);
    let letGo;
    const held = new Promise((resolve) => { letGo = resolve; });
    let asked = 0;
    await page.route('**/api/v4/admin/accounts', async (route) => {
        // Asked for with the token Rotate replaces, then with nobody there to answer.
        if (++asked > 1) return route.abort();
        await held;
        return route.continue();
    });
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Accounts' }).click();
    await expect.poll(() => asked).toBe(1);
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
    await page.locator('#rotateGo').click();
    await expect(page.locator('#rotateNumber')).toHaveValue(/\d{4}$/);
    letGo();
    await expect.poll(() => asked).toBe(2);
    await expect(page.locator('#accountsCard')).toBeHidden();
    await expect(page.locator('#rotateCopy')).toBeFocused();
    await expect(page.locator('#rotateDone')).toBeEnabled();
    await page.locator('#rotateDone').click();
    await expect(page.locator('#rotateModal')).toBeHidden();
    await expect(page.locator('#accountBtn')).toBeFocused();
});

for (const [when, late] of [['has the new one', false], ["is waiting for Rotate's answer", true]]) {
    test(`a change sent with the token Rotate Account Number replaced asks for no sign-in: the page ${when}`, async ({ page, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
        await newAccount(server, secrets, { name: 'Sam' });
        await signedInToAccounts(page, number);
        const release = await hold(page, '/account');
        let letGo;
        let rotated = false;
        const held = new Promise((resolve) => { letGo = resolve; });
        await page.route('**/api/v4/account/number', async (route) => {
            const response = await route.fetch();
            rotated = true;
            await held;
            await route.fulfill({ response });
        });
        await press(accountRow(page, 'Sam'), 'Disable');
        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
        await page.locator('#rotateGo').click();
        await expect.poll(() => rotated).toBe(true);
        if (!late) {
            letGo();
            await expect(page.locator('#rotateNumber')).toHaveValue(/\d{4}$/);
        }
        const refused = page.waitForResponse((r) => r.request().method() === 'PATCH');
        release();
        expect((await refused).status()).toBe(401);
        await expect(page.locator('#accountBtn')).toBeVisible();
        letGo();
        await expect(page.locator('#rotateNumber')).toHaveValue(/\d{4}$/);
        await expect(page.locator('#rotateDone')).toBeEnabled();
        // The lists are had again under the dialog, whose Copy keeps the focus.
        await expect.poll(() => adminRequests(server, 'GET', '/accounts').length).toBe(2);
        await expect(page.locator('#rotateCopy')).toBeFocused();
        await page.locator('#rotateDone').click();
        await expect(page.locator('#rotateModal')).toBeHidden();
        // The change can be made.
        await expect(signInDialog(page)).toBeHidden();
        await expect(page.locator('#accountBtn')).toBeVisible();
        await expect(page.locator('#accountName')).toHaveText('Will');
        await press(accountRow(page, 'Sam'), 'Disable');
        await expect(accountRow(page, 'Sam').getByRole('button', { name: 'Enable' })).toBeVisible();
    });
}

test('what comes after Back shows nothing of the lists or an invite made, but a change that failed is said', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { name: 'Priya' });
    await openHome(page);
    await signInFromCorner(page, number);
    const accountsAsked = () => { void openMenu(page).then(() => page.getByRole('menuitem', { name: 'Accounts' }).click()); };
    /** Long enough for the page to show what it has been given, or told to. */
    const aMoment = () => page.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 200); }));
    /** Back, by script, as a dialog may be over it; then what was held is answered, and the page has had a moment with it. */
    const backThen = async (release, answered) => {
        await page.locator('#accountsBack').evaluate((button) => button.click());
        await expect(page.locator('#accountsCard')).toBeHidden();
        release();
        await answered;
        await aMoment();
    };

    const lists = await hold(page, '/accounts');
    const listed = page.waitForResponse('**/api/v4/admin/accounts');
    accountsAsked();
    await expect(page.locator('#accountsLoading')).toBeVisible();
    // No invite can be made until they're here.
    await page.locator('#inviteNewBtn').click();
    await aMoment();
    expect(await page.locator('#inviteNewModal').isVisible(), 'New Invite').toBe(false);
    await backThen(lists, listed);
    expect(await page.content()).not.toContain('Priya');
    await page.unroute('**/api/v4/admin/accounts');

    await openAccounts(page);
    const failing = await hold(page, '/account', (route) => route.abort());
    const failed = page.waitForEvent('requestfailed');
    await press(accountRow(page, 'Priya'), 'Disable');
    // Asked for again meanwhile, the lists wait too: one thing goes at a time.
    const before = adminRequests(server, 'GET', '/accounts').length;
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Accounts' }).click();
    await press(accountRow(page, 'Priya'), 'Make Admin');
    await backThen(failing, failed);
    await expect(page.locator('#toast-host .toast-danger'), 'what went wrong, said').toHaveCount(1);
    await expect(page.locator('#accountsCard')).toBeHidden();
    expect((await kept(server)).accounts.Priya, 'as she was').toEqual({ role: 'user', disabled: false });
    expect(adminRequests(server, 'GET', '/accounts')).toHaveLength(before);

    await openAccounts(page);
    const making = await hold(page, '/invites');
    const made = page.waitForResponse('**/api/v4/admin/invites');
    await page.locator('#inviteNewBtn').click();
    await page.locator('#inviteNewName').fill('Jordan');
    await page.locator('#inviteNewGo').click();
    await expect(page.locator('#inviteNewGo')).toBeDisabled();
    await backThen(making, made);
    // Back closed New Invite too, whose own button went with the view.
    await expect(page.locator('#accountBtn')).toBeFocused();
    expect(Object.keys((await kept(server)).invites), 'it was made').toEqual(['Jordan']);
    expect(await secretsInPage(page, secrets)).toEqual([]);
});

test('Sign Out while an invite shows as a QR code takes its link too, and a dialog closed keeps no name', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { name: 'Priya' });
    await signedInToAccounts(page, number);
    await press(accountRow(page, 'Priya'), 'Rename');
    await expect(page.locator('#renameName')).toHaveValue('Priya');
    await page.locator('#renameCancel').click();
    await expect(page.locator('#renameModal')).toBeHidden();
    await expect(page.locator('#renameName')).toHaveValue('');
    await press(accountRow(page, 'Priya'), 'Remove');
    await expect(page.locator('#removeText')).toContainText('Priya');
    await page.locator('#removeCancel').click();
    await expect(page.locator('#removeModal')).toBeHidden();
    await expect(page.locator('#removeText')).toHaveText('');

    await page.locator('#inviteNewBtn').click();
    await page.locator('#inviteNewGo').click();
    await expect(page.locator('#inviteReadyLink')).toHaveValue(/#/);
    await page.locator('#inviteReadyQr').click();
    await expect(page.locator('#qrModal')).toBeVisible();
    // The menu is behind the dialog, so it's pressed by script.
    await page.getByRole('menuitem', { name: 'Sign Out', includeHidden: true }).evaluate((item) => item.click());
    await expect(page.locator('#signInBtn')).toBeVisible();
    await expect(page.locator('#qrModal')).toBeHidden();
    await expect.poll(() => secretsInPage(page, secrets)).toEqual([]);
});

test('someone who is no longer an admin leaves the view, still signed in', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await signedInToAccounts(page, number);
    await withAccounts(server, (accounts) => accounts.changeAccount(accounts.listAccounts().find((a) => a.name === 'Will').id, { role: 'user' }));
    await press(accountRow(page, 'Priya'), 'Disable');
    await expect(lastDanger(page)).toHaveText('Only an admin can do this.');
    await expect(page.locator('#accountsCard')).toBeHidden();
    await expect(page.locator('#panels')).toBeVisible();
    await openMenu(page);
    expect(await menuItems(page)).toEqual(['Rotate Account Number', 'Sign Out']);
    expect((await kept(server)).accounts.Priya.disabled).toBe(false);
});

test("Sign Out closes the view, and lists that can't be had go back to the home page, saying why", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await signedInToAccounts(page, number);
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Sign Out' }).click();
    await expect(page.locator('#accountsCard')).toBeHidden();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#signInBtn')).toBeFocused();

    await signInFromCorner(page, number);
    await page.route('**/api/v4/admin/accounts', (route) => route.abort());
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Accounts' }).click();
    await expect(page.locator('#toast-host .toast-danger')).toHaveCount(1);
    await expect(page.locator('#accountsCard')).toBeHidden();
    await expect(page.locator('#panels')).toBeVisible();
    await expect(page.locator('#accountBtn')).toBeFocused();
});

test("a change answered after Back still counts for this page's own sign-in, and one goes at a time", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await signedInToAccounts(page, number);
    const release = await hold(page, '/account');
    const asked = [];
    page.on('request', (request) => { if (request.method() === 'PATCH') asked.push(request.postDataJSON()); });
    await press(accountRow(page, 'Will'), 'Disable');
    // With one on its way, this does nothing.
    await press(accountRow(page, 'Priya'), 'Disable');
    await page.locator('#accountsBack').click();
    await expect(page.locator('#panels')).toBeVisible();
    expect(asked, 'the changes asked for').toEqual([{ disabled: true }]);
    release();
    await expect(page.locator('#signInBtn')).toBeVisible();
    await expect(page.locator('#accountsCard')).toBeHidden();
    expect((await kept(server)).accounts).toEqual({ Will: { role: 'admin', disabled: true }, Priya: { role: 'admin', disabled: false } });
});

for (const first of ['the change', 'Rotate Account Number']) {
    test(`a change to this page's own account and Rotate Account Number, both on their way: ${first} answered first`, async ({ page, server, secrets }) => {
        const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
        await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
        await signedInToAccounts(page, number);
        const answers = {};
        const answered = {};
        /** Let the server answer, but hold what it says until it's let go. */
        const holdAnswer = async (what, url) => {
            const held = new Promise((resolve) => { answers[what] = resolve; });
            await page.route(url, async (route) => {
                const response = await route.fetch();
                answered[what] = response.status();
                await held;
                await route.fulfill({ response });
            });
        };
        await holdAnswer('the change', '**/api/v4/admin/account');
        await holdAnswer('Rotate Account Number', '**/api/v4/account/number');
        await press(accountRow(page, 'Will'), 'Make User');
        await openMenu(page);
        await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
        await expect.poll(() => answered['the change']).toBe(200);
        await page.locator('#rotateGo').click();
        await expect.poll(() => answered['Rotate Account Number']).toBe(201);
        const changed = () => expect(page.locator('#accountsCard')).toBeHidden();
        const rotated = () => expect(page.locator('#rotateNumber')).toHaveValue(/^\d{4}( \d{4}){3}$/);
        answers[first]();
        await (first === 'the change' ? changed : rotated)();
        for (const answer of Object.values(answers)) answer();
        await changed();
        await rotated();
        // The late answer leaves the focus on Copy, not on something that closes the number.
        await expect(page.locator('#rotateCopy')).toBeFocused();
        await page.locator('#rotateDone').click();
        await expect(page.locator('#rotateModal')).toBeHidden();
        // Signed in still, as a user, with the new token: Rotate works again.
        await openMenu(page);
        expect(await menuItems(page)).toEqual(['Rotate Account Number', 'Sign Out']);
        await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
        await page.locator('#rotateGo').click();
        await rotated();
    });
}

test('an admin who disables themself, answered under the new number, is signed out with the number still showing', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await signedInToAccounts(page, number);
    // The change reaches the server only once the number has been rotated, with the old token,
    // so its answer is the test's.
    const release = await hold(page, '/account', (route) => route.fulfill({ json: { id: route.request().headers()['dropgate-account'], role: 'admin', name: 'Will', disabled: true, you: true } }));
    await press(accountRow(page, 'Will'), 'Disable');
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Rotate Account Number' }).click();
    await page.locator('#rotateGo').click();
    await expect(page.locator('#rotateCopy')).toBeFocused();
    release();
    await expect(page.locator('#signInBtn')).toBeVisible();
    await expect(page.locator('#rotateCopy')).toBeFocused();
    await expect(page.locator('#rotateNumber')).toHaveValue(/\d{4}$/);
    await page.locator('#rotateDone').click();
    await expect(page.locator('#rotateModal')).toBeHidden();
    await expect(page.locator('#signInBtn')).toBeFocused();
});

test("a change to this page's own account closes a dialog the view has open since, and the focus isn't lost", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await signedInToAccounts(page, number);
    const release = await hold(page, '/account');
    await press(accountRow(page, 'Will'), 'Make User');
    // Opened again, the view takes another press.
    await page.locator('#accountsBack').click();
    await openAccounts(page);
    await press(accountRow(page, 'Priya'), 'Rename');
    await expect(page.locator('#renameName')).toBeFocused();
    release();
    await expect(page.locator('#renameModal')).toBeHidden();
    await expect(page.locator('#accountsCard')).toBeHidden();
    await expect(page.locator('#accountBtn')).toBeFocused();
});

test("a change to this page's own account, answered after Back, leaves the focus in the code box", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await signedInToAccounts(page, number);
    const release = await hold(page, '/account');
    await press(accountRow(page, 'Will'), 'Make User');
    await page.locator('#accountsBack').click();
    await page.locator('#codeInput').click();
    release();
    // Answered: the menu has no Accounts.
    await expect(page.locator('#accountsBtn')).toHaveAttribute('hidden', '');
    await expect(page.locator('#codeInput')).toBeFocused();
});

test("a change to this page's own account leaves the focus in a menu opened meanwhile", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { role: 'admin', name: 'Priya' });
    await signedInToAccounts(page, number);
    const release = await hold(page, '/account');
    await press(accountRow(page, 'Will'), 'Make User');
    await openMenu(page);
    release();
    await expect(page.locator('#accountsCard')).toBeHidden();
    expect(await menuItems(page)).toEqual(['Rotate Account Number', 'Sign Out']);
    await expect(page.getByRole('menuitem', { name: 'Rotate Account Number' })).toBeFocused();
});

test("a change's answer leaves the focus in a menu opened meanwhile", async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await newAccount(server, secrets, { name: 'Sam' });
    await signedInToAccounts(page, number);
    const release = await hold(page, '/account');
    await press(accountRow(page, 'Sam'), 'Make Admin');
    await openMenu(page);
    await expect(page.getByRole('menuitem', { name: 'Accounts' })).toBeFocused();
    release();
    await expect(accountRow(page, 'Sam').getByRole('button', { name: 'Make User' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Accounts' })).toBeFocused();
});

test('an upload under way carries on behind the view, and its link is there after Back', async ({ page, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await openHome(page);
    await signInFromCorner(page, number);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/v4/upload/chunks/*', async (route) => { await held; await route.continue(); });
    const file = madeUpFile('Behind é.bin', 200_000, 22);
    secretsOf(page).addFiles([file]);
    await page.locator('#fileInput').setInputFiles([file]);
    await page.locator('#startBtn').click();
    await expect(page.locator('#progressCard')).toBeVisible();
    await expect(page.locator('#tagline')).toHaveText('Standard Upload');
    await openAccounts(page);
    await expect(page.locator('#progressCard')).toBeHidden();
    await expect(page.locator('#tagline')).toHaveText("Manage this server's accounts and invites.");
    await page.keyboard.press('Escape');
    await page.locator('#accountsBack').click();
    await expect(page.locator('#progressCard')).toBeVisible();
    await expect(page.locator('#tagline')).toHaveText('Standard Upload');
    await openAccounts(page);
    release();
    await expect(page.locator('#shareLink')).toHaveValue(/#/);
    await expect(page.locator('#shareCard')).toBeHidden();
    await expect(page.locator('#tagline')).toHaveText("Manage this server's accounts and invites.");
    secretsOf(page).addLink(await page.locator('#shareLink').inputValue());
    await page.locator('#accountsBack').click();
    await expect(page.locator('#shareCard')).toBeVisible();
    await expect(page.locator('#panels')).toBeHidden();
});

test("Accounts and Rotate Account Number aren't in the menu while a new account's number shows, and are after Continue", async ({ page, server, secrets }) => {
    await page.goto(await firstAdminPath(server, secrets));
    await page.locator('#inviteAccept').click();
    await expect(page.locator('#numberCard')).toBeVisible();
    await expect(page.locator('#tagline')).toHaveText('Your account is ready.');
    await openMenu(page);
    expect(await menuItems(page)).toEqual(['Sign Out']);
    await page.keyboard.press('Escape');
    await page.locator('#numberContinue').click();
    await openMenu(page);
    expect(await menuItems(page)).toEqual(['Accounts', 'Rotate Account Number', 'Sign Out']);
    await page.keyboard.press('Escape');
    await openAccounts(page);
    expect(await rowsOf(page, '#accountsList')).toEqual([{ name: 'No name', tags: ['Admin', 'You'], buttons: ['Rename', 'Make User', 'Disable', 'Remove'] }]);
});

test("over plain HTTP from another machine, an invite's link has the address the page was opened at", async ({ page, lanOrigin, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
    await recordSelections(page);
    await openHome(page, lanOrigin);
    await page.locator('#signInBtn').click();
    await page.locator('#confirmPlainHttp').click();
    await enterNumber(page, number);
    await expect(page.locator('#accountBtn')).toBeVisible();
    await openAccounts(page);
    await page.locator('#inviteNewBtn').click();
    await expect(page.locator('#inviteNewName')).toBeFocused();
    await page.locator('#inviteNewGo').click();
    await expect(page.locator('#inviteReadyLink')).toHaveValue(/#[A-Za-z0-9_-]{43}$/);
    const link = await page.locator('#inviteReadyLink').inputValue();
    expect(link.replace(/#.*$/, '')).toBe(`${lanOrigin}/invite`);
    // With no clipboard API there, Copy selects the link itself, inside the dialog.
    await page.locator('#inviteReadyCopy').click();
    await expect(lastToast(page)).toHaveText('Link copied.');
    expect(await page.evaluate(() => window.selections)).toEqual([link]);
    await page.locator('#inviteReadyDone').click();
    await expect(inviteRow(page, 'No name')).toHaveCount(1);
});

test.describe('with ACCOUNTS_ENABLE_WEB_ADMIN=false', () => {
    test.use({ serverEnv: { ...ACCOUNTS_ON, ACCOUNTS_ENABLE_WEB_ADMIN: 'false' } });

    test('the view and its script are nowhere, and the admin routes still answer', async ({ page, server, secrets }) => {
        const { number, token } = await newAccount(server, secrets, { role: 'admin', name: 'Will' });
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));
        await openHome(page);
        await signInFromCorner(page, number);
        await openMenu(page);
        await expect(page.locator('#accountSignedInAs')).toHaveText('Signed in as Will');
        expect(await menuItems(page)).toEqual(['Rotate Account Number', 'Sign Out']);
        for (const id of ['accountsBtn', 'accountsCard', 'inviteNewModal', 'renameModal', 'removeModal']) await expect(page.locator(`#${id}`), id).toHaveCount(0);
        expect(await page.content()).not.toContain('accounts-view');
        expect(server.requests().filter((r) => r.url.includes('accounts-view')), 'requests for the script').toEqual([]);
        expect((await fetch(`${server.baseUrl}/js/accounts-view.js`)).status).toBe(404);
        expect((await fetch(`${server.baseUrl}/api/v4/admin/accounts`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
        expect(errors, 'errors in the page').toEqual([]);
    });
});
