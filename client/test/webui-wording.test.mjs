// The Web UI says what the desktop app says, wherever the two say the same
// thing, and keeps the desktop app's copy rules (Will, 2026-10-23: "The Web UI
// needs to match the desktop's wording on as many things as closely as
// possible."). Read from both apps' sources without running either
// (helpers/copy.mjs): every string literal of their scripts, a template
// literal's ${…} read as X, and their pages' text and named attributes.
// - Each pair below is one thing both show, in the words both use, with the
//   file each says it in: the desktop app's own scripts and page, or the kit's
//   (its prompts, toasts and drop zone); the server's Web UI pages and scripts.
//   A change to one app's words without the other's turns its pair red.
// - Where the two can't match, the Web UI's words are its own and aren't here:
//   what only a browser does (Direct Transfer, Enter Sharing Code, the
//   browser's own downloads, StreamSaver), and the page's one button for each
//   step ("Start Upload", "Start Download", "Download All as ZIP"), where the
//   desktop app has one on each upload's card. So are a tab's title ("42% ·
//   Dropgate", the number first, as a narrow tab shows it), how far an upload
//   has got ("42% complete.", under a title that says "Uploading…"), and a link from an
//   older version, which the server can't open and the app can't download.
// - The two differ on purpose in how they name a server. The
//   desktop app has several, so its security, sign-in and delete messages give
//   the address. The Web UI only ever talks to its own, so the same messages say
//   "this server" or "the server" there, but for its encryption lines and its
//   Upload Security Warning, which give the address as the desktop app's do. A
//   pair that differs so has `webText`.
// - The Web UI's own words keep the house's rules, as the desktop app's do
//   (copy.test.mjs): a one-character ellipsis, a capital after a colon, Title
//   Case between bullets, no em dash and no "card". Core's messages, which both
//   apps show, have the one-character ellipsis and no em dash either, and the
//   server's answers no em dash (its log isn't for either app).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { copySlips, literalsIn, PLACEHOLDER, wordsInPage } from './helpers/copy.mjs';

const X = PLACEHOLDER;
const CLIENT = new URL('../src/', import.meta.url);
const SERVER = new URL('../../server/', import.meta.url);
// The kit's page script: its prompts' buttons, its toasts' close and its drop zone's.
const KIT_PAGE = path.join(path.dirname(createRequire(import.meta.url).resolve('@diamonddigitaldev/electron-kit/package.json')), 'page', 'kit.js');

/** A page's text as the browser shows it: its EJS tags gone, its entities read. */
function pageText(source) {
    const blanked = source.replace(/<%[\s\S]*?%>/g, (m) => m.replace(/[^\n]/g, ' '));
    return wordsInPage(blanked).map(({ text, line }) => ({
        text: text.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
        line,
    }));
}

/** The words in one file, by its kind: a script's literals, or a page's text. */
function wordsOf(file) {
    const source = readFileSync(file, 'utf8');
    return /\.(ejs|html)$/.test(file) ? pageText(source) : literalsIn(source);
}

/** Core's builds, copied in: core's own words, checked with core. */
const CORE_BUILDS = new Set(['dropgate-core.js', 'dropgate-core-worker.js']);

/** The Web UI's own scripts and pages, by their path in server/: not core's builds, nor StreamSaver's page, which shows nothing. */
function webSources() {
    const scripts = ['public/js', 'views/scripts'].flatMap((dir) => readdirSync(new URL(`${dir}/`, SERVER))
        .filter((name) => name.endsWith('.js') && !CORE_BUILDS.has(name)).map((name) => `${dir}/${name}`));
    const pages = ['pages', 'partials'].flatMap((dir) => readdirSync(new URL(`views/${dir}/`, SERVER))
        .filter((name) => name.endsWith('.ejs') && name !== 'mitm.ejs').map((name) => `views/${dir}/${name}`));
    return [...scripts, ...pages];
}

/** The words of a side's file, each with how many times it says them: the desktop app's (src/, or "kit") or the Web UI's (server/). */
const cache = new Map();
function realWords(side, file) {
    const key = `${side}:${file}`;
    if (!cache.has(key)) {
        const where = side === 'web' ? new URL(file, SERVER) : file === 'kit' ? KIT_PAGE : new URL(file, CLIENT);
        const counts = new Map();
        for (const { text } of wordsOf(where)) counts.set(text, (counts.get(text) ?? 0) + 1);
        cache.set(key, counts);
    }
    return cache.get(key);
}

/**
 * The things both apps show, in the words both use. `desktop` is the file in
 * client/src/ that says it ("kit" for the kit's page script), `web` the file
 * in server/ that does; `webTimes`, where the Web UI says it in more than one
 * place, how many, so one of them changing alone is caught too.
 */
const PAIRS = [
    // The drop zone.
    { what: 'the drop zone', text: 'Drag & Drop Files Here', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: "the drop zone's button", text: 'Select Files', desktop: 'kit', web: 'views/pages/index.ejs' },
    { what: 'a folder dropped', text: `Skipped ${X}: Folders can't be uploaded.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'an empty file dropped or picked', text: 'empty file', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: "a file's Remove", text: 'Remove', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: "a file's Remove, named", text: `Remove ${X}`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    // The options, and what the server allows.
    { what: 'the file lifetime field', text: 'File lifetime', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: 'the download limit field', text: 'Max downloads', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    ...['Minutes', 'Hours', 'Days', 'Unlimited'].map((unit) => ({ what: `the lifetime unit ${unit}`, text: unit, desktop: 'renderer.js', web: 'views/pages/index.ejs' })),
    { what: 'Unlimited, on a server with a limit', text: 'Unlimited (Not allowed by the server)', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a lifetime within the limit', text: `Up to ${X}.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a server with no time limit', text: 'No time limit on this server.', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a lifetime too long', text: `Too long: This server keeps files up to ${X}.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a server that allows one download', text: 'This server allows 1 download.', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a server with no download limit', text: '0 means unlimited downloads.', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a download limit that is no number, with no limit', text: 'Enter a whole number: 0 or more.', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a download limit that is no number', text: `Enter a whole number from 1 to ${X}.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'unlimited downloads, on a server with a limit', text: `This server doesn't allow unlimited downloads. It allows up to ${X}.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'too many downloads', text: `Too many: This server allows up to ${X}.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a server with uploads off', text: 'File uploads are disabled on this server.', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: "a server that can't be reached", text: "Couldn't connect to the server.", desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    // How an upload will go.
    { what: 'an upload end-to-end encrypted', text: `End-to-end encrypted. ${X} can't read your files or their names.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a server without end-to-end encryption', text: `Not encrypted: ${X} doesn't support end-to-end encryption, so the server can read your files.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a server on plain HTTP', text: `Not encrypted: ${X} is plain HTTP, so the server can read your files.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a server on plain HTTP that encrypts', text: `End-to-end encrypted, but ${X} is plain HTTP.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'plain HTTP, before a transfer', text: 'Connection Not Secure', desktop: 'renderer.js', web: 'views/partials/plain-http-warning.ejs' },
    { what: "plain HTTP's warning, as the banner says it", text: `${X} isn't using HTTPS. Use it only on a network you trust.`, webText: "This server isn't using HTTPS. Use it only on a network you trust.", desktop: 'renderer.js', web: 'views/partials/insecure-banner.ejs' },
    { what: "the Upload Security Warning's title", text: 'Upload Security Warning', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: 'the Upload Security Warning', text: `${X} doesn't support end-to-end encryption.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: "the Upload Security Warning's detail", text: 'Its administrator could read your files.', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: "the Upload Security Warning's yes", text: 'Upload Anyway', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: "a prompt's no", text: 'Cancel', desktop: 'kit', web: 'views/pages/index.ejs' },
    // A sign-in: the desktop app's gives the server's address.
    { what: 'an upload with no sign-in', text: `${X} needs a sign-in.`, webText: 'This server needs a sign-in.', desktop: 'main.js', web: 'public/js/webui-main.js' },
    { what: 'a sign-in that expired', text: `Your sign-in to ${X} has expired. Sign in again to carry on.`, webText: 'Your sign-in has expired. Sign in again to carry on.', desktop: 'renderer.js', web: 'public/js/account.js' },
    // An upload under way.
    { what: 'an upload starting', text: 'Starting…', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    // Each puts its own percentage and bullet before it.
    { what: 'which file of several is going', text: ` · File ${X} of ${X}`, webText: `File ${X} of ${X}`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'an upload paused', text: `Paused. Kept until ${X}.`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'Pause', text: 'Pause', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: 'Resume', text: 'Resume', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: 'an upload done, end-to-end encrypted', text: 'Uploaded · End-to-End Encrypted', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'an upload done, not encrypted', text: 'Uploaded · Not Encrypted', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'an upload failed', text: `Upload failed: ${X}`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'an upload that stopped with no reason', text: 'The upload stopped.', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    // A direct send's code: what its new one says of the last, and none free.
    { what: 'a wrong code spent the last one', text: "Someone entered the wrong code. Here's a new one.", desktop: 'direct-send.js', web: 'public/js/webui-main.js' },
    { what: 'a connection that failed spent the last one', text: "The connection failed. Here's a new code.", desktop: 'direct-send.js', web: 'public/js/webui-main.js' },
    { what: 'no code free', text: 'No code is free yet. Share the link, or wait for a code.', desktop: 'direct-send.js', web: 'public/js/webui-main.js' },
    // Its link, and Delete.
    { what: 'Copy Link', text: 'Copy Link', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    // The result screen's Copy, and a direct transfer's.
    { what: "a link's QR code button", text: 'Show QR Code', desktop: 'renderer.js', web: 'views/pages/index.ejs', webTimes: 2 },
    { what: "an invite's QR code button", text: 'Show QR Code', desktop: 'renderer.js', web: 'views/partials/accounts-view-dialogs.ejs' },
    { what: "the QR code popup's title", text: 'Share via QR Code', desktop: 'links.js', web: 'views/pages/index.ejs' },
    { what: "the QR code popup's line", text: 'Scan to open the link.', desktop: 'links.js', web: 'views/pages/index.ejs' },
    { what: "a QR code that can't be drawn", text: "The QR code couldn't be shown.", desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a link copied', text: 'Link copied.', desktop: 'renderer.js', web: 'public/js/toasts.js' },
    { what: "a link that couldn't be copied", text: "Couldn't copy the link.", desktop: 'renderer.js', web: 'public/js/toasts.js' },
    { what: 'a new account number copied', text: 'Number copied.', desktop: 'renderer.js', web: 'public/js/toasts.js' },
    { what: "a new account number that couldn't be copied", text: "Couldn't copy the number.", desktop: 'renderer.js', web: 'public/js/toasts.js' },
    { what: "Delete's prompt", text: 'Delete This Upload?', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: 'what Delete does', text: `${X} removes it at once, and the link stops working.`, webText: 'This server removes it at once, and the link stops working.', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: "Delete's yes", text: 'Delete', desktop: 'renderer.js', web: 'views/pages/index.ejs' },
    { what: 'a delete that failed', text: `Couldn't delete ${X}: ${X}`, desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    { what: 'a delete that failed with no reason', text: "The upload couldn't be deleted.", desktop: 'transfer.js', web: 'public/js/webui-main.js' },
    // The app's is a status on its own; the page's is a line under its title.
    { what: 'an upload deleted', text: 'Deleted', webText: 'Deleted from the server.', desktop: 'renderer.js', web: 'public/js/webui-main.js' },
    // The toasts.
    { what: "a toast's close", text: 'Dismiss', desktop: 'kit', web: 'public/js/toasts.js' },
    // Downloads.
    { what: 'an upload end-to-end encrypted, on its download page', text: 'End-to-End Encrypted', desktop: 'renderer.js', web: 'public/js/download.js' },
    { what: 'an upload not encrypted, on its download page', text: 'Not Encrypted', desktop: 'renderer.js', web: 'public/js/download.js' },
    { what: "a bundle's, on its download page", text: 'Not Encrypted', desktop: 'renderer.js', web: 'public/js/download-bundle.js' },
    { what: 'Retry, after a download failed', text: 'Retry', desktop: 'renderer.js', web: 'public/js/download.js' },
    { what: "Retry, after a bundle's ZIP failed", text: 'Retry', desktop: 'renderer.js', web: 'public/js/download-bundle.js' },
];

/**
 * Each pair one side no longer says, as a line saying which and where, with
 * `words(side, file)` giving the words of one side's file.
 */
function mismatches(pairs, words) {
    return pairs.flatMap(({ what, text, webText = text, desktop, web, webTimes = 1 }) => {
        const inWeb = words('web', web).get(webText) ?? 0;
        return [
            ...(words('desktop', desktop).has(text) ? [] : [`${what}: the desktop app's ${desktop === 'kit' ? 'kit (page/kit.js)' : `src/${desktop}`} doesn't say "${text}"`]),
            ...(inWeb >= webTimes ? [] : [`${what}: the Web UI's server/${web} doesn't say "${webText}"${webTimes > 1 ? ` in all ${webTimes} places (${inWeb})` : ''}`]),
        ];
    });
}

test('the checks read every script and page of the Web UI\'s own, with their words: its EJS read as a browser shows it', () => {
    assert.deepEqual(webSources().sort(), ['public/js/account.js', 'public/js/blob-sink.js', 'public/js/code-input.js', 'public/js/download-bundle.js', 'public/js/download-p2p.js', 'public/js/download.js', 'public/js/follow-download.js', 'public/js/modals.js', 'public/js/not-found.js', 'public/js/page-common.js', 'public/js/server-version.js',
        'public/js/stats-box.js', 'public/js/status-card.js', 'public/js/theme.js', 'public/js/toasts.js', 'public/js/tooltips.js', 'public/js/upload-connection.js', 'public/js/webui-main.js', 'views/pages/404.ejs', 'views/pages/download-p2p.ejs', 'views/pages/download.ejs',
        'views/pages/index.ejs', 'views/pages/older-version.ejs', 'views/partials/account-dialogs.ejs', 'views/partials/accounts-view-dialogs.ejs', 'views/partials/accounts-view.ejs', 'views/partials/code-entry.ejs', 'views/partials/footer.ejs', 'views/partials/head-meta.ejs', 'views/partials/header.ejs', 'views/partials/insecure-banner.ejs', 'views/partials/older-version.ejs',
        'views/partials/plain-http-warning.ejs', 'views/partials/stats-box.ejs', 'views/partials/toasts.ejs', 'views/scripts/accounts-view.js']);
    assert.deepEqual(pageText('<p class="a">Drag &amp; Drop <%# a comment %>Files Here</p><%- include(\'x\') %><b title="It&#39;s">x</b>').map(({ text }) => text),
        ['Drag & Drop Files Here', 'x', "It's"]);
    assert.ok(realWords('desktop', 'kit').has('Select Files'), "the kit's page script is read");
});

test('the Web UI says what the desktop app says, wherever the two say the same thing', () => {
    assert.deepEqual(mismatches(PAIRS, realWords), []);
});

test('both apps tell a lost upload\'s server is back the same way: their copies of upload-connection.js are the same', () => {
    const read = (base, file) => readFileSync(new URL(file, base), 'utf8').replaceAll('\r\n', '\n');
    assert.equal(read(CLIENT, 'upload-connection.js'), read(SERVER, 'public/js/upload-connection.js'), 'change both');
});

test('a change to one app\'s words without the other\'s turns its pair red', () => {
    // As though one of the Web UI's QR code buttons said "Show the QR Code", and the desktop app's Delete prompt something else.
    const planted = (side, file) => {
        const words = new Map(realWords(side, file));
        if (side === 'web' && file === 'views/pages/index.ejs') {
            words.set('Show QR Code', words.get('Show QR Code') - 1);
            words.set('Show the QR Code', 1);
        }
        if (side === 'desktop' && file === 'renderer.js') words.delete(`${X} removes it at once, and the link stops working.`);
        return words;
    };
    const already = new Set(mismatches(PAIRS, realWords));
    assert.deepEqual(mismatches(PAIRS, planted).filter((line) => !already.has(line)), [
        "a link's QR code button: the Web UI's server/views/pages/index.ejs doesn't say \"Show QR Code\" in all 2 places (1)",
        `what Delete does: the desktop app's src/renderer.js doesn't say "${X} removes it at once, and the link stops working."`,
    ]);
});

test('the Web UI\'s own words keep the house\'s copy rules: one-character ellipsis, a capital after a colon, Title Case between bullets, no em dash, no "card"', () => {
    const slips = webSources().flatMap((file) => wordsOf(new URL(file, SERVER))
        // Markup and styles in a script (an icon's <span>, a style="…", a media query) are code, not copy.
        .filter(({ text }) => !/[<>]|[a-z-]+:\s*[^;]+;|^\([a-z-]+: [a-z-]+\)$/.test(text))
        .flatMap(({ text, line }) => copySlips(text).map((reason) => `server/${file}:${line}: ${reason} in ${text}`)));
    assert.deepEqual(slips, []);
});

test('core\'s own words, and what the server answers, have no em dash, and core\'s no three-dot ellipsis', () => {
    const CORE = new URL('../../packages/dropgate-core/src/', import.meta.url);
    const slipsIn = (dir, extension, reasons, label, recursive) => {
        const files = readdirSync(dir, { recursive }).map((name) => name.replaceAll(path.sep, '/')).filter((name) => name.endsWith(extension));
        assert.ok(files.length > 0, `${label} read`);
        return files.flatMap((name) => literalsIn(readFileSync(new URL(name, dir), 'utf8'))
            .flatMap(({ text, line }) => copySlips(text).filter((reason) => reasons.includes(reason)).map((reason) => `${label}${name}:${line}: ${reason} in ${text}`)));
    };
    assert.deepEqual(slipsIn(CORE, '.ts', ['an em dash', 'a three-dot ellipsis'], 'packages/dropgate-core/src/', true), []);
    assert.deepEqual(slipsIn(SERVER, '.js', ['an em dash'], 'server/', false), []);
});
