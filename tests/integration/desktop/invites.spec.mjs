// Invites and Manage Accounts in the desktop app. An invite is redeemed from a
// saved server's Account box, or by pasting its link in Add Server, which
// saves the server only once the invite has worked. The new account's number
// is shown once, and neither it nor the invite is kept anywhere. An admin
// manages the server's accounts with its web admin page off.
//
// The plain-HTTP server is the test's server at this machine's LAN address.
import { startServer } from '../../../server/test/helpers/harness.mjs';
import { ACCOUNTS_ON, account, newAccount, newInvite, NUMBER_SHOWN, redeemRequests, secretsInPage, withAccounts } from '../helpers/accounts.mjs';
import { iconsSeen, NEW_TOAST, watchCopy } from '../helpers/copy-press.mjs';
import { addServerDialog, expect, openServers, plainHttpQuestion, savedServers, serverRows, test } from '../helpers/desktop.mjs';
import { accountBox, endSignIns, enter, hold, launchWith, NO_KEYRING, requestsTo, signIn, signInDialog } from '../helpers/desktop-accounts.mjs';
import { heldIn } from '../helpers/profile.mjs';

test.use({ serverEnv: { ...ACCOUNTS_ON, ACCOUNTS_ENABLE_WEB_ADMIN: 'false', SERVER_NAME: 'share Space' } });

const INVALID = 'This invite is invalid. Ask for a new one.';
const NOT_FOR_HERE = "That isn't an invite link for this server.";
/** An invite's secret no server made: 32 bytes, all zero. */
const NO_SUCH_INVITE = 'A'.repeat(43);

const redeemDialog = (window) => window.getByRole('dialog', { name: 'Redeem Invite' });
const manageDialog = (window) => window.getByRole('dialog', { name: 'Manage Accounts' });
const press = (scope, name) => scope.getByRole('button', { name, exact: true }).click();
/** An account's or an invite's row in Manage Accounts, by its name. */
const row = (window, list, name) => manageDialog(window).getByRole('list', { name: list }).getByRole('listitem').filter({ has: window.getByText(name, { exact: true }) });
const problem = (window) => manageDialog(window).getByRole('alert');

async function redeem(window, invite) {
    const dialog = redeemDialog(window);
    await dialog.getByLabel('Invite link').fill(invite);
    await press(dialog, 'Redeem');
    return dialog;
}

/**
 * Press Copy in a dialog: a toast says so over the dialog, where it can be
 * pressed, in a live region that was in the dialog before it, so it's read
 * aloud. Closing the dialog leaves it showing, for the page to have back.
 */
async function copyIn(window, dialog, copy, said, type = 'success') {
    const host = window.locator('#toast-host');
    await expect(dialog.locator('#toast-host'), 'the toasts, in the dialog before one shows').toHaveAttribute('aria-live', 'polite');
    const button = dialog.getByRole('button', { name: copy, exact: true });
    await watchCopy(button);
    await button.click();
    // One that can't be copied is given up on after 5 s.
    const toast = host.locator(`${NEW_TOAST}.toast-${type}`).filter({ hasText: said });
    await expect(toast).toHaveCount(1, { timeout: 10_000 });
    await expect.poll(() => toast.evaluate((el) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    }), { message: 'what a press on the toast reaches is the toast' }).toBe(true);
    // The button ticks only for what was copied. By now the tick may have gone again.
    if (type === 'success') await expect.poll(async () => (await iconsSeen(button))[0], { message: 'the first icon Copy showed' }).toBe('check');
    else expect(await iconsSeen(button), 'no tick, at any time').toEqual([]);
}

/** Close a dialog that has the toasts: they go back to the page, one showing still there, once, and not read aloud again. */
async function closeWithToast(window, dialog, said) {
    // The kit gives a toast 200 ms to be read out: one the dialog closes on sooner waits, and is read once it has closed.
    await window.waitForTimeout(300);
    await press(dialog, 'Done');
    await expect(dialog).toBeHidden();
    const toast = window.locator(`body > #toast-host ${NEW_TOAST}`);
    await expect(toast).toHaveCount(1);
    await expect(toast.locator('.toast-body')).toHaveText(said);
    await expect(toast).toHaveAttribute('aria-live', 'off');
    await expect(toast).not.toHaveAttribute('role');
}

/** Your Account Number: the number shown, noted as a secret, copied, and closed. */
async function takeNumber(app, window, secrets) {
    const dialog = window.getByRole('dialog', { name: 'Your Account Number' });
    const box = dialog.getByRole('textbox', { name: 'Account number' });
    await expect(box).toHaveValue(NUMBER_SHOWN);
    const number = (await box.inputValue()).replaceAll(' ', '');
    secrets.addNumber(number);
    await copyIn(window, dialog, 'Copy Number', 'Number copied.');
    await expect.poll(() => app.eventsOf('clipboard').at(-1)?.text.replaceAll(' ', '')).toBe(number);
    await closeWithToast(window, dialog, 'Number copied.');
    return number;
}

test('Redeem Invite takes a link or the path the server logs, saying what went wrong where the help was; its number is shown once, and nothing of either is kept', async ({ desktop, server, secrets }) => {
    const invite = await newInvite(server, secrets, { name: 'Ada Example' });
    const { app, window, box } = await launchWith(desktop);
    await press(box, 'Redeem Invite');
    const dialog = redeemDialog(window);
    const field = dialog.getByLabel('Invite link');
    const help = dialog.locator('.form-text.reserved');
    await expect(field).toBeFocused();
    await expect(help).toHaveText('Paste the link you were sent.');

    // Nothing to redeem yet.
    for (const nothing of ['', '  ']) {
        await field.fill(nothing);
        await expect(dialog.getByRole('button', { name: 'Redeem', exact: true }), JSON.stringify(nothing)).toBeDisabled();
        await field.press('Enter');
        await expect(help).toHaveText('Paste the link you were sent.');
    }

    for (const wrong of ['https://drop.example.com', `https://elsewhere.test/invite#${NO_SUCH_INVITE}`]) {
        await redeem(window, wrong);
        await expect(help, wrong).toHaveText(NOT_FOR_HERE);
        await expect(dialog.getByRole('alert')).toHaveText(NOT_FOR_HERE);
        await expect(field).toHaveAttribute('aria-invalid', 'true');
        await expect(field).toBeFocused();
        await field.fill('x');
        await expect(help, 'typing clears it').toHaveText('Paste the link you were sent.');
    }
    expect(redeemRequests(server), "nothing sent that isn't this server's").toHaveLength(0);
    await redeem(window, `${desktop.serverUrl}/invite#${NO_SUCH_INVITE}`);
    await expect(help).toHaveText(INVALID);
    await expect(box).toContainText('Sign in to upload to this server.');

    await redeem(window, `/invite#${invite}`);
    await expect(dialog).toBeHidden();
    const number = await takeNumber(app, window, secrets);
    await expect(box).toContainText('Signed in as Ada Example.');
    await expect(box.getByRole('button')).toHaveText(['Rotate Account Number', 'Sign Out']);
    await expect(box.getByRole('button', { name: 'Rotate Account Number' })).toBeFocused();
    expect((await account.signIn(server, number)).ok, 'the number signs in').toBe(true);
    expect(await secretsInPage(window, secrets), 'left in the page').toEqual([]);

    // Used once, it's no use again.
    await press(box, 'Sign Out');
    await press(box, 'Redeem Invite');
    await redeem(window, `${desktop.serverUrl}/invite#${invite}`);
    await expect(help).toHaveText(INVALID);
    await press(dialog, 'Cancel');
    await app.quit();
    expect(heldIn(desktop.profile, { texts: [invite, number, 'Ada Example', ...secrets.tokens], bytes: [] }), 'kept in the profile').toEqual([]);
});

test('an invite link in Add Server adds the server signed in, its number shown once; one that is invalid saves nothing', async ({ desktop, server, secrets }) => {
    const invite = await newInvite(server, secrets, { name: 'Ada', role: 'admin' });
    const app = await desktop.launch(...NO_KEYRING);
    const window = await app.window();
    await openServers(window);
    await window.locator('#add-server-btn').click();
    const dialog = addServerDialog(window);
    const field = dialog.getByLabel('Server address or invite link');
    const help = dialog.locator('#add-server-address-help');
    const found = dialog.locator('.server-found');

    // Cut short, it's no address either: nothing is asked of any server.
    const asked = server.requests().length;
    await field.fill(`${desktop.serverUrl}/invite#${invite.slice(0, 40)}`);
    await press(dialog, 'Check');
    await expect(help).toHaveText(INVALID);
    expect(server.requests()).toHaveLength(asked);

    await field.fill(`${desktop.serverUrl}/invite#${NO_SUCH_INVITE}`);
    await press(dialog, 'Check');
    await expect(found).toContainText('Your invite gives you an account here.');
    await expect(found.locator('.server-address')).toHaveText(desktop.serverUrl);
    expect(redeemRequests(server), 'redeemed by its check').toHaveLength(0);
    await press(dialog, 'Add and Sign In');
    await expect(help).toHaveText(INVALID);
    await expect(found).toBeHidden();
    await expect(dialog.getByRole('button', { name: 'Check', exact: true })).toBeVisible();
    expect(savedServers(desktop)).toEqual([]);

    await field.fill(`${desktop.serverUrl}/invite#${invite}`);
    await press(dialog, 'Check');
    await press(dialog, 'Add and Sign In');
    await expect(dialog).toBeHidden();
    await takeNumber(app, window, secrets);
    await expect(accountBox(window, desktop.serverUrl)).toContainText('Signed in as Ada.');
    expect(savedServers(desktop).map(({ url }) => url)).toEqual([desktop.serverUrl]);
    expect(server.requests().filter(({ url }) => url.includes(invite)), 'an invite in an address').toEqual([]);
    expect(await secretsInPage(window, secrets), 'left in the page').toEqual([]);
    await app.quit();
    expect(heldIn(desktop.profile, { texts: [invite, ...secrets.numbers, ...secrets.tokens], bytes: [] }), 'kept in the profile').toEqual([]);
});

test('an invite link to a server with accounts off is refused at its check', async ({ desktop }) => {
    const off = await startServer({ env: { ENABLE_UPLOAD: 'true' }, requests: true });
    try {
        desktop.alsoAllowed.push(new URL(off.baseUrl).origin);
        const app = await desktop.launch(...NO_KEYRING);
        const window = await app.window();
        await openServers(window);
        await window.locator('#add-server-btn').click();
        const dialog = addServerDialog(window);
        await dialog.getByLabel('Server address or invite link').fill(`${off.baseUrl}/invite#${NO_SUCH_INVITE}`);
        await press(dialog, 'Check');
        await expect(dialog.locator('#add-server-address-help')).toHaveText("This server doesn't use accounts.");
        expect(redeemRequests(off)).toHaveLength(0);
    } finally {
        await off.stop();
    }
});

test('over plain HTTP an invite asks first, once, and Cancel sends nothing', async ({ desktop, server, secrets, lanUrl }) => {
    const [first, second] = [await newInvite(server, secrets, { name: 'Ada' }), await newInvite(server, secrets, { name: 'Bea' })];
    const app = await desktop.launch(...NO_KEYRING);
    const window = await app.window();
    await openServers(window);
    const question = plainHttpQuestion(window);
    for (const answer of ['Cancel', 'Sign In Anyway']) {
        await window.locator('#add-server-btn').click();
        const dialog = addServerDialog(window);
        await dialog.getByLabel('Server address or invite link').fill(`${lanUrl}/invite#${first}`);
        await press(dialog, 'Check');
        await press(dialog, 'Add and Sign In');
        await expect(question).toContainText('Someone on this network could read your account number.');
        await press(question, answer);
        await expect(question).toBeHidden();
        if (answer === 'Cancel') {
            expect(redeemRequests(server)).toHaveLength(0);
            await expect(serverRows(window)).toHaveCount(0);
        }
    }
    await takeNumber(app, window, secrets);
    const box = accountBox(window, lanUrl);
    await expect(box).toContainText('Signed in as Ada.');
    await press(box, 'Sign Out');

    await press(box, 'Redeem Invite');
    await press(question, 'Cancel');
    await expect(redeemDialog(window)).toBeHidden();
    expect(redeemRequests(server)).toHaveLength(1);
    await press(box, 'Redeem Invite');
    await press(question, 'Sign In Anyway');
    await redeem(window, `${lanUrl}/invite#${second}`);
    await takeNumber(app, window, secrets);
    await expect(box).toContainText('Signed in as Bea.');
});

test('an admin manages accounts and invites with the web admin page off', async ({ desktop, server, secrets }) => {
    const admin = await newAccount(server, secrets, { name: 'Will', role: 'admin' });
    const sam = await newAccount(server, secrets, { name: 'Sam' });
    const { app, window, box } = await launchWith(desktop);
    await signIn(window, box, sam.number);
    await expect(box.getByRole('button'), 'not for a user').toHaveText(['Rotate Account Number', 'Sign Out']);
    await press(box, 'Sign Out');
    await signIn(window, box, admin.number);
    await expect(box.getByRole('button')).toHaveText(['Manage Accounts', 'Rotate Account Number', 'Sign Out']);
    await press(box, 'Manage Accounts');
    const list = manageDialog(window);
    await expect(row(window, 'Accounts', 'Will')).toContainText('AdminYou');
    await expect(row(window, 'Accounts', 'Sam').getByRole('button')).toHaveText(['Rename', 'Make Admin', 'Disable', 'Remove']);
    await expect(list).toContainText('No invites waiting.');

    // The last admin stays one: the server says so, in the list itself.
    await press(row(window, 'Accounts', 'Will'), 'Make User');
    await expect(problem(window)).toHaveText('A server needs at least one admin.');
    await expect(row(window, 'Accounts', 'Will').getByRole('button', { name: 'Make User' })).toBeFocused();

    // New Invite: its link once, to copy, then its row.
    await press(list, 'New Invite');
    const form = window.getByRole('dialog', { name: 'New Invite' });
    await expect(form.getByRole('radio', { name: 'User' })).toBeChecked();
    await form.getByLabel('Name (Optional)').fill('  Ada  ');
    await form.getByRole('radio', { name: 'Admin' }).check();
    await press(form, 'Make Invite');
    const ready = window.getByRole('dialog', { name: 'Invite Ready' });
    const link = await ready.getByRole('textbox', { name: 'Invite link' }).inputValue();
    secrets.addInvite(link);
    expect(link.startsWith(`${desktop.serverUrl}/invite#`)).toBe(true);
    await copyIn(window, ready, 'Copy Link', 'Link copied.');
    await expect.poll(() => app.eventsOf('clipboard').at(-1)?.text).toBe(link);
    await closeWithToast(window, ready, 'Link copied.');
    await expect(problem(window), 'what went wrong before').toBeHidden();
    await expect(row(window, 'Invites', 'Ada')).toContainText('AdminEnds in 7 days');
    await expect(row(window, 'Accounts', 'Sam'), 'the list, not asked for again').toBeVisible();
    expect(requestsTo(server, 'GET', '/api/v4/admin/accounts')).toHaveLength(1);
    await press(row(window, 'Invites', 'Ada'), 'Withdraw');
    await expect(list).toContainText('No invites waiting.');
    const { status } = await account.redeem(server, link.split('#')[1]);
    expect(status, 'a withdrawn invite').toBeGreaterThanOrEqual(400);

    await press(row(window, 'Accounts', 'Sam'), 'Rename');
    const rename = window.getByRole('dialog', { name: 'Rename Account' });
    await expect(rename.getByLabel('Name')).toHaveValue('Sam');
    await rename.getByLabel('Name').fill('Samira');
    await rename.getByLabel('Name').press('Enter');
    await expect(row(window, 'Accounts', 'Samira').getByRole('button', { name: 'Rename' })).toBeFocused();
    await press(row(window, 'Accounts', 'Samira'), 'Make Admin');
    await expect(row(window, 'Accounts', 'Samira')).toContainText('Admin');
    await press(row(window, 'Accounts', 'Samira'), 'Make User');
    await press(row(window, 'Accounts', 'Samira'), 'Disable');
    await expect(row(window, 'Accounts', 'Samira')).toContainText('Disabled');
    expect((await account.signIn(server, sam.number)).status).toBeGreaterThanOrEqual(400);
    await press(row(window, 'Accounts', 'Samira'), 'Enable');
    await expect(row(window, 'Accounts', 'Samira').getByRole('button', { name: 'Disable', exact: true })).toBeVisible();
    expect((await account.signIn(server, sam.number)).ok).toBe(true);

    await press(row(window, 'Accounts', 'Samira'), 'Remove');
    const question = window.getByRole('alertdialog', { name: 'Remove This Account?' });
    await expect(question).toContainText("Samira is signed out and can't sign in again.");
    await press(question, 'Cancel');
    await expect(row(window, 'Accounts', 'Samira')).toBeVisible();
    await press(row(window, 'Accounts', 'Samira'), 'Remove');
    await press(question, 'Remove');
    await expect(list.getByRole('list', { name: 'Accounts' }).getByRole('listitem')).toHaveCount(1);
    expect(await withAccounts(server, (accounts) => accounts.listAccounts().map(({ name }) => name)), 'the accounts the server has').toEqual(['Will']);
    await list.getByText('Close', { exact: true }).click();
    await expect(box.getByRole('button', { name: 'Manage Accounts' })).toBeFocused();

    expect(await window.evaluate(() => document.documentElement.outerHTML.includes('Samira')), 'a name left in the page').toBe(false);
    await app.quit();
    expect(heldIn(desktop.profile, { texts: ['Samira', 'Sam', link.split('#')[1]].filter((text) => text.length > 3), bytes: [] }), 'kept in the profile').toEqual([]);
});

test("a new number, or an invite's link, that can't be copied is said not to be, over its dialog", async ({ desktop, server, secrets }) => {
    desktop.copyDelayMs = 'never';
    const invite = await newInvite(server, secrets, { name: 'Ada', role: 'admin' });
    const { window, box } = await launchWith(desktop);
    // A toast already read out stays the one it was, over each dialog that opens.
    await window.evaluate(() => { window.before = window.kit.ui.toast('Before it.', { type: 'danger', timeout: 0 }).element; });
    await window.waitForTimeout(300);
    await press(box, 'Redeem Invite');
    await redeem(window, `${desktop.serverUrl}/invite#${invite}`);
    const numberShown = window.getByRole('dialog', { name: 'Your Account Number' });
    const before = numberShown.locator('.toast-note');
    await expect(before).toHaveCount(1);
    await expect(before).toHaveAttribute('aria-live', 'off');
    await expect(before).not.toHaveAttribute('role');
    expect(await before.evaluate((el) => ({ same: el === window.before, running: el.getAnimations().length })), 'the same toast, not shown afresh').toEqual({ same: true, running: 0 });
    await before.getByRole('button', { name: 'Dismiss' }).click();
    await expect(before).toHaveCount(0);
    secrets.addNumber((await numberShown.getByRole('textbox', { name: 'Account number' }).inputValue()).replaceAll(' ', ''));
    await copyIn(window, numberShown, 'Copy Number', "Couldn't copy the number.", 'danger');
    await closeWithToast(window, numberShown, "Couldn't copy the number.");

    await press(box, 'Manage Accounts');
    await press(manageDialog(window), 'New Invite');
    await press(window.getByRole('dialog', { name: 'New Invite' }), 'Make Invite');
    const ready = window.getByRole('dialog', { name: 'Invite Ready' });
    secrets.addInvite(await ready.getByRole('textbox', { name: 'Invite link' }).inputValue());
    await copyIn(window, ready, 'Copy Link', "Couldn't copy the link.", 'danger');
    await closeWithToast(window, ready, "Couldn't copy the link.");
});

test('Manage Accounts asks to sign in again once the sign-in has ended, and closes for an admin made a user or removed', async ({ desktop, server, secrets }) => {
    const admin = await newAccount(server, secrets, { name: 'Will', role: 'admin' });
    await newAccount(server, secrets, { name: 'Ada', role: 'admin' });
    const { window, box } = await launchWith(desktop);
    await signIn(window, box, admin.number);
    const change = (changes) => withAccounts(server, (accounts) => {
        const { id } = accounts.listAccounts().find(({ name }) => name === 'Will');
        accounts.changeAccount(id, changes);
    });
    await press(box, 'Manage Accounts');
    await expect(row(window, 'Accounts', 'Ada')).toBeVisible();
    const number = await endSignIns(server, admin.number);
    secrets.addNumber(number);
    await press(row(window, 'Accounts', 'Ada'), 'Disable');
    await expect(signInDialog(window)).toBeVisible();
    await expect(manageDialog(window)).toBeHidden();
    await enter(window, number);
    await expect(row(window, 'Accounts', 'Ada'), 'open again').toBeVisible();

    await change({ role: 'user' });
    await press(row(window, 'Accounts', 'Ada'), 'Disable');
    await expect(window.locator('#toast-host')).toContainText('Only an admin can do this.');
    await expect(manageDialog(window)).toBeHidden();
    await expect(box.getByRole('button')).toHaveText(['Rotate Account Number', 'Sign Out']);

    await change({ role: 'admin' });
    await press(box, 'Sign Out');
    await signIn(window, box, number);
    await press(box, 'Manage Accounts');
    await press(row(window, 'Accounts', 'Will'), 'Remove');
    const question = window.getByRole('alertdialog', { name: 'Remove Your Account?' });
    await expect(question).toContainText("You're signed out at once.");
    await press(question, 'Remove');
    await expect(manageDialog(window)).toBeHidden();
    await expect(box).toContainText('Sign in to upload to this server.');
    await expect(box.getByRole('button', { name: 'Sign In', exact: true })).toBeFocused();
});

test("an invite in Add Server never takes the place of someone signed in there, and an invite's secret alone, or an account number, is asked of nobody", async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will' });
    const invite = await newInvite(server, secrets, { name: 'Ada' });
    const { app, window, box } = await launchWith(desktop);
    await signIn(window, box, number);
    await window.locator('#add-server-btn').click();
    const dialog = addServerDialog(window);
    const field = dialog.getByLabel('Server address or invite link');
    const help = dialog.locator('#add-server-address-help');
    const asked = app.eventsOf('request').length;
    for (const typed of [invite, invite.slice(0, -1), number.replace(/(\d{4})(?=\d)/g, '$1-')]) {
        await field.fill(typed);
        await expect(help).not.toHaveText('Enter an address such as https://drop.example.com.');
        await press(dialog, 'Check');
        await expect(help).toHaveText('Enter an address such as https://drop.example.com.');
    }
    expect(app.eventsOf('request')).toHaveLength(asked);

    await field.fill(`${desktop.serverUrl}/invite#${invite}`);
    await press(dialog, 'Check');
    await press(dialog, 'Add and Sign In');
    await expect(help).toHaveText("You're already signed in to this server.");
    expect(redeemRequests(server), "only the one that made Will's account").toHaveLength(1);
    await press(dialog, 'Cancel');
    await expect(box).toContainText('Signed in as Will.');
});

test("a new number that comes while the window is hidden isn't lost as the app quits", async ({ desktop, server, secrets, lanUrl }) => {
    const invite = await newInvite(server, secrets, { name: 'Ada' });
    const app = await desktop.launch(...NO_KEYRING);
    const window = await app.window();
    const answer = await hold(app, '**/api/v4/account/redeem');
    await openServers(window);
    await window.locator('#add-server-btn').click();
    const dialog = addServerDialog(window);
    await dialog.getByLabel('Server address or invite link').fill(`${lanUrl}/invite#${invite}`);
    await press(dialog, 'Check');
    await press(dialog, 'Add and Sign In');
    await press(plainHttpQuestion(window), 'Sign In Anyway');
    await expect.poll(answer.held).toBe(1);
    // With the question gone, nothing is in front of the number.
    await expect(plainHttpQuestion(window)).toBeHidden();
    await app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((win) => win.isVisible()).hide());
    answer.letGo();
    // Longer than a number on screen is held.
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    await app.app.evaluate(({ app: electron }) => electron.quit());
    await takeNumber(app, window, secrets);
    await app.quit();
});

test("a double-click's second press changes nothing in Manage Accounts", async ({ desktop, server, secrets }) => {
    const { number } = await newAccount(server, secrets, { name: 'Will', role: 'admin' });
    await newInvite(server, secrets, { name: 'Ada' });
    await newInvite(server, secrets, { name: 'Bea' });
    const { window, box } = await launchWith(desktop);
    await signIn(window, box, number);
    await press(box, 'Manage Accounts');
    const withdraw = manageDialog(window).getByRole('button', { name: 'Withdraw' });
    await expect(withdraw).toHaveCount(2);
    await withdraw.first().click();
    await expect(withdraw).toHaveCount(1);
    await expect(withdraw).toBeEnabled();
    const { x, y, width, height } = await withdraw.boundingBox();
    await window.mouse.move(x + width / 2, y + height / 2);
    await window.mouse.down({ clickCount: 2 });
    await window.mouse.up({ clickCount: 2 });
    await window.waitForTimeout(500);
    await expect(withdraw).toHaveCount(1);
    expect(requestsTo(server, 'DELETE', '/api/v4/admin/invite')).toHaveLength(1);
});

test('closing a minimised window with a new number still to see brings it back', async ({ desktop, server, secrets }) => {
    test.skip(process.platform === 'linux', 'the tests run there with no window manager, which is what minimises a window');
    const invite = await newInvite(server, secrets, { name: 'Ada' });
    const { app, window, box } = await launchWith(desktop);
    const answer = await hold(app, '**/api/v4/account/redeem');
    await press(box, 'Redeem Invite');
    const dialog = window.getByRole('dialog', { name: 'Redeem Invite' });
    await dialog.getByLabel('Invite link').fill(`${desktop.serverUrl}/invite#${invite}`);
    await press(dialog, 'Redeem');
    await expect.poll(answer.held).toBe(1);
    const main = await app.app.browserWindow(window);
    await main.evaluate((win) => win.minimize());
    await expect.poll(() => main.evaluate((win) => win.isMinimized())).toBe(true);
    await main.evaluate((win) => win.close());
    await expect.poll(() => main.evaluate((win) => win.isMinimized())).toBe(false);
    answer.letGo();
    await takeNumber(app, window, secrets);
    await app.quit();
});
