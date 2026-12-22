import { afterEach, describe, it, expect, vi } from 'vitest';
import { inspect } from 'node:util';
import { DropgateClient, DropgateError } from '../src/index.js';
import { errorFromStatus } from '../src/errors.js';

// client.account and client.admin, against a fake server through `fetchFn`: no
// network. What each sends and where, what it gives, how each refusal is
// told, and that a number, a token or an invite's secret is only ever in the
// one place it's sent and in the call's own result.

const BASE_URL = 'https://files.example';
// Each would be noticed anywhere it turned up.
const NUMBER = '4929310077158264';
const NEW_NUMBER = '7301558820461937';
const secretOf = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
const TOKEN = secretOf(0xa1);
const NEW_TOKEN = secretOf(0xb2);
const SECRET = secretOf(0xc3);
const ID = Buffer.alloc(16, 0xd4).toString('base64url');
const SECRETS = [NUMBER, NEW_NUMBER, TOKEN, NEW_TOKEN, SECRET];
const EXPIRES = 1_800_000_000_000;

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
  init: RequestInit;
}

const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
  new Response(value === undefined ? null : JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });

/** A client whose every request is answered by `respond`, and those requests. */
function clientOf(respond: (request: Seen) => Response | Promise<Response>, options: Partial<ConstructorParameters<typeof DropgateClient>[0]> = {}) {
  const seen: Seen[] = [];
  const fetchFn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const request = {
      method: init.method ?? 'GET', url: String(input), headers: { ...(init.headers as Record<string, string>) },
      body: init.body as string | undefined, init,
    };
    seen.push(request);
    return respond(request);
  };
  return { client: new DropgateClient({ server: BASE_URL, fetchFn, ...options }), seen };
}

const SIGNED_IN = { token: NEW_TOKEN, expiresAt: EXPIRES, role: 'user', name: 'Sam' };
const ACCOUNT = { id: ID, role: 'user', name: 'Sam', disabled: false, you: false };
const INVITE = { id: ID, role: 'admin', name: null, expiresAt: EXPIRES };

type Client = DropgateClient;
interface Call {
  name: string;
  run: (client: Client, signal?: AbortSignal) => Promise<unknown>;
  request: { method: string; path: string; headers?: Record<string, string>; body?: unknown };
  answer: [number, unknown];
  gives: unknown;
  /** What a 404 means to it: the account or invite it names isn't there, or the server has no accounts. */
  missing?: 'account' | 'invite';
}

const AS = { Authorization: `Bearer ${TOKEN}` };
const CALLS: Call[] = [
  {
    name: 'account.signIn', run: (c, signal) => c.account.signIn({ number: NUMBER, signal }),
    request: { method: 'POST', path: '/account/sign-in', body: { number: NUMBER } }, answer: [201, SIGNED_IN], gives: SIGNED_IN,
  },
  {
    name: 'account.signOut', run: (c, signal) => c.account.signOut({ token: TOKEN, signal }),
    request: { method: 'POST', path: '/account/sign-out', headers: AS }, answer: [204, undefined], gives: undefined,
  },
  {
    name: 'account.session', run: (c, signal) => c.account.session({ token: TOKEN, signal }),
    request: { method: 'GET', path: '/account', headers: AS }, answer: [200, { role: 'admin', name: null, expiresAt: EXPIRES }],
    gives: { role: 'admin', name: null, expiresAt: EXPIRES },
  },
  {
    name: 'account.redeem', run: (c, signal) => c.account.redeem({ invite: SECRET, signal }),
    request: { method: 'POST', path: '/account/redeem', body: { invite: SECRET } },
    answer: [201, { number: NEW_NUMBER, ...SIGNED_IN }], gives: { number: NEW_NUMBER, ...SIGNED_IN },
  },
  {
    name: 'account.rotateNumber', run: (c, signal) => c.account.rotateNumber({ token: TOKEN, signal }),
    request: { method: 'POST', path: '/account/number', headers: AS },
    answer: [201, { number: NEW_NUMBER, token: NEW_TOKEN, expiresAt: EXPIRES }], gives: { number: NEW_NUMBER, token: NEW_TOKEN, expiresAt: EXPIRES },
  },
  {
    name: 'admin.list', run: (c, signal) => c.admin.list({ token: TOKEN, signal }),
    request: { method: 'GET', path: '/admin/accounts', headers: AS },
    answer: [200, { accounts: [ACCOUNT], invites: [INVITE] }], gives: { accounts: [ACCOUNT], invites: [INVITE] },
  },
  {
    name: 'admin.invite', run: (c, signal) => c.admin.invite({ token: TOKEN, role: 'user', name: ' Sam ', signal }),
    request: { method: 'POST', path: '/admin/invites', headers: AS, body: { role: 'user', name: 'Sam' } },
    answer: [201, { id: ID, secret: SECRET, expiresAt: EXPIRES }], gives: { id: ID, link: `${BASE_URL}/invite#${SECRET}`, expiresAt: EXPIRES },
  },
  {
    name: 'admin.revokeInvite', run: (c, signal) => c.admin.revokeInvite({ token: TOKEN, id: ID, signal }),
    request: { method: 'DELETE', path: '/admin/invite', headers: { ...AS, 'Dropgate-Invite': ID } }, answer: [204, undefined], gives: undefined,
    missing: 'invite',
  },
  {
    name: 'admin.update', run: (c, signal) => c.admin.update({ token: TOKEN, id: ID, name: null, role: 'admin', disabled: false, signal }),
    request: { method: 'PATCH', path: '/admin/account', headers: { ...AS, 'Dropgate-Account': ID }, body: { name: null, role: 'admin', disabled: false } },
    answer: [200, { ...ACCOUNT, name: null, role: 'admin' }], gives: { ...ACCOUNT, name: null, role: 'admin' }, missing: 'account',
  },
  {
    name: 'admin.remove', run: (c, signal) => c.admin.remove({ token: TOKEN, id: ID, signal }),
    request: { method: 'DELETE', path: '/admin/account', headers: { ...AS, 'Dropgate-Account': ID } }, answer: [204, undefined], gives: undefined,
    missing: 'account',
  },
];

/** An error, every way it's printed. */
const printed = (err: unknown) => [
  String(err), String((err as Error).stack), JSON.stringify(err), inspect(err, { depth: 8, showHidden: true }), JSON.stringify((err as DropgateError).details),
].join('\n');
const holdsNone = (text: string, what: string) => {
  for (const secret of SECRETS) expect(text.includes(secret), `${what} holds ${secret.slice(0, 4)}…`).toBe(false);
};
const failure = async (run: () => Promise<unknown>): Promise<DropgateError> => {
  const err = await run().then(() => { throw new Error('It worked.'); }, (e: unknown) => e);
  expect(DropgateError.is(err), String(err)).toBe(true);
  return err as DropgateError;
};

afterEach(() => { vi.restoreAllMocks(); });

describe('Each call makes one request, to the client\'s own server', () => {
  it('covers every call there is', () => {
    const { client } = clientOf(() => json(200, {}));
    const names = [...Object.keys(client.account).map((m) => `account.${m}`), ...Object.keys(client.admin).map((m) => `admin.${m}`)];
    expect(CALLS.map((call) => call.name).sort()).toEqual(names.sort());
    expect(Object.isFrozen(client.account) && Object.isFrozen(client.admin)).toBe(true);
  });

  for (const { name, run, request, answer, gives } of CALLS) {
    it(`${name}: what it sends, with no cookie and no redirect followed, and what it gives`, async () => {
      // More in the answer than it should have: only what's documented is given.
      const { client, seen } = clientOf(() => json(answer[0], answer[1] && { ...(answer[1] as object), extra: 'zq7extra' }));
      const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
      expect(await run(client)).toEqual(gives && { ...(gives as object), transport: { secure: true } });
      expect(seen).toHaveLength(1);
      const [{ method, url, headers, body, init }] = seen;
      expect(`${method} ${url}`).toBe(`${request.method} ${BASE_URL}/api/v4${request.path}`);
      expect(headers).toEqual({ Accept: 'application/json', ...request.headers, ...(request.body ? { 'Content-Type': 'application/json' } : {}) });
      expect(body === undefined ? undefined : JSON.parse(body)).toEqual(request.body);
      expect([init.credentials, init.redirect]).toEqual(['omit', 'manual']);
      // Nothing of it stays with the client, or is logged.
      holdsNone([inspect(client, { depth: 6, showHidden: true }), JSON.stringify(client), JSON.stringify(client.operations.list())].join('\n'), 'the client');
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    });

    it(`${name}: one that fails is never made again, and its error holds nothing it was given or told`, async () => {
      const told = `${NUMBER} ${TOKEN} ${NEW_TOKEN} ${SECRET} ${NEW_NUMBER}`;
      const answers: Array<[string, () => Response | Promise<Response>, object]> = [
        ['no answer', () => { throw new TypeError(`fetch failed: ${told}`); }, { code: 'SERVER_UNREACHABLE', retryable: true }],
        ['a 500', () => json(500, { error: told, code: told }), { code: 'SERVER_ERROR', status: 500 }],
        ['a 400', () => json(400, { error: told, code: 'INVALID_REQUEST' }), { code: 'REQUEST_REJECTED', status: 400 }],
        ['a 401', () => json(401, { error: told, code: 'AUTH_EXPIRED' }), { code: 'AUTH_EXPIRED', status: 401, retryable: false }],
        ['a 403', () => json(403, { error: told, code: 'AUTH_DENIED' }), { code: 'AUTH_DENIED', status: 403, retryable: false }],
        ['a 429', () => json(429, { error: told, code: 'RATE_LIMITED' }, { 'Retry-After': '840' }), { code: 'RATE_LIMITED', status: 429, details: { retryAfterMs: 840_000 } }],
        ['a 429 that says no time', () => json(429, { error: told }, { 'Retry-After': told }), { code: 'RATE_LIMITED', details: undefined }],
        ['a redirect', () => new Response(null, { status: 307, headers: { Location: `https://elsewhere.example/#${TOKEN}` } }), { code: 'REDIRECT_NOT_FOLLOWED', status: 307 }],
        ['an answer cut off', () => {
          const body = new ReadableStream({ start: (controller) => controller.error(new Error(told)) });
          return new Response(body, { status: 200 });
        }, { code: 'CONNECTION_LOST' }],
        ['another status that says it worked', () => json(202, { error: told }), { code: 'INVALID_RESPONSE' }],
      ];
      for (const [what, respond, expected] of answers) {
        const { client, seen } = clientOf(respond);
        const err = await failure(() => run(client));
        expect(err, what).toMatchObject({ ...expected, transport: { secure: true } });
        expect(err.cause, what).toBeUndefined();
        holdsNone(printed(err), what);
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(seen, what).toHaveLength(1);
      }
    });

    it(`${name}: cancelled before it starts it sends nothing, and cancelled on its way it's OPERATION_CANCELLED, whatever the reason`, async () => {
      for (const reason of [undefined, new Error(`stop ${TOKEN}`)]) {
        const before = clientOf(() => json(answer[0], answer[1]));
        const aborted = new AbortController();
        aborted.abort(reason);
        expect((await failure(() => run(before.client, aborted.signal))).code).toBe('OPERATION_CANCELLED');
        expect(before.seen).toEqual([]);

        const going = new AbortController();
        const during = clientOf((r) => new Promise((_, reject) => {
          r.init.signal!.addEventListener('abort', () => reject(r.init.signal!.reason as Error));
          going.abort(reason);
        }));
        const err = await failure(() => run(during.client, going.signal));
        expect(err.code).toBe('OPERATION_CANCELLED');
        holdsNone(printed(err), 'its error');
        expect(during.seen).toHaveLength(1);
      }
    });
  }

  it('waits `timeoutMs` for the answer, then TIMED_OUT', async () => {
    const { client, seen } = clientOf((r) => new Promise((_, reject) => {
      r.init.signal!.addEventListener('abort', () => reject(r.init.signal!.reason as Error));
    }));
    expect(await failure(() => client.account.session({ token: TOKEN, timeoutMs: 20 }))).toMatchObject({ code: 'TIMED_OUT', retryable: true });
    expect(seen).toHaveLength(1);
  });

  it('waits 15 seconds with no `timeoutMs`', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { client, seen } = clientOf((r) => new Promise((_, reject) => {
        r.init.signal!.addEventListener('abort', () => reject(r.init.signal!.reason as Error));
      }));
      let code: string | null = null;
      const asked = failure(() => client.account.session({ token: TOKEN })).then((err) => { code = err.code; });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(seen).toHaveLength(1);
      expect(code).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await asked;
      expect(code).toBe('TIMED_OUT');
    } finally {
      vi.useRealTimers();
    }
  });

  it('over plain http to another machine only with allowInsecure, and its errors say so', async () => {
    expect(() => clientOf(() => json(200, {}), { server: 'http://files.example' })).toThrow(expect.objectContaining({ code: 'INSECURE_TRANSPORT_NOT_ALLOWED' }));
    const { client } = clientOf(() => json(401, { code: 'SIGN_IN_FAILED' }), { server: 'http://files.example', allowInsecure: true });
    expect(await failure(() => client.account.signIn({ number: NUMBER }))).toMatchObject({ code: 'SIGN_IN_FAILED', transport: { secure: false } });
  });

  it("never asks the client's `auth`: each call takes the token it acts with", async () => {
    const auth = vi.fn(() => ({ token: 'zq7other' }));
    for (const { run, answer } of CALLS) {
      const { client } = clientOf(() => json(...answer), { auth });
      await run(client);
      await clientOf(() => json(401, { code: 'AUTH_EXPIRED' }), { auth }).client.account.session({ token: TOKEN }).catch(() => {});
    }
    expect(auth).not.toHaveBeenCalled();
  });
});

describe('What each refusal says', () => {
  const REFUSALS = [
    [401, 'SIGN_IN_FAILED', 'No account has that number.'],
    [403, 'ACCOUNT_DISABLED', "This account is disabled. Ask the server's admin."],
    [404, 'INVITE_INVALID', 'This invite is invalid. Ask for a new one.'],
    [409, 'LAST_ADMIN', 'A server needs at least one admin.'],
  ] as const;

  it('the four account codes, in core\'s own words, not to be retried', async () => {
    for (const [status, code, message] of REFUSALS) {
      expect(errorFromStatus(status, { code, error: 'zq7server' })).toMatchObject({ code, status, message, retryable: false, origin: 'server' });
      for (const { run } of CALLS) {
        const { client } = clientOf(() => json(status, { code, error: 'zq7server' }));
        expect(await failure(() => run(client))).toMatchObject({ code, status, message, retryable: false });
      }
      // Not a code a server's own failure can name.
      expect(errorFromStatus(500, { code }).code).toBe('SERVER_ERROR');
    }
  });

  it('only too many attempts says how long to wait, whatever a refusal is sent with', async () => {
    const after = { 'Retry-After': '90' };
    const { client: limited } = clientOf(() => json(429, { code: 'RATE_LIMITED' }, after));
    expect((await failure(() => limited.account.signIn({ number: NUMBER }))).details).toEqual({ retryAfterMs: 90_000 });
    for (const [status, code] of REFUSALS) {
      const { client } = clientOf(() => json(status, { code }, after));
      expect((await failure(() => client.account.signIn({ number: NUMBER }))).details, code).toBeUndefined();
    }
  });

  it("an account or invite that isn't there is NOT_FOUND, which says which; any other 404 is a server without accounts", async () => {
    for (const { name, run, missing } of CALLS) {
      for (const body of [{ code: 'NOT_FOUND', error: 'There is nothing here.' }, null]) {
        const err = await failure(() => run(clientOf(() => json(404, body)).client));
        if (missing) expect(err, name).toMatchObject({ code: 'NOT_FOUND', status: 404, message: `The server has no such ${missing}.` });
        else expect(err, name).toMatchObject({ code: 'CAPABILITY_UNSUPPORTED', status: 404, message: "This server doesn't use accounts.", details: { capability: 'accounts' } });
      }
    }
  });
});

describe('What is given is checked first, and nothing is sent', () => {
  const refuses = async (run: (client: Client) => Promise<unknown>, message: string, given: unknown) => {
    const { client, seen } = clientOf(() => json(200, {}));
    const err = await failure(() => run(client));
    expect(err, inspect(given)).toMatchObject({ code: 'INVALID_ARGUMENT', message });
    if (typeof given === 'string' && given.length > 3) expect(printed(err), inspect(given)).not.toContain(given);
    holdsNone(printed(err), inspect(given));
    expect(seen).toEqual([]);
  };

  it('an account number is 16 digits, spaces and hyphens aside', async () => {
    for (const number of ['4929 3100 7715 8264', '4929-3100-7715-8264', ` ${NUMBER}\n`]) {
      const { client, seen } = clientOf(() => json(201, SIGNED_IN));
      await client.account.signIn({ number });
      expect(seen[0].body).toBe(JSON.stringify({ number: NUMBER }));
    }
    for (const number of [NUMBER.slice(1), `${NUMBER}1`, '4929.3100.7715.8264', `${NUMBER.slice(1)}x`, '４９２９３１００７７１５８２６４', '', Number(NUMBER), null, undefined]) {
      await refuses((c) => c.account.signIn({ number: number as string }), 'An account number is 16 digits.', number);
    }
    await refuses((c) => c.account.signIn(undefined as never), 'An account number is 16 digits.', undefined);
  });

  it("an invite is its link on this server, its path, or its secret; anything else isn't", async () => {
    const link = `${BASE_URL}/invite#${SECRET}`;
    for (const invite of [link, ` ${link}\n`, `http://files.example/invite#${SECRET}`, `/invite#${SECRET}`, SECRET, ` ${SECRET} `]) {
      const { client, seen } = clientOf(() => json(201, { number: NEW_NUMBER, ...SIGNED_IN }));
      await client.account.redeem({ invite });
      expect(seen[0].body, invite).toBe(JSON.stringify({ invite: SECRET }));
      expect(seen[0].url).not.toContain(SECRET);
    }
    for (const invite of [
      `https://other.example/invite#${SECRET}`, `https://files.example:8443/invite#${SECRET}`, `https://files.example.evil.example/invite#${SECRET}`,
      `https://me:pass@files.example/invite#${SECRET}`, `https://me@files.example/invite#${SECRET}`, `https://:pass@files.example/invite#${SECRET}`, `${BASE_URL}/invite?x=1#${SECRET}`, `${BASE_URL}/p2p#${SECRET}`, `${BASE_URL}/invite/${SECRET}`,
      `ftp://files.example/invite#${SECRET}`, `${BASE_URL}/invite`, `${BASE_URL}/invite#`, `/invite/${SECRET}`, `files.example/invite#${SECRET}`, `#${SECRET}`,
      SECRET.slice(1), `${SECRET}A`, `${SECRET.slice(0, -1)}!`, 'zq7word', '', null, undefined, 42,
    ]) {
      await refuses((c) => c.account.redeem({ invite: invite as string }), "That isn't an invite link for this server.", invite);
    }
  });

  it('a token, an ID, a role, a name and what to change', async () => {
    const token = 'This needs the token signing in gave.';
    for (const bad of [TOKEN.slice(1), `${TOKEN}\r\nX-Evil: 1`, `${TOKEN} `, '', 42, null, undefined]) {
      for (const run of [
        (c: Client) => c.account.signOut({ token: bad as string }), (c: Client) => c.account.session({ token: bad as string }),
        (c: Client) => c.account.rotateNumber({ token: bad as string }), (c: Client) => c.admin.list({ token: bad as string }),
        (c: Client) => c.admin.invite({ token: bad as string, role: 'user' }), (c: Client) => c.admin.revokeInvite({ token: bad as string, id: ID }),
        (c: Client) => c.admin.update({ token: bad as string, id: ID, name: 'x' }), (c: Client) => c.admin.remove({ token: bad as string, id: ID }),
      ]) await refuses(run, token, bad);
    }
    await refuses((c) => c.admin.remove(undefined as never), token, undefined);
    for (const id of [ID.slice(1), `${ID}\r\nX-Evil: 1`, SECRET, '', undefined]) {
      await refuses((c) => c.admin.revokeInvite({ token: TOKEN, id: id as string }), "This needs the invite's ID, as list() gives it.", id);
      await refuses((c) => c.admin.update({ token: TOKEN, id: id as string, name: 'x' }), "This needs the account's ID, as list() gives it.", id);
      await refuses((c) => c.admin.remove({ token: TOKEN, id: id as string }), "This needs the account's ID, as list() gives it.", id);
    }
    for (const role of ['owner', '', null, 1]) {
      await refuses((c) => c.admin.update({ token: TOKEN, id: ID, role: role as never }), "A role is 'user' or 'admin'.", role);
      await refuses((c) => c.admin.invite({ token: TOKEN, role: role as never }), "A role is 'user' or 'admin'.", role);
    }
    await refuses((c) => c.admin.invite({ token: TOKEN } as never), "A role is 'user' or 'admin'.", undefined);
    for (const name of ['x'.repeat(65), 'a\nb', 42]) {
      await refuses((c) => c.admin.invite({ token: TOKEN, role: 'user', name: name as string }), 'A name is up to 64 characters.', name);
      await refuses((c) => c.admin.update({ token: TOKEN, id: ID, name: name as string }), 'A name is up to 64 characters.', name);
    }
    await refuses((c) => c.admin.update({ token: TOKEN, id: ID }), 'Changing an account needs a name, role or disabled.', {});
    await refuses((c) => c.admin.update({ token: TOKEN, id: ID, disabled: 'yes' as never }), 'disabled is true or false.', 'yes');
  });

  it('a name counts as people count, is trimmed, and an empty one is none; only what changes is sent', async () => {
    const bodyOf = async (run: (client: Client) => Promise<unknown>, answer: unknown, status: number) => {
      const { client, seen } = clientOf(() => json(status, answer));
      await run(client);
      return JSON.parse(seen[0].body as string) as unknown;
    };
    const made = { id: ID, secret: SECRET, expiresAt: EXPIRES };
    const emoji = '😀'.repeat(64);
    expect(await bodyOf((c) => c.admin.invite({ token: TOKEN, role: 'admin', name: emoji }), made, 201)).toEqual({ role: 'admin', name: emoji });
    expect(await bodyOf((c) => c.admin.invite({ token: TOKEN, role: 'user', name: '  ' }), made, 201)).toEqual({ role: 'user', name: null });
    expect(await bodyOf((c) => c.admin.invite({ token: TOKEN, role: 'user' }), made, 201)).toEqual({ role: 'user', name: null });
    expect(await bodyOf((c) => c.admin.update({ token: TOKEN, id: ID, name: ' New ' }), ACCOUNT, 200)).toEqual({ name: 'New' });
    expect(await bodyOf((c) => c.admin.update({ token: TOKEN, id: ID, disabled: true }), ACCOUNT, 200)).toEqual({ disabled: true });
    expect(await bodyOf((c) => c.admin.update({ token: TOKEN, id: ID, role: 'user' }), ACCOUNT, 200)).toEqual({ role: 'user' });
  });
});

describe("An answer that isn't a Dropgate server's is INVALID_RESPONSE", () => {
  const WRONG: Record<string, unknown[]> = {
    number: [undefined, NEW_NUMBER.slice(1), Number(NEW_NUMBER)], token: [undefined, 'short', null], secret: [undefined, 'short'], id: [undefined, 'short', 5],
    role: [undefined, 'owner'], name: [undefined, 5], expiresAt: [undefined, '2026', -1, null], disabled: [undefined, 0], you: [undefined, 'no'],
    accounts: [undefined, {}, [null], [{ ...ACCOUNT, role: 'owner' }]], invites: [undefined, 5, [{ ...INVITE, id: '' }]],
  };
  for (const { name, run, answer: [status, body] } of CALLS) {
    if (body === undefined) continue;
    it(`${name}: each field missing or wrong, and no JSON object at all`, async () => {
      const answers: unknown[] = [null, [], 'text', undefined];
      for (const field of Object.keys(body as object)) {
        expect(WRONG[field], field).toBeDefined();
        for (const value of WRONG[field]) answers.push({ ...(body as object), [field]: value });
      }
      for (const given of answers) {
        const { client } = clientOf(() => json(status, given));
        const err = await failure(() => run(client));
        expect(err, inspect(given)).toMatchObject({ code: 'INVALID_RESPONSE', retryable: false });
        holdsNone(printed(err), inspect(given));
      }
    });
  }
});

describe('The server says whether it uses accounts', () => {
  it('in its info, as capabilities.accounts', async () => {
    const accounts = { enabled: true, webAdmin: false };
    const { client } = clientOf(() => json(200, { version: '4.0.0', capabilities: { accounts } }));
    const info = await client.server.info();
    const { enabled, webAdmin } = info.capabilities!.accounts!;
    expect({ enabled, webAdmin }).toEqual(accounts);
  });
});
