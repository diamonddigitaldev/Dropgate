// Writes down when a page of the desktop app, or main, stops answering, and
// keeps a trace of what each process has just been doing, for the report of a
// test that fails (desktop.mjs). desktop-preload.cjs starts it.
//
// Main asks each page for nothing (it runs "0" in it) every 250 ms, once the
// last answer is in. A page that's laying out, or running a script, can't
// answer until it's done. Asking from main tells of a page that never answers
// again too, which the page itself couldn't. These go in the events file:
//   { at, pid, event: 'page-stopped', page, renderer, since }  a page hasn't answered for STOPPED_MS:
//                                                              its file, its process, and when it was asked
//   { at, pid, event: 'page-answered', page, renderer, since, ms }  it answered, that long after
//   { at, pid, event: 'main-stopped', ms }                     main itself did nothing for that long
// A pause can have begun up to 250 ms before the page was asked, so it may be
// that much longer than ms.
//
// The trace is Chromium's own, kept in memory with only its latest part, and
// written to disk only when a test asks (globalThis.__dropgateSaveTrace).
'use strict';
const path = require('node:path');
const { app, contentTracing } = require('electron');

const ASK_MS = 250;
const STOPPED_MS = 500;
/** Enough to name a page's work: its tasks, scripts, styles, layout and paint, and its fonts. */
const CATEGORIES = ['toplevel', 'blink', 'devtools.timeline', 'fonts', 'v8.execute'];
/** How much of the trace is kept: 32 MB, unless a test asks for less. */
const TRACE_KB = Number(process.env.DROPGATE_TEST_TRACE_KB ?? 32 * 1024);

/** @param {(event: object) => void} record - Writes an event down (desktop-preload.cjs). */
module.exports = function watchPauses(record) {
    /** Each page being asked, by its web contents: what it was last asked, until it answers. */
    const pages = new Map();

    function ask(contents) {
        const asked = { page: path.basename(new URL(contents.getURL()).pathname), renderer: contents.getOSProcessId(), since: Date.now(), told: false };
        pages.set(contents, asked);
        const done = (answered) => {
            // Asked again since (main had stopped), or gone.
            if (pages.get(contents) !== asked) return;
            pages.set(contents, null);
            const { page, renderer, since, told } = asked;
            if (answered && told) record({ event: 'page-answered', page, renderer, since, ms: Date.now() - since });
        };
        contents.mainFrame.executeJavaScript('0').then(() => done(true), () => done(false));
    }

    let last = Date.now();
    setInterval(() => {
        const now = Date.now();
        const late = now - last - ASK_MS;
        last = now;
        if (late > STOPPED_MS) record({ event: 'main-stopped', ms: late });
        for (const [contents, asked] of pages) {
            if (contents.isDestroyed()) {
                pages.delete(contents);
            } else if (!asked) {
                ask(contents);
            } else if (late > ASK_MS && !asked.told) {
                // Main was the one that stopped: the page's answer may be waiting for it.
                asked.since = now;
            } else if (!asked.told && now - asked.since >= STOPPED_MS) {
                asked.told = true;
                record({ event: 'page-stopped', page: asked.page, renderer: asked.renderer, since: asked.since });
            }
        }
    }, ASK_MS).unref();

    app.on('web-contents-created', (_event, contents) => {
        contents.on('dom-ready', () => pages.set(contents, null));
        // Its page is going, or its process has gone: what it was asked may never be answered.
        const gone = () => pages.delete(contents);
        contents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) gone(); });
        contents.on('render-process-gone', gone);
        contents.on('destroyed', gone);
    });

    const tracing = app.whenReady().then(() => contentTracing.startRecording({
        // Electron's types call it recording_mode, which does nothing (45.7): Chromium reads this name, and without it stops at a full trace.
        record_mode: 'record-continuously',
        trace_buffer_size_in_kb: TRACE_KB,
        excluded_categories: ['*'],
        included_categories: CATEGORIES,
    }));
    // Said when the trace is asked for, below.
    tracing.catch(() => {});
    /** End the trace and write it to a file. It can be done once in each run of the app. */
    globalThis.__dropgateSaveTrace = async (file) => {
        await tracing;
        await contentTracing.stopRecording(file);
    };
};
