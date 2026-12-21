// Accounts, for the web UI's tests: accounts and invites made on the test's
// server from outside the browser (the server suite's own helpers), noted as
// secrets, and the home page's sign-in, stepped through as a person would.
import { account, inviteTo, join, MAX_FAILED_TRIES, withAccounts } from '../../../server/test/helpers/accounts.mjs';
import { expect } from './test.mjs';

export { account, MAX_FAILED_TRIES, withAccounts };

/** The server settings for accounts. */
export const ACCOUNTS_ON = { ENABLE_ACCOUNTS: 'true' };

/** A number as the page shows it: four groups of four. */
export const NUMBER_SHOWN = /^\d{4} \d{4} \d{4} \d{4}$/;

/** A number no account has: 16 digits, never given out in a test. */
export const NO_SUCH_NUMBER = '0000 1111 2222 3333';

/**
 * A new account, made from an invite outside the browser: { number, token, role, name }.
 * @param {{ baseUrl: string }} server
 * @param {import('./privacy.mjs').Secrets} secrets
 * @param {{ role?: 'user' | 'admin', name?: string }} [options]
 */
export async function newAccount(server, secrets, options = {}) {
    const made = await join(server, options);
    secrets.addAccount(made);
    return made;
}

/**
 * A new invite's secret, made in the server's accounts file.
 * @param {{ baseUrl: string }} server
 * @param {import('./privacy.mjs').Secrets} secrets
 * @param {{ role?: 'user' | 'admin', name?: string }} [options]
 */
export async function newInvite(server, secrets, options = {}) {
    const secret = await inviteTo(server, options);
    secrets.addInvite(secret);
    return secret;
}

/**
 * The first admin's invite, as the server's log gives it: the path,
 * /invite#<secret>, noted as a secret.
 * @param {{ output: { stdout: string } }} server
 * @param {import('./privacy.mjs').Secrets} secrets
 */
export async function firstAdminPath(server, secrets) {
    await expect.poll(() => /\/invite#[A-Za-z0-9_-]{43}/.test(server.output.stdout), { message: "the first admin's invite in the server's log" }).toBe(true);
    const path = /\/invite#[A-Za-z0-9_-]{43}/.exec(server.output.stdout)[0];
    secrets.addInvite(path);
    return path;
}

/** The home page, once it has the server's settings. */
export async function openHome(page, origin = '') {
    await page.goto(`${origin}/`);
    await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
}

/** The Sign In dialog, open. */
export const signInDialog = (page) => page.getByRole('dialog', { name: 'Sign In' });

/**
 * Type `number` into the open Sign In dialog and press Sign In.
 * @param {import('@playwright/test').Page} page
 * @param {string} number
 */
export async function enterNumber(page, number) {
    const dialog = signInDialog(page);
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Account number').fill(number);
    await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
}

/** Sign in from the corner with `number`, and wait until the corner says so. */
export async function signInFromCorner(page, number) {
    await page.locator('#signInBtn').click();
    await enterNumber(page, number);
    await expect(signInDialog(page)).toBeHidden();
    await expect(page.locator('#accountBtn')).toBeVisible();
}

/** Open the corner's menu. */
export async function openMenu(page) {
    await page.locator('#accountBtn').click();
    await expect(page.getByRole('menu')).toBeVisible();
}

/** The menu's items, in order, as a person reads them. */
export const menuItems = (page) => page.getByRole('menu').evaluate((menu) => Array.from(menu.querySelectorAll('[role="menuitem"]'))
    .filter((item) => item.checkVisibility()).map((item) => item.lastChild.textContent.trim()));

/** Holds the moment after a step in which its closers are off (modals.js's keepShown) until the page's `stepOver()` is called. */
export const holdStep = (page) => page.addInitScript(() => {
    const later = window.setTimeout;
    window.setTimeout = (call, ms, ...given) => {
        if (ms !== 500) return later(call, ms, ...given);
        window.stepOver = call;
        return 0;
    };
});

/** From now on, keeps in the page's `selections` what's selected each time it copies without the clipboard API. */
export const recordSelections = (page) => page.addInitScript(() => {
    window.selections = [];
    document.execCommand = () => {
        const { value = '', selectionStart, selectionEnd } = document.activeElement;
        window.selections.push(value.slice(selectionStart, selectionEnd));
        return true;
    };
});

/** The sign-in requests the server has had. */
export const signInRequests = (server) => server.requests().filter((r) => r.method === 'POST' && r.url === '/api/v4/account/sign-in');

/** The redeem requests the server has had. */
export const redeemRequests = (server) => server.requests().filter((r) => r.method === 'POST' && r.url === '/api/v4/account/redeem');

/**
 * Every account number, token or invite the page holds anywhere in its
 * document, its fields' values included: [] when none.
 * @param {import('@playwright/test').Page} page
 * @param {import('./privacy.mjs').Secrets} secrets
 */
export async function secretsInPage(page, secrets) {
    const { html, values } = await page.evaluate(() => ({
        html: document.documentElement.outerHTML,
        values: Array.from(document.querySelectorAll('input, textarea'), (el) => el.value),
    }));
    const text = [html, ...values].join('\n');
    const found = [];
    for (const number of secrets.numbers) {
        const groups = number.match(/\d{4}/g).join(' ');
        if (text.includes(number) || text.includes(groups)) found.push(`the account number ${groups}`);
    }
    for (const token of secrets.tokens) if (text.includes(token)) found.push('a sign-in token');
    for (const invite of secrets.invites) if (text.includes(invite)) found.push("an invite's secret");
    return found;
}

/**
 * The help line under a field: its text, whether it's red with the field
 * marked invalid, and what its alert says aloud.
 * @param {import('@playwright/test').Page} page
 * @param {{ input: string, help: string, alert: string }} ids
 */
export function fieldLine(page, { input, help, alert }) {
    return page.evaluate(({ input: i, help: h, alert: a }) => {
        const field = document.getElementById(i);
        const line = document.getElementById(h);
        // The colour Bootstrap gives a field in error, as this page's theme has it.
        const probe = document.createElement('span');
        probe.style.color = 'var(--bs-form-invalid-color)';
        line.parentElement.append(probe);
        const invalidColour = getComputedStyle(probe).color;
        probe.remove();
        return {
            text: line.textContent,
            red: getComputedStyle(line).color === invalidColour,
            invalid: field.getAttribute('aria-invalid') === 'true',
            describedBy: field.getAttribute('aria-describedby') === h,
            said: document.getElementById(a)?.textContent ?? null,
        };
    }, { input, help, alert });
}
