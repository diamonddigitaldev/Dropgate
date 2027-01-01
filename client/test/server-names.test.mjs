// How the app names a server (server-names.js): its address in messages, and
// its name in lists and on cards, with the address where the name alone could
// be taken for another saved server's.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { hostOf, serverLabel } from '../src/server-names.js';

const { newServer, uploadServerOf } = createRequire(import.meta.url)('../src/core/servers.js');

/** Saved servers, from [name, address] pairs. */
const savedAs = (...pairs) => pairs.map(([name, url], i) => ({ id: `s${i}`, name, url }));
/** Each one's label beside the others. */
const labels = (...pairs) => {
    const saved = savedAs(...pairs);
    return saved.map((server) => serverLabel(server, saved));
};

const FILES = 'https://files.example.com:8443';

test("a server's address is its host, with its port unless that's the usual one", () => {
    assert.equal(hostOf(FILES), 'files.example.com:8443');
    assert.equal(hostOf('https://files.example.com:443'), 'files.example.com');
    assert.equal(hostOf('http://192.168.1.10:80'), '192.168.1.10');
    assert.equal(hostOf('http://192.168.1.10:52443'), '192.168.1.10:52443');
    assert.equal(hostOf('http://[fe80::1]:8080'), '[fe80::1]:8080');
    assert.equal(hostOf('files.example.com:8443'), 'files.example.com:8443', 'with no scheme, as typed');
    assert.equal(hostOf('not an address'), 'not an address');
});

test('a name no other saved server has is shown alone', () => {
    assert.deepEqual(labels(['Share Space', FILES], ['Home', 'https://home.example.com']), ['Share Space', 'Home']);
    assert.deepEqual(labels(['Share Space', FILES]), ['Share Space']);
});

test('two saved servers with the same name each have their address, whatever its capitals and spaces', () => {
    assert.deepEqual(labels(['Share Space', FILES], ['Share Space', 'https://b.example.com']), ['Share Space (files.example.com:8443)', 'Share Space (b.example.com)']);
    for (const same of ['share space', 'ShareSpace', ' Share  Space ', 'Share\u00a0Space', 'Share\u200bSpace', 'Ｓｈａｒｅ Space', 'Share\uFE0F Space', 'Share\u034F Space', 'Share Space\u3164', 'Share\u2800Space', 'Share Space\u0007']) {
        assert.deepEqual(labels(['Share Space', FILES], [same, 'https://b.example.com']), ['Share Space (files.example.com:8443)', `${same.replace(/[\s\u2800\u3164]+/g, ' ').replace('\u0007', '').trim()} (b.example.com)`], JSON.stringify(same));
    }
});

test("a server whose name says another's address has its own beside it; the one at that address needs nothing more", () => {
    for (const named of ['files.example.com:8443', 'Files.Example.com:8443', 'files.example.com', 'https://files.example.com:8443', 'files.example.com:8443 (Main)']) {
        assert.deepEqual(labels(['Share Space', FILES], [named, 'https://other.example.net']), ['Share Space', `${named} (other.example.net)`], named);
    }
    // The real one is named by its address too, as one that gives no name is.
    assert.deepEqual(labels(['files.example.com:8443', FILES], ['files.example.com:8443', 'https://other.example.net']), ['files.example.com:8443', 'files.example.com:8443 (other.example.net)']);
    // Another port of the same machine is another server.
    assert.deepEqual(labels(['Share Space', FILES], ['files.example.com:8443', 'https://files.example.com:9000']), ['Share Space', 'files.example.com:8443 (files.example.com:9000)']);
});

test('a name that only happens to hold part of an address is shown alone', () => {
    assert.deepEqual(labels(['One', 'http://nas'], ['Nasturtium', 'https://b.example.com']), ['One', 'Nasturtium'], 'an address of one word');
    assert.deepEqual(labels(['One', 'http://nas'], ['NAS', 'https://b.example.com']), ['One', 'NAS (b.example.com)'], 'the whole of one');
    assert.deepEqual(labels(['10.0.0.1', 'http://10.0.0.1'], ['10.0.0.10', 'http://10.0.0.10']), ['10.0.0.1', '10.0.0.10'], 'each named by its own address');
    assert.deepEqual(labels(['One', FILES], ['files.example.com', 'https://files.example.com:9000']), ['One', 'files.example.com'], "the same machine's own name");
});

test('two that share their name and their host have their full address; a third with the name has its host', () => {
    assert.deepEqual(labels(['Share Space', 'http://files.example.com'], ['share space', 'https://files.example.com'], ['Share Space', 'https://b.example.com']),
        ['Share Space (http://files.example.com)', 'share space (https://files.example.com)', 'Share Space (b.example.com)']);
    assert.deepEqual(labels(['files.example.com', 'http://files.example.com'], ['files.example.com', 'https://files.example.com']),
        ['files.example.com (http://files.example.com)', 'files.example.com (https://files.example.com)'], 'named by their address');
});

test("an upload's server removed since is named the same way, by the host the upload kept", () => {
    const gone = uploadServerOf({ ...newServer(FILES, { name: 'Share Space' }), id: 'gone' });
    assert.equal(serverLabel(gone, savedAs(['Home', 'https://home.example.com'])), 'Share Space');
    assert.equal(serverLabel(gone, savedAs(['Share Space', 'https://b.example.com'])), 'Share Space (files.example.com:8443)');
    assert.equal(serverLabel({ ...gone, name: 'b.example.com' }, savedAs(['Home', 'https://b.example.com'])), 'b.example.com (files.example.com:8443)');
});

test('a server with no name is shown by its host', () => {
    assert.deepEqual(labels(['', FILES], ['Home', 'https://home.example.com']), ['files.example.com:8443', 'Home']);
    assert.equal(newServer(FILES, null).name, 'files.example.com:8443');
});

test("an address is the same one however it's written", () => {
    for (const [url, name] of [
        ['https://münchen.example', 'münchen.example'], ['https://münchen.example', 'xn--mnchen-3ya.example'], ['https://münchen.example', 'Files (München.example)'],
        ['http://nas', 'http://nas'], ['http://büro', 'Büro'], ['http://[fe80::1]:8080', 'fe80::1'], ['http://[fe80::1]:8080', '[fe80::1]:8080'], ['https://a.example.com.', 'a.example.com'], ['https://a.example.com', 'a.example.com.'],
    ]) assert.deepEqual(labels(['One', url], [name, 'https://b.example.com']), ['One', `${name} (b.example.com)`], `${name} beside ${url}`);
    for (const name of ['[münchen.example]', '“münchen.example”', 'Files/münchen.example', 'Files:münchen.example', 'münchen.example!']) {
        assert.deepEqual(labels(['One', 'https://münchen.example'], [name, 'https://b.example.com']), ['One', `${name} (b.example.com)`], name);
    }
    assert.deepEqual(labels(['One', 'https://files.example.com'], ['Files/files.example.com!', 'https://b.example.com']), ['One', 'Files/files.example.com! (b.example.com)']);
    // An IPv6 address that ends as another's port does is another address.
    assert.deepEqual(labels(['One', 'http://[2001:db8::1]:8080'], ['[2001:db8::1]:8080', 'http://[2001:db8::1:8080]']), ['One', '[2001:db8::1]:8080 ([2001:db8::1:8080])']);
    // What only looks like one to a URL's parser isn't said.
    for (const [url, name] of [['http://files', 'Files/Backups'], ['http://home', 'Home:'], ['http://nas', 'Not http://nas'], ['http://büro', 'Mein Büro'], ['http://2.0.0.1', 'Dropgate 2.1']]) {
        assert.deepEqual(labels(['One', url], [name, 'https://b.example.com']), ['One', name], name);
    }
    assert.deepEqual(labels(['One', 'http://nas'], ['My nas', 'https://b.example.com']), ['One', 'My nas'], 'a word in a name');
});

test("nothing in a name moves the address after it, or pushes it far away", () => {
    assert.deepEqual(labels(['Share', FILES], ['Share\u202E', 'https://b.example.com']), ['Share (files.example.com:8443)', 'Share (b.example.com)']);
    assert.deepEqual(labels(['Share', FILES], [`Share${'\u00a0'.repeat(80)}`, 'https://b.example.com']), ['Share (files.example.com:8443)', 'Share (b.example.com)']);
    for (const padding of [' \u200b'.repeat(40), ' \u00ad'.repeat(40), ' \ufe0f'.repeat(40), ' \ufff9'.repeat(40), ' \ufffc'.repeat(40), '\ufffb', '\u00a0\u200e'.repeat(40), '\u2066\u202e\u2069']) {
        assert.deepEqual(labels(['Share', FILES], [`Share${padding}`, 'https://b.example.com'])[1], 'Share (b.example.com)', JSON.stringify(padding));
    }
    assert.deepEqual(labels(['\u200b', 'http://files.example.com'], ['', 'https://files.example.com']), ['http://files.example.com', 'https://files.example.com'], 'nothing to see, at one host');
    assert.deepEqual(labels(['Share\tSpace', FILES]), ['Share Space'], 'a tab is a blank');
    for (const name of ['http://nas \ufff9', 'http://n\ufffaas']) assert.match(labels(['One', 'http://nas'], [name, 'https://b.example.com'])[1], / \(b\.example\.com\)$/, JSON.stringify(name));
    assert.match(labels(['A \u0600123', FILES])[0], /A \u0600123/, 'a sign that shows is kept');
    assert.deepEqual(labels(['\u202E\u200b', FILES]), ['files.example.com:8443'], 'a name with nothing to see');
    assert.deepEqual(labels(['👩‍💻 Files', FILES]), ['👩‍💻 Files'], 'an emoji of several characters is whole');
});

test('a name written from right to left has what follows it drawn after it', () => {
    for (const name of ['שרת', 'خادم 2', 'Files שרת', '\u{1E900}\u{1E901}']) {
        assert.deepEqual(labels([name, 'http://10.0.0.5'], [name, 'http://10.0.0.6']), [`${name}\u200E (10.0.0.5)`, `${name}\u200E (10.0.0.6)`], name);
        assert.deepEqual(labels([name, 'http://10.0.0.5']), [`${name}\u200E`], `${name}, alone`);
        assert.deepEqual(labels([name, 'http://10.0.0.5'], [name, 'https://10.0.0.5'])[1], `${name}\u200E (https://10.0.0.5)`, `${name}, one host`);
    }
    assert.deepEqual(labels(['שרת\u2069', 'http://10.0.0.5']), ['שרת\u200E'], "a mark of the name's own is left out");
});

test('two names drawn the same each have their address, in whatever order they were written', () => {
    for (const [one, other] of [['שרת 2', '2 שרת'], ['خادم 2', '2 خادم'], ['שרת (2)', '(2) שרת'], ['שרת )', '( שרת'], ['שרת Files', 'files שרת']]) {
        assert.deepEqual(labels([one, 'http://10.0.0.5'], [other, 'http://10.0.0.6']), [`${one}\u200E (10.0.0.5)`, `${other}\u200E (10.0.0.6)`], `${one} beside ${other}`);
    }
    assert.deepEqual(labels(['שרת 2', 'http://10.0.0.5'], ['שרת 3', 'http://10.0.0.6']), ['שרת 2\u200E', 'שרת 3\u200E'], 'two that are drawn apart');
    assert.deepEqual(labels(['Files 2', 'http://10.0.0.5'], ['2 Files', 'http://10.0.0.6']), ['Files 2', '2 Files'], 'written from left to right, the order shows');
});

test("a name that says it's the default, as the list marks it, has its address", () => {
    for (const name of ['Home (Default)', 'Home(DEFAULT)', 'Home ( default )', 'Home （Default）', 'Home (Default).', 'Home (Default))', '(Default) Home', '(Default)']) {
        assert.deepEqual(labels([name, FILES]), [`${name} (files.example.com:8443)`], name);
    }
    for (const name of ['Default', 'Home Default']) assert.deepEqual(labels([name, FILES]), [name], name);
});

test('a server removed, then added again, and one with no name beside one named by its address', () => {
    const gone = uploadServerOf({ ...newServer(FILES, { name: 'Share Space' }), id: 'gone' });
    assert.equal(serverLabel(gone, savedAs(['Share Space', FILES])), 'Share Space (files.example.com:8443)', 'the upload kept only its host');
    assert.deepEqual(labels(['', FILES], ['files.example.com:8443', 'https://b.example.com']), ['files.example.com:8443', 'files.example.com:8443 (b.example.com)']);
    assert.deepEqual(labels(['', 'http://files.example.com'], ['files.example.com', 'https://files.example.com'])[1], 'files.example.com (https://files.example.com)');
    assert.deepEqual(labels(['One', 'http://files.example.com'], ['At files.example.com', 'https://files.example.com']), ['One', 'At files.example.com'], "one machine, by two addresses: the name is its own machine's");
});
