// What every web UI flow must leave behind in the browser, and must keep from
// the server.
//
// Each test keeps a note of the file names and keys its flows handle (the web
// UI helpers add to it), and once the test is over the fixtures check that:
// - the server's origin holds no cookies, localStorage, sessionStorage,
//   IndexedDB or Cache Storage, and at most one service worker registration
//   (the one the download pages use to stream files to disk);
// - no request that reached the server had a file name, a key or a direct
//   transfer's code (or its password) in its URL, headers or body, and no
//   WebSocket message did either. The one exception is
//   a file uploaded without encryption: the server stores its name, so the
//   upload's own requests may carry it in their bodies.
// - on a server with accounts, an account number went only in the body of a
//   sign-in, an invite's secret only in the body of a redeem, and a sign-in's
//   token only in an Authorization header or a WebSocket message (a direct
//   send opens its transfer with it); none in a URL. No number or token is in
//   the server's output, and none of the three is in the pages' consoles. The
//   browser's own sign-ins, and the invites it makes, are noted as they happen.
import { expect } from '@playwright/test';

/** The file names and keys a test's flows have handled, and the WebSocket messages its pages sent. */
export class Secrets {
    /** Names the server must never be sent. */
    names = new Set();
    /** Names of files uploaded without encryption, which the server stores. */
    storedNames = new Set();
    /** Keys from links, as they appear after the #, each with its link's path: direct links all share one. */
    keys = new Map();
    /** Every WebSocket message a page sent, as { url, payload }. */
    messagesSent = [];
    /** What the pages, and the browser about them, wrote to the console. */
    logged = [];

    /**
     * @param {{ name: string }[]} files
     * @param {{ storedByServer?: boolean }} [opts] - Whether the server keeps the names:
     *   true for a hosted upload without encryption.
     */
    addFiles(files, { storedByServer = false } = {}) {
        for (const { name } of files) (storedByServer ? this.storedNames : this.names).add(name);
    }

    /** Note the key in a share link's fragment, if it has one. */
    addLink(link) {
        const url = new URL(link);
        if (url.hash.length > 1) this.keys.set(url.hash.slice(1), url.pathname);
    }

    /** Direct transfer codes, such as ABCD-1234, that only the two browsers may hold. */
    codes = new Set();

    /**
     * Note a direct transfer's code. Its locator (its first 2 letters, or 3 on
     * a server set for more codes) is how the rendezvous finds the sender's
     * room, so it goes to the server; the whole code, and its password (the
     * rest), must never.
     * @param {string} code
     */
    addCode(code) {
        this.codes.add(code);
    }

    /** Account numbers, as their 16 digits. */
    numbers = new Set();
    /** Sign-in tokens. */
    tokens = new Set();
    /** Invites' secrets. */
    invites = new Set();
    /** Responses still being read for the numbers and tokens in them (keepSecretsFor()). */
    reading = [];

    /** Note an account number, written any way. */
    addNumber(number) {
        this.numbers.add(String(number).replace(/\D/g, ''));
    }

    /** Note a sign-in's token. */
    addToken(token) {
        this.tokens.add(token);
    }

    /** Note an invite's secret, or the secret in an invite's link. */
    addInvite(invite) {
        this.invites.add(String(invite).replace(/^.*#/, ''));
    }

    /** Note an account made outside the browser: { number, token }. */
    addAccount({ number, token }) {
        if (number) this.addNumber(number);
        if (token) this.addToken(token);
    }
}

/** The account routes whose answers hold a token, and maybe a number. */
const SIGNS_IN = /^\/api\/v4\/account\/(sign-in|redeem|number)$/;

const secretsByContext = new WeakMap();

/** Make a browser context's pages note what they handle in `secrets`. */
export function keepSecretsFor(context, secrets) {
    secretsByContext.set(context, secrets);
    context.on('console', (message) => secrets.logged.push(message.text()));
    // An error nothing caught is in the console too.
    context.on('weberror', (e) => secrets.logged.push(`${e.error()}\n${e.error()?.stack ?? ''}`));
    // The tokens a page sends, and the numbers it signs in with.
    context.on('request', (request) => {
        const bearer = /^Bearer (\S+)$/.exec(request.headers().authorization ?? '');
        if (bearer) secrets.addToken(bearer[1]);
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v4/account/sign-in') {
            try {
                const { number } = JSON.parse(request.postData() ?? '{}');
                if (typeof number === 'string') secrets.addNumber(number);
            } catch {
                // Not JSON: the server refuses it, and nothing is in it to note.
            }
        }
    });
    // The tokens and numbers the server gives it, and the invites an admin makes.
    context.on('response', (response) => {
        if (response.request().method() !== 'POST') return;
        const { pathname } = new URL(response.url());
        if (pathname === '/api/v4/admin/invites') {
            secrets.reading.push(response.json().then(({ secret }) => { if (secret) secrets.addInvite(secret); }, () => {}));
            return;
        }
        if (!SIGNS_IN.test(pathname)) return;
        secrets.reading.push(response.json().then((body) => secrets.addAccount(body ?? {}), () => {}));
    });
}

/** Wait until every answer keepSecretsFor() is reading has been read. */
export async function secretsRead(secrets) {
    await Promise.allSettled(secrets.reading);
}

/**
 * The notes for the test a page belongs to.
 * @param {import('@playwright/test').Page} page
 * @returns {Secrets}
 */
export function secretsOf(page) {
    const secrets = secretsByContext.get(page.context());
    if (!secrets) throw new Error("This page's browser context doesn't come from the test fixtures.");
    return secrets;
}

/** The ways some text can be written into a URL, a header or a body. */
function spellings(text) {
    const uri = encodeURIComponent(text);
    return [
        text,
        uri,
        // As StreamSaver writes a file name into its download URLs (RFC 5987).
        uri.replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
        // A form body.
        uri.replace(/%20/g, '+'),
        // JSON with everything outside ASCII escaped.
        JSON.stringify(text).slice(1, -1).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`),
    ];
}

/**
 * Everything to look for, as { what, kind, forms }, each form a Buffer. `kind`
 * is 'storedName' for a name the server keeps, 'number', 'token' or 'invite'
 * for an account's, and 'file' for the rest.
 */
function lookFor(secrets) {
    const wanted = [];
    for (const name of secrets.names) {
        wanted.push({ what: `the file name "${name}"`, kind: 'file', forms: spellings(name).map((s) => Buffer.from(s)) });
    }
    for (const name of secrets.storedNames) {
        wanted.push({ what: `the file name "${name}"`, kind: 'storedName', forms: spellings(name).map((s) => Buffer.from(s)) });
    }
    for (const number of secrets.numbers) {
        const groups = number.match(/\d{4}/g);
        wanted.push({
            what: `the account number ${groups.join(' ')}`,
            kind: 'number',
            forms: [number, groups.join(' '), groups.join('-')].flatMap(spellings).map((s) => Buffer.from(s)),
        });
    }
    for (const token of secrets.tokens) {
        wanted.push({ what: `the sign-in token ${token.slice(0, 6)}…`, kind: 'token', forms: spellings(token).map((s) => Buffer.from(s)) });
    }
    for (const invite of secrets.invites) {
        wanted.push({ what: `the invite ${invite.slice(0, 6)}…`, kind: 'invite', forms: spellings(invite).map((s) => Buffer.from(s)) });
    }
    for (const code of secrets.codes) {
        const compact = code.replace('-', '');
        // The password after a 2-letter locator: its 2 letters and 4 digits, as CPace takes it (and as typed).
        const password = compact.slice(2);
        const forms = [code, compact, `${code.slice(0, 4)} ${code.slice(5)}`, password, `${password.slice(0, 2)}-${password.slice(2)}`];
        wanted.push({
            what: `the code ${code} or its password`,
            kind: 'file',
            forms: [...new Set(forms.flatMap((f) => [f, f.toLowerCase()]))].flatMap(spellings).map((s) => Buffer.from(s)),
        });
    }
    for (const [key, path] of secrets.keys) {
        const raw = Buffer.from(key, 'base64');
        wanted.push({
            what: `the key from the link to ${path}`,
            kind: 'file',
            forms: [...spellings(key), raw.toString('base64url'), raw.toString('hex')].map((s) => Buffer.from(s)).concat([raw]),
        });
    }
    return wanted;
}

/** Text as it is, and URL-decoded where that works. */
function withDecoded(text) {
    const decoded = [text];
    for (const t of [text, text.replace(/\+/g, ' ')]) {
        try {
            decoded.push(decodeURIComponent(t));
        } catch {
            // Not valid percent-encoding, so there's nothing to decode.
        }
    }
    return decoded.map((t) => Buffer.from(t));
}

const found = (haystacks, { forms }) => haystacks.some((h) => forms.some((f) => h.includes(f)));

/** Whether a request's body is where the server is meant to get this secret. */
function bodyMayHold(kind, method, pathname) {
    if (method !== 'POST') return false;
    if (kind === 'storedName') return pathname.startsWith('/upload/') || pathname === '/api/v4/uploads';
    if (kind === 'number') return pathname === '/api/v4/account/sign-in';
    if (kind === 'invite') return pathname === '/api/v4/account/redeem';
    return false;
}

/**
 * Every file name, key and account secret that reached the server in a
 * request, or went out in a WebSocket message a page sent, each described with
 * where it was found. The name of a file uploaded without encryption only
 * counts outside the body of an upload request, which is where the server is
 * meant to get it; an account number outside a sign-in's body, an invite
 * outside a redeem's, and a token outside an Authorization header and the
 * WebSocket messages that open a direct send's transfer.
 * @param {{ requests: () => { method: string, url: string, headers: object, body: Buffer }[] }} server
 * @param {Secrets} secrets
 * @returns {string[]}
 */
export function secretsSent(server, secrets) {
    const all = lookFor(secrets);
    const leaks = [];

    for (const { method, url, headers, body } of server.requests()) {
        const { pathname } = new URL(url, 'http://server');
        const request = `${method} ${pathname}`;
        const inUrl = withDecoded(url);
        const headersBut = (skip) => Object.entries(headers).filter(([name]) => name.toLowerCase() !== skip).flatMap(([, v]) => [v].flat()).flatMap((v) => withDecoded(String(v)));
        const inHeaders = headersBut(null);
        const inHeadersButAuthorization = headersBut('authorization');
        for (const secret of all) {
            if (found(inUrl, secret)) leaks.push(`${secret.what}, in the URL of ${request}`);
            if (found(secret.kind === 'token' ? inHeadersButAuthorization : inHeaders, secret)) leaks.push(`${secret.what}, in a header of ${request}`);
            if (!bodyMayHold(secret.kind, method, pathname) && found([body], secret)) leaks.push(`${secret.what}, in the body of ${request}`);
        }
    }

    for (const { url, payload } of secrets.messagesSent) {
        // Playwright gives a text message as a string, but Firefox's has one character per UTF-8 byte.
        const message = typeof payload === 'string' ? [Buffer.from(payload), Buffer.from(payload, 'latin1')] : [payload];
        for (const secret of all) {
            if (secret.kind === 'token') continue;
            if (found(message, secret)) leaks.push(`${secret.what}, in a WebSocket message to ${new URL(url).pathname}`);
        }
    }

    // The pages' consoles: no number, token or invite.
    // Firefox's own warnings name the page they're about by the address it was opened at, which for
    // an invite has its secret: that's the visitor's browser telling them, not the page writing it.
    const logged = secrets.logged.map((line) => Buffer.from(line.replace(/^(\[JavaScript Warning: .*) \{file: "[^"]*" line: \d+[^}]*\}\]$/s, '$1]')));
    for (const secret of all) {
        if (['number', 'token', 'invite'].includes(secret.kind) && found(logged, secret)) leaks.push(`${secret.what}, in a page's console`);
    }

    // The server's output: no number or token, written any way. (An invite can
    // be: the server logs its first admin's.)
    if (server.output) {
        const output = [Buffer.from(server.output.stdout ?? ''), Buffer.from(server.output.stderr ?? '')];
        for (const secret of all) {
            if ((secret.kind === 'number' || secret.kind === 'token') && found(output, secret)) leaks.push(`${secret.what}, in the server's output`);
        }
    }

    return leaks;
}

/**
 * Check that no file name or key reached the server (see secretsSent()).
 * @param {{ requests: () => { method: string, url: string, headers: object, body: Buffer }[] }} server
 * @param {Secrets} secrets
 */
export function expectNoSecretsSent(server, secrets) {
    expect(secretsSent(server, secrets), 'file names, keys and account secrets the server was sent').toEqual([]);
}

/**
 * Check what a browser context keeps for the server's origin: no cookies,
 * localStorage, sessionStorage, IndexedDB or Cache Storage, and at most one
 * service worker registration.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {string} origin
 * @param {string} which - Which context this is, for the failure message.
 */
export async function expectNothingStored(context, origin, which) {
    // Each page is asked where it is. Playwright's own idea of it can still be
    // about:blank when it never heard the page's navigation (Firefox, now and
    // then, on CI's runner), though the page is at the server's origin.
    const open = context.pages();
    const at = await Promise.all(open.map(whereIs));
    let pages = open.filter((_, i) => at[i]?.startsWith(`${origin}/`));
    if (pages.length === 0) {
        // Nothing of this origin is open any more, so open something that is.
        // Only the navigation's start is waited for, as a page's load can go
        // unheard in the same way; the page itself says when it has loaded.
        const page = await context.newPage();
        await page.goto(`${origin}/`, { waitUntil: 'commit', timeout: 15_000 }).catch((err) => {
            if (page.isClosed()) throw err;
        });
        const loaded = await page.waitForFunction((o) => location.href.startsWith(`${o}/`) && document.readyState === 'complete', origin, { polling: 100, timeout: 15_000 })
            .then(() => true, () => false);
        if (!loaded) throw new Error(`A page of the server's origin, opened to check what ${which} keeps, never loaded in 15 s: it says it's at ${(await whereIs(page)) ?? '(no answer in 10 s)'}.`);
        pages = [page];
    }

    // sessionStorage belongs to each tab, so every page is asked. The rest is shared by the origin.
    const perPage = await Promise.all(pages.map((p) => p.evaluate(() => ({
        localStorage: Object.keys(localStorage),
        sessionStorage: Object.keys(sessionStorage),
    }))));
    const shared = await pages[0].evaluate(async () => ({
        indexedDB: (await indexedDB.databases()).map((db) => db.name),
        // A page with no secure context (plain HTTP from another machine) has no Cache Storage to keep anything in.
        cacheStorage: globalThis.caches ? await caches.keys() : [],
        serviceWorkers: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope) : [],
    }));

    const stored = {
        cookies: (await context.cookies()).map((c) => `${c.name} for ${c.domain}`),
        localStorage: [...new Set(perPage.flatMap((p) => p.localStorage))],
        sessionStorage: [...new Set(perPage.flatMap((p) => p.sessionStorage))],
        indexedDB: shared.indexedDB,
        cacheStorage: shared.cacheStorage,
    };
    expect(stored, `what ${which} keeps for the server's origin`).toEqual({
        cookies: [], localStorage: [], sessionStorage: [], indexedDB: [], cacheStorage: [],
    });
    expect(shared.serviceWorkers.length, `service workers ${which} has registered: ${shared.serviceWorkers.join(', ')}`).toBeLessThanOrEqual(1);
}

/** A page's own location, asked of the page, or null if it doesn't answer in 10 s. */
function whereIs(page) {
    return Promise.race([
        page.evaluate(() => location.href).catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 10_000, null)),
    ]);
}
