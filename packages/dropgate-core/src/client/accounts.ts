import { DropgateError, errorFromStatus } from '../errors.js';
import type { Transport } from '../transport.js';
import type { Base64Adapter, FetchFn, RequestOptions } from '../types.js';
import { base64urlToBytes } from '../utils/base64.js';
import { fetchJson } from '../utils/network.js';

// client.account and client.admin: signing in to a server that uses accounts,
// and managing them. Each call makes one request, to the client's own server,
// and never makes it again. It takes the token it acts with, and core keeps
// nothing once it's done. An account number goes only in the sign-in's body,
// an invite's secret only in the redeem's, a token only in Authorization, and
// an account's or invite's ID only in its own header. Only a call's own result
// holds any of them: no error does, so nothing the server says is repeated
// here, and no error keeps a cause (a fetch implementation's own error could
// quote the request).

/** What an account may do: `user` uploads and starts direct transfers, and `admin` manages accounts too. */
export type AccountRole = 'user' | 'admin';

/** What every result has: how the client reaches its server, `secure: false` over plain `http://` to another machine. */
interface WithTransport {
  transport: Transport;
}

/** Who a token is signed in as. */
export interface AccountSession extends WithTransport {
  role: AccountRole;
  /** The account's name, or null if it has none. */
  name: string | null;
  /** When the sign-in ends, in ms since 1970. */
  expiresAt: number;
}

/** What signing in gives. */
export interface AccountSignIn extends AccountSession {
  /** The token to act with, and to give as a credential. A secret: whoever holds it is signed in. */
  token: string;
}

/** What redeeming an invite gives: a new account, signed in. */
export interface NewAccount extends AccountSignIn {
  /** The account's number, 16 digits: what it signs in with. The server never gives it again. */
  number: string;
}

/** What rotating an account's number gives. */
export interface NewAccountNumber extends WithTransport {
  /** The new number, 16 digits. The server never gives it again. */
  number: string;
  /** A new token: every other one the account had has stopped working. */
  token: string;
  /** When the sign-in ends, in ms since 1970. */
  expiresAt: number;
}

/** One of the server's accounts, as an admin sees it. */
export interface ServerAccount {
  id: string;
  role: AccountRole;
  /** Its name, or null if it has none. */
  name: string | null;
  /** Whether it has been disabled: it can't sign in. */
  disabled: boolean;
  /** Whether it's the one asking. */
  you: boolean;
}

/** What `client.admin.update()` gives: the account as it now is. */
export interface UpdatedAccount extends ServerAccount, WithTransport {}

/** An invite nobody has used yet, as an admin sees it: never its link. */
export interface ServerInvite {
  id: string;
  role: AccountRole;
  /** The name its account will have, or null for none. */
  name: string | null;
  /** When it stops working, in ms since 1970. */
  expiresAt: number;
}

/** What `client.admin.list()` gives. */
export interface AccountsList extends WithTransport {
  accounts: ServerAccount[];
  invites: ServerInvite[];
}

/** What `client.admin.invite()` gives. */
export interface NewInvite extends WithTransport {
  id: string;
  /** The link to send. It works once, and the server never gives it again. */
  link: string;
  /** When it stops working, in ms since 1970. */
  expiresAt: number;
}

export interface SignInOptions extends RequestOptions {
  /** The account number: 16 digits, with or without spaces or hyphens. */
  number: string;
}

/** A call that takes only the token it acts with. */
export interface TokenOptions extends RequestOptions {
  /** The token signing in gave. */
  token: string;
}

export interface RedeemOptions extends RequestOptions {
  /** An invite: its whole link, on this client's server, its `/invite#…` path, or the secret alone. */
  invite: string;
}

export interface InviteOptions extends TokenOptions {
  /** What its account may do. */
  role: AccountRole;
  /** Its account's name, up to 64 characters. Null or left out for none. */
  name?: string | null;
}

export interface RevokeInviteOptions extends TokenOptions {
  /** The invite's ID, from `list()` or `invite()`. */
  id: string;
}

/** At least one of `name`, `role` and `disabled` is needed. What's left out stays as it is. */
export interface UpdateAccountOptions extends TokenOptions {
  /** The account's ID, from `list()`. */
  id: string;
  /** A new name, up to 64 characters, or null for none. */
  name?: string | null;
  role?: AccountRole;
  /** True signs it out and stops it signing in. */
  disabled?: boolean;
}

export interface RemoveAccountOptions extends TokenOptions {
  /** The account's ID, from `list()`. */
  id: string;
}

/** `client.account`: signing in to a server that uses accounts. */
export interface AccountApi {
  /**
   * Signs in with an account number.
   * @throws {DropgateError} INVALID_ARGUMENT, before any request, if it isn't 16 digits; SIGN_IN_FAILED
   * if no account has it; ACCOUNT_DISABLED; RATE_LIMITED after too many tries (`details.retryAfterMs`);
   * CAPABILITY_UNSUPPORTED if the server doesn't use accounts; or a request's error.
   */
  signIn(opts: SignInOptions): Promise<AccountSignIn>;
  /**
   * Signs `token` out: it stops working.
   * @throws {DropgateError} INVALID_ARGUMENT, before any request, if it isn't a token; AUTH_EXPIRED if
   * it had ended already; CAPABILITY_UNSUPPORTED; or a request's error.
   */
  signOut(opts: TokenOptions): Promise<void>;
  /**
   * Who `token` is signed in as.
   * @throws {DropgateError} As signOut() does.
   */
  session(opts: TokenOptions): Promise<AccountSession>;
  /**
   * Uses an invite: makes its account, signed in. An invite works once, so a
   * redeem whose answer never came may have used it.
   * @throws {DropgateError} INVALID_ARGUMENT, before any request, if it isn't an invite, or is another
   * server's link; INVITE_INVALID if it was used or withdrawn, or has ended; RATE_LIMITED after too
   * many tries (`details.retryAfterMs`); CAPABILITY_UNSUPPORTED; or a request's error.
   */
  redeem(opts: RedeemOptions): Promise<NewAccount>;
  /**
   * Gives the account a new number and a new token. Its old number and its
   * other sign-ins stop working, `token` among them.
   * @throws {DropgateError} As signOut() does; RATE_LIMITED.
   */
  rotateNumber(opts: TokenOptions): Promise<NewAccountNumber>;
}

/**
 * `client.admin`: managing a server's accounts and invites, with an admin's
 * token. Every call fails with AUTH_DENIED for a user's, and AUTH_EXPIRED for
 * one that has ended.
 */
export interface AdminApi {
  /** The server's accounts, and the invites nobody has used yet. */
  list(opts: TokenOptions): Promise<AccountsList>;
  /**
   * Makes an invite, which works once. Only this result ever holds its link.
   * @throws {DropgateError} INVALID_ARGUMENT, before any request, for a role or name that isn't one.
   */
  invite(opts: InviteOptions): Promise<NewInvite>;
  /**
   * Withdraws an invite: its link stops working.
   * @throws {DropgateError} NOT_FOUND if the server has no such invite.
   */
  revokeInvite(opts: RevokeInviteOptions): Promise<void>;
  /**
   * Changes an account's name or role, or disables or enables it, and gives it
   * as it now is.
   * @throws {DropgateError} INVALID_ARGUMENT, before any request, with nothing to change or a value that
   * isn't one; NOT_FOUND if the server has no such account; LAST_ADMIN if that would leave it no admin.
   */
  update(opts: UpdateAccountOptions): Promise<UpdatedAccount>;
  /**
   * Removes an account: it's signed out, and its number stops working.
   * @throws {DropgateError} NOT_FOUND; LAST_ADMIN.
   */
  remove(opts: RemoveAccountOptions): Promise<void>;
}

/** What these calls need of their client. */
export interface AccountsHost {
  readonly fetchFn: FetchFn;
  readonly baseUrl: string;
  readonly base64: Base64Adapter;
  readonly transport: Transport;
}

const API = '/api/v4';
const INVITE_PATH = '/invite';
/** Longer than other requests': the server takes its time over an account number, and hashes a few at once. */
const TIMEOUT_MS = 15_000;
const TOKEN_BYTES = 32;
const INVITE_SECRET_BYTES = 32;
const ID_BYTES = 16;
const MAX_NAME_CHARACTERS = 64;

const invalid = (message: string) => new DropgateError({ code: 'INVALID_ARGUMENT', message });
const notUnderstood = () => new DropgateError({ code: 'INVALID_RESPONSE' });

// What's given, checked before anything is sent. None of it is ever quoted.

function accountNumber(number: unknown): string {
  const digits = typeof number === 'string' ? number.replace(/[\s-]/g, '') : '';
  if (!/^[0-9]{16}$/.test(digits)) throw invalid('An account number is 16 digits.');
  return digits;
}

function checkedToken({ base64 }: AccountsHost, token: unknown): string {
  if (!base64urlToBytes(token, TOKEN_BYTES, base64)) throw invalid('This needs the token signing in gave.');
  return token as string;
}

function checkedId({ base64 }: AccountsHost, id: unknown, what: 'account' | 'invite'): string {
  if (!base64urlToBytes(id, ID_BYTES, base64)) throw invalid(`This needs the ${what}'s ID, as list() gives it.`);
  return id as string;
}

function checkedRole(role: unknown): AccountRole {
  if (role !== 'user' && role !== 'admin') throw invalid("A role is 'user' or 'admin'.");
  return role;
}

function checkedName(name: unknown): string | null {
  if (name === null) return null;
  const trimmed = typeof name === 'string' ? name.trim() : undefined;
  if (trimmed === undefined || [...trimmed].length > MAX_NAME_CHARACTERS || /\p{Cc}/u.test(trimmed)) {
    throw invalid(`A name is up to ${MAX_NAME_CHARACTERS} characters.`);
  }
  return trimmed || null;
}

/** An invite's secret, from its link on this server, its path, or the secret alone. */
function inviteSecret({ baseUrl, base64 }: AccountsHost, invite: unknown): string {
  const notAnInvite = () => invalid("That isn't an invite link for this server.");
  if (typeof invite !== 'string') throw notAnInvite();
  let secret = invite.trim();
  if (secret.startsWith(`${INVITE_PATH}#`)) {
    secret = secret.slice(INVITE_PATH.length + 1);
  } else if (secret.includes('/')) {
    let url: URL;
    try {
      url = new URL(secret);
    } catch {
      throw notAnInvite();
    }
    // The scheme may differ behind a TLS proxy, so only the host and port are compared, as for a direct link.
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.host !== new URL(baseUrl).host
      || url.pathname !== INVITE_PATH || url.search !== '' || url.username !== '' || url.password !== '') throw notAnInvite();
    secret = url.hash.slice(1);
  }
  if (!base64urlToBytes(secret, INVITE_SECRET_BYTES, base64)) throw notAnInvite();
  return secret;
}

// What the server answers, checked before it's given.

type Answer = Record<string, unknown>;
/** What the server says of a result: all of it but how it was reached. */
type Said<T extends WithTransport> = Omit<T, 'transport'>;

const isObject = (value: unknown): value is Answer => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRole = (value: unknown): value is AccountRole => value === 'user' || value === 'admin';

function read<T>(value: unknown, shape: { [K in keyof T]: (field: unknown) => boolean }): T {
  if (!isObject(value)) throw notUnderstood();
  const out: Answer = {};
  for (const key of Object.keys(shape) as Array<keyof T & string>) {
    if (!shape[key](value[key])) throw notUnderstood();
    out[key] = value[key];
  }
  return out as T;
}

const isName = (value: unknown) => value === null || typeof value === 'string';
const isTime = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const isNumber = (value: unknown) => typeof value === 'string' && /^[0-9]{16}$/.test(value);
const isBoolean = (value: unknown) => typeof value === 'boolean';

/** The shapes of the server's answers: what each field must be. */
function shapes({ base64 }: AccountsHost) {
  const isToken = (value: unknown) => base64urlToBytes(value, TOKEN_BYTES, base64) !== null;
  const isId = (value: unknown) => base64urlToBytes(value, ID_BYTES, base64) !== null;
  const isSecret = (value: unknown) => base64urlToBytes(value, INVITE_SECRET_BYTES, base64) !== null;
  const session = { role: isRole, name: isName, expiresAt: isTime };
  return {
    session,
    signIn: { token: isToken, ...session },
    newAccount: { number: isNumber, token: isToken, ...session },
    newNumber: { number: isNumber, token: isToken, expiresAt: isTime },
    account: { id: isId, role: isRole, name: isName, disabled: isBoolean, you: isBoolean },
    invite: { id: isId, role: isRole, name: isName, expiresAt: isTime },
    newInvite: { id: isId, secret: isSecret, expiresAt: isTime },
  };
}

interface AccountRequest extends RequestOptions {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  token?: string;
  body?: Answer;
  /** The account or invite the request is about, named in its own header. */
  about?: { what: 'account' | 'invite'; id: string };
  /** The status that says it was done. */
  done: 200 | 201 | 204;
}

/** How long a server's `Retry-After` says to wait, in ms, if it's in whole seconds. */
function waitOf(res: Response): { retryAfterMs: number } | undefined {
  const header = res.headers.get('Retry-After')?.trim() ?? '';
  return /^\d{1,9}$/.test(header) ? { retryAfterMs: Number(header) * 1000 } : undefined;
}

/** The error a refusal means, in core's own words. */
function refusal(res: Response, json: unknown, about: AccountRequest['about']): DropgateError {
  const { code } = errorFromStatus(res.status, json);
  const { status } = res;
  if (code === 'NOT_FOUND') {
    if (about) return new DropgateError({ code, status, message: `The server has no such ${about.what}.` });
    // Every path here is there on a server with accounts on.
    return new DropgateError({
      code: 'CAPABILITY_UNSUPPORTED', status, message: "This server doesn't use accounts.", details: { capability: 'accounts' },
    });
  }
  return new DropgateError({ code, status, details: code === 'RATE_LIMITED' ? waitOf(res) : undefined });
}

/** One request, made once: its answer's JSON, or the error. */
async function request(host: AccountsHost, opts: AccountRequest): Promise<unknown> {
  const { method, path, token, body, about, done, signal, timeoutMs = TIMEOUT_MS } = opts;
  if (signal?.aborted) throw new DropgateError({ code: 'OPERATION_CANCELLED' });
  let answer: Awaited<ReturnType<typeof fetchJson>>;
  try {
    answer = await fetchJson(host.fetchFn, `${host.baseUrl}${API}${path}`, {
      method, timeoutMs, signal,
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(about ? { [about.what === 'account' ? 'Dropgate-Account' : 'Dropgate-Invite']: about.id } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw new DropgateError({ code: 'OPERATION_CANCELLED' });
    const { code, status } = err as DropgateError;
    throw new DropgateError({ code, status });
  }
  if (!answer.res.ok) throw refusal(answer.res, answer.json, about);
  if (answer.res.status !== done) throw notUnderstood();
  return answer.json;
}

/** `client.account`'s calls. */
export function accountApi(host: AccountsHost): AccountApi {
  const shape = shapes(host);
  const { transport } = host;
  return {
    async signIn(opts) {
      const { number, timeoutMs, signal } = opts ?? {};
      const body = { number: accountNumber(number) };
      const said = await request(host, { method: 'POST', path: '/account/sign-in', body, done: 201, timeoutMs, signal });
      return { ...read<Said<AccountSignIn>>(said, shape.signIn), transport };
    },
    async signOut(opts) {
      const { timeoutMs, signal } = opts ?? {};
      await request(host, { method: 'POST', path: '/account/sign-out', token: checkedToken(host, opts?.token), done: 204, timeoutMs, signal });
    },
    async session(opts) {
      const { timeoutMs, signal } = opts ?? {};
      const said = await request(host, { method: 'GET', path: '/account', token: checkedToken(host, opts?.token), done: 200, timeoutMs, signal });
      return { ...read<Said<AccountSession>>(said, shape.session), transport };
    },
    async redeem(opts) {
      const { invite, timeoutMs, signal } = opts ?? {};
      const body = { invite: inviteSecret(host, invite) };
      const said = await request(host, { method: 'POST', path: '/account/redeem', body, done: 201, timeoutMs, signal });
      return { ...read<Said<NewAccount>>(said, shape.newAccount), transport };
    },
    async rotateNumber(opts) {
      const { timeoutMs, signal } = opts ?? {};
      const said = await request(host, { method: 'POST', path: '/account/number', token: checkedToken(host, opts?.token), done: 201, timeoutMs, signal });
      return { ...read<Said<NewAccountNumber>>(said, shape.newNumber), transport };
    },
  };
}

/** `client.admin`'s calls. */
export function adminApi(host: AccountsHost): AdminApi {
  const shape = shapes(host);
  const { transport } = host;
  return {
    async list(opts) {
      const { timeoutMs, signal } = opts ?? {};
      const said = await request(host, { method: 'GET', path: '/admin/accounts', token: checkedToken(host, opts?.token), done: 200, timeoutMs, signal });
      if (!isObject(said) || !Array.isArray(said.accounts) || !Array.isArray(said.invites)) throw notUnderstood();
      return {
        accounts: said.accounts.map((account) => read<ServerAccount>(account, shape.account)),
        invites: said.invites.map((invite) => read<ServerInvite>(invite, shape.invite)),
        transport,
      };
    },
    async invite(opts) {
      const { timeoutMs, signal } = opts ?? {};
      const token = checkedToken(host, opts?.token);
      const body = { role: checkedRole(opts.role), name: checkedName(opts.name ?? null) };
      const said = await request(host, { method: 'POST', path: '/admin/invites', token, body, done: 201, timeoutMs, signal });
      const { id, secret, expiresAt } = read<{ id: string; secret: string; expiresAt: number }>(said, shape.newInvite);
      return { id, link: `${host.baseUrl}${INVITE_PATH}#${secret}`, expiresAt, transport };
    },
    async revokeInvite(opts) {
      const { timeoutMs, signal } = opts ?? {};
      const token = checkedToken(host, opts?.token);
      const about = { what: 'invite', id: checkedId(host, opts.id, 'invite') } as const;
      await request(host, { method: 'DELETE', path: '/admin/invite', token, about, done: 204, timeoutMs, signal });
    },
    async update(opts) {
      const { timeoutMs, signal } = opts ?? {};
      const token = checkedToken(host, opts?.token);
      const about = { what: 'account', id: checkedId(host, opts.id, 'account') } as const;
      const { name, role, disabled } = opts;
      if (name === undefined && role === undefined && disabled === undefined) throw invalid('Changing an account needs a name, role or disabled.');
      if (disabled !== undefined && typeof disabled !== 'boolean') throw invalid('disabled is true or false.');
      const body = {
        ...(name !== undefined ? { name: checkedName(name) } : {}),
        ...(role !== undefined ? { role: checkedRole(role) } : {}),
        ...(disabled !== undefined ? { disabled } : {}),
      };
      const said = await request(host, { method: 'PATCH', path: '/admin/account', token, about, body, done: 200, timeoutMs, signal });
      return { ...read<ServerAccount>(said, shape.account), transport };
    },
    async remove(opts) {
      const { timeoutMs, signal } = opts ?? {};
      const token = checkedToken(host, opts?.token);
      const about = { what: 'account', id: checkedId(host, opts.id, 'account') } as const;
      await request(host, { method: 'DELETE', path: '/admin/account', token, about, done: 204, timeoutMs, signal });
    },
  };
}
