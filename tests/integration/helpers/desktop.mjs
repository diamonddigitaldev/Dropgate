// The desktop app, launched the way a person would launch it, with a throwaway
// profile, against the test's own local server.
//
// Each launch runs the client in client/ with its own Electron build, through
// Playwright's _electron:
// - with --user-data-dir set to a temporary profile, so it never reads or writes
//   yours. (Moving APPDATA doesn't move it.);
// - without ELECTRON_RUN_AS_NODE, which some shells set, and which makes Electron
//   run as plain Node;
// - with desktop-preload.cjs loaded first, to write down its notifications,
//   clipboard writes and windows. Off CI it only writes them down, so your
//   clipboard is left alone (see there).
//
// A browser context watches the app's own requests too, and the test fails if
// any goes anywhere but the test's server. The app checks for updates only when
// it's packaged, so running it from source sends nothing to GitHub.
//
// Every launch also gets --no-proxy-server. Without it, the app looks for a
// proxy by itself when the system says to, as Windows does by default
// ("Automatically detect settings"): it asks the network for a WPAD proxy script
// over DHCP and DNS. After a test passes, each launch's net log must show it
// never looked, and never looked up any name beyond this machine. The app's
// spell checker is pointed at this machine for its dictionaries too.
//
// The network service, once the app starts one, runs with the test's own
// adapters (network-stand-in.cjs), and never your real ones: a stand-in adapter
// is a loopback address (127.0.0.3), so the server's record of where each
// connection came from tells a bound one from any other, and nothing leaves the
// machine.
//
// When a desktop test doesn't go as expected, its failure says what the test saw
// (Desktop.report()): what the TLS proxy saw, what reached the server, the app's
// requests that failed or never finished, when its pages stopped answering and
// what they were doing (desktop-pauses.cjs), what each run's network stack did
// (its net log, netlog.mjs), and what each run of the app wrote down.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';
import { expect, passed, test as base } from './test.mjs';
import { lanAddress, NO_LAN_ADDRESS } from './lan.mjs';
import { describeNetLog, outsideLookups, proxyLookups, proxySettings, requestedUrls } from './netlog.mjs';
import { mainThreadWork } from './page-trace.mjs';
import { startTlsProxy } from './tls.mjs';

export { expect };

// No trailing separator: on Windows, a backslash before the closing quote of an argument escapes it.
const CLIENT_DIR = fileURLToPath(new URL('../../../client', import.meta.url));
const PRELOAD = fileURLToPath(new URL('./desktop-preload.cjs', import.meta.url));

/** The client's own Electron build. The electron package downloads it the first time it's asked for. */
const electronPath = () => createRequire(path.join(CLIENT_DIR, 'package.json'))('electron');

/**
 * The test's stand-in adapter: its name, and its address, another loopback one
 * than the server's. On Linux it's the kernel's own name for loopback, so
 * Linux's route check, which is real here, finds the route goes through it.
 */
export const STAND_IN = process.platform === 'linux' ? 'lo' : 'Test Adapter';
export const STAND_IN_ADDRESS = '127.0.0.3';

/**
 * Write the stand-in adapters' file (network-stand-in.cjs), as os.networkInterfaces() lists them.
 * @param {string} file
 * @param {Record<string, string | string[]>} adapters - Each one's name, and its address or addresses.
 */
export function writeAdapters(file, adapters) {
    const entries = Object.fromEntries(Object.entries(adapters).map(([name, addresses]) => [name, [addresses].flat().map((address) => ({
        address, netmask: '255.255.255.255', family: address.includes(':') ? 'IPv6' : 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: `${address}/32`,
    }))]));
    // Whole or not at all: the service reads it each second.
    const next = `${file}.next`;
    fs.writeFileSync(next, JSON.stringify(entries));
    fs.renameSync(next, file);
}

/** Don't look for a proxy: connect directly (see the top of this file). */
const NO_PROXY = '--no-proxy-server';

/**
 * Where the app's spell checker is told to download its dictionaries from, unless
 * a test says otherwise: a port on this machine that nothing answers. On Linux
 * the app would otherwise download them from Google's servers as it starts (see
 * desktop-preload.cjs, and desktop/dictionaries.spec.mjs).
 */
const NO_DICTIONARIES = 'http://127.0.0.1:9/';

/** Whether the app may use the real clipboard and show notifications: in CI, or when asked to. */
export const realClipboard = () => Boolean(process.env.CI) || process.env.DROPGATE_TEST_REAL_CLIPBOARD === '1';

const appEnv = (extra = {}) => {
    const env = { ...process.env, ...extra };
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
};

/** Wait for a child process to exit, and return its exit code. */
async function exitOf(child, timeout, what) {
    if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        const timedOut = sleep(timeout).then(() => { throw new Error(`${what} didn't exit within ${timeout / 1000} s.`); });
        await Promise.race([exited, timedOut]);
    }
    return child.exitCode;
}

/** Whether a request is to a server, rather than for one of the app's own files. */
const toServer = (url) => /^(https?|wss?):$/.test(new URL(url).protocol);

/**
 * The events in a run's file, one a line, in order. The app can still be
 * writing its last one (on Linux a read can get a write's first part, up to a
 * 4,096-byte page of the file), so anything after the last newline is left out:
 * the next read has it whole. Any other line that doesn't parse throws.
 * @param {string} file
 * @returns {{ at: number, event: string, [key: string]: any }[]}
 */
export function readEvents(file) {
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.pop();
    return lines.map((line) => JSON.parse(line));
}

/** One run of the app. */
export class DesktopApp {
    /**
     * The app's requests to servers that haven't finished or failed yet, with when each began.
     * @type {Map<import('@playwright/test').Request, number>}
     */
    unfinished = new Map();
    /**
     * The app's requests to servers that failed: when each began and failed, and why.
     * @type {{ request: import('@playwright/test').Request, began: number, at: number, error: string }[]}
     */
    failed = [];

    /**
     * @param {import('@playwright/test').ElectronApplication} app
     * @param {string} eventsFile
     * @param {string} netLog - Where this run's network stack writes its net log (netlog.mjs).
     */
    constructor(app, eventsFile, netLog) {
        this.app = app;
        this.eventsFile = eventsFile;
        this.netLog = netLog;
        /** How its process ended, once it has, and when: { code, signal, at }. */
        this.ended = null;
        /** The end of what it wrote to stderr, but D-Bus's complaints: a crash's own lines are there. */
        this.stderr = [];
        const child = app.process();
        /** Kept, as Playwright no longer gives it once the app has quit. */
        this.child = child;
        child.once('exit', (code, signal) => {
            this.ended = { code, signal, at: Date.now() };
        });
        child.stderr?.on('data', (chunk) => {
            const lines = String(chunk).split(/\r?\n/).filter((line) => line.trim() && !/dbus\/(bus|object_proxy)\.cc/.test(line));
            this.stderr = [...this.stderr, ...lines].slice(-40);
        });
        const context = app.context();
        context.on('request', (request) => {
            if (toServer(request.url())) this.unfinished.set(request, Date.now());
        });
        context.on('requestfinished', (request) => this.unfinished.delete(request));
        context.on('requestfailed', (request) => {
            if (!this.unfinished.has(request)) return;
            this.failed.push({ request, began: this.unfinished.get(request), at: Date.now(), error: request.failure()?.errorText ?? 'no reason given' });
            this.unfinished.delete(request);
        });
    }

    /**
     * The app's main window, once it has finished setting itself up
     * (window:ready). Until then it may still be filling in its saved settings
     * over what a test types, and its buttons may do nothing. The hidden
     * transfer window can open first (Share with Dropgate checks the server
     * before it opens the main window to ask anything), so it's passed over.
     */
    async window() {
        const isMain = (page) => page.url().endsWith('/index.html');
        await expect.poll(() => this.app.windows().some(isMain),
            { message: 'whether the main window has opened', timeout: 15_000 }).toBe(true);
        const window = this.app.windows().find(isMain);
        const id = await (await this.app.browserWindow(window)).evaluate((win) => win.id);
        await expect.poll(() => this.eventsOf('window-ready').some((e) => e.id === id),
            { message: 'whether the window has finished setting itself up', timeout: 15_000 }).toBe(true);
        return window;
    }

    /**
     * The transfer window's page: hidden, in a session of its own, where the
     * app's server checks and uploads run, so it's where their requests are
     * held (route()) and their clock moved (clock). The app starts it the
     * first time it has work for it, such as Test.
     */
    async transferWindow() {
        const isTransfer = (page) => page.url().endsWith('/transfer.html');
        await expect.poll(() => this.app.windows().some(isTransfer),
            { message: 'whether the transfer window has opened', timeout: 15_000 }).toBe(true);
        return this.app.windows().find(isTransfer);
    }

    /**
     * Everything the preload wrote down for this run, in order.
     * @returns {{ at: number, event: string, [key: string]: any }[]}
     */
    events() {
        return readEvents(this.eventsFile);
    }

    /** Only the events of one kind. */
    eventsOf(kind) {
        return this.events().filter((e) => e.event === kind);
    }

    /** Whether the app is still running. */
    get running() {
        return this.child.exitCode === null && this.child.signalCode === null;
    }

    /** Wait for the app to quit by itself, and return its exit code. The wait ends well inside a test's time, so a hang gets its report. */
    exited(timeout = 30_000) {
        return exitOf(this.child, timeout, 'The desktop app');
    }

    /** Quit, as Exit in the app's menu does. */
    async quit() {
        if (this.running) await this.app.close();
    }
}

/** The desktop app for one test: its profile, its files, and every run of it. */
class Desktop {
    /** @type {DesktopApp[]} */
    runs = [];
    /** @type {string[]} */
    elsewhere = [];
    /**
     * Every launch's net log, with what to call it. A launch that hands its
     * arguments to the app already running (launchAgain()) quits before its
     * network stack starts, so its log is empty.
     * @type {{ label: string, file: string, handsOn: boolean }[]}
     */
    netLogs = [];
    /** Where the app's spell checker downloads its dictionaries from, for the next launch. */
    dictionaryUrl = NO_DICTIONARIES;
    /** How late main's grants reach the file service in the next launch, in ms (desktop-preload.cjs): none by default. */
    grantDelayMs = 0;
    /**
     * How much longer each copy to the clipboard takes in the next launches, in
     * ms, or 'never' for one that never finishes (desktop-preload.cjs).
     * @type {number | 'never'}
     */
    copyDelayMs = 0;
    /** Whether the next launch is told it runs on Wayland, where a copy takes a press in the window. */
    wayland = false;
    /** The next launch's system DNS server for the network service ("127.0.0.2:5353"): none by default. */
    dnsServer = null;
    /** Whether the next launch's network service stays silent, never saying it's there (network-stand-in.cjs). */
    silentNetwork = false;
    /** The next launch's stand-in for db-ip.com (dbip.mjs), its address: with none, DB-IP's downloads are refused on this machine. */
    dbIp = null;
    /** How much of its trace the next launch keeps, in KB (desktop-pauses.cjs): null, its own 32 MB. */
    traceKb = null;
    /** Other addresses the app may ask in this test, each as an origin: by default, only the test's server's and its TLS proxy's. */
    alsoAllowed = [];
    /** The test's server at this machine's LAN address, once a test asks for it (lanUrl), or null. */
    lanUrl = null;
    /**
     * The next launch's language, such as 'en-GB': none, the machine's. Given as --lang, which Linux's
     * Chromium ignores, reading it from the environment instead, so as LANGUAGE and LANG too.
     * @type {string | null}
     */
    language = null;

    /**
     * @param {object} opts
     * @param {number} opts.started - When the test started, in ms since 1970: the report's times are from here.
     * @param {string} opts.root - A temporary folder for the profile, the files and the events.
     * @param {{ baseUrl: string, requests: () => any[] }} opts.server
     * @param {{ url: string, describe: (since: number) => string } | null} opts.proxy - The TLS proxy in front of the server, if there is one.
     * @param {import('./privacy.mjs').Secrets} opts.secrets
     * @param {boolean} opts.real - Whether the clipboard and notifications are real.
     */
    constructor({ started, root, server, proxy, secrets, real }) {
        this.started = started;
        this.root = root;
        this.server = server;
        this.proxy = proxy;
        this.secrets = secrets;
        this.real = real;
        this.profile = path.join(root, 'profile');
        this.folder = path.join(root, 'Secret Folder');
        fs.mkdirSync(this.folder);
        // The system's Downloads folder, as the app sees it (desktop-preload.cjs): the test's own.
        this.downloads = path.join(root, 'Downloads');
        fs.mkdirSync(this.downloads);
        // The adapters the network service sees (network-stand-in.cjs).
        this.adaptersFile = path.join(root, 'adapters.json');
        this.setAdapters({ [STAND_IN]: STAND_IN_ADDRESS });
        // The location data in the app's resources, as main and the network service read it (desktop-preload.cjs):
        // the test's own, outside the profile, and not there unless it writes some. A fetched client/location-data is never read.
        this.locationData = path.join(root, 'location-data');
        // Where the monthly refresh keeps what it downloads: the app's own folder, in its profile.
        this.refreshedData = path.join(this.profile, 'Location Data');
    }

    /**
     * The adapters the app's network service lists from now on: read each
     * second, so one taken away here is gone by its next read.
     * @param {Record<string, string | string[]>} adapters - Each one's name, and its address or addresses.
     */
    setAdapters(adapters) {
        writeAdapters(this.adaptersFile, adapters);
    }

    /** The address the app is given for the server: the TLS proxy's when there is one. */
    get serverUrl() {
        return this.proxy?.url ?? this.server.baseUrl;
    }

    /**
     * Write a file for the app to share, and return its full path.
     * @param {{ name: string, buffer: Buffer }} file
     */
    addFile({ name, buffer }) {
        const file = path.join(this.folder, name);
        fs.writeFileSync(file, buffer);
        return file;
    }

    /**
     * Launch the app with these arguments after the app's own folder.
     * @param {...string} args
     */
    async launch(...args) {
        const eventsFile = path.join(this.root, `events-${this.runs.length + 1}.jsonl`);
        const netLog = path.join(this.root, `netlog-${this.runs.length + 1}.json`);
        this.netLogs.push({ label: `run ${this.runs.length + 1}`, file: netLog, handsOn: false });
        const app = await electron.launch({
            executablePath: electronPath(),
            args: ['-r', PRELOAD, `--user-data-dir=${this.profile}`, NO_PROXY, `--log-net-log=${netLog}`, CLIENT_DIR, ...args,
                ...(this.language ? [`--lang=${this.language}`] : [])],
            env: appEnv({
                ...(this.language ? { LANGUAGE: this.language.replace('-', '_'), LANG: `${this.language.replace('-', '_')}.UTF-8` } : {}),
                DROPGATE_TEST_EVENTS: eventsFile,
                DROPGATE_TEST_REAL_CLIPBOARD: this.real ? '1' : '0',
                DROPGATE_TEST_DICTIONARY_URL: this.dictionaryUrl,
                DROPGATE_TEST_DOWNLOADS: this.downloads,
                DROPGATE_TEST_GRANT_DELAY_MS: String(this.grantDelayMs),
                DROPGATE_TEST_COPY_DELAY_MS: String(this.copyDelayMs),
                ...(this.wayland ? { DROPGATE_TEST_WAYLAND: '1' } : {}),
                DROPGATE_TEST_ADAPTERS: this.adaptersFile,
                DROPGATE_TEST_LOCATION_DATA: this.locationData,
                ...(this.dnsServer ? { DROPGATE_TEST_DNS: this.dnsServer } : {}),
                ...(this.silentNetwork ? { DROPGATE_TEST_NETWORK_SILENT: '1' } : {}),
                ...(this.traceKb ? { DROPGATE_TEST_TRACE_KB: String(this.traceKb) } : {}),
                ...(this.dbIp ? { DROPGATE_TEST_DBIP: this.dbIp } : {}),
            }),
            // The TLS proxy's certificate is made up for the test, so the app is told to accept it.
            ignoreHTTPSErrors: Boolean(this.proxy),
        });
        const allowed = new Set([new URL(this.server.baseUrl).origin, ...(this.proxy ? [this.proxy.url] : []), ...this.alsoAllowed]);
        app.context().on('request', (request) => {
            if (toServer(request.url()) && !allowed.has(new URL(request.url()).origin)) this.elsewhere.push(request.url());
        });
        // No secret is in its windows' consoles either (privacy.mjs).
        app.context().on('console', (message) => this.secrets.logged.push(message.text()));
        app.context().on('weberror', (e) => this.secrets.logged.push(`${e.error()}\n${e.error()?.stack ?? ''}`));
        const run = new DesktopApp(app, eventsFile, netLog);
        this.runs.push(run);
        return run;
    }

    /**
     * "Share with Dropgate": launch the app as Windows does from a file's context
     * menu, with the file's path and --upload.
     * @param {string} file
     */
    share(file) {
        return this.launch(file, '--upload');
    }

    /**
     * Launch the app again while it's already running, with nothing watching
     * it, as Windows does for "Share with Dropgate" when the app is open. That
     * second process hands its arguments to the one running and quits. Resolves
     * with its exit code.
     * @param {...string} args
     */
    async launchAgain(...args) {
        // Playwright turns Chromium's sandbox off on Linux, where it needs setting up as root.
        const noSandbox = process.platform === 'linux' ? ['--no-sandbox'] : [];
        const count = this.netLogs.filter((log) => log.handsOn).length + 1;
        const netLog = path.join(this.root, `netlog-again-${count}.json`);
        this.netLogs.push({ label: `second launch ${count}`, file: netLog, handsOn: true });
        const child = spawn(electronPath(), [...noSandbox, `--user-data-dir=${this.profile}`, NO_PROXY, `--log-net-log=${netLog}`, CLIENT_DIR, ...args], {
            env: appEnv(),
            stdio: 'ignore',
        });
        try {
            return await exitOf(child, 30_000, 'The second launch of the desktop app');
        } catch (err) {
            child.kill();
            throw err;
        }
    }

    /**
     * Add the test's server, in Settings > Servers, as a person would: Add
     * Server, its address, Check, then Add Server once it has found it. The
     * first saved is the default. Then set its settings for new uploads in its
     * row ("New uploads to this server"), if any are given, and go back to
     * Upload.
     * @param {import('@playwright/test').Page} window
     * @param {object} [opts]
     * @param {string} [opts.url] - The address to add: the test's server's, by default.
     * @param {{ value: number, unit: 'minutes' | 'hours' | 'days' }} [opts.lifetime]
     * @param {number} [opts.maxDownloads]
     */
    async setUp(window, { url = this.serverUrl, lifetime, maxDownloads } = {}) {
        await addServer(window, url);
        await setServerOptions(window, url, { lifetime, maxDownloads });
        await window.locator('#nav-rail').getByRole('button', { name: 'Upload' }).click();
    }

    /**
     * Upload files from Upload, with their card's Upload button, and return
     * the link the card shows. Each file is written to the test's folder and
     * picked from there, as a person picks one: the window hands main each
     * file's path, and never reads a file itself. The files picked together
     * are one upload, the newest card.
     * @param {import('@playwright/test').Page} window
     * @param {{ name: string, mimeType: string, buffer: Buffer }[]} files
     * @param {{ encrypted: boolean }} opts - Whether the window should say the upload will be
     *   end-to-end encrypted. When it won't be, the window asks first (the Upload Security Warning), and
     *   this answers "Upload Anyway".
     */
    async upload(window, files, { encrypted }) {
        this.secrets.addFiles(files, { storedByServer: !encrypted });
        const plain = plainHttpOf(await defaultServerRow(window).locator('.server-address').textContent());
        await expect(serverStatus(defaultServerRow(window)), 'how uploads go to the default server, as its row says').toHaveText(encrypted ? (plain ? PLAIN_HTTP : ENCRYPTED) : NOT_ENCRYPTED);
        const before = await uploadCards(window).count();
        await window.locator('#file-input').setInputFiles(files.map((file) => this.addFile(file)));
        await expect(uploadCards(window), 'the upload of the files picked').toHaveCount(before + 1);
        await uploadButton(window).click();
        if (!encrypted) await securityWarning(window).getByRole('button', { name: 'Upload Anyway' }).click();
        await expect(uploadStatus(window)).toHaveText(/^Uploaded · /, { timeout: 30_000 });
        const link = await uploadLink(window).inputValue();
        this.secrets.addLink(link);
        return link;
    }

    /**
     * Where a browser opens one of the app's links. A link through the TLS proxy
     * is opened from the server's own address instead, as the other tests' pages
     * are, with the browser playing the proxy's part (see playwright.config.mjs).
     * @param {string} link
     */
    receivingUrl(link) {
        const url = new URL(link);
        return `${this.server.baseUrl}${url.pathname}${url.search}${url.hash}`;
    }

    async close() {
        for (const run of this.runs) await run.quit().catch(() => {});
    }

    /** The app's requests that failed or never finished, as Playwright saw them, for report(). */
    appRequests() {
        const ms = (at) => `+${Math.round(at - this.started)} ms`;
        const lines = [];
        for (const [i, run] of this.runs.entries()) {
            for (const { request, began, at, error } of run.failed) {
                lines.push({ began, text: `${request.method()} ${request.url()} (run ${i + 1}): failed at ${ms(at)}, after ${at - began} ms (${error})${phases(request, ms)}` });
            }
            for (const [request, began] of run.unfinished) {
                lines.push({ began, text: `${request.method()} ${request.url()} (run ${i + 1}): neither finished nor failed` });
            }
        }
        lines.sort((a, b) => a.began - b.began);
        return lines.map(({ began, text }) => `  ${ms(began)}  ${text}`).join('\n') || '  none';
    }

    /**
     * When each run's pages, and main, stopped answering, and what the pages'
     * main threads were doing, for report(). Each run still going has its trace
     * written to `dir`, so this is asked for before the app is closed, and once.
     * @param {string} dir
     */
    async pauses(dir) {
        const ms = (at) => `+${Math.round(at - this.started)} ms`;
        const lines = [];
        for (const [i, run] of this.runs.entries()) {
            const file = path.join(dir, `run-${i + 1}.pftrace`);
            let saved = null;
            let unsaved = 'the app had quit';
            let work = null;
            if (run.running) {
                fs.mkdirSync(dir, { recursive: true });
                try {
                    saved = await Promise.race([
                        run.app.evaluate((_electron, to) => globalThis.__dropgateSaveTrace(to), file),
                        sleep(10_000).then(() => { throw new Error('main didn\'t answer within 10 s'); }),
                    ]);
                } catch (err) {
                    unsaved = err.message.split('\n')[0];
                }
            }
            lines.push(`  run ${i + 1}: ${saved ? `its trace is ${path.basename(file)}, in the test's results (open it at https://ui.perfetto.dev)` : `no trace (${unsaved})`}`);

            const events = run.events();
            const ends = events.filter(({ event }) => event === 'page-answered' || event === 'page-gone');
            const now = run.ended?.at ?? Date.now();
            for (const { at, event, page, renderer, since, ms: length } of events) {
                if (event === 'main-stopped') lines.push(`  ${ms(at - length)}  main stopped for ${length} ms`);
                if (event !== 'page-stopped') continue;
                const end = ends.find((e) => e.renderer === renderer && e.since === since);
                const how = end?.event === 'page-answered' ? `stopped for ${end.ms} ms`
                    : end ? `stopped, and went without answering ${end.ms} ms later`
                        : `stopped, and still hadn't answered ${now - since} ms later${run.ended && !saved ? ', when the app ended' : ''}`;
                lines.push(`  ${ms(since)}  ${page} ${how}`);
                if (!saved) continue;
                try {
                    // Read once, however many pauses there were. A page asked as the trace was being saved may have stopped before that.
                    work ??= mainThreadWork(file);
                    lines.push(...workDuring(work.get(renderer) ?? [], { saved, from: Math.min(since, saved) - 250, to: end ? since + end.ms : saved }, ms));
                } catch (err) {
                    lines.push(`    (couldn't read its trace: ${err.message.split('\n')[0]})`);
                }
            }
        }
        return lines.join('\n') || '  the app wasn\'t launched';
    }

    /**
     * What a run's network stack did, from its net log, for the test's addresses.
     * @param {DesktopApp} run
     */
    netLogOf(run) {
        const origins = [new URL(this.server.baseUrl).origin, ...(this.proxy ? [this.proxy.url] : []), ...(this.lanUrl ? [this.lanUrl] : [])];
        return describeNetLog(run.netLog, this.started, origins);
    }

    /**
     * What the test saw, for the message of a test that didn't go as expected,
     * with times in ms from the test's start: what the TLS proxy saw, what reached
     * the server and what it answered, the app's requests that failed or never
     * finished, when its pages stopped answering, what each run's network stack
     * did, what each run of the app wrote down, and the end of its debug.log.
     * Methods, URLs, statuses, sizes and times only: never a header or a body.
     *
     * Chromium writes its net log in batches, and finishes it when the app quits,
     * so the fixture closes the app before asking for this. Closing it ends the
     * requests still going, and a page's work, so what was seen of them is taken
     * first.
     * @param {string} appRequests - appRequests(), from before the app was closed.
     * @param {string} pauses - pauses(), from before the app was closed.
     */
    report(appRequests, pauses) {
        const ms = (at) => `+${Math.round(at - this.started)} ms`;
        const section = (heading, describe) => {
            let body;
            try {
                body = describe();
            } catch (err) {
                body = `  (couldn't look: ${err.message.split('\n')[0]})`;
            }
            return `${heading}\n${body}`;
        };
        const sections = ['What the desktop test saw, in ms from its start.'];

        if (this.proxy) {
            sections.push(section(`What the TLS proxy at ${this.proxy.url} saw:`, () => this.proxy.describe(this.started)));
        }

        sections.push(section('What reached the server:', () => this.server.requests().map(({ at, method, url, headers, body, answer }) => {
            const from = /\bElectron\//.test(headers['user-agent'] ?? '') ? 'the app' : 'the browser';
            const size = body.length ? `, ${body.length} bytes of body` : '';
            let what;
            if (headers.upgrade) what = `a ${headers.upgrade} upgrade`;
            else if (!answer) what = 'no answer yet';
            else if (answer.finished) what = `answered ${answer.status} at ${ms(answer.at)}`;
            else if (answer.status) what = `the connection closed at ${ms(answer.at)}, before its ${answer.status} answer was sent in full`;
            else what = `the connection closed at ${ms(answer.at)}, before the server answered`;
            return `  ${ms(at)}  ${method} ${url} from ${from}${size}: ${what}`;
        }).join('\n') || '  nothing'));

        sections.push(`The app's requests that failed or never finished:\n${appRequests}`);

        sections.push(`When the app's pages stopped answering, and what they were doing:\n${pauses}`);

        for (const [i, run] of this.runs.entries()) {
            sections.push(section(`What run ${i + 1}'s network stack did (its net log):`, () => this.netLogOf(run)));
        }

        for (const [i, run] of this.runs.entries()) {
            // How it ended, if it has: a signal means it crashed or was killed, rather than quit.
            const ended = run.ended?.signal ? `, and ended with ${run.ended.signal}` : run.ended ? `, and exited with ${run.ended.code}` : '';
            sections.push(section(`What run ${i + 1} of the app wrote down${ended}:`, () => run.events()
                .map(({ at, event, ...rest }) => `  ${ms(at)}  ${event} ${JSON.stringify(rest)}`).join('\n') || '  nothing'));
        }

        for (const [i, run] of this.runs.entries()) {
            sections.push(section(`The end of what run ${i + 1} wrote to stderr:`, () => run.stderr.map((line) => `  ${line}`).join('\n') || '  nothing'));
        }

        sections.push(section("The end of the app's debug.log:", () => {
            const log = path.join(this.profile, 'debug.log');
            if (!fs.existsSync(log)) return '  (none)';
            return fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).slice(-40).map((line) => `  ${line}`).join('\n');
        }));

        return sections.join('\n\n');
    }
}

/**
 * A page's longer pieces of work while it wasn't answering, from the app's
 * trace, each inside the one before it, for the report.
 * @param {{ name: string, depth: number, from: number, to: number | null }[]} work - The page's work, from the trace.
 * @param {{ saved: number, from: number, to: number }} when - When the trace ended, and the pause's own start and end.
 * @param {(at: number) => string} ms
 */
function workDuring(work, { saved, from, to }, ms) {
    const long = work.map((piece) => ({ ...piece, from: saved + piece.from, to: piece.to === null ? null : saved + piece.to }))
        .filter((piece) => piece.from < to && (piece.to ?? saved) > from && (piece.to === null || piece.to - piece.from >= 100));
    if (!long.length) return ['    (its trace has no long piece of work then: there was none, or newer events have taken its place)'];
    return long.slice(0, 40).map((piece) => `    ${'  '.repeat(piece.depth)}${piece.name}: from ${ms(piece.from)}, ${piece.to === null ? 'still going' : `for ${Math.round(piece.to - piece.from)} ms`}`);
}

/**
 * How far a request got, as the browser tells it, for the report. The browser
 * only gives this for a request that got some answer, so it's often nothing.
 * @param {import('@playwright/test').Request} request
 * @param {(at: number) => string} ms
 */
function phases(request, ms) {
    const { startTime, connectStart, secureConnectionStart, connectEnd, requestStart, responseStart } = request.timing();
    const at = (offset) => ms(startTime + offset);
    const steps = [];
    if (connectStart >= 0) steps.push(`began connecting at ${at(connectStart)}`);
    if (secureConnectionStart >= 0) steps.push(`began TLS at ${at(secureConnectionStart)}`);
    if (connectEnd >= 0) steps.push(`was connected by ${at(connectEnd)}`);
    if (requestStart >= 0) steps.push(`sent the request at ${at(requestStart)}`);
    if (responseStart >= 0) steps.push(`had the answer's first byte at ${at(responseStart)}`);
    return steps.length ? `; it ${steps.join(', ')}` : '';
}

/**
 * Check that no launch of the app looked for a proxy by itself, or looked up any
 * name beyond this machine, from each one's net log. They're soft, so a failure
 * still gets the report, whose net log sections show what each run found. A
 * launch that asked a server anything must have logged its proxy settings, or
 * its log can't show a lookup either. One that asked nothing (a new profile
 * with no server) may have none: on Linux, Chromium only reads them for a
 * request, and the app makes none by itself.
 * @param {Desktop} desktop
 */
function expectNoLookups(desktop) {
    for (const { label, file, handsOn } of desktop.netLogs) {
        expect.soft(proxyLookups(file), `the times ${label} of the app looked for a proxy by itself (its net log)`).toEqual([]);
        // The machine's own LAN address (lanUrl) is this machine too: a lookup of it, an address already, never leaves.
        const own = desktop.lanUrl ? new URL(desktop.lanUrl).host : null;
        const outside = outsideLookups(file).filter((line) => !own || !(line.endsWith(` a DNS lookup of ${own}`) || line.endsWith(` a DNS lookup of http://${own}`)));
        expect.soft(outside, `the names ${label} of the app looked up beyond this machine (its net log)`).toEqual([]);
        const askedAServer = requestedUrls(file).some((url) => /^(https?|wss?):/.test(url));
        if (!handsOn && askedAServer) expect.soft(proxySettings(file), `the proxy settings ${label} of the app found (its net log)`).not.toEqual([]);
    }
}

/**
 * Wait for the app to have saved the settings a window just changed. The window
 * saves them over IPC as they change, without waiting for an answer, and the
 * app answers IPC in the order it's sent. So once it has answered a request for
 * its settings, it has saved them.
 * @param {import('@playwright/test').Page} window
 */
export const saved = (window) => window.evaluate(() => window.kitAPI.getSettings());

/** Settings, open at its Servers tab. */
export async function openServers(window) {
    await window.getByRole('button', { name: 'Settings', exact: true }).click();
    await window.getByRole('tab', { name: 'Servers' }).click();
}

/** Settings > Servers' rows, one for each saved server, in its order. */
export const serverRows = (window) => window.locator('#server-list .kit-settings-card');

/** A saved server's row, by its address as the app saved it (its tooltip is the whole address). */
export const serverRow = (window, url) => serverRows(window).filter({ has: window.locator(`.server-address[title="${url}"]`) });

/** The default server's row: the one marked Default. */
export const defaultServerRow = (window) => serverRows(window).filter({ has: window.locator('.kit-settings-card-badge:not([hidden])') });

/** What shows and hides a server's settings: its row's chevron. A click on the header bar it's in does the same. */
export const serverToggle = (row) => row.locator('.kit-settings-card-toggle');

/** A server row's status line: what its last check found ("Online · Dropgate 4.0.0 · End-to-End Encrypted"), or "Not Checked". */
export const serverStatus = (row) => row.locator('.kit-card-status');

/**
 * How a server's status line ends when uploads there are end-to-end encrypted
 * (over HTTPS or at loopback, and on plain HTTP to another machine), and when they aren't.
 */
export const ENCRYPTED = /^Online · Dropgate \S+ · End-to-End Encrypted$/;
export const PLAIN_HTTP = /^Online · Dropgate \S+ · Plain HTTP$/;
export const NOT_ENCRYPTED = /^Online · Dropgate \S+ · (Plain HTTP · )?Not Encrypted$/;

/** Whether an address is plain HTTP to another machine, as the app reads it: loopback by name is as HTTPS. */
export const plainHttpOf = (url) => /^http:\/\//i.test(url) && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);

/** Add Server's dialog. */
export const addServerDialog = (window) => window.getByRole('dialog', { name: 'Add Server' });

/** "Connection Not Secure": the kit's prompt, before a plain-HTTP server is saved. */
export const plainHttpQuestion = (window) => window.getByRole('alertdialog', { name: 'Connection Not Secure' });

/** The servers the app has saved, as config.json has them. */
export function savedServers(desktop) {
    const file = path.join(desktop.profile, 'config.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).settings?.servers ?? [] : [];
}

/**
 * Add a server, in Settings > Servers, as a person would: Add Server, its
 * address, Check, then Add Server once it has found it (and Save Anyway, for
 * one on plain HTTP to another machine), with the row showing it online.
 * @param {import('@playwright/test').Page} window
 * @param {string} url
 */
export async function addServer(window, url) {
    await openServers(window);
    await window.locator('#add-server-btn').click();
    const dialog = addServerDialog(window);
    await dialog.getByLabel('Server address').fill(url);
    await dialog.getByRole('button', { name: 'Check', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Add Server', exact: true }), 'the server, found').toBeVisible();
    await dialog.getByRole('button', { name: 'Add Server', exact: true }).click();
    if (plainHttpOf(url)) await plainHttpQuestion(window).getByRole('button', { name: 'Save Anyway', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(serverStatus(serverRow(window, url))).toHaveText(/^Online · /);
}

/**
 * Set a saved server's settings for new uploads in its row, open in Settings
 * > Servers, as a person would, and wait for main to have saved them.
 * @param {import('@playwright/test').Page} window
 * @param {string} url - The server's address, as saved.
 * @param {{ lifetime?: { value: number, unit: string }, maxDownloads?: number }} options
 */
export async function setServerOptions(window, url, { lifetime, maxDownloads }) {
    const row = serverRow(window, url);
    if (lifetime) {
        await row.getByRole('combobox', { name: 'Unit' }).selectOption(lifetime.unit);
        await row.getByLabel('File lifetime').fill(String(lifetime.value));
    }
    if (maxDownloads !== undefined) await row.getByLabel('Max downloads').fill(String(maxDownloads));
    await saved(window);
}

/** Upload's cards, one for each upload, in the order they were made. */
export const uploadCards = (window) => window.locator('#upload-grid .kit-card');

/** The newest upload's card: the one a test's files made last. */
export const uploadCard = (window) => uploadCards(window).last();

/** An upload card's button, by its label ("Upload", "Pause", "Resume", "Cancel", "Delete", "Retry"). */
export const cardButton = (card, name) => card.locator('.kit-card-actions').getByRole('button', { name, exact: true });

/** The newest upload's status line, as its card says it. */
export const uploadStatus = (window) => uploadCard(window).locator('.kit-card-status');

/** The newest upload's Upload button (the rail's Upload is a section, and the bar's is Upload All). */
export const uploadButton = (window) => cardButton(uploadCard(window), 'Upload');

/** The newest upload's link, once it's done. */
export const uploadLink = (window) => uploadCard(window).getByRole('textbox', { name: 'Link' });

/**
 * Drop files from disk onto a part of the window (a card, or Upload's empty
 * space), as a person drags them from a folder: real files, so the window
 * gets their paths from the kit as it does for a real drop. They're picked
 * with a file input of the test's own, which goes once they're dropped.
 * @param {import('@playwright/test').Page} window
 * @param {import('@playwright/test').Locator} target
 * @param {string[]} paths
 */
export async function dropFiles(window, target, paths) {
    const input = await window.evaluateHandle(() => {
        const picker = document.createElement('input');
        picker.type = 'file';
        picker.multiple = true;
        picker.hidden = true;
        document.body.append(picker);
        return picker;
    });
    await input.asElement().setInputFiles(paths);
    const dataTransfer = await window.evaluateHandle((picker) => {
        const dt = new DataTransfer();
        for (const file of picker.files) dt.items.add(file);
        picker.remove();
        return dt;
    }, input);
    for (const type of ['dragenter', 'dragover', 'drop']) await target.dispatchEvent(type, { dataTransfer });
}

/** Download's cards, one for each download, in the order they were made. */
export const downloadCards = (window) => window.locator('#download-grid .kit-card');

/** The newest download's card. */
export const downloadCard = (window) => downloadCards(window).last();

/** The newest download's status line. */
export const downloadStatus = (window) => downloadCard(window).locator('.kit-card-status');

/**
 * Put a link, or a code, into Download's box and add it, as a person does:
 * Download shows first, and the box is left as the app leaves it. A direct
 * link, or a code, connects to its sender.
 * @param {import('@playwright/test').Page} window
 * @param {string} link
 */
export async function addLink(window, link) {
    await window.locator('#nav-rail').getByRole('button', { name: 'Download' }).click();
    await window.locator('#entry-input').fill(link);
    await window.locator('#entry-add').click();
}

/**
 * What the system's folder picker answers from now on, in this run of the
 * app: this folder, or (null) cancelled (desktop-preload.cjs).
 * @param {DesktopApp} app
 * @param {string | null} folder
 */
export const pickFolder = (app, folder) => app.app.evaluate((_electron, pick) => {
    globalThis.__dropgateFolderPick = pick ?? undefined;
}, folder);

/** The action bar's status line, under the cards: how many uploads, or why none can start. */
export const actionLine = (window) => window.locator('#action-bar .kit-action-line');

/** The Upload Security Warning: the kit's prompt, asked before an upload that won't be encrypted. */
export const securityWarning = (window) => window.getByRole('alertdialog', { name: 'Upload Security Warning' });

/**
 * Every transfer in main's registry, as the window is sent them (transfers:list):
 * each one's ID, kind, state and files' names and sizes.
 * @param {import('@playwright/test').Page} window
 */
export const transfersIn = (window) => window.evaluate(() => window.electronAPI.listTransfers());

/** The transfers in main's registry still going (running, paused or queued): an ended one stays there until it's removed. */
export const goingIn = async (window) => (await transfersIn(window)).filter((card) => ['queued', 'running', 'paused'].includes(card.state));

/**
 * Share a file with the app open, as Windows' right-click entry does, and wait
 * for main to have made its transfer (the window is sent a transfer it hadn't
 * been): each share is a transfer of its own this way, however soon the next
 * one comes (launches within 500 ms of each other would be one bundle).
 * Returns the transfer's ID.
 * @param {Desktop} desktop
 * @param {import('@playwright/test').Page} _window - The open app's window, where the share shows.
 * @param {string} file - Its full path.
 */
export async function shareWhileOpen(desktop, _window, file) {
    const app = desktop.runs.at(-1);
    const sent = () => new Set(app.eventsOf('transfer-changed').map(({ id }) => id));
    const before = sent();
    expect(await desktop.launchAgain(file, '--upload'), "the second launch's exit code").toBe(0);
    const made = () => [...sent()].filter((id) => !before.has(id));
    await expect.poll(made, { message: 'the share, in main\'s registry', timeout: 15_000 }).toHaveLength(1);
    return made()[0];
}

/**
 * Hold every upload's chunks from `from` on (the first goes through, by
 * default), in the transfer window, where uploads run, until `release()`,
 * which sends on every one still held. Each chunk the app sends is noted with
 * the upload's ID, from its header.
 * @param {import('@playwright/test').Page} transfer
 */
export async function holdChunks(transfer, { from = 1 } = {}) {
    const sent = [];
    const held = [];
    let holding = true;
    await transfer.route('**/api/v4/upload/chunks/*', (route) => {
        const index = Number(new URL(route.request().url()).pathname.split('/').pop());
        sent.push({ upload: route.request().headers()['dropgate-upload'], index });
        if (holding && index >= from) {
            held.push(route);
            return undefined;
        }
        return route.continue();
    });
    return {
        sent,
        /** The uploads that have sent a chunk, by ID, in the order they began. */
        uploads: () => [...new Set(sent.map(({ upload }) => upload))],
        /** Let every chunk through from now, and send on those held (one paused or cancelled meanwhile is gone). */
        release: () => {
            holding = false;
            for (const route of held.splice(0)) route.continue().catch(() => {});
        },
    };
}

/**
 * The body of every upload the server was asked to start, in order: one file
 * or several, each upload is one POST /api/v4/uploads.
 * @param {{ requests: () => { method: string, url: string, body: Buffer }[] }} server
 */
export const uploadsStarted = (server) => server.requests()
    .filter(({ method, url }) => method === 'POST' && /^\/api\/v4\/uploads$/.test(url))
    .map(({ body }) => JSON.parse(body.toString('utf8')));

export const test = base.extend({
    // Put a TLS proxy in front of the server, and give the desktop app its
    // https:// address, as it would have for a real server. Set it with
    // test.use({ tlsProxy: true }).
    tlsProxy: [false, { option: true }],

    // The test's server at this machine's LAN address (helpers/lan.mjs):
    // plain HTTP to another machine, as the app sees it, where the server's
    // own address (127.0.0.1) is loopback, as secure as HTTPS. The machine
    // answers its own address itself, so nothing goes on the wire. With no
    // such address the test fails in CI, and is skipped elsewhere with a note.
    lanUrl: async ({ server, desktop }, use, testInfo) => {
        const address = lanAddress();
        if (!address) {
            if (process.env.CI) throw new Error(NO_LAN_ADDRESS);
            testInfo.skip(true, NO_LAN_ADDRESS);
        }
        const url = `http://${address}:${new URL(server.baseUrl).port}`;
        desktop.alsoAllowed.push(url);
        desktop.lanUrl = url;
        await use(url);
    },

    desktop: async ({ server, secrets, tlsProxy }, use, testInfo) => {
        const started = Date.now();
        const real = realClipboard();
        // The clipboard is shared by everything on the machine, so two tests using it at once would mix up their links.
        if (real && testInfo.config.workers > 1) {
            throw new Error('The real clipboard is shared by every test, so run the desktop tests with --workers=1.');
        }
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dropgate-desktop-test-'));
        const proxy = tlsProxy ? await startTlsProxy(server.baseUrl) : null;
        const desktop = new Desktop({ started, root, server, proxy, secrets, real });
        // A hung app gets 10 s to quit, so the teardown can't hang with it and lose the report.
        const close = () => Promise.race([desktop.close(), sleep(10_000)]);
        try {
            await use(desktop);
            const bodyPassed = passed(testInfo);
            expect.soft(desktop.elsewhere, "requests the desktop app made that weren't to the test's server").toEqual([]);
            const appRequests = desktop.appRequests();
            // Before the app is closed, which would end what a page is doing. Only for a test that has failed by now: a passing one saves nothing.
            const pauses = testInfo.status === testInfo.expectedStatus ? '  not looked at: the test had passed until the app was closed'
                : await desktop.pauses(testInfo.outputDir).catch((err) => `  (couldn't look: ${err.message.split('\n')[0]})`);
            // Quitting finishes each run's net log.
            await close();
            // An error box is what a person sees of an uncaught exception in main: the preload writes each one down instead.
            const errorBoxes = desktop.runs.flatMap((run, i) => run.eventsOf('error-box').map(({ title, content }) => `run ${i + 1}: ${title}\n${content}`));
            expect.soft(errorBoxes, 'error boxes main would have shown').toEqual([]);
            if (bodyPassed) expectNoLookups(desktop);
            if (testInfo.status !== testInfo.expectedStatus) {
                // A test.fail() test that passed: failing it now would count as the failure it expects, and hide the pass.
                if (testInfo.expectedStatus === 'failed') console.error(`"${testInfo.title}" passed, though it's expected to fail.\n\n${desktop.report(appRequests, pauses)}`);
                else throw new Error(desktop.report(appRequests, pauses));
            }
        } finally {
            await close();
            await proxy?.stop();
            try {
                fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
            } catch (err) {
                // An app that didn't quit can still hold its files. Throwing here would replace the test's own error.
                console.error(`Couldn't remove the test's folder ${root}: ${err.message}`);
            }
        }
    },
});
