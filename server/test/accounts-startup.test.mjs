// What the server does with accounts as it starts: the settings, strict on/off
// settings among them, the accounts file in its data folder, the first admin's
// invite, the admin-invite command, and what /api/info then says. How accounts
// work is in accounts.test.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { startServer, waitFor } from './helpers/harness.mjs';
import { account, admin, join, withAccounts } from './helpers/accounts.mjs';

const { createAccounts } = createRequire(import.meta.url)('../accounts.js');

const ACCOUNTS = { ENABLE_ACCOUNTS: 'true' };
const DAY = 24 * 60 * 60_000;

/** Start a server that's expected to refuse to start, and say how it stopped. */
async function refusedStart(env, opts = {}) {
    try {
        const server = await startServer({ env, ...opts });
        await server.stop();
    } catch (err) {
        if (err.exitCode === undefined) throw err;
        return { exitCode: err.exitCode, output: err.output.stdout + err.output.stderr };
    }
    assert.fail(`the server started with ${JSON.stringify(env)}`);
}

const running = (server, times = 1) => waitFor(() => server.output.stdout.split('is running').length > times, { what: 'the startup log' });

/** Start a server, run a check against it once its startup lines are out, then stop it. */
async function withServer(env, check, opts = {}) {
    const server = await startServer({ env, ...opts });
    try {
        if (!['NONE', 'ERROR', 'WARN'].includes(env.LOG_LEVEL)) await running(server);
        return await check(server);
    } finally {
        await server.stop();
    }
}

const output = (server) => server.output.stdout + server.output.stderr;
const linesNaming = (text, name) => text.split(/\r?\n/).filter((l) => l.includes(name)).map((l) => l.replace(/^\[[^\]]*\] /, ''));
const capabilities = async (server) => (await (await fetch(`${server.baseUrl}/api/info`)).json()).capabilities;
const fileOf = (server) => path.join(server.dataDir, 'accounts.sqlite');
const FIRST_ADMIN = /^\[INFO\] No admin yet\. Open \/invite#([A-Za-z0-9_-]{43}) at this server's address to become its admin\. It works once, within 24 hours\.$/;
const COMMAND_INVITE = /^Open \/invite#([A-Za-z0-9_-]{43}) at this server's address to become an admin\. It works once, within 24 hours\.\r?\n$/;
// With the Web UI off there's no page to open it on, so it's for the desktop app.
const FIRST_ADMIN_NO_WEB_UI = /^\[INFO\] No admin yet\. Paste \/invite#([A-Za-z0-9_-]{43}) into the desktop app's Redeem Invite to become this server's admin\. It works once, within 24 hours\.$/;
const COMMAND_INVITE_NO_WEB_UI = /^Paste \/invite#([A-Za-z0-9_-]{43}) into the desktop app's Redeem Invite to become an admin\. It works once, within 24 hours\.\r?\n$/;

/** The secrets of the first admin's invites in this output, in order. */
const firstAdminInvites = (text) => linesNaming(text, '/invite').map((line) => line.match(FIRST_ADMIN)?.[1] ?? `unexpected: ${line}`);

test('every on/off setting takes true or false in any case, and its default unset or empty', async () => {
    const on = { ENABLE_WEB_UI: 'TRUE', ENABLE_P2P: ' True ', ENABLE_UPLOAD: 'tRuE', UPLOAD_ENABLE_E2EE: 'True', UPLOAD_PRESERVE_UPLOADS: 'TRUE', ENABLE_ACCOUNTS: 'True', ACCOUNTS_ENABLE_WEB_ADMIN: 'TRUE' };
    await withServer(on, async (server) => {
        const given = await capabilities(server);
        assert.deepEqual([given.webUI.enabled, given.p2p.enabled, given.upload.enabled, given.upload.e2ee, given.accounts.enabled, given.accounts.webAdmin], [true, true, true, true, true, true]);
        assert.deepEqual(linesNaming(output(server), 'UPLOAD_PRESERVE_UPLOADS'), ['[INFO] UPLOAD_PRESERVE_UPLOADS: true']);
    });
    const off = { ENABLE_WEB_UI: 'FALSE', ENABLE_P2P: 'False', ENABLE_UPLOAD: 'true', UPLOAD_ENABLE_E2EE: 'False', UPLOAD_PRESERVE_UPLOADS: 'FALSE', ENABLE_ACCOUNTS: 'False' };
    await withServer(off, async (server) => {
        const given = await capabilities(server);
        assert.deepEqual([given.webUI.enabled, given.p2p.enabled, given.upload.e2ee, given.accounts], [false, false, false, { enabled: false }]);
        assert.deepEqual(linesNaming(output(server), 'UPLOAD_PRESERVE_UPLOADS'), ['[INFO] UPLOAD_PRESERVE_UPLOADS: false']);
    });
    for (const value of ['', '  ']) {
        await withServer({ ENABLE_WEB_UI: value, ENABLE_P2P: value, ENABLE_UPLOAD: value, ENABLE_ACCOUNTS: value }, async (server) => {
            const given = await capabilities(server);
            assert.deepEqual([given.webUI.enabled, given.p2p.enabled, given.upload.enabled, given.accounts.enabled], [true, true, false, false], JSON.stringify(value));
        });
        await withServer({ ENABLE_UPLOAD: 'true', UPLOAD_ENABLE_E2EE: value, UPLOAD_PRESERVE_UPLOADS: value, ...ACCOUNTS, ACCOUNTS_ENABLE_WEB_ADMIN: value }, async (server) => {
            const given = await capabilities(server);
            assert.deepEqual([given.upload.e2ee, given.accounts.webAdmin], [true, true], JSON.stringify(value));
            assert.deepEqual(linesNaming(output(server), 'UPLOAD_PRESERVE_UPLOADS'), ['[INFO] UPLOAD_PRESERVE_UPLOADS: false']);
        });
    }
});

test('anything else in an on/off setting stops the server with an error naming it', async () => {
    const needs = { UPLOAD_ENABLE_E2EE: { ENABLE_UPLOAD: 'true' }, UPLOAD_PRESERVE_UPLOADS: { ENABLE_UPLOAD: 'true' }, ACCOUNTS_ENABLE_WEB_ADMIN: ACCOUNTS };
    for (const name of ['ENABLE_WEB_UI', 'ENABLE_P2P', 'ENABLE_UPLOAD', 'UPLOAD_ENABLE_E2EE', 'UPLOAD_PRESERVE_UPLOADS', 'ENABLE_ACCOUNTS', 'ACCOUNTS_ENABLE_WEB_ADMIN']) {
        for (const value of ['yes', '1', 'truee']) {
            const { exitCode, output: said } = await refusedStart({ ...needs[name], [name]: value });
            assert.equal(exitCode, 1, `${name}=${value}`);
            assert.deepEqual(linesNaming(said, '[ERROR]'), [`[ERROR] Invalid ${name} environment variable. It must be true or false.`], `${name}=${value}`);
        }
    }
});

test('the accounts settings are off, on and 30 days unset, said at INFO, and ACCOUNTS_SESSION_DAYS takes 1 to 365', async () => {
    const said = (server) => [...linesNaming(output(server), 'Accounts Enabled'), ...linesNaming(output(server), 'ACCOUNTS_')];
    await withServer({}, async (server) => {
        assert.deepEqual(said(server), ['[INFO] Accounts Enabled: false']);
    });
    for (const [value, days] of [[undefined, 30], ['', 30], ['1', 1], [' 365 ', 365]]) {
        await withServer({ ...ACCOUNTS, ...(value === undefined ? {} : { ACCOUNTS_SESSION_DAYS: value }) }, async (server) => {
            assert.deepEqual(said(server), ['[INFO] Accounts Enabled: true', '[INFO] ACCOUNTS_ENABLE_WEB_ADMIN: true', `[INFO] ACCOUNTS_SESSION_DAYS: ${days}`], JSON.stringify(value));
        });
    }
});

test('any other ACCOUNTS_SESSION_DAYS stops the server with a clear error; with accounts off, neither of their settings is read', async () => {
    for (const value of ['0', '-1', '1.5', '366', 'abc', '1e2', '0x10', '30 days']) {
        const { exitCode, output: said } = await refusedStart({ ...ACCOUNTS, ACCOUNTS_SESSION_DAYS: value });
        assert.equal(exitCode, 1, `with ${JSON.stringify(value)}`);
        assert.deepEqual(linesNaming(said, '[ERROR]'), ['[ERROR] Invalid ACCOUNTS_SESSION_DAYS environment variable. It must be a whole number of days from 1 to 365.']);
    }
    await withServer({ ACCOUNTS_SESSION_DAYS: 'abc', ACCOUNTS_ENABLE_WEB_ADMIN: 'abc' }, async (server) => {
        assert.deepEqual(linesNaming(output(server), 'ACCOUNTS_'), []);
    });
});

test('/api/info says whether uploads and direct transfers need a sign-in and whether the web admin page is on, and never how many accounts there are', async () => {
    await withServer({ ...ACCOUNTS, ENABLE_UPLOAD: 'true' }, async (server) => {
        const before = await capabilities(server);
        assert.equal(before.upload.credentialRequired, true);
        assert.equal(before.p2p.credentialRequired, true);
        assert.deepEqual(before.accounts, { enabled: true, webAdmin: true });
        await withAccounts(server, async (accounts) => {
            await accounts.redeem(accounts.makeInvite({ role: 'admin' }).secret);
            accounts.makeInvite({ role: 'user' });
        });
        assert.deepEqual(await capabilities(server), before, 'an account and an invite change nothing in it');
    });
    await withServer({ ...ACCOUNTS, ACCOUNTS_ENABLE_WEB_ADMIN: 'false' }, async (server) => {
        const given = await capabilities(server);
        assert.deepEqual(given.upload, { enabled: false });
        assert.deepEqual(given.accounts, { enabled: true, webAdmin: false });
    });
    await withServer({ ...ACCOUNTS, ENABLE_WEB_UI: 'false', ENABLE_UPLOAD: 'true', ENABLE_P2P: 'false' }, async (server) => {
        const given = await capabilities(server);
        assert.deepEqual(given.p2p, { enabled: false });
        assert.deepEqual(given.accounts, { enabled: true, webAdmin: false }, 'with no Web UI there\'s no admin page');
    });
    await withServer({ ENABLE_UPLOAD: 'true' }, async (server) => {
        const given = await capabilities(server);
        assert.deepEqual([given.upload.credentialRequired, given.p2p.credentialRequired, given.accounts], [false, false, { enabled: false }]);
    });
});

test('with accounts off, no accounts file is made and nothing is said of an admin', async () => {
    await withServer({ LOG_LEVEL: 'DEBUG', ENABLE_UPLOAD: 'true' }, async (server) => {
        assert.deepEqual(fs.readdirSync(server.dataDir), ['uploads']);
        assert.deepEqual(linesNaming(output(server), 'admin'), []);
        const { exitCode } = await server.command(['admin-invite']);
        assert.equal(exitCode, 1);
        assert.deepEqual(fs.readdirSync(server.dataDir), ['uploads'], 'nor by the command');
    });
});

test('the accounts file is beside uploads/, and a restart that clears the uploads leaves it, so the same number still signs in', async () => {
    await withServer({ ...ACCOUNTS, ENABLE_UPLOAD: 'true' }, async (server) => {
        assert.deepEqual(fs.readdirSync(server.dataDir).sort(), ['accounts.sqlite', 'uploads']);
        const { number } = await withAccounts(server, (accounts) => accounts.redeem(accounts.makeInvite({ role: 'user' }).secret));
        const upload = path.join(server.uploadsDir, 'objects', 'left-by-an-upload');
        fs.writeFileSync(upload, 'x');
        const before = fs.readFileSync(fileOf(server));

        await server.restart();
        await running(server, 2);
        assert.equal(fs.existsSync(upload), false, 'the uploads were cleared');
        assert.ok((await withAccounts(server, (accounts) => accounts.signIn(number))).token);

        // Turned off it stays as it was, and turned on again it's used.
        await server.restart({ env: { ENABLE_ACCOUNTS: 'false', ENABLE_UPLOAD: 'false' } });
        assert.ok(fs.existsSync(fileOf(server)));
        await server.restart({ env: ACCOUNTS });
        assert.ok((await withAccounts(server, (accounts) => accounts.signIn(number))).token);
        assert.equal(fs.readFileSync(fileOf(server)).length, before.length);
    });
});

/** Takes away everyone's right to make files in this folder. */
const makeUnwritable = (folder) => {
    if (process.platform === 'win32') execFileSync('icacls', [folder, '/deny', '*S-1-1-0:(WD,AD)'], { stdio: 'ignore' });
    else fs.chmodSync(folder, 0o555);
};

test('with accounts on, a data folder that can\'t be written stops the server before it touches the uploads, and the command too', {
    skip: process.getuid?.() === 0 && 'root can write anywhere',
}, async () => {
    for (const kept of [false, true]) {
        const said = await refusedStart({ ...ACCOUNTS, ENABLE_UPLOAD: 'true' }, {
            prepare: (dir) => {
                const data = path.join(dir, 'data');
                // With an accounts file already there too, which can itself be written.
                if (kept) createAccounts({ dataDir: data }).close();
                else fs.mkdirSync(data);
                makeUnwritable(data);
            },
        });
        assert.equal(said.exitCode, 1);
        const errors = linesNaming(said.output, '[ERROR]');
        assert.equal(errors.length, 1);
        assert.match(errors[0], /^\[ERROR\] Accounts can't start: the data folder isn't writable\. \(.*data\)$/, kept ? 'with a file there' : 'with none');
        assert.deepEqual(linesNaming(said.output, 'Cleaning directory'), []);
    }
    await withServer(ACCOUNTS, async (server) => {
        makeUnwritable(server.dataDir);
        const { exitCode, stdout, stderr } = await server.command(['admin-invite']);
        assert.deepEqual({ exitCode, stdout }, { exitCode: 1, stdout: '' });
        assert.match(stderr, /^Accounts can't start: the data folder isn't writable\. \(.*data\)\r?\n$/);
    });
});

test('a file that isn\'t an accounts file stops the server, naming it', async () => {
    const { exitCode, output: said } = await refusedStart(ACCOUNTS, {
        prepare: (dir) => {
            fs.mkdirSync(path.join(dir, 'data'));
            fs.writeFileSync(path.join(dir, 'data', 'accounts.sqlite'), 'Not a database. '.repeat(100));
        },
    });
    assert.equal(exitCode, 1);
    const errors = linesNaming(said, '[ERROR]');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^\[ERROR\] Accounts can't start: this version can't read the accounts file\. \(.*accounts\.sqlite\)$/);
});

test('until there\'s an admin, each start logs one new invite for the first one, at INFO, which the accounts file never holds', async () => {
    await withServer({ ...ACCOUNTS, LOG_LEVEL: 'DEBUG' }, async (server) => {
        await server.restart({ env: { LOG_LEVEL: 'INFO' } });
        await running(server, 2);
        const secrets = firstAdminInvites(output(server));
        assert.equal(secrets.length, 2, 'one for each start');
        assert.match(secrets.join(' '), /^[A-Za-z0-9_-]{43} [A-Za-z0-9_-]{43}$/);
        assert.notEqual(secrets[0], secrets[1]);
        await withAccounts(server, async (accounts) => {
            for (const secret of secrets) assert.deepEqual(await accounts.redeem(secret), { refused: 'INVITE_INVALID' });
            await accounts.redeem(accounts.makeInvite({ role: 'admin' }).secret);
        });
        await server.restart();
        await running(server, 3);
        assert.equal(firstAdminInvites(output(server)).length, 2, 'nothing more once there\'s an admin');
    });
});

test('below INFO the first admin\'s invite isn\'t logged, and at NONE nothing is, while the command still prints one', async () => {
    for (const level of ['WARN', 'NONE']) {
        await withServer({ ...ACCOUNTS, LOG_LEVEL: level }, async (server) => {
            assert.equal((await fetch(`${server.baseUrl}/api/info`)).status, 200);
            const { exitCode, stdout, stderr } = await server.command(['admin-invite']);
            assert.deepEqual({ exitCode, stderr }, { exitCode: 0, stderr: '' });
            assert.match(stdout, COMMAND_INVITE, level);
            assert.deepEqual(linesNaming(output(server), '/invite'), [], level);
            if (level === 'NONE') assert.equal(output(server), '');
        });
    }
});

test('admin-invite prints a working admin invite for 24 hours beside the running server, with an admin or without', async () => {
    await withServer(ACCOUNTS, async (server) => {
        for (const admins of [0, 1]) {
            const { exitCode, stdout, stderr } = await server.command(['admin-invite']);
            assert.deepEqual({ exitCode, stderr }, { exitCode: 0, stderr: '' });
            const [, secret] = stdout.match(COMMAND_INVITE) ?? assert.fail(stdout);
            await withAccounts(server, async (accounts) => {
                assert.equal((await accounts.redeem(secret)).role, 'admin', `with ${admins}`);
                assert.deepEqual(await accounts.redeem(secret), { refused: 'INVITE_INVALID' });
            });
        }
        const { stdout } = await server.command(['admin-invite']);
        const [, secret] = stdout.match(COMMAND_INVITE);
        const late = createAccounts({ dataDir: server.dataDir, now: () => Date.now() + DAY });
        assert.deepEqual(await late.redeem(secret), { refused: 'INVITE_INVALID' });
        late.close();
    });
});

test('with the Web UI off, the first admin\'s invite and the command\'s say to paste it into the desktop app, and both still work', async () => {
    await withServer({ ...ACCOUNTS, ENABLE_WEB_UI: 'false' }, async (server) => {
        const lines = linesNaming(output(server), '/invite');
        assert.equal(lines.length, 1, lines.join('\n'));
        const [, logged] = lines[0].match(FIRST_ADMIN_NO_WEB_UI) ?? assert.fail(lines[0]);
        const { exitCode, stdout, stderr } = await server.command(['admin-invite']);
        assert.deepEqual({ exitCode, stderr }, { exitCode: 0, stderr: '' });
        const [, printed] = stdout.match(COMMAND_INVITE_NO_WEB_UI) ?? assert.fail(stdout);
        // The logged one is held by the running server, so it's redeemed over HTTP, as a person would.
        const res = await account.redeem(server, logged);
        assert.equal(res.status, 201);
        assert.equal((await res.json()).role, 'admin');
        await withAccounts(server, async (accounts) => {
            assert.equal((await accounts.redeem(printed)).role, 'admin');
        });
        // ENABLE_WEB_UI set wrong stops the command too.
        const wrong = await server.command(['admin-invite'], { ENABLE_WEB_UI: 'yes' });
        assert.deepEqual({ exitCode: wrong.exitCode, stdout: wrong.stdout, stderr: wrong.stderr.trim() }, { exitCode: 1, stdout: '', stderr: 'Invalid ENABLE_WEB_UI environment variable. It must be true or false.' });
    });
});

test('/invite is the home page with accounts and the Web UI on, and the not-found page otherwise', async () => {
    for (const [env, status] of [[{}, 404], [{ ...ACCOUNTS, ENABLE_WEB_UI: 'false' }, 404], [ACCOUNTS, 200]]) {
        await withServer({ LOG_LEVEL: 'NONE', ...env }, async (server) => {
            const res = await fetch(`${server.baseUrl}/invite`);
            const html = await res.text();
            assert.equal(res.status, status, JSON.stringify(env));
            assert.equal(res.headers.get('content-type')?.startsWith('text/html'), true, JSON.stringify(env));
            assert.equal(html.includes('id="inviteCard"'), status === 200, JSON.stringify(env));
        });
    }
});

/** GET a path exactly as it's written: fetch would tidy it first. */
const getAsWritten = (server, asWritten) => new Promise((resolve, reject) => {
    const { hostname, port } = new URL(server.baseUrl);
    http.get({ hostname, port, path: asWritten }, (res) => {
        let body = '';
        res.setEncoding('utf8').on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
});

test('the Accounts view and its script are served only with ACCOUNTS_ENABLE_WEB_ADMIN on, while its routes answer either way', async () => {
    const OFF = { ...ACCOUNTS, ACCOUNTS_ENABLE_WEB_ADMIN: 'false' };
    // The script, however its path is written: the last two are other names Windows has for a file.
    const written = ['/js/accounts-view.js?v=1', '/js//accounts-view.js', '/css/../js/accounts-view.js', '/js/%61ccounts-view.js', '/JS/Accounts-View.js',
        '/views/scripts/accounts-view.js', '/../views/scripts/accounts-view.js', '/js/..%2f..%2fviews/scripts/accounts-view.js', '/js/accounts-view.js::$DATA', '/js/ACCOUN~1.JS'];
    for (const [env, on] of [[ACCOUNTS, true], [OFF, false], [{ ...ACCOUNTS, ENABLE_WEB_UI: 'false' }, false], [{}, false]]) {
        await withServer({ LOG_LEVEL: 'NONE', RATE_LIMIT_MAX_REQUESTS: '0', ...env }, async (server) => {
            const what = JSON.stringify(env);
            const script = await fetch(`${server.baseUrl}/js/accounts-view.js`);
            assert.equal(script.status, on ? 200 : 404, what);
            assert.equal(script.headers.get('content-type')?.split(';')[0], on ? 'text/javascript' : 'text/html', what);
            assert.equal((await script.text()).includes('mountAccountsView'), on, what);
            if (!on) for (const asWritten of written) {
                const { status, body } = await getAsWritten(server, asWritten);
                assert.equal(status, 404, `${asWritten}, with ${what}`);
                assert.doesNotMatch(body, /mountAccountsView/, `${asWritten}, with ${what}`);
            }
            // The rest of the page's scripts are served as they were.
            const other = await fetch(`${server.baseUrl}/js/account.js`);
            assert.equal(other.status, 200, what);
            assert.match(await other.text(), /mountAccountsView/, what);
            for (const page of ['/', '/invite']) {
                const html = await (await fetch(server.baseUrl + page)).text();
                for (const part of ['accounts-view.js', 'id="accountsCard"', 'id="accountsBtn"', 'id="inviteNewModal"']) assert.equal(html.includes(part), on, `${part} in ${page}, with ${what}`);
            }
            if (!env.ENABLE_ACCOUNTS) return;
            const { token } = await join(server, { role: 'admin' });
            const listed = await admin.list(server, { Authorization: `Bearer ${token}` });
            assert.equal(listed.status, 200, what);
            assert.equal((await listed.json()).accounts.length, 1, what);
        });
    }
});

test('with accounts off, set wrong, or another word in its place, the command says so and exits 1', async () => {
    await withServer({ LOG_LEVEL: 'NONE' }, async (server) => {
        for (const [args, env, message] of [
            [['admin-invite'], {}, 'Accounts are off. Set ENABLE_ACCOUNTS=true first.'],
            [['admin-invite'], { ENABLE_ACCOUNTS: 'yes' }, 'Invalid ENABLE_ACCOUNTS environment variable. It must be true or false.'],
            [['invite'], ACCOUNTS, 'Unknown command: invite. The one command is admin-invite.'],
        ]) {
            const { exitCode, stdout, stderr } = await server.command(args, env);
            assert.deepEqual({ exitCode, stdout, stderr: stderr.trim() }, { exitCode: 1, stdout: '', stderr: message });
        }
        assert.equal(fs.existsSync(fileOf(server)), false);
    });
});
