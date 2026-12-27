import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { DropgateClient } from '../src/index.js';
import type { DirectPeerConnectionClass } from '../src/index.js';
import { MemorySink, memoryFile } from './helpers/direct.js';
// The server suite's own harness: the real server.js, in a throwaway folder, on a free port.
import { startServer } from '../../../server/test/helpers/harness.mjs';

// A direct transfer whose process is killed part-way, as a crash would end
// it, sending or receiving: core writes nothing anywhere, so nothing survives
// it. The killed side runs core's build in a process of its own
// (fixtures/killed-child.mjs), its working folder, temp folder and home all
// one fresh folder, which stays empty: no key, resume secret, link or
// position is ever written. The other side, here, reconnects for its window
// and ends RECOVERY_EXHAUSTED. CI builds core before its tests; locally, run
// npm run build first.
//
// Once in thousands of connections node-datachannel 0.33.7 loses one as it's
// made (libdatachannel's issue 1657, fixed in its 0.24.7): the child then ends
// by itself with CONNECTION_LOST, before anything has moved.

const MiB = 1048576;
const CHILD = fileURLToPath(new URL('./fixtures/killed-child.mjs', import.meta.url));
const BUILD = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Server {
  baseUrl: string;
  stop(): Promise<void>;
}

/** Every file under a folder, as paths relative to it. */
const filesUnder = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => !entry.isDirectory())
  .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));

/** What the child prints, a line of JSON at a time. */
interface Line {
  link?: string;
  moved?: number;
  status?: string;
}

interface Child {
  process: ChildProcess;
  folder: string;
  lines: Line[];
  /** Settles once it has ended and everything it wrote has been read. */
  closed: Promise<void>;
  /** Whether it has ended by itself: it never should, so nothing more is coming. */
  ended(): boolean;
  /** Whether it's still running, its last line and what it wrote to stderr, for a failure's message. */
  about(): string;
}

/** The child, its folder, each line of JSON it has printed, and how it's getting on. */
function child(args: string[]): Child {
  const folder = mkdtempSync(join(tmpdir(), 'dropgate-killed-'));
  const env = { ...process.env, TMP: folder, TEMP: folder, TMPDIR: folder, HOME: folder, USERPROFILE: folder, APPDATA: folder, LOCALAPPDATA: folder, XDG_CACHE_HOME: folder };
  const proc = spawn(process.execPath, [CHILD, ...args], { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const started = Date.now();
  const lines: Line[] = [];
  let exit: string | undefined;
  let stderr = '';
  let buffered = '';
  proc.stdout?.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    const parts = buffered.split('\n');
    buffered = parts.pop() ?? '';
    for (const part of parts) if (part.trim()) lines.push(JSON.parse(part));
  });
  proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const closed = new Promise<void>((resolve) => {
    proc.once('error', (err) => { exit = `couldn't be started: ${err.message}`; resolve(); });
    // 'close', not 'exit': by then everything it wrote has been read.
    proc.once('close', (code, signal) => { exit ??= `ended after ${Date.now() - started} ms (code ${code}, signal ${signal})`; resolve(); });
  });
  const about = () => [
    `The child process ${exit ?? `is still running after ${Date.now() - started} ms`}.`,
    `Its last line: ${JSON.stringify(lines.at(-1)) ?? 'none'}.`,
    `Its stderr: ${stderr.trim() || 'empty'}`,
  ].join('\n');
  return { process: proc, folder, lines, closed, ended: () => exit !== undefined, about };
}

/** `check` true within `ms`, polled. Fails as soon as the child has ended, and says how both sides were. */
async function until(check: () => boolean, what: string, from: Child, here: () => unknown, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    const why = from.ended() ? 'Gave up waiting for' : Date.now() > end ? 'Timed out waiting for' : undefined;
    if (why) throw new Error(`${why} ${what}.\n${from.about()}\nThis side: ${JSON.stringify(here())}`);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
}

/** `step`, whose failure also says how the child was. */
async function withChild<T>(step: Promise<T>, what: string, from: Child): Promise<T> {
  try {
    return await step;
  } catch (err) {
    throw new Error(`${what} failed: ${String(err)}\n${from.about()}`, { cause: err });
  }
}

/** Killed outright: no handler runs, nothing is cleaned up. False if it had already ended by itself. */
async function kill(from: Child): Promise<boolean> {
  from.process.kill('SIGKILL');
  await from.closed;
  return from.process.signalCode === 'SIGKILL';
}

/** Killed if it's still running, then its folder: Windows can't remove a running process's working folder. */
async function cleanUp(from: Child): Promise<void> {
  await kill(from);
  rmSync(from.folder, { recursive: true, force: true });
}

describe('a direct transfer killed part-way, through the real server', () => {
  let server: Server;
  const options = () => ({
    server: server.baseUrl, RTCPeerConnection: RTCPeerConnection as unknown as DirectPeerConnectionClass, direct: { reconnectWindowMs: 10_000 },
  });

  beforeAll(async () => {
    if (!existsSync(BUILD)) throw new Error("Core's build is missing: run npm run build first.");
    server = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' } })) as Server;
  }, 30_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("the sender's process killed mid-transfer: nothing written in its folders, and the receiver ends RECOVERY_EXHAUSTED", async () => {
    const sender = child(['send', server.baseUrl]);
    try {
      await until(() => sender.lines.some((line) => line.link), 'the link', sender, () => 'not started');
      const link = sender.lines.find((line) => line.link)?.link as string;
      const receive = await new DropgateClient(options()).direct.receive({ link });
      await withChild(receive.offer(), 'Getting the offer', sender);
      const sink = new MemorySink();
      sink.holdWrite = () => new Promise((resolve) => { setTimeout(resolve, 20); });
      await withChild(receive.accept({ sink }), 'Accepting', sender);
      await until(() => sink.writes >= 2, 'the file arriving', sender, () => receive.snapshot);
      expect(await kill(sender), sender.about()).toBe(true);
      const result = await receive.result;
      expect(result.status === 'failed' && result.error.code).toBe('RECOVERY_EXHAUSTED');
      expect(filesUnder(sender.folder), "what the killed sender left in its folders").toEqual([]);
    } finally {
      await cleanUp(sender);
    }
  }, 90_000);

  it("the receiver's process killed mid-transfer: nothing written in its folders, and the sender ends RECOVERY_EXHAUSTED", async () => {
    const send = await new DropgateClient(options()).direct.send({ files: memoryFile('a.bin', new Uint8Array(64 * MiB)) });
    const receiver = child(['receive', server.baseUrl, send.share().link as string]);
    try {
      await until(() => receiver.lines.some((line) => (line.moved ?? 0) >= 2 * MiB), 'the file arriving', receiver, () => send.snapshot);
      expect(await kill(receiver), receiver.about()).toBe(true);
      const result = await send.result;
      expect(result.status === 'failed' && result.error.code).toBe('RECOVERY_EXHAUSTED');
      expect(filesUnder(receiver.folder), "what the killed receiver left in its folders").toEqual([]);
    } finally {
      await cleanUp(receiver);
    }
  }, 90_000);
});
