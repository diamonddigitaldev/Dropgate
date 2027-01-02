// Guards on main.js and the page: what the client takes from electron-kit,
// checked with the kit's own helpers, every window's security settings, and
// the privacy rules the kit's options carry (hard requirement 8).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { balancedBlock, constructorOptions, readSource } from './helpers/source.mjs';

const require = createRequire(import.meta.url);
const { assertAccentContrast, assertNoBareAccelerators, assertBuildExtendsKit } = require('@diamonddigitaldev/electron-kit/testing');
const { MAIN_ONLY_SETTINGS, SETTINGS_DEFAULTS, SETTINGS_SCHEMA_VERSION, V3_STORE_KEYS, migrateSettings } = require('../src/constants.js');

/** Settings > Network's, as version 4 adds them: the adapter none (any interface), and every switch off but which addresses a bar turned on would show. */
const NETWORK_SETTINGS = { networkInterface: null, networkBar: false, externalIpCheck: false, barShowsIpv4: true, barShowsIpv6: true, locationRefresh: false };
/** Direct transfers', as version 5 adds them: core's own defaults. */
const DIRECT_SETTINGS = { directPauseLimitMs: 0, directReconnectMs: 120_000, directStun: true };
const { menuItems } = require('../src/menu.js');
const pkg = require('../package.json');
// The electron-builder config, from the kit's config(), as electron-builder reads it.
const build = require('../electron-builder.cjs');

const SRC = new URL('../src/', import.meta.url);
const main = readSource('main.js');
const renderer = readSource('renderer.js');
const html = readSource('index.html');
const css = readSource('styles.css');

/** kit.start()'s options, as source text. */
const startOptions = () => balancedBlock(main, main.indexOf('{', main.indexOf('.start(')));

test('the accent meets WCAG 2.2 AA in both themes, and no other colour is the brand\'s', () => {
    assertAccentContrast(fileURLToPath(new URL('styles/accent.css', SRC)));
    // The accent lives in accent.css only; the app's own styles use the kit's tokens and Bootstrap's.
    assert.ok(!/#[0-9a-f]{3,8}\b/i.test(css), 'styles.css has a hex colour');
    assert.ok(!/#[0-9a-f]{3,8}\b/i.test(html), 'index.html has a hex colour');
});

test('the menu\'s own items each need a modifier, and Credits has none', () => {
    const items = menuItems({ openFile: () => {} });
    assertNoBareAccelerators(items);
    assert.deepEqual(items.map((i) => [i.label, i.accelerator]), [['Open File', 'CmdOrCtrl+O']]);
    assert.ok(!/Menu\.(setApplicationMenu|buildFromTemplate)/.test(main), 'the menu is the kit\'s');
});

test('the main process is the kit\'s: its name, settings, memory log, files, credits, menu, updater and link allowlist', () => {
    const options = startOptions();
    assert.match(options, /name: APP_NAME,/);
    assert.match(options, /defaults: SETTINGS_DEFAULTS,/);
    assert.match(options, /version: SETTINGS_SCHEMA_VERSION,/);
    assert.match(options, /migrate: migrateSettings,/);
    assert.match(options, /obsoleteKeys: V3_STORE_KEYS,/);
    assert.match(options, /log: 'memory',/);
    // #93: the files it's opened with reach the page, bar a Share with Dropgate launch's, which main uploads.
    assert.match(options, /files: \{ except: \['--upload'\] \},/);
    // As in v3, a launch for Share with Dropgate doesn't check for updates.
    assert.match(options, /updates: wasLaunchedForBackgroundTask \? \{ checkOnLaunch: false \} : \{\},/);
    assert.match(options, /openExternal: \{ allow: \['https:\/\/github\.com\/diamonddigitaldev\/Dropgate\/'\] \}/);
    assert.match(options, /donate: 'https:\/\/buymeacoff\.ee\/willtda'/);
});

test('Credits names noble\'s three packages, linked, under the MIT License, and the copy of core the app loads carries their notice', () => {
    assert.ok(startOptions().includes("['Cryptography from ', { text: 'noble', href: 'https://paulmillr.com/noble/' }, ' (@noble/curves, @noble/hashes and @noble/ciphers), licensed under the MIT License.']"));
    const core = fs.readFileSync(new URL('dropgate-core.js', SRC), 'utf8');
    const notice = core.slice(0, core.indexOf(' */') + 3);
    for (const text of ['@noble/curves', '@noble/hashes', '@noble/ciphers', 'licensed under the MIT License', 'Copyright (c) 2022 Paul Miller (https://paulmillr.com)',
        'Copyright (c) 2016 Thomas Pornin <pornin@bolet.org>', 'The above copyright notice and this permission notice shall be included in']) {
        assert.ok(notice.includes(text), text);
    }
});

test('a link is copied kept out of the clipboard\'s history and sync, and notifications and the log never name a file', () => {
    assert.doesNotMatch(main + renderer, /writeText\(|execCommand\('copy'\)/, 'every copy goes through copyPrivately()');
    for (const format of ['CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard', 'ExcludeClipboardContentFromMonitorProcessing', 'x-kde-passwordManagerHint']) {
        assert.ok(main.includes(`'${format}'`), format);
    }
    assert.match(main, /clipboard\.write\(\[new ClipboardItem\(item\)\]\)/, 'the link and its formats are written at once');
    assert.match(renderer, /api\.copyLink\(/, 'the page\'s Copy button copies through main');
    // The window's title, which the taskbar shows, gives the step and the percentage, never the progress text with its file name.
    assert.doesNotMatch(main, /setTitle\([^;]*progressData\.text/);
    assert.match(main, /setTitle\(`\$\{APP_NAME\} · \$\{progressData\.step\}`\)/);
    // The percentage is rounded down, as a transfer's own line is, so neither says 100% before it's done.
    assert.match(main, /setTitle\(`[^`]*\$\{Math\.floor\(progressData\.percent\)\}%`\)/);
    // Each notification's body is a count, never a name.
    for (const [, body] of main.matchAll(/showNotification\('[^']+', ([^)]+)\)/g)) {
        assert.doesNotMatch(body, /basename|\.name\b|filePath/, body);
    }
    // A log line gives an error's code, never its message, which can hold a path.
    for (const [call] of main.matchAll(/kit\.log\.\w+\([^;]*;/g)) {
        assert.doesNotMatch(call, /, (error|err)\)/, call);
    }
});

test('the client keeps no log of its own, and has no updater, update boxes or link opener of its own', () => {
    assert.ok(!/debug\.log|appendFileSync|writeFileSync|console\.log/.test(main), 'main.js logs through kit.log only');
    assert.ok(!/electron-updater|autoUpdater/.test(main), 'the updater is the kit\'s');
    assert.ok(!/Update Available|Update Ready|showMessageBox/.test(main), 'no native update boxes');
    assert.ok(!/shell\.openExternal|open-external/.test(main), 'links open through the kit\'s shell:open-external');
    assert.ok(!/requestSingleInstanceLock/.test(main), 'one instance is the kit\'s');
    assert.ok(!/console\.log/.test(renderer), 'the page logs nothing to its console: v3 logged file names and paths');
});

test('v3\'s settings are dropped, once, and the client\'s defaults are ones the kit takes', () => {
    assert.equal(SETTINGS_SCHEMA_VERSION, 5);
    assert.deepEqual([...V3_STORE_KEYS].sort(), ['lifetimeUnit', 'lifetimeValue', 'maxDownloads', 'serverURL']);
    assert.ok(!V3_STORE_KEYS.includes('windowBounds'), 'the window\'s bounds are the kit\'s key too, so they carry over');
    // kit.start() throws at launch on either; this says so before then.
    for (const key of ['navCollapsed', 'autoDownloadUpdates', 'updateChannel', 'keepLogOnDisk']) {
        assert.ok(!Object.hasOwn(SETTINGS_DEFAULTS, key), `${key} is one of the kit's own settings`);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(SETTINGS_DEFAULTS)), { ...SETTINGS_DEFAULTS }, 'every default is a JSON value');
    assert.deepEqual([SETTINGS_DEFAULTS.servers, SETTINGS_DEFAULTS.defaultServer], [[], null], 'no server saved until one is added');
});

test('settings version 5: a version 1 profile gains the downloads folder (the system\'s) and 3 at once, its server, with its settings for new uploads, becomes the first saved server, and it gains Settings > Network\'s and direct transfers\'', () => {
    const v1 = { serverURL: 'https://dropgate.test', lifetimeValue: 3, lifetimeUnit: 'days', maxDownloads: 5, navCollapsed: true, keepLogOnDisk: false };
    const migrated = migrateSettings(structuredClone(v1), 1);
    const [server] = migrated.servers;
    assert.deepEqual(migrated, {
        navCollapsed: true,
        keepLogOnDisk: false,
        downloadFolder: null,
        transfersAtOnce: 3,
        servers: [{ id: server.id, url: 'https://dropgate.test', name: 'dropgate.test', lifetime: { value: 3, unit: 'days' }, maxDownloads: 5, allowFallback: false }],
        defaultServer: server.id,
        ...NETWORK_SETTINGS,
        ...DIRECT_SETTINGS,
    });
    // v3's were never under the kit's key: nothing of them is kept.
    assert.deepEqual(migrateSettings({ serverURL: 'https://old.test' }, 0), {});
    assert.equal(SETTINGS_DEFAULTS.downloadFolder, null, 'null until a folder is chosen: the system\'s Downloads');
    assert.equal(SETTINGS_DEFAULTS.transfersAtOnce, 3);
    // The page can't choose where downloads land, change a saved server or choose the adapter: only main does.
    assert.deepEqual([...MAIN_ONLY_SETTINGS], ['servers', 'defaultServer', 'downloadFolder', 'networkInterface']);
});

test('settings version 5: a version 3 profile keeps everything it had, its servers above all, and gains Settings > Network\'s defaults, each as private as it can be', () => {
    const servers = [{ id: '11111111-1111-4111-8111-111111111111', url: 'https://dropgate.test', name: 'Kept', lifetime: { value: 3, unit: 'days' }, maxDownloads: 5, allowFallback: true }];
    const v3 = { servers, defaultServer: servers[0].id, downloadFolder: 'C:\\Saved', transfersAtOnce: 5, keepLogOnDisk: true };
    assert.deepEqual(migrateSettings(structuredClone(v3), 3), { ...v3, ...NETWORK_SETTINGS, ...DIRECT_SETTINGS });
    for (const [key, value] of Object.entries(NETWORK_SETTINGS)) assert.equal(SETTINGS_DEFAULTS[key], value, `${key} is the default a new profile has`);
});

test('settings version 5: a version 4 profile keeps everything it had, the adapter it holds to above all, and gains direct transfers\' defaults', () => {
    const v4 = {
        servers: [], defaultServer: null, downloadFolder: 'C:\\Saved', transfersAtOnce: 6, keepLogOnDisk: true,
        networkInterface: 'Tunnel é', networkBar: true, externalIpCheck: true, barShowsIpv4: false, barShowsIpv6: false, locationRefresh: true,
    };
    assert.deepEqual(migrateSettings(structuredClone(v4), 4), { ...v4, ...DIRECT_SETTINGS });
    for (const [key, value] of Object.entries(DIRECT_SETTINGS)) assert.equal(SETTINGS_DEFAULTS[key], value, `${key} is the default a new profile has`);
});

test('every window the client makes keeps the house\'s security settings: the main window is the kit\'s, and the only other is the transfer window', () => {
    assert.match(main, /kit\.windows\.createMain\(\{/);
    assert.match(main, /webPreferences: \{ preload: path\.join\(__dirname, 'preload\.js'\) \}/);

    // Every BrowserWindow in the client's main process, checked one by one, so a new window can't leave out a
    // setting unnoticed. Share with Dropgate makes none: it once made a hidden window of the app's own page.
    const sources = [
        ...fs.readdirSync(SRC).filter((f) => f.endsWith('.js') && f !== 'dropgate-core.js'),
        ...fs.readdirSync(new URL('core/', SRC)).map((f) => `core/${f}`),
    ];
    const made = sources.flatMap((file) => constructorOptions(readSource(file), 'BrowserWindow').map((options) => ({ file, options })));
    assert.deepEqual(made.map(({ file }) => file), ['transfer-host.js'], 'the one window the client makes itself: the transfer window');
    for (const { file, options } of made) {
        assert.ok(options, `a window in ${file} isn't given an object literal, so its settings can't be checked`);
        const prefs = balancedBlock(options, options.indexOf('{', options.search(/webPreferences:\s*\{/)));
        assert.match(prefs, /preload:/);
        assert.match(prefs, /sandbox:\s*true/);
        assert.match(prefs, /contextIsolation:\s*true/);
        assert.match(prefs, /nodeIntegration:\s*false/);
    }

    // Nothing anywhere in the client's main process turns them back off, for any window.
    for (const file of sources) {
        for (const setting of [/contextIsolation:\s*false/, /nodeIntegration:\s*true/, /sandbox:\s*false/, /webSecurity:\s*false/]) {
            assert.doesNotMatch(readSource(file), setting, file);
        }
    }
});

test('the build is the kit\'s config(): its base, the asking installer, Open With for any file on Linux, and the client\'s own', () => {
    assertBuildExtendsKit(build);
    assert.ok(!Object.hasOwn(pkg, 'build'), 'package.json has no build: electron-builder would read it before electron-builder.cjs');
    assert.ok(!fs.existsSync(new URL('../installer.nsh', import.meta.url)), 'the right-click entry is the kit\'s contextMenu');
    assert.deepEqual(build.publish, { provider: 'github', owner: 'diamonddigitaldev', repo: 'Dropgate' });
    assert.equal(build.appId, 'com.diamonddigitaldev.dropgateclient');
    // The installer's name is what its update files point at: unchanged from v3. Only it is a Setup.
    assert.equal(build.nsis.artifactName, 'Dropgate-Client-Setup-${version}.${ext}');
    assert.equal(build.artifactName, 'Dropgate-Client-${version}.${ext}');
    assert.ok(!build.mac, 'there\'s no macOS build');

    // The kit's installer asks who it's for (only for the person, by default) and keeps an install for everyone.
    assert.deepEqual([build.nsis.oneClick, build.nsis.perMachine, build.nsis.allowElevation], [false, false, true]);
    // It claims no file type: v3's ext "*" registered a literal ".*" extension, so it never did anything.
    assert.equal(JSON.stringify(build).includes('fileAssociations'), false);
    const installer = fs.readFileSync(build.nsis.include, 'utf8');
    assert.match(installer, /Share with Dropgate/, 'the installer asks about the right-click entry');
    assert.match(installer, /--upload/, 'which launches the app with the file, then --upload');

    // Linux: Open With for any file, every file it's opened with, and its window matching its .desktop file.
    assert.deepEqual(build.linux.mimeTypes, ['application/octet-stream']);
    assert.deepEqual(build.linux.executableArgs, ['%F']);
    assert.equal(build.linux.category, 'Network');
    assert.equal(build.extraMetadata.desktopName, `${build.appId}.desktop`);
    // The Windows app ID is the one the installer's shortcut carries, so notifications show.
    assert.match(main, new RegExp(`\\bappId: '${build.appId.replace(/\./g, '\\.')}',`));
    assert.doesNotMatch(main, /setAppUserModelId/, 'the kit sets it, from start({ appId })');
});

test('on Windows, every uninstall but an update\'s removes Location Data, whether Also remove settings and logs is ticked or not', () => {
    const installer = fs.readFileSync(build.nsis.include, 'utf8');
    const uninstall = installer.slice(installer.indexOf('!macro customUnInstall'));
    const removes = [...uninstall.matchAll(/KitRemoveFolder "\$APPDATA\\\$\{(\w+)\}\\Location Data"/g)].map(([, folder]) => folder);
    assert.deepEqual(removes, ['APP_FILENAME', 'APP_PRODUCT_FILENAME', 'APP_PACKAGE_NAME'], 'Location Data, in each of the app\'s data folders');
    // Not as an update runs the old version's uninstaller, and before the box's own branch.
    const notUpdate = uninstall.indexOf('${ifNot} ${isUpdated}');
    assert.ok(notUpdate >= 0 && notUpdate < uninstall.indexOf('Location Data'), 'inside ${ifNot} ${isUpdated}');
});

test('the packaged app holds what it loads: the client\'s src/, and only the kit\'s, Bootstrap\'s and Material Icons\' files the pages use', () => {
    const { files } = build;
    assert.equal(files[0], 'src/**/*', 'an allowlist: the client\'s own files are its src/');
    assert.ok(!files.includes('**/*'));
    for (const out of ['testing', 'builder']) assert.ok(files.some((f) => f.startsWith('!node_modules/@diamonddigitaldev/electron-kit/') && f.includes(out)), `the kit's ${out}/`);
    assert.ok(files.includes('!node_modules/bootstrap/dist/css/!(bootstrap.min.css)'));
    assert.ok(files.includes('!node_modules/bootstrap/dist/js{,/**/*}'), 'the page loads no Bootstrap script');
    assert.ok(files.includes('!node_modules/material-icons/iconfont/!(round.css|material-icons-round.woff|material-icons-round.woff2)'));
    // What the page loads from node_modules is what the allowlist keeps.
    const loaded = [...html.matchAll(/(?:href|src)="\.\.\/node_modules\/([^"]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual(loaded, [
        '@diamonddigitaldev/electron-kit/css/kit.css',
        '@diamonddigitaldev/electron-kit/page/kit.js',
        '@diamonddigitaldev/electron-kit/page/theme.js',
        'bootstrap/dist/css/bootstrap.min.css',
        'material-icons/iconfont/round.css',
        'qr-code-styling/lib/qr-code-styling.js',
    ]);
    assert.ok(files.includes('!node_modules/qr-code-styling/lib/!(qr-code-styling.js)'));
    assert.match(main, /'QR codes from ', \{ text: 'qr-code-styling', href: '[^']+' \}, ', licensed under the MIT License\.'/, 'Credits names it');
});

test('the page links the kit\'s styles after Bootstrap\'s and before its own, and loads kit.js before renderer.js', () => {
    const order = (list) => list.map((needle) => {
        const at = html.indexOf(needle);
        assert.ok(at >= 0, `index.html loads ${needle}`);
        return at;
    });
    const styles = order(['bootstrap/dist/css/bootstrap.min.css', 'material-icons/iconfont/round.css', 'electron-kit/css/kit.css', '"styles/accent.css"', '"styles.css"', 'electron-kit/page/theme.js', '</head>']);
    assert.deepEqual(styles, [...styles].sort((a, b) => a - b), 'Bootstrap, Material Icons, kit.css, accent.css, styles.css, then theme.js in <head>');
    const scripts = order(['electron-kit/page/kit.js"', 'qr-code-styling.js"', '<script type="module" src="renderer.js">']);
    assert.deepEqual(scripts, [...scripts].sort((a, b) => a - b));
    assert.ok(!fs.existsSync(new URL('credits.html', SRC)), 'Credits is the last tab of Settings: the window is gone');
});

test('the main window\'s page has a CSP: its own scripts, styles, fonts and images, Bootstrap\'s data: SVGs, and no request at all', () => {
    const raw = fs.readFileSync(new URL('index.html', SRC), 'utf8');
    const [, csp] = raw.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/) ?? [];
    assert.equal(csp, "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'");
    assert.ok(raw.indexOf('Content-Security-Policy') < raw.indexOf('<link'), 'the CSP comes before anything it governs');
    // Nothing inline that the CSP would refuse: every script and style is a file.
    assert.deepEqual([...html.matchAll(/<script[^>]*>/g)].map((m) => m[0]).filter((tag) => !/\bsrc="/.test(tag)), [], 'an inline script');
    assert.doesNotMatch(html, /<style\b|\sstyle="|\son[a-z]+="/i, 'an inline style or handler');
    assert.doesNotMatch(renderer, /setAttribute\('style'|\.cssText\b|insertAdjacentHTML|innerHTML/, 'the page writes no inline style or markup');
});

test('the shell and the shared parts are the kit\'s: no modal, drop zone, progress bar or theme script of the client\'s own', () => {
    for (const call of ['kit.ui.mountShell(', 'kit.ui.dropZone(', 'kit.ui.actionBar(', 'kit.ui.card(', 'kit.ui.cardGrid(', 'kit.ui.bulkBar(', 'kit.ui.busy(',
        'kit.ui.confirm(', 'kit.ui.dialog(', 'kit.ui.statusLine(', 'kit.ui.toast(', 'kit.ui.switchField(', 'kit.ui.settingsCard(', 'kit.format']) {
        assert.ok(renderer.includes(call), `renderer.js uses ${call}`);
    }
    assert.match(renderer, /busy: async \(\) =>/, 'Restart Now asks first while an upload runs');
    assert.doesNotMatch(renderer, /btn-link/, 'a button that goes nowhere never looks like a link');
    // Drops are the kit's: the page lights the card files are over, and never reads what's dropped itself.
    for (const own of ['bootstrap.Modal', 'bootstrap.Tooltip', 'innerHTML', 'alert(', 'dataTransfer', 'xfer-card']) {
        assert.ok(!renderer.includes(own), `renderer.js has ${own}`);
    }
    // The files the app is opened with wait in one list until the page is set up: a second name like it inside would
    // hide it from the setup's end, and files arriving while the page sets itself up would be lost (CI's timing).
    assert.equal(renderer.match(/\b(?:const|let|var) opened\b/g)?.length, 1, 'renderer.js declares opened once');
    // No form dialog or status line of the page's own: Advanced Options, Add Server and a server's row are the kit's.
    assert.doesNotMatch(renderer, /card-status|kit-status-(?:dot|text)|kit-tone-/, 'renderer.js draws a status line of its own');
    assert.doesNotMatch(renderer, /element\('dialog'|createElement\('dialog'|showModal\(|kit-dialog-(?:header|footer|title)/, 'renderer.js draws a dialog of its own');
    for (const markup of ['insecure-upload-modal', 'progress-bar', 'drop-zone', 'prefers-color-scheme', 'data-bs-theme']) {
        assert.ok(!html.includes(markup), `index.html has ${markup}`);
    }
    for (const selector of ['.nav-rail', '.nav-item', '.app-frame', '.app-header', '.kit-', '.toast', '.modal', '.progress']) {
        assert.ok(!css.includes(selector), `styles.css must not restyle ${selector}`);
    }
    // Every scroller's bar is the kit's thin one, which Chromium drops wherever scrollbar-width or -color is set; and
    // a Settings tab's cards fill the pane, as the kit's own tabs do.
    assert.doesNotMatch(css, /scrollbar/, 'styles.css has scrollbar CSS of its own');
    for (const pane of ['servers-settings', 'transfers-settings', 'privacy-settings']) assert.match(html, new RegExp(`id="${pane}"`), pane);
    assert.doesNotMatch(css, /settings-column|max-width:\s*\d+rem/, 'styles.css holds a Settings tab to a column');
});

test('every icon is hidden from screen readers, and every icon-only button has a name', () => {
    const spans = html.match(/<span class="material-icons-round[^>]*>/g) ?? [];
    assert.ok(spans.length > 0);
    for (const span of spans) assert.match(span, /aria-hidden="true"/, span);
    // The icons the page makes; the ones in index.html (whose glyph it changes) are checked above.
    const created = new Set([...renderer.matchAll(/const (\w+) = document\.createElement\('span'\)/g)].map((m) => m[1]));
    // The cards' glyphs are the kit's, which hides them; any the page makes itself is hidden here.
    const made = [...renderer.matchAll(/(\w+)\.className = 'material-icons-round[^']*';/g)].map((m) => m[1]).filter((name) => created.has(name));
    for (const name of made) {
        assert.ok(renderer.includes(`${name}.setAttribute('aria-hidden', 'true');`), `${name} isn't aria-hidden`);
    }
    // The cards' Remove and Advanced Options are the kit's, named by it; the page's own controls on a card are named here.
    assert.match(renderer, /select\.setAttribute\('aria-label', 'Upload to'\)/);
    assert.match(renderer, /copyBox\('', 'Link', 'Copy Link'/);
});

test('the copy is the house\'s: Title Case buttons and titles, sentence case labels and status, one-character ellipses', () => {
    const text = renderer + html;
    for (const slip of ['File Lifetime</label>', 'Max Downloads</label>', 'Your Link:', '...\'', '...`', '..."', 'file(s)', 'Upload successful!']) {
        assert.ok(!text.includes(slip), `"${slip}"`);
    }
    for (const title of ['Upload Security Warning', 'Upload Anyway', 'Drag & Drop Files Here', 'Add Files', 'Upload All', 'Clear Finished', 'Copy Link', "label: 'Pause'", "label: 'Resume'", "label: 'Retry'",
        "label: 'Delete'", "label: 'Bulk Edit'", "'Advanced Options'", "'Apply'", "title: 'Delete This Upload?'", "title: \"Outside This Server's Limits\"", "confirmLabel: \"Use the Server's Limits\""]) {
        assert.ok(text.includes(title), `"${title}"`);
    }
});
