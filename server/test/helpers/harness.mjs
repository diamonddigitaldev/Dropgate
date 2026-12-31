// Runs the real server.js in a throwaway copy, on a free port, and captures
// everything it writes to stdout and stderr.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_DIR = fileURLToPath(new URL('../../', import.meta.url));
const CLOCK_PRELOAD = fileURLToPath(new URL('./clock.cjs', import.meta.url));
const REQUESTS_PRELOAD = fileURLToPath(new URL('./requests.cjs', import.meta.url));
const LISTENING_PRELOAD = fileURLToPath(new URL('./listening.cjs', import.meta.url));
const FAILING_DISK_PRELOAD = fileURLToPath(new URL('./failing-disk.cjs', import.meta.url));
const OPEN_FILES_PRELOAD = fileURLToPath(new URL('./open-files.cjs', import.meta.url));
const HELD_PRELOAD = fileURLToPath(new URL('./rendezvous-held.cjs', import.meta.url));

export const serverVersion = JSON.parse(
    fs.readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8')
).version;

// Settings the server reads from the environment. Anything inherited from the
// shell is dropped so every test starts from the server's own defaults.
// NODE_ENV matters too: Express stops printing error stacks when it is 'test'.
const SERVER_ENV = /^(SERVER_|ENABLE_|ACCOUNTS_|UPLOAD_|RATE_LIMIT_|P2P_|PEERJS_|TRUST_PROXY$|LOG_LEVEL$|NODE_ENV$)/;

const freePort = () => new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => resolve(port));
    });
});

/**
 * Start a copy of the server.
 * @param {object} [opts]
 * @param {Record<string, string>} [opts.env] - Server settings for this run.
 * @param {boolean} [opts.clock] - Load the test clock so advanceClock() works.
 * @param {boolean} [opts.requests] - Write down every request the server receives, for requests().
 * @param {boolean} [opts.requestBodies] - With `requests`, their bodies too (the default). Without them,
 *   a test that uploads a large file doesn't wait while every byte is written down twice.
 * @param {boolean} [opts.held] - Let the test ask what the rendezvous holds, for rendezvousHeld().
 * @param {boolean} [opts.failingDisk] - A chunk's writes to its file fail part-way (see failing-disk.cjs).
 * @param {boolean} [opts.files] - Let the test ask which files the server has open, for openFiles().
 * @param {number} [opts.port] - Try this port first. Another is used if it's taken.
 * @param {(dir: string) => void} [opts.prepare] - Runs on the copy's folder before the server first starts in it.
 */
export async function startServer({ env = {}, clock = false, requests = false, requestBodies = true, held = false, failingDisk = false, files = false, port: firstPort, prepare } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropgate-server-test-'));
    for (const file of ['server.js', 'accounts.js', 'address-counts.js', 'rendezvous.js']) fs.copyFileSync(path.join(SERVER_DIR, file), path.join(dir, file));
    fs.copyFileSync(path.join(SERVER_DIR, 'package.json'), path.join(dir, 'package.json'));
    fs.cpSync(path.join(SERVER_DIR, 'views'), path.join(dir, 'views'), { recursive: true });
    fs.cpSync(path.join(SERVER_DIR, 'public'), path.join(dir, 'public'), { recursive: true });
    // A junction on Windows, a plain symlink elsewhere. fs.rmSync removes the link, never the target.
    fs.symlinkSync(path.join(SERVER_DIR, 'node_modules'), path.join(dir, 'node_modules'), 'junction');

    prepare?.(dir);

    // The server's settings, which restart() can change; the caller's object stays as it was.
    const settings = { ...env };
    // What the server is started with: this shell's environment less the server's own settings, then this run's.
    const envWith = (more) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SERVER_ENV.test(k))), ...more });
    const preloads = ['--require', LISTENING_PRELOAD];
    if (clock) preloads.push('--require', CLOCK_PRELOAD);
    if (requests) preloads.push('--require', REQUESTS_PRELOAD);
    if (held) preloads.push('--require', HELD_PRELOAD);
    if (files) preloads.push('--require', OPEN_FILES_PRELOAD);
    if (failingDisk) preloads.push('--require', FAILING_DISK_PRELOAD);

    // Everything every run of the server in this folder has written, restarts included.
    const output = { stdout: '', stderr: '' };

    const launch = (port) => {
        const childEnv = envWith({ SERVER_PORT: String(port), ...settings });
        if (requests) childEnv.DROPGATE_TEST_REQUEST_BODIES = requestBodies ? '1' : '0';
        const child = spawn(process.execPath, [...preloads, 'server.js'], {
            cwd: dir,
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe', clock || held || files ? 'ipc' : 'ignore'],
        });
        const run = { port, child, output, exited: false, closed: once(child, 'close') };
        child.stdout.on('data', (d) => { run.output.stdout += d; });
        child.stderr.on('data', (d) => { run.output.stderr += d; });
        child.once('exit', () => { run.exited = true; });
        return run;
    };

    // The port the server says it's listening on (listening.cjs), or null.
    const listeningOn = () => {
        try {
            return JSON.parse(fs.readFileSync(path.join(dir, 'listening.json'), 'utf8')).port;
        } catch {
            return null;
        }
    };
    // Why the server couldn't listen (listening.cjs), as a code such as EADDRINUSE, or null.
    const listenError = () => {
        try {
            return JSON.parse(fs.readFileSync(path.join(dir, 'listen-error.json'), 'utf8')).code;
        } catch {
            return null;
        }
    };

    let run;
    // Sends a preload a message over IPC and waits for its answer, by type.
    const ask = async (msg, answer) => {
        const answered = new Promise((resolve) => {
            const onMessage = (reply) => {
                if (reply?.type !== answer) return;
                run.child.off('message', onMessage);
                resolve(reply);
            };
            run.child.on('message', onMessage);
        });
        run.child.send(msg);
        return answered;
    };
    const kill = async () => {
        if (!run.exited) run.child.kill();
        // Closed, not only exited: by then everything it wrote is in the output.
        await run.closed;
    };
    const stop = async () => {
        await kill();
        // A test can have made data/ read-only, and then Linux deletes nothing in it.
        if (fs.existsSync(path.join(dir, 'data'))) fs.chmodSync(path.join(dir, 'data'), 0o755);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    };

    // Another test can start a server on the port freePort() found before this
    // one listens on it. Then this server exits with EADDRINUSE while the other
    // answers on the port, so the server has only started once it says it's
    // listening, and a taken port means trying another.
    const start = async (preferredPort) => {
        for (let attempt = 1; ; attempt++) {
            fs.rmSync(path.join(dir, 'listening.json'), { force: true });
            fs.rmSync(path.join(dir, 'listen-error.json'), { force: true });
            run = launch(attempt === 1 && preferredPort ? preferredPort : await freePort());
            for (let i = 0; listeningOn() !== run.port && !run.exited && i <= 100; i++) await sleep(100);
            if (listeningOn() === run.port) return;
            if (run.exited) await run.closed;
            if (attempt < 3 && run.exited && listenError() === 'EADDRINUSE') continue;
            await stop();
            // A test of a setting the server refuses reads why from these.
            throw Object.assign(new Error(`Server did not start.\n${run.output.stdout}${run.output.stderr}`), {
                exitCode: run.child.exitCode, output: { ...run.output },
            });
        }
    };
    await start(firstPort);

    const server = {
        baseUrl: `http://127.0.0.1:${run.port}`,
        dir,
        dataDir: path.join(dir, 'data'),
        uploadsDir: path.join(dir, 'data', 'uploads'),
        tmpDir: path.join(dir, 'data', 'uploads', 'tmp'),
        output,
        /** Position in the output, for since(). */
        mark: () => ({ stdout: output.stdout.length, stderr: output.stderr.length }),
        /** Everything written after a mark(). */
        since: (m) => ({ stdout: output.stdout.slice(m.stdout), stderr: output.stderr.slice(m.stderr) }),
        /**
         * Every stored upload's file, relative to uploadsDir (data/uploads/): those in
         * objects/ (as `objects/<name>`), and those in uploadsDir itself other than its
         * folders and the format marker.
         */
        storedFiles: () => [
            ...fs.readdirSync(path.join(dir, 'data', 'uploads'))
                .filter((f) => !['tmp', 'db', 'objects', 'dropgate-storage.json'].includes(f)),
            ...(fs.existsSync(path.join(dir, 'data', 'uploads', 'objects'))
                ? fs.readdirSync(path.join(dir, 'data', 'uploads', 'objects')).map((f) => `objects/${f}`)
                : []),
        ],
        tempFiles: () => fs.readdirSync(path.join(dir, 'data', 'uploads', 'tmp')),
        /**
         * Every record in one of the server's databases, as { id, value }.
         * Needs UPLOAD_PRESERVE_UPLOADS=true; the in-memory mode stores the same records.
         * @param {'objects.sqlite'} name - The server's one.
         */
        records: (name) => {
            const Database = createRequire(path.join(dir, 'server.js'))('better-sqlite3');
            const db = new Database(path.join(dir, 'data', 'uploads', 'db', name), { readonly: true });
            try {
                const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
                return tables.flatMap(({ name: table }) => db.prepare(`SELECT * FROM "${table}"`).all())
                    .map((row) => ({ id: row.ID, value: JSON.parse(row.json) }));
            } finally {
                db.close();
            }
        },
        /** The web UI's own copy of dropgate-core, the same client the server ships. */
        loadCore: async () => {
            const copy = path.join(dir, 'dropgate-core.mjs');
            fs.copyFileSync(path.join(dir, 'public', 'js', 'dropgate-core.js'), copy);
            return import(pathToFileURL(copy).href);
        },
        /**
         * Every request the server has received so far, in order, as { at, method, url, headers, body },
         * with `answer: { at, status, finished }` once the server is done with it (see requests.cjs).
         * WebSocket upgrades are included, with an empty body and no answer. Needs { requests: true };
         * with { requestBodies: false }, every body is empty.
         */
        requests: () => {
            if (!requests) throw new Error('Start the server with { requests: true } to use requests().');
            const lines = fs.readFileSync(path.join(dir, 'requests.jsonl'), 'utf8').split('\n');
            // Anything after the last newline is a line still being written.
            lines.pop();
            const received = [];
            for (const line of lines) {
                const { n, ...entry } = JSON.parse(line);
                if (entry.method !== undefined) received[n - 1] = { ...entry, body: [] };
                else if (entry.body !== undefined) received[n - 1].body.push(Buffer.from(entry.body, 'base64'));
                else received[n - 1].answer = entry;
            }
            return received.map(({ body, ...request }) => ({ ...request, body: Buffer.concat(body) }));
        },
        /**
         * Move the server's clock forward. Repeating timers due in that time run once, and
         * timeouts due in it run, before it resolves (see clock.cjs).
         */
        advanceClock: async (ms) => {
            if (!clock) throw new Error('Start the server with { clock: true } to use advanceClock().');
            await ask({ type: 'advance-clock', ms }, 'clock-advanced');
        },
        /**
         * How much the rendezvous holds right now, as counts: { sockets, rooms, attempts, codes, quarantined, free,
         * counted }, or
         * null with direct transfer off (see rendezvous-held.cjs).
         */
        rendezvousHeld: async () => {
            if (!held) throw new Error('Start the server with { held: true } to use rendezvousHeld().');
            return (await ask({ type: 'rendezvous-held' }, 'rendezvous-held')).held;
        },
        /**
         * The rendezvous's per-address counts of unused codes, as [key in hex, count] pairs, or null with
         * direct transfer off (see rendezvous-held.cjs).
         */
        rendezvousCounted: async () => {
            if (!held) throw new Error('Start the server with { held: true } to use rendezvousCounted().');
            return (await ask({ type: 'rendezvous-counted' }, 'rendezvous-counted')).counted;
        },
        /**
         * The rendezvous's per-address tries by code in the last 10 minutes, as [key in hex, count] pairs, or null
         * with direct transfer off (see rendezvous-held.cjs).
         */
        rendezvousTried: async () => {
            if (!held) throw new Error('Start the server with { held: true } to use rendezvousTried().');
            return (await ask({ type: 'rendezvous-tried' }, 'rendezvous-tried')).tried;
        },
        /**
         * Writes a heap snapshot of the server's process to this file, as a memory dump would show what it holds
         * (see rendezvous-held.cjs).
         */
        heapSnapshot: async (file) => {
            if (!held) throw new Error('Start the server with { held: true } to use heapSnapshot().');
            return (await ask({ type: 'heap-snapshot', file }, 'heap-snapshot')).file;
        },
        /**
         * The bytes the server's process holds in Buffers and other ArrayBuffers right now, after a full garbage
         * collection: what a request's body held in memory would add to (see rendezvous-held.cjs).
         */
        bufferBytes: async () => {
            if (!held) throw new Error('Start the server with { held: true } to use bufferBytes().');
            return (await ask({ type: 'buffer-bytes' }, 'buffer-bytes')).bytes;
        },
        /** The paths of the files the server has open to send, right now (see open-files.cjs). */
        openFiles: async () => {
            if (!files) throw new Error('Start the server with { files: true } to use openFiles().');
            return (await ask({ type: 'open-files' }, 'open-files')).files;
        },
        /**
         * Stop the server and start it again in the same folder, as an operator's
         * restart would, on a port that may differ: baseUrl follows it. The output
         * goes on. The test clock, if any, starts again at the real time.
         * @param {object} [opts]
         * @param {Record<string, string>} [opts.env] - Settings changed for this run and the ones after it.
         */
        restart: async ({ env: changed = {} } = {}) => {
            Object.assign(settings, changed);
            await kill();
            await start();
            server.baseUrl = `http://127.0.0.1:${run.port}`;
        },
        /** Stops the server and keeps its folder, for restart(). Everything it wrote is in the output by then. */
        quit: kill,
        /**
         * Runs `node server.js <args>` beside the running server, with its settings, as `docker exec` would.
         * @param {string[]} args
         * @param {Record<string, string>} [env] - Settings changed for this command only.
         * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
         */
        command: async (args, env = {}) => {
            const child = spawn(process.execPath, ['server.js', ...args], { cwd: dir, env: envWith({ ...settings, ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
            const said = { stdout: '', stderr: '' };
            child.stdout.on('data', (d) => { said.stdout += d; });
            child.stderr.on('data', (d) => { said.stderr += d; });
            const [exitCode] = await once(child, 'close');
            return { exitCode, ...said };
        },
        stop,
    };
    return server;
}

/** Poll until check() returns true, or fail after timeoutMs. */
export async function waitFor(check, { timeoutMs = 5000, intervalMs = 50, what = 'condition' } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await sleep(intervalMs);
    }
    throw new Error(`Timed out waiting for ${what}.`);
}
