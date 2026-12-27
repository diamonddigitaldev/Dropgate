// A finished upload's link (src/core/link-copies.js): said to be copied only
// if it was, and otherwise copied once it can be. Under Wayland a copy takes a
// press in the focused window, whatever Electron says of one made without.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { LinkCopies, isPlainKey } = require('../src/core/link-copies.js');

/** LinkCopies over a stand-in clipboard, with three uploads' links. */
function setUp({ needsPress = false } = {}) {
    const links = new Map(['a', 'b', 'c'].map((id) => [id, `https://dropgate.test/${id}#key`]));
    const made = { links, tried: [], told: [], refuse: false };
    made.copies = new LinkCopies({
        copy: async (link) => {
            made.tried.push(link);
            if (made.refuse) throw new Error('refused');
        },
        linkOf: (id) => links.get(id),
        copied: (id, copied) => made.told.push([id, copied]),
        needsPress,
    });
    return made;
}

test('a link is copied as its upload finishes, and only then said to be', async () => {
    const { copies, tried, told } = setUp();
    assert.equal(await copies.finished('a', () => true), 'copied');
    await copies.opened();
    await copies.pressed();
    assert.deepEqual(tried, ['https://dropgate.test/a#key'], 'copied once');
    assert.deepEqual(told, []);
});

test("one that couldn't be copied is copied as the window is next opened, or has failed if it can't be opened", async () => {
    const made = setUp();
    made.refuse = true;
    assert.equal(await made.copies.finished('a', () => false), 'failed');
    await made.copies.opened();
    assert.equal(made.tried.length, 1, 'with no window to open, it was tried once');

    assert.equal(await made.copies.finished('b', () => true), 'later');
    made.refuse = false;
    await made.copies.opened();
    assert.deepEqual(made.told, [['b', true]]);
    await made.copies.opened();
    assert.equal(made.tried.length, 3, 'and only once');

    made.refuse = true;
    assert.equal(await made.copies.finished('c', () => true), 'later');
    await made.copies.opened();
    assert.deepEqual(made.told.at(-1), ['c', false], "it says so if it still can't be");
});

test('under Wayland, a link is copied only after a press in the focused window, and otherwise at the next one', async () => {
    const { copies, tried, told } = setUp({ needsPress: true });
    assert.equal(await copies.finished('a', () => true), 'later', 'with nothing pressed');
    await copies.opened();
    assert.deepEqual(tried, [], 'opening the window is no press');
    await copies.pressed(false);
    assert.deepEqual(tried, [], 'a shortcut, or a right-click, may be about to paste');
    await copies.pressed();
    assert.deepEqual(told, [['a', true]]);

    assert.equal(await copies.finished('b', () => true), 'copied', 'pressed since it was focused');
    copies.left();
    assert.equal(await copies.finished('c', () => true), 'later', 'out of focus since');
});

test('only the latest link waits, and not once something else is copied, or its card has gone', async () => {
    const { copies, links, tried, told } = setUp({ needsPress: true });
    await copies.finished('a', () => true);
    await copies.finished('b', () => true);
    await copies.pressed();
    assert.deepEqual(told, [['b', true]]);

    copies.left();
    await copies.finished('c', () => true);
    copies.replaced();
    await copies.pressed();
    copies.left();
    await copies.finished('a', () => true);
    links.delete('a');
    await copies.pressed();
    assert.equal(tried.length, 1, 'copies made');
});

test("a copy that fails late doesn't wait in place of a newer one", async () => {
    let refuse;
    const told = [];
    const copies = new LinkCopies({
        copy: (link) => (link === 'old' && !refuse ? new Promise((_resolve, reject) => { refuse = reject; }) : Promise.resolve()),
        linkOf: (id) => id,
        copied: (id) => told.push(id),
    });
    const old = copies.finished('old', () => true);
    assert.equal(await copies.finished('new', () => true), 'copied');
    refuse(new Error('too long'));
    assert.equal(await old, 'replaced', "it isn't kept, so it doesn't say it is, nor that nothing was copied");
    await copies.opened();
    assert.deepEqual(told, []);
});

test("a plain key is one with no modifier, and no modifier itself, nor the menu's or Paste", () => {
    const none = { control: false, shift: false, alt: false, meta: false };
    for (const key of ['a', 'Enter', 'Tab', 'ArrowDown']) assert.equal(isPlainKey({ ...none, key }), true, key);
    for (const key of ['Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'ContextMenu', 'Paste']) assert.equal(isPlainKey({ ...none, key }), false, key);
    assert.equal(isPlainKey({ ...none, key: 'v', control: true }), false, 'Ctrl+V');
    assert.equal(isPlainKey({ ...none, key: 'Insert', shift: true }), false, 'Shift+Insert');
});

test('whether the window can be opened for a link is asked once its copy has failed', async () => {
    let refuse;
    let hidden = true;
    const copies = new LinkCopies({ copy: () => new Promise((_resolve, reject) => { refuse = reject; }), linkOf: (id) => id, copied: () => {} });
    const finished = copies.finished('a', () => hidden);
    hidden = false;
    refuse(new Error('too long'));
    assert.equal(await finished, 'failed', 'opened meanwhile, there is no opening it to wait for');
    assert.equal(copies.waiting('a'), false);
});
