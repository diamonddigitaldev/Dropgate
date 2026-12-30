// How the desktop tests read what the app wrote down (helpers/desktop.mjs'
// readEvents()), while the app may be part-way through writing its next event.
// These open no window.
import fs from 'node:fs';
import { DesktopApp, expect, readEvents, test } from '../helpers/desktop.mjs';

const EVENTS = [{ at: 1, event: 'window', id: 1 }, { at: 2, event: 'tray', tooltip: 'Dropgate Client · 50%' }, { at: 3, event: 'exit', code: 0 }];
const LINES = EVENTS.map((event) => `${JSON.stringify(event)}\n`);

test('an event still being written is left out, wherever its line is cut, and read once it\'s whole', async ({}, testInfo) => {
    const file = testInfo.outputPath('events.jsonl');
    expect(readEvents(file), 'before the app has written anything').toEqual([]);
    const [first, second] = LINES;
    const cut = Buffer.from(second);
    // Every byte of it, so inside "·" too, and with all of it there but its newline.
    for (let bytes = 0; bytes < cut.length; bytes++) {
        fs.writeFileSync(file, Buffer.concat([Buffer.from(first), cut.subarray(0, bytes)]));
        expect(readEvents(file), `${bytes} of its ${cut.length} bytes written`).toEqual(EVENTS.slice(0, 1));
    }
    fs.writeFileSync(file, first + second);
    expect(readEvents(file)).toEqual(EVENTS.slice(0, 2));
});

test('a broken line anywhere else still fails, the last one with its newline among them', async ({}, testInfo) => {
    const file = testInfo.outputPath('events.jsonl');
    for (const at of LINES.keys()) {
        // Cut short, but ended.
        const broken = LINES.with(at, `${LINES[at].slice(0, 12)}\n`);
        fs.writeFileSync(file, broken.join(''));
        expect(() => readEvents(file), `line ${at + 1} of ${LINES.length} broken`).toThrow(SyntaxError);
        // The same with another event half-written after it.
        fs.appendFileSync(file, LINES[0].slice(0, 12));
        expect(() => readEvents(file), `line ${at + 1} broken, and one half-written after it`).toThrow(SyntaxError);
    }
});

test('a run\'s events() and eventsOf() read its file that way', async ({}, testInfo) => {
    const file = testInfo.outputPath('events.jsonl');
    const run = Object.assign(Object.create(DesktopApp.prototype), { eventsFile: file });
    fs.writeFileSync(file, LINES.join('') + LINES[2].slice(0, 12));
    expect(run.events()).toEqual(EVENTS);
    expect(run.eventsOf('exit')).toEqual([EVENTS[2]]);
});
