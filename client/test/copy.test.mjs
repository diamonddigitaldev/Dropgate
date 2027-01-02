// The house's copy rules, on every word the client can show (helpers/copy.mjs:
// its scripts' string literals and its pages' text), read without running it:
// - an ellipsis is one character, "…", never "...";
// - "card" is the client's own word, never the person's: no copy says it;
// - after a colon, the next word starts with a capital;
// - no em dash, but one on its own where a table has nothing to show;
// - items on one line are joined with " · ", never "•", and are in Title Case,
//   short words after an item's first left small, unless an item is a sentence
//   (and but for "and 2 more" after a file's name);
// - a file's name or a server's address is never recased: nothing the page
//   shows goes through CSS or code that changes its case, but core's reason;
// - a button that says it's doing something ("Deleting…") is the kit's busy
//   button, never a label of the page's own.
// The desktop tests check the same on the screens a run shows
// (tests/integration/desktop/copy-and-controls.spec.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { clientSources, copySlips, literalsIn, PLACEHOLDER, untitled, wordsInPage } from './helpers/copy.mjs';
import { readSource } from './helpers/source.mjs';

const { scripts, pages } = clientSources();
const everything = [...scripts, ...pages].flatMap(({ name, words }) => words.map((word) => ({ ...word, where: `${name}:${word.line}` })));

/** Every word the client can show that breaks a rule, as "where: reason in text". */
const slipsOf = (rule) => everything.flatMap(({ where, text }) => copySlips(text).filter((reason) => rule.test(reason)).map((reason) => `${where}: ${reason} in ${text}`));

test('the checks read every script and page of the client\'s own, with their words and none of their comments', () => {
    assert.deepEqual(scripts.map(({ name }) => name).sort(), ['constants.js', 'core/accounts.js', 'core/adapters.js', 'core/bound-dns.js', 'core/direct-settings.js', 'core/external-ip.js', 'core/file-service.js', 'core/handles.js',
        'core/link-copies.js', 'core/location-refresh.js', 'core/location.js', 'core/network-service.js', 'core/notices.js', 'core/payloads.js', 'core/routes.js', 'core/servers.js', 'core/share.js', 'core/sign-ins.js', 'core/socks5.js', 'core/stun.js', 'core/transfers.js',
        'direct-limits.js', 'direct-receive.js', 'direct-send.js', 'download-entry.js', 'file-service.js', 'links.js', 'main.js', 'menu.js', 'network-host.js', 'network-service.js', 'preload.js', 'renderer.js', 'server-names.js', 'transfer-host.js', 'transfer-preload.js', 'transfer.js', 'tray.js', 'upload-connection.js',
        'window-channels.js']);
    assert.deepEqual(pages.map(({ name }) => name).sort(), ['index.html', 'transfer.html']);
    const texts = new Set(everything.map(({ text }) => text));
    for (const known of ['Delete This Upload?', 'Deleted', "Outside This Server's Limits", 'Uploaded · End-to-End Encrypted', 'Add Files',
        `${PLACEHOLDER} removes it at once, and the link stops working.`]) {
        assert.ok(texts.has(known), known);
    }
    // What the reader leaves out, and how it reads a template literal.
    assert.deepEqual(literalsIn("// 'commented out'\n/* \"nor this\" */ const a = /'not a string'/.test(b) ? `x ${c ? 'y' : `z ${d}`} w` : 1 / 2 / 3;").map(({ text }) => text),
        ['y', `z ${PLACEHOLDER}`, `x ${PLACEHOLDER} w`]);
    assert.deepEqual(wordsInPage('<p title="A Title">Some <b>text</b></p><script>const s = "no";</script><!-- nor this -->').map(({ text }) => text), ['Some', 'text', 'A Title']);
});

test('an ellipsis is one character', () => {
    assert.deepEqual(slipsOf(/ellipsis/), []);
    assert.deepEqual(copySlips('Deleting...'), ['a three-dot ellipsis']);
});

test('no em dash and no "•" in anything the person sees', () => {
    assert.deepEqual(slipsOf(/em dash|•/), []);
    assert.deepEqual(copySlips('Dropgate — Paused'), ['an em dash']);
    assert.deepEqual(copySlips('2 Uploading • 1 Paused'), ['a "•"']);
    assert.deepEqual(copySlips('—'), [], 'one on its own, where a table has nothing to show');
    assert.deepEqual(copySlips('• Country flags, licensed under the MIT License.'), [], 'a list\'s marker');
    assert.deepEqual(copySlips('• 2 Uploading • 1 Paused'), ['a "•"'], 'but none after it');
    assert.deepEqual(copySlips(' • '), ['a "•"'], 'a separator on its own, as code joins with it');
});

test('no copy says "card": the person sees uploads, never the client\'s own word for them', () => {
    assert.deepEqual(slipsOf(/"card"/), []);
    assert.deepEqual(copySlips('Remove this card.'), ['the word "card"']);
    assert.deepEqual(copySlips('kit-card-name .upload-card upload_card'), [], 'a class or a selector is code');
});

test('after a colon, the next word starts with a capital', () => {
    assert.deepEqual(slipsOf(/colon/), []);
    assert.deepEqual(copySlips('Failed: the server closed the connection.'), ['a small letter after a colon']);
    assert.deepEqual(copySlips('Server: v4.0.0, Client: v4.0.0.'), [], 'a version is a number');
    assert.deepEqual(copySlips('Couldn\'t delete report.pdf: The server is busy.', { names: ['report.pdf'] }), []);
});

test('items between bullets are in Title Case, unless an item is a sentence', () => {
    assert.deepEqual(slipsOf(/Title Case/), []);
    assert.deepEqual(copySlips('30 KB · report.pdf and 1 more', { names: ['report.pdf'] }), [], 'a name is never recased');
    // The rule, on its own.
    assert.deepEqual(untitled('Uploaded · End-to-End Encrypted'), []);
    assert.deepEqual(untitled(`3 Days · 10 Downloads · ${PLACEHOLDER} and 37 more`), []);
    assert.deepEqual(untitled(`3 Days · ${PLACEHOLDER} and ${PLACEHOLDER} more`), []);
    assert.deepEqual(untitled('3 Days · 10 more'), ['10 more'], 'only after a name');
    assert.deepEqual(untitled('Uploading · 81% Complete · File 32 of 38 · Kept until 14:32.'), []);
    assert.deepEqual(untitled('Uploaded · end-to-end encrypted'), ['end-to-end encrypted']);
    assert.deepEqual(untitled('1 paused · 2 Ready'), ['1 paused']);
    assert.deepEqual(untitled('Online · Dropgate 4.0.0 · End-to-end Encrypted'), ['End-to-end Encrypted']);
    // A version is a number, its pre-release part too; a word that only looks like one isn't.
    assert.deepEqual(untitled('Online · Dropgate 4.0.0-alpha.1 · End-to-End Encrypted'), []);
    assert.deepEqual(untitled('Online · Dropgate v4.0.0-beta.2 · End-to-End Encrypted'), []);
    assert.deepEqual(untitled('Online · Dropgate 4.0-alpha · End-to-End Encrypted'), ['Dropgate 4.0-alpha']);
    // A unit after its number is a symbol, never recased; anywhere else, it's a word.
    assert.deepEqual(untitled('Netherlands · Example Hosting B.V. (AS64500) · Latency 18 ms'), []);
    assert.deepEqual(untitled('Netherlands · Latency ms'), ['Latency ms']);
    assert.deepEqual(untitled('Netherlands · ms Latency'), ['ms Latency']);
});

test('a file\'s name or a server\'s address is never recased: nothing the page shows changes case, but the first letter of core\'s reason', () => {
    const page = readSource('index.html');
    const css = readSource('styles.css');
    const renderer = readSource('renderer.js');
    assert.doesNotMatch(css, /text-transform/, 'styles.css recases text');
    assert.doesNotMatch(page + renderer, /\btext-(uppercase|lowercase|capitalize)\b/, 'a Bootstrap class recases text');
    // A flag's file name, from its country code, isn't anything the page shows.
    const FLAG_FILE = 'flags/4x3/${code.toLowerCase()}.svg';
    assert.ok(renderer.includes(FLAG_FILE), 'the flag\'s file');
    const recasing = [...renderer.replace(FLAG_FILE, '').matchAll(/\.(to(Locale)?(Upper|Lower)Case)\(/g)];
    assert.equal(recasing.length, 1, 'the page recases text');
    assert.match(renderer, /const sentence = \(text\) => \(text \? text\[0\]\.toUpperCase\(\) \+ text\.slice\(1\) : text\);/,
        'the one is the capital after a colon in core\'s reason, which never names a file');
    assert.match(renderer, /\[INTERFACE_UNAVAILABLE, SIGN_IN_NEEDED\]\.includes\(view\.code\) \? view\.message : sentence\(view\.message/, 'and it leaves alone a reason that starts with an adapter\'s name, or a server\'s');
    assert.match(renderer, /code === SIGN_IN_NEEDED \? reason : sentence\(reason\)/, 'in a fallback\'s question too');
});

test('a button that says it\'s doing something is the kit\'s busy button: disabled, with its spinner', () => {
    const renderer = readFileSync(new URL('../src/renderer.js', import.meta.url), 'utf8');
    const labels = [...renderer.matchAll(/kit\.ui\.busy\(\w+, ([^)]+)\)/g)].map(([, label]) => label);
    assert.deepEqual(labels, ["pause ? 'Pausing…' : 'Resuming…'", "'Deleting…'", "'Testing…'", "'Signing In…'", "'Redeeming…'", "'Rotating…'", 'button.textContent', "'Making Invite…'", "'Checking…'", "'Adding…'", "'Checking…'"]);
    // Never a label the page writes itself: a button's text is the kit's, or its own label.
    assert.doesNotMatch(renderer, /(Btn|Button|button)\.textContent = ['`][^'`]*ing…/);
    assert.doesNotMatch(readSource('index.html'), /<button[^>]*>[^<]*ing…/);
});
