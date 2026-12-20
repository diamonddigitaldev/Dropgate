import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { DropgateClient } from '../src/index.js';
import type { CredentialProvider, DirectPeerConnectionClass } from '../src/index.js';
import { RENDEZVOUS_TYPE } from '../src/dgdtp/rendezvous.js';
import { MemorySink, memoryFile, patterned } from './helpers/direct.js';
import { Loopback, useLoopback } from './helpers/werift-loopback.js';
import { account, bearer, join, signInAgain } from '../../../server/test/helpers/accounts.mjs';
import { startServer } from '../../../server/test/helpers/harness.mjs';

// Core against the real server with accounts on: every call of client.account
// and client.admin, and a direct send whose sign-in ends on the way.

useLoopback(8);

interface Server {
  baseUrl: string;
  stop(): Promise<void>;
}
interface Joined { number: string; token: string }

const ENV = { ENABLE_ACCOUNTS: 'true', ENABLE_UPLOAD: 'true', RATE_LIMIT_MAX_REQUESTS: '0', P2P_STUN_SERVERS: 'none' };
let server: Server;
const clientOf = (auth?: CredentialProvider) => new DropgateClient({
  server: server.baseUrl, RTCPeerConnection: Loopback as unknown as DirectPeerConnectionClass, ...(auth ? { auth } : {}),
});
const codeOf = (promise: Promise<unknown>) => promise.then(() => 'worked', (err: { code?: string }) => String(err.code ?? err));

beforeAll(async () => {
  server = (await startServer({ env: ENV })) as Server;
}, 30_000);
afterAll(async () => { await server?.stop(); });

describe('client.account and client.admin, on a server that uses accounts', () => {
  it('its info says so, and that uploads and direct sends need a sign-in', async () => {
    const { capabilities } = await clientOf().server.info();
    expect(capabilities).toMatchObject({ accounts: { enabled: true, webAdmin: true }, upload: { credentialRequired: true }, p2p: { credentialRequired: true } });
  });

  it('an admin invites someone, who joins, signs in and out and rotates their number; then is changed and removed', async () => {
    const { token: boss } = await join(server, { role: 'admin', name: 'Ada' }) as Joined;
    const { account: accounts, admin } = clientOf();
    expect(await accounts.session({ token: boss })).toEqual({ role: 'admin', name: 'Ada', expiresAt: expect.any(Number) as number, transport: { secure: true } });

    // Two invites: one withdrawn, one used once.
    const spare = await admin.invite({ token: boss, role: 'admin' });
    const invite = await admin.invite({ token: boss, role: 'user', name: ' Sam ' });
    expect(invite.link).toMatch(new RegExp(`^${server.baseUrl}/invite#[A-Za-z0-9_-]{43}$`));
    expect((await admin.list({ token: boss })).invites).toEqual(expect.arrayContaining([
      { id: spare.id, role: 'admin', name: null, expiresAt: spare.expiresAt }, { id: invite.id, role: 'user', name: 'Sam', expiresAt: invite.expiresAt },
    ]));
    await admin.revokeInvite({ token: boss, id: spare.id });
    expect(await codeOf(accounts.redeem({ invite: spare.link }))).toBe('INVITE_INVALID');
    await expect(admin.revokeInvite({ token: boss, id: spare.id })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'The server has no such invite.' });
    const sam = await accounts.redeem({ invite: invite.link });
    expect(sam).toMatchObject({ role: 'user', name: 'Sam', number: expect.stringMatching(/^\d{16}$/) as string });
    expect(await codeOf(accounts.redeem({ invite: invite.link }))).toBe('INVITE_INVALID');

    // Signing in, with the number as it's shown; out; and a new number.
    const again = await accounts.signIn({ number: sam.number.replace(/(\d{4})(?=\d)/g, '$1 ') });
    expect(again).toMatchObject({ role: 'user', name: 'Sam' });
    await accounts.signOut({ token: again.token });
    expect(await codeOf(accounts.session({ token: again.token }))).toBe('AUTH_EXPIRED');
    const rotated = await accounts.rotateNumber({ token: sam.token });
    expect(rotated.number).not.toBe(sam.number);
    expect(await codeOf(accounts.session({ token: sam.token }))).toBe('AUTH_EXPIRED');
    expect(await codeOf(accounts.signIn({ number: sam.number }))).toBe('SIGN_IN_FAILED');
    expect(await accounts.session({ token: rotated.token })).toMatchObject({ role: 'user', name: 'Sam' });

    // A user manages nothing; an admin does, but for the last admin.
    expect(await codeOf(admin.list({ token: rotated.token }))).toBe('AUTH_DENIED');
    const { accounts: all } = await admin.list({ token: boss });
    const { id } = all.find((a) => a.name === 'Sam')!;
    const me = all.find((a) => a.you)!;
    expect(me.name).toBe('Ada');
    expect(await admin.update({ token: boss, id, name: 'Samira' })).toEqual({ id, role: 'user', name: 'Samira', disabled: false, you: false, transport: { secure: true } });
    expect(await admin.update({ token: boss, id, disabled: true })).toMatchObject({ name: 'Samira', disabled: true });
    expect(await codeOf(accounts.signIn({ number: rotated.number }))).toBe('ACCOUNT_DISABLED');
    expect(await codeOf(admin.update({ token: boss, id: me.id, role: 'user' }))).toBe('LAST_ADMIN');
    expect(await codeOf(admin.remove({ token: boss, id: me.id }))).toBe('LAST_ADMIN');
    await admin.remove({ token: boss, id });
    await expect(admin.remove({ token: boss, id })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'The server has no such account.' });
    expect((await admin.list({ token: boss })).accounts.map((a) => a.id)).not.toContain(id);
  }, 60_000);

  it('after too many wrong numbers, RATE_LIMITED says how long to wait', async () => {
    const other = (await startServer({ env: ENV })) as Server;
    try {
      const client = new DropgateClient({ server: other.baseUrl });
      const tries: unknown[] = [];
      for (let i = 0; i < 11; i++) tries.push(await client.account.signIn({ number: '4929310077158264' }).catch((err: unknown) => err));
      expect(tries.slice(0, 10).map((err) => (err as { code: string }).code)).toEqual(Array(10).fill('SIGN_IN_FAILED'));
      expect(tries[10]).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
      const { retryAfterMs } = (tries[10] as { details: { retryAfterMs: number } }).details;
      expect(retryAfterMs).toBeGreaterThan(14 * 60_000);
      expect(retryAfterMs).toBeLessThanOrEqual(15 * 60_000);
    } finally {
      await other.stop();
    }
  }, 60_000);

  it('a server without accounts says so', async () => {
    const without = (await startServer({ env: { RATE_LIMIT_MAX_REQUESTS: '0' } })) as Server;
    try {
      const client = new DropgateClient({ server: without.baseUrl });
      await expect(client.account.signIn({ number: '4929310077158264' })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED', details: { capability: 'accounts' } });
      await expect(client.admin.list({ token: randomBytes(32).toString('base64url') })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
    } finally {
      await without.stop();
    }
  }, 30_000);
});

describe("a direct send whose sign-in has ended", () => {
  /** Every WebSocket this process opens, and the credential of each CREATE it sends, in order. */
  let sockets: WebSocket[];
  let creates: string[];
  beforeAll(() => {
    const Base = globalThis.WebSocket;
    vi.stubGlobal('WebSocket', class extends Base {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }

      send(data: Uint8Array): void {
        if (data[0] === RENDEZVOUS_TYPE.CREATE) creates.push(new TextDecoder().decode(data.subarray(54)));
        super.send(data);
      }
    });
  });
  afterAll(() => { vi.unstubAllGlobals(); });

  /** Two sign-ins of one account, and a provider that gives the first, then the second (or null). */
  async function signedIn({ renews = true } = {}) {
    sockets = [];
    creates = [];
    const { number, token } = member;
    const first = await signInAgain(server, number) as string;
    const second = token;
    const asked: string[] = [];
    const client = clientOf(({ operation, reason }) => {
      asked.push(`${operation} ${reason}`);
      if (reason === 'required') return { token: first };
      return renews ? { token: second } : null;
    });
    return { client, asked, first, second, end: async () => { expect((await account.signOut(server, bearer(first))).status).toBe(204); } };
  }
  let member: Joined;
  beforeAll(async () => { member = await join(server) as Joined; });
  afterEach(() => { for (const socket of sockets) socket.close(); });

  /** A sink that takes nothing until it's released, so the transfer is still running until then. */
  function heldSink() {
    const sink = new MemorySink();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    sink.holdWrite = () => held;
    return { sink, release };
  }

  const ASKED = ['direct.send required', 'direct.send expired'];

  it("before it starts: its first CREATE is made again with the new one, and the transfer room's carries it too", async () => {
    const { client, asked, first, second, end } = await signedIn();
    await end();
    const send = await client.direct.send({ files: memoryFile('a.bin', patterned(1048576, 1)) });
    expect(creates).toEqual([first, second]);
    const receive = await clientOf().direct.receive({ link: send.share().link as string });
    await receive.accept({ sink: new MemorySink() });
    expect([(await receive.result).status, (await send.result).status]).toEqual(['completed', 'completed']);
    expect(asked).toEqual(ASKED);
    expect(creates.slice(2).every((token) => token === second)).toBe(true);
  }, 60_000);

  it('none given the second time: the send is refused AUTH_REQUIRED, with no room opened', async () => {
    const { client, asked, first, end } = await signedIn({ renews: false });
    await end();
    expect(await codeOf(client.direct.send({ files: memoryFile('a.bin', patterned(10, 1)) }))).toBe('AUTH_REQUIRED');
    expect(asked).toEqual(ASKED);
    expect(creates).toEqual([first]);
  }, 30_000);

  it("cancelled while it's asked again: the asking is told, and nothing more is sent", async () => {
    const { number } = member;
    const ended = await signInAgain(server, number) as string;
    await account.signOut(server, bearer(ended));
    sockets = [];
    creates = [];
    const signals: AbortSignal[] = [];
    const client = clientOf(({ reason, signal }) => {
      if (reason === 'required') return { token: ended };
      signals.push(signal);
      return new Promise(() => {});
    });
    const stop = new AbortController();
    const sending = codeOf(client.direct.send({ files: memoryFile('a.bin', patterned(10, 1)), signal: stop.signal }));
    await expect.poll(() => signals.length).toBe(1);
    expect(signals[0].aborted).toBe(false);
    stop.abort();
    expect(await sending).toBe('OPERATION_CANCELLED');
    expect(signals[0].aborted).toBe(true);
    expect(creates).toEqual([ended]);
  }, 30_000);

  for (const renews of [true, false]) {
    it(`as the transfer room opens: ${renews ? 'asked for once, and opened with the new one' : 'with none given, it is never tried again'}; the transfer finishes`, async () => {
      const { client, asked, first, second, end } = await signedIn({ renews });
      const send = await client.direct.send({ files: memoryFile('a.bin', patterned(1048576, 2)) });
      const receive = await clientOf().direct.receive({ link: send.share().link as string });
      await receive.offer();
      await end();
      const { sink, release } = heldSink();
      await receive.accept({ sink });
      await expect.poll(() => asked.length, { timeout: 10_000 }).toBe(2);
      // Long enough for two more tries, had there been any.
      if (!renews) await new Promise((resolve) => setTimeout(resolve, 1500));
      await expect.poll(() => creates).toEqual(renews ? [first, first, second] : [first, first]);
      release();
      expect([(await receive.result).status, (await send.result).status]).toEqual(['completed', 'completed']);
      expect(asked).toEqual(ASKED);
    }, 60_000);
  }

  it('finished while it was asked again: the asking is told, and no room is opened', async () => {
    const { first, end } = await signedIn();
    const signals: AbortSignal[] = [];
    const client = clientOf(({ reason, signal }) => {
      if (reason === 'required') return { token: first };
      signals.push(signal);
      return new Promise(() => {});
    });
    const send = await client.direct.send({ files: memoryFile('a.bin', patterned(1048576, 4)) });
    const receive = await clientOf().direct.receive({ link: send.share().link as string });
    await receive.offer();
    await end();
    const { sink, release } = heldSink();
    await receive.accept({ sink });
    await expect.poll(() => signals.length, { timeout: 10_000 }).toBe(1);
    expect(signals[0].aborted).toBe(false);
    release();
    expect([(await receive.result).status, (await send.result).status]).toEqual(['completed', 'completed']);
    await expect.poll(() => signals[0].aborted).toBe(true);
    expect(creates).toEqual([first, first]);
  }, 60_000);

  it('part-way, as the transfer room is opened again after its socket dropped: asked for once, and opened with the new one', async () => {
    const { client, asked, first, second, end } = await signedIn();
    const send = await client.direct.send({ files: memoryFile('a.bin', patterned(1048576, 3)) });
    const receive = await clientOf().direct.receive({ link: send.share().link as string });
    const before = sockets.length;
    await receive.offer();
    const { sink, release } = heldSink();
    await receive.accept({ sink });
    await expect.poll(() => creates).toEqual([first, first]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await end();
    expect(asked).toHaveLength(1);
    // Both sides' sockets in the transfer room: each is opened again.
    for (const socket of sockets.slice(before)) socket.close();
    await expect.poll(() => creates, { timeout: 10_000 }).toEqual([first, first, first, second]);
    release();
    expect([(await receive.result).status, (await send.result).status]).toEqual(['completed', 'completed']);
    expect(asked).toEqual(ASKED);
  }, 60_000);
});
