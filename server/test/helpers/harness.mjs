// Runs the real server.js in a throwaway copy, on a free port, and captures
// everything it writes to stdout and stderr.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = fileURLToPath(new URL('../../', import.meta.url));
const LISTENING_PRELOAD = fileURLToPath(new URL('./listening.cjs', import.meta.url));
const OPEN_FILES_PRELOAD = fileURLToPath(new URL('./open-files.cjs', import.meta.url));

export const serverVersion = JSON.parse(
    fs.readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8'),
).version;

// Settings the server reads from the environment. Anything inherited from the
// shell is dropped so every test starts from the server's own defaults.
const SERVER_ENV = /^(SERVER_|ENABLE_|UPLOAD_|RATE_LIMIT_|P2P_|PEERJS_|TRUST_PROXY$|LOG_LEVEL$|NODE_ENV$)/;

/**
 * Start a copy of the server on a free port, bound to 127.0.0.1.
 * @param {object} [opts]
 * @param {Record<string, string>} [opts.env] - Server settings for this run.
 * @param {boolean} [opts.files] - Let the test ask which files the server has open, for openFiles().
 */
export async function startServer({ env = {}, files = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropgate3-server-test-'));
    fs.copyFileSync(path.join(SERVER_DIR, 'server.js'), path.join(dir, 'server.js'));
    fs.copyFileSync(path.join(SERVER_DIR, 'package.json'), path.join(dir, 'package.json'));
    // Junctions on Windows, plain symlinks elsewhere; fs.rmSync removes the link, never the target.
    for (const name of ['node_modules', 'public', 'views']) {
        fs.symlinkSync(path.join(SERVER_DIR, name), path.join(dir, name), 'junction');
    }

    const childEnv = {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SERVER_ENV.test(k))),
        NODE_ENV: 'test',
        LOG_LEVEL: 'ERROR',
        // A free port Node picks; listening.cjs writes down which one.
        SERVER_PORT: '0',
        ...env,
    };

    const preloads = ['--require', LISTENING_PRELOAD];
    if (files) preloads.push('--require', OPEN_FILES_PRELOAD);

    const output = { stdout: '', stderr: '' };
    const child = spawn(process.execPath, [...preloads, 'server.js'], {
        cwd: dir,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe', files ? 'ipc' : 'ignore'],
    });
    const run = { child, exited: false, closed: once(child, 'close') };
    child.stdout.on('data', (d) => { output.stdout += d; });
    child.stderr.on('data', (d) => { output.stderr += d; });
    child.once('exit', () => { run.exited = true; });

    const listeningOn = () => {
        try {
            return JSON.parse(fs.readFileSync(path.join(dir, 'listening.json'), 'utf8')).port;
        } catch {
            return null;
        }
    };

    for (let i = 0; listeningOn() === null && !run.exited && i <= 100; i++) await sleep(100);
    const port = listeningOn();
    const stop = async () => {
        if (!run.exited) {
            child.kill();
            await once(child, 'exit');
        }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    };
    if (port === null) {
        await run.closed;
        await stop();
        throw new Error(`Server did not start.\n${output.stdout}${output.stderr}`);
    }

    // Sends the open-files preload a message over IPC and waits for its answer.
    const ask = (msg, answer) => new Promise((resolve) => {
        const onMessage = (reply) => {
            if (reply?.type !== answer) return;
            child.off('message', onMessage);
            resolve(reply);
        };
        child.on('message', onMessage);
        child.send(msg);
    });

    return {
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        dir,
        output,
        /** The paths of the files the server has open right now (see open-files.cjs). Needs { files: true }. */
        openFiles: async () => {
            if (!files) throw new Error('Start the server with { files: true } to use openFiles().');
            return (await ask({ type: 'open-files' }, 'open-files')).files;
        },
        stop,
    };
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
