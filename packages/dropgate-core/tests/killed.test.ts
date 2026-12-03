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

/** The child, its folder, and each line of JSON it has printed. */
function child(args: string[]): { process: ChildProcess; folder: string; lines: Array<{ link?: string; moved?: number }> } {
  const folder = mkdtempSync(join(tmpdir(), 'dropgate-killed-'));
  const env = { ...process.env, TMP: folder, TEMP: folder, TMPDIR: folder, HOME: folder, USERPROFILE: folder, APPDATA: folder, LOCALAPPDATA: folder, XDG_CACHE_HOME: folder };
  const proc = spawn(process.execPath, [CHILD, ...args], { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines: Array<{ link?: string; moved?: number }> = [];
  let buffered = '';
  proc.stdout?.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    const parts = buffered.split('\n');
    buffered = parts.pop() ?? '';
    for (const part of parts) if (part.trim()) lines.push(JSON.parse(part));
  });
  return { process: proc, folder, lines };
}

/** `check` true within `ms`, polled. */
async function until(check: () => boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
}

/** Killed outright: no handler runs, nothing is cleaned up. */
async function kill(proc: ChildProcess): Promise<void> {
  const exited = new Promise((resolve) => { proc.once('exit', resolve); });
  proc.kill('SIGKILL');
  await exited;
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
      await until(() => sender.lines.some((line) => line.link), 'the link');
      const link = sender.lines.find((line) => line.link)?.link as string;
      const receive = await new DropgateClient(options()).direct.receive({ link });
      await receive.offer();
      const sink = new MemorySink();
      sink.holdWrite = () => new Promise((resolve) => { setTimeout(resolve, 20); });
      await receive.accept({ sink });
      await until(() => sink.writes >= 2, 'the file arriving');
      await kill(sender.process);
      const result = await receive.result;
      expect(result.status === 'failed' && result.error.code).toBe('RECOVERY_EXHAUSTED');
      expect(filesUnder(sender.folder), "what the killed sender left in its folders").toEqual([]);
    } finally {
      if (sender.process.exitCode === null && sender.process.signalCode === null) sender.process.kill('SIGKILL');
      rmSync(sender.folder, { recursive: true, force: true });
    }
  }, 90_000);

  it("the receiver's process killed mid-transfer: nothing written in its folders, and the sender ends RECOVERY_EXHAUSTED", async () => {
    const send = await new DropgateClient(options()).direct.send({ files: memoryFile('a.bin', new Uint8Array(64 * MiB)) });
    const receiver = child(['receive', server.baseUrl, send.share().link as string]);
    try {
      await until(() => receiver.lines.some((line) => (line.moved ?? 0) >= 2 * MiB), 'the file arriving');
      await kill(receiver.process);
      const result = await send.result;
      expect(result.status === 'failed' && result.error.code).toBe('RECOVERY_EXHAUSTED');
      expect(filesUnder(receiver.folder), "what the killed receiver left in its folders").toEqual([]);
    } finally {
      if (receiver.process.exitCode === null && receiver.process.signalCode === null) receiver.process.kill('SIGKILL');
      rmSync(receiver.folder, { recursive: true, force: true });
    }
  }, 90_000);
});
