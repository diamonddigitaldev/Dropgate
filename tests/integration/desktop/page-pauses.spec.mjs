// What a failed desktop test says of a page that stopped answering
// (helpers/desktop-pauses.cjs): when, for how long and what it was doing, once
// it answers again and while it's still stuck. Each pause here is made on
// purpose, with a script that keeps the page busy.
//
// How long main says a page stopped has wide limits here: main can be late to
// ask on a busy machine, and counts from when it did. The script's own length
// and start, from the trace, are held closely.
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '../helpers/desktop.mjs';
import { mainThreadWork } from '../helpers/page-trace.mjs';

/** Keep the page busy for this long, from its next task on, so nothing waits for it here. */
const keepBusy = (window, ms) => window.evaluate((length) => {
    setTimeout(() => {
        const end = performance.now() + length;
        while (performance.now() < end);
    });
}, ms);

/** The main window's first event of one kind for a pause that began after `after`. A busy page can stop as it opens too. */
const firstOf = (app, kind, after) => app.eventsOf(kind).find(({ page, since }) => page === 'index.html' && since >= after);

/** The part of the report on one pause: its own line, and the lines under it. */
function partOn(report, line) {
    expect(report).toContain(line);
    const [first, ...rest] = report.slice(report.indexOf(line)).split('\n');
    const end = rest.findIndex((next) => !next.startsWith('    '));
    return [first, ...(end < 0 ? rest : rest.slice(0, end))].join('\n');
}

test('a page that stopped answering is reported with when, for how long and what it was doing', async ({ desktop }, testInfo) => {
    const app = await desktop.launch();
    const window = await app.window();
    const before = Date.now();
    await keepBusy(window, 3_000);
    await expect.poll(() => Boolean(firstOf(app, 'page-answered', before)), { message: 'the page answering again', timeout: 15_000 }).toBe(true);
    const { since, ms } = firstOf(app, 'page-answered', before);
    expect(ms, 'how long it stopped').toBeGreaterThan(1_500);
    expect(ms, 'how long it stopped').toBeLessThan(6_000);

    const part = partOn(await desktop.pauses(testInfo.outputDir), `+${since - desktop.started} ms  index.html stopped for ${ms} ms`);
    const [, length] = /^ +FunctionCall: from \+\d+ ms, for (\d+) ms$/m.exec(part) ?? [];
    expect(Number(length), `the script's own time, in:\n${part}`).toBeGreaterThanOrEqual(2_990);
    expect(Number(length), 'the script\'s own time').toBeLessThan(6_000);
    // A passing test keeps no trace.
    fs.rmSync(testInfo.outputPath('run-1.pftrace'));
});

test('a page still stuck as the test ends is reported too, with what it\'s in the middle of, though its trace filled up long before', async ({ desktop }, testInfo) => {
    desktop.traceKb = 2_048;
    const app = await desktop.launch();
    const window = await app.window();
    // Three seconds of small layouts write several times what the trace keeps.
    await window.evaluate(() => new Promise((resolve) => {
        const line = document.body.appendChild(document.createElement('p'));
        const end = performance.now() + 3_000;
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => {
            line.textContent = String(Math.random());
            void line.offsetHeight;
            if (performance.now() < end) port2.postMessage(null);
            else resolve(line.remove());
        };
        port2.postMessage(null);
    }));
    // Chromium names a thread's work again in the trace every 500 ms, as it does some. The layouts took the
    // place of the names in this small trace, so the page has time to give them again: it's asked every 250 ms.
    await sleep(2_000);
    const before = Date.now();
    await keepBusy(window, 8_000);
    await expect.poll(() => Boolean(firstOf(app, 'page-stopped', before)), { message: 'the page having stopped answering', timeout: 5_000 }).toBe(true);

    const report = await desktop.pauses(testInfo.outputDir);
    const { since } = firstOf(app, 'page-stopped', before);
    expect(firstOf(app, 'page-answered', before), 'the page answering before the report').toBeUndefined();
    const part = partOn(report, `+${since - desktop.started} ms  index.html stopped, and still hadn't answered `);
    // The script that stopped it, begun about when it was asked: a trace that stops once it's full would end
    // in the middle of an earlier script, which looks as if it's still going as the trace is written. The lower
    // limit is loose: work is placed early by however long the trace took to stop.
    const [, begun] = /^ +FunctionCall: from \+(\d+) ms, still going$/m.exec(part) ?? [];
    expect(Number(begun), `when the script it was in the middle of began, in:\n${part}`).toBeGreaterThan(before - desktop.started - 1_000);
    expect(Number(begun), 'when that script began').toBeLessThan(since - desktop.started + 400);
    fs.rmSync(testInfo.outputPath('run-1.pftrace'));

    // It's told of again once it answers, and the app quits as any other.
    await expect.poll(() => firstOf(app, 'page-answered', before)?.ms ?? 0, { message: 'how long it stopped, in the end', timeout: 20_000 }).toBeGreaterThan(6_000);
});

test('a trace is read with each thread\'s own work and times, though their IDs differ in the last bits only', async ({}, testInfo) => {
    // Perfetto's format, by hand: each field is its number and type, then its value.
    const varint = (value) => {
        const bytes = [];
        let left = BigInt(value);
        do {
            bytes.push(Number(left & 127n) | (left > 127n ? 128 : 0));
            left >>= 7n;
        } while (left);
        return Buffer.from(bytes);
    };
    const field = (number, value) => {
        if (typeof value !== 'object') return Buffer.concat([varint(number * 8), varint(value)]);
        const bytes = Buffer.isBuffer(value) ? value : message(value);
        return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
    };
    const message = (entries) => Buffer.concat(entries.map(([number, value]) => field(number, value)));

    const PAGE = 0xfedcba9876543210n;
    const OTHER = PAGE + 1n;
    const MS = 1_000_000;
    const threadOf = (id, name) => [60, [[1, id], [4, [[1, 42], [2, 7], [5, Buffer.from(name)]]]]];
    const event = (on, type, name) => [11, [[9, type], [11, on], ...(name ? [[23, Buffer.from(name)]] : [])]];
    // One writer, whose clock 64 counts each packet's time from the one before. It gives the machine's own clock too
    // (6), here one that has been on for 110 days: more ns than a number holds exactly.
    const packet = (...entries) => [1, [[10, 1], ...entries]];
    const step = (ms) => [[58, 64], [8, ms * MS]];
    const file = testInfo.outputPath('made-up.pftrace');
    fs.writeFileSync(file, message([
        packet([13, 1], [6, [[1, [[1, 6], [2, 9_504_000_000_000_001n]]], [1, [[1, 64], [2, 1_000 * MS], [3, 1]]]]], threadOf(PAGE, 'CrRendererMain')),
        packet(threadOf(OTHER, 'Compositor')),
        packet(...step(0), event(PAGE, 1, 'the page\'s work')),
        packet(...step(10), event(OTHER, 1, 'another thread\'s work')),
        // A packet that's no event, with 400 ms in its step.
        packet(...step(400), threadOf(OTHER + 1n, 'Another')),
        packet(...step(10), event(OTHER, 2)),
        packet(...step(80), event(PAGE, 2)),
    ]));
    expect(mainThreadWork(file)).toEqual(new Map([[42, [{ name: 'the page\'s work', depth: 0, from: -500, to: 0 }]]]));
    fs.rmSync(file);
});
