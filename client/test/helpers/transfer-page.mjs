// The transfer window's page script (src/transfer.js), run in plain Node with a
// stand-in for core and for window.engine: a test sends it work as main does,
// and reads what it told main. Core's operations here do only what a test has
// them do, but take a signal as core's do: aborted, they end cancelled.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

/** A promise, and what settles it. */
export function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    promise.catch(() => {});
    return { promise, resolve, reject };
}

/** Core's error, as the page uses it. */
export class DropgateError extends Error {
    constructor({ code, message, status }) {
        super(message ?? code);
        this.code = code;
        this.status = status;
    }

    static is(error, code) {
        return error instanceof DropgateError && (code === undefined || error.code === code);
    }
}

/** One operation of core's: `end(outcome)` ends it, and an abort of its signal ends it cancelled. */
export function operation(kind, options, snapshot, extra = {}) {
    const listeners = new Set();
    const ended = deferred();
    const op = {
        kind, options, snapshot, cancelled: false,
        subscribe(listener) { listeners.add(listener); },
        publish(change) {
            op.snapshot = { ...op.snapshot, ...change };
            for (const listener of [...listeners]) listener(op.snapshot);
        },
        end(outcome) { ended.resolve(outcome); },
        cancel() {
            op.cancelled = true;
            op.end({ status: 'cancelled', cancellation: { by: 'self' } });
        },
        async pause() { op.publish({ status: 'paused' }); },
        async resume() {},
        result: ended.promise,
        ...extra,
    };
    if (options.signal?.aborted) op.cancel();
    options.signal?.addEventListener('abort', () => op.cancel());
    return op;
}

/**
 * The page, loaded afresh.
 * @param {object} [opts]
 * @param {Promise<void>} [opts.ready] - When main answers that the page is ready: at once by default.
 * @param {Function} [opts.Stats] - Core's TransferStats, where a test needs a speed: one that never knows it by default.
 */
export async function transferPage({ ready = Promise.resolve(), Stats = null } = {}) {
    /** What the page told main: [method, ...args]. */
    const told = [];
    /** Every operation and call the page made of core, in order. */
    const operations = [];
    /** Every client the page made, with its options. */
    const clients = [];
    /** What a test puts in the way of core's calls, by name: each is awaited before the call goes on. */
    const holds = {};
    const heard = {};
    const started = (kind, options, snapshot, extra) => {
        const op = operation(kind, options, snapshot, extra);
        operations.push(op);
        return op;
    };
    const direct = {
        status: 'connecting', text: '', percent: 0, processedBytes: 0, totalBytes: 0, fileIndex: 0, totalFiles: 0, stalled: false, canPause: false, pausedBy: null, deadline: null, peerAway: false,
    };

    class DropgateClient {
        constructor(options) {
            this.options = options;
            clients.push(this);
            this.server = { baseUrl: options.server, connect: async () => ({ serverVersion: '4.0.0', serverInfo: null, dgup: { compatible: true, message: '' }, dgdtp: { compatible: true, message: '' } }) };
            this.hosted = {
                upload: (opts) => started('upload', opts, { status: 'initializing', deadline: null }),
                download: (opts) => started('download', opts, { status: 'initializing' }),
                metadata: async () => {
                    await holds.metadata;
                    return { files: [{ name: 'a.bin', size: 1 }], encrypted: true };
                },
            };
            const mine = [];
            this.direct = {
                send: async (opts) => {
                    // Core gives the handle once its room is open: cancelled before that, it rejects.
                    const aborted = deferred();
                    opts.signal?.addEventListener('abort', () => aborted.reject(new DropgateError({ code: 'OPERATION_CANCELLED' })));
                    const opening = { kind: 'opening', options: opts };
                    operations.push(opening);
                    mine.push({ cancel: () => aborted.reject(new DropgateError({ code: 'OPERATION_CANCELLED' })) });
                    await Promise.race([holds.room, aborted.promise]);
                    const op = started('direct.send', opts, { ...direct, status: 'waiting', code: 'ready', lastCodeTry: null }, {
                        shared: { link: `${options.server}/p2p#${'s'.repeat(43)}`, code: 'ABCD-1234' },
                        share: () => op.shared,
                    });
                    op.client = this;
                    mine.push(op);
                    return op;
                },
                receive: async (opts) => {
                    const offer = deferred();
                    const op = started('direct.receive', opts, { ...direct }, {
                        client: this,
                        offered: offer.resolve,
                        offer: () => offer.promise,
                        accept: async (how) => { op.accepted = how; },
                        decline: async () => { op.declined = true; op.end({ status: 'cancelled', cancellation: { by: 'self' } }); },
                    });
                    op.result.then(() => offer.reject(new DropgateError({ code: 'OPERATION_CANCELLED' })));
                    mine.push(op);
                    return op;
                },
                appClosing: () => {
                    this.closing = true;
                    queueMicrotask(() => { for (const op of mine) op.cancel(); });
                },
            };
        }
    }
    class TransferStats {
        update() {}
        read() { return { speed: null, endsAt: null }; }
    }

    const engine = new Proxy({}, {
        get: (_target, name) => {
            if (name === 'ready') return () => ready.then(() => ({ appInfo: { name: 'Dropgate Client', version: '4.0.0' } }));
            if (/^on[A-Z]/.test(name)) return (callback) => { heard[name] = callback; };
            return (...args) => { told.push([name, ...args]); };
        },
    });
    const key = `__transferPage${Math.random().toString(36).slice(2)}`;
    globalThis[key] = {
        window: { engine, addEventListener() {} },
        // One left going when a test ends doesn't hold the run.
        setInterval: (...args) => setInterval(...args).unref(),
        core: { DropgateClient, DropgateError, TransferStats: Stats ?? TransferStats, filenames: { sanitize: (name) => name, unique: (name) => name }, formatEta: () => '14:32', lifetime: { toMs: (value) => value } },
    };
    const source = fs.readFileSync(path.join(SRC, 'transfer.js'), 'utf8')
        .replace(/^import (\{[^}]+\}) from '\.\/dropgate-core\.js';/m, `const { window, setInterval } = globalThis.${key};\nconst $1 = globalThis.${key}.core;`)
        .replace("'./upload-connection.js'", JSON.stringify(pathToFileURL(path.join(SRC, 'upload-connection.js')).href));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dropgate-transfer-page-'));
    try {
        const file = path.join(folder, 'transfer.mjs');
        fs.writeFileSync(file, source);
        await import(pathToFileURL(file).href);
    } finally {
        delete globalThis[key];
        fs.rmSync(folder, { recursive: true, force: true });
    }

    return {
        told, operations, clients, holds,
        /** Main sends the page work: `send('Upload', {…})`. */
        send: (what, work) => { heard[`on${what}`](work); },
        /** What the page told main by one method: each one's arguments. */
        all: (method) => told.filter(([name]) => name === method).map(([, ...args]) => args),
    };
}

/** Let everything already settled be heard. */
export const settled = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
