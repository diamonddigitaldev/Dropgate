// Accounts in the desktop app, for its tests: the app with a server added, and
// its Account box's sign-in, stepped through as a person would.
import { account } from './accounts.mjs';
import { addServer, expect, serverRow } from './desktop.mjs';

/** Whether the system has a keyring to encrypt with: CI's Ubuntu has none, and no Linux run is given one (NO_KEYRING). */
export const KEPT = process.platform !== 'linux';
/** Launched so on Linux, Chromium uses no keyring, whatever the desktop has. */
export const NO_KEYRING = KEPT ? [] : ['--password-store=basic'];

export const signInDialog = (window) => window.getByRole('dialog', { name: 'Sign In' });
export const accountBox = (window, url) => serverRow(window, url).locator('.server-slot');
export const requestsTo = (server, method, url) => server.requests().filter((r) => r.method === method && r.url === url);

/** The app with the test's server added, showing Settings > Servers. */
export async function launchWith(desktop, url = desktop.serverUrl) {
    const app = await desktop.launch(...NO_KEYRING);
    const window = await app.window();
    await addServer(window, url);
    return { app, window, box: accountBox(window, url) };
}

/** Type a number into Sign In, open, and press it. */
export async function enter(window, number) {
    const dialog = signInDialog(window);
    await dialog.getByLabel('Account number').fill(number);
    await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
    return dialog;
}

/** End every sign-in to an account, as a server's restart does, from outside the app: its number is rotated by someone else signed in. */
export async function endSignIns(server, number) {
    const { token } = await (await account.signIn(server, number)).json();
    const { number: next } = await (await account.rotate(server, { Authorization: `Bearer ${token}` })).json();
    return next;
}

/** Sign in from the Account box. */
export async function signIn(window, box, number) {
    await box.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(await enter(window, number)).toBeHidden();
}

/** Hold the answers to one of the app's requests until they're let go: the server has answered each one held. */
export async function hold(app, url) {
    let letGo;
    const free = new Promise((resolve) => { letGo = resolve; });
    let held = 0;
    await app.app.context().route(url, async (route) => {
        const response = await route.fetch();
        held++;
        await free;
        await route.fulfill({ response }).catch(() => {});
    });
    return { letGo, held: () => held };
}
