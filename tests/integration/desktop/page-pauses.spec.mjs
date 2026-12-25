// What a failed desktop test says of a page that stopped answering
// (helpers/desktop-pauses.cjs): when, for how long and what it was doing, once
// it answers again and while it's still stuck. Each pause here is made on
// purpose, with a script that keeps the page busy.
import fs from 'node:fs';
import { expect, test } from '../helpers/desktop.mjs';

/** Keep the page busy for this long, from its next task on, so nothing waits for it here. */
const keepBusy = (window, ms) => window.evaluate((length) => {
    setTimeout(() => {
        const end = performance.now() + length;
        while (performance.now() < end);
    });
}, ms);

/** The main window's events of one kind. */
const eventsOf = (app, kind) => app.eventsOf(kind).filter(({ page }) => page === 'index.html');

test('a page that stopped answering is reported with when, for how long and what it was doing', async ({ desktop }, testInfo) => {
    const app = await desktop.launch();
    const window = await app.window();
    const before = Date.now();
    await keepBusy(window, 3_000);
    await expect.poll(() => eventsOf(app, 'page-answered').some(({ since }) => since >= before - 250), { message: 'the page answering again', timeout: 15_000 }).toBe(true);
    const { since, ms } = eventsOf(app, 'page-answered').find((e) => e.since >= before - 250);
    // Asked up to 250 ms into the pause. A busy machine only makes the answer later.
    expect(ms, 'how long it stopped').toBeGreaterThan(2_600);
    expect(ms, 'how long it stopped').toBeLessThan(5_000);

    const report = await desktop.pauses(testInfo.outputDir);
    expect(report).toContain(`+${since - desktop.started} ms  index.html stopped for ${ms} ms`);
    const [, length] = /^ +FunctionCall: from \+\d+ ms, for (\d+) ms$/m.exec(report) ?? [];
    expect(Number(length), `the script's own time, in:\n${report}`).toBeGreaterThanOrEqual(2_990);
    expect(Number(length), 'the script\'s own time').toBeLessThan(5_000);
});

test('a page still stuck as the test ends is reported too, with what it\'s in the middle of, though its trace filled up long before', async ({ desktop }, testInfo) => {
    desktop.traceKb = 1_024;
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
    const before = Date.now();
    await keepBusy(window, 8_000);
    const stopped = () => eventsOf(app, 'page-stopped').find(({ since }) => since >= before - 250);
    await expect.poll(() => Boolean(stopped()), { message: 'the page having stopped answering', timeout: 5_000 }).toBe(true);

    const report = await desktop.pauses(testInfo.outputDir);
    const { since } = stopped();
    expect(eventsOf(app, 'page-answered').some((e) => e.since === since), 'whether the page had answered by the report').toBe(false);
    expect(report).toContain(`+${since - desktop.started} ms  index.html stopped, and still hadn't answered `);
    expect(report, 'what it was in the middle of').toMatch(/^ +FunctionCall: from \+\d+ ms, still going$/m);
    expect(fs.statSync(testInfo.outputPath('run-1.pftrace')).size, 'the trace kept').toBeGreaterThan(0);

    // It's told of again once it answers, and the app quits as any other.
    await expect.poll(() => eventsOf(app, 'page-answered').find((e) => e.since === since)?.ms ?? 0, { message: 'how long it stopped, in the end', timeout: 20_000 }).toBeGreaterThan(7_600);
});
