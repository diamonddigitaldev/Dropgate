import type { Outcome } from './outcome.js';
import type { OperationHandle } from './operation.js';
import type { PausedBy } from './pause.js';
import type { UploadSource } from './source.js';
import type { DownloadSinkOption } from './sink.js';
import type { Transport } from './transport.js';
import type { ProtocolName, ProtocolVersion } from './version.js';
import type { CredentialProvider } from './credentials.js';

/**
 * Server upload capabilities returned from the server info endpoint.
 */
export interface UploadCapabilities {
  /** Whether hosted uploads are enabled on the server. */
  enabled: boolean;
  /** Maximum file size in megabytes (0 = unlimited). */
  maxSizeMB?: number;
  /** Maximum file lifetime in hours (0 = unlimited). */
  maxLifetimeHours?: number;
  /** Maximum downloads before file is deleted (0 = unlimited). */
  maxFileDownloads?: number;
  /** Whether end-to-end encryption is supported. */
  e2ee?: boolean;
  /** Expected upload chunk size in bytes (server-configured). */
  chunkSize?: number;
  /**
   * How long the server holds a paused upload or download, in minutes: 0 when
   * it has pausing turned off, and then nothing can pause.
   */
  maxPauseMinutes?: number;
  /**
   * Whether an upload needs a credential, which the client's `auth` provider
   * is asked for. A server that doesn't say needs none, and is sent none.
   */
  credentialRequired?: boolean;
}

/**
 * The server's direct transfer capabilities: `/api/info`'s `capabilities.p2p`.
 */
export interface DirectCapabilities {
  /** Whether direct transfers are on on the server. */
  enabled: boolean;
  /** The STUN servers it offers for WebRTC connectivity (none when its operator turned STUN off). */
  iceServers?: RTCIceServer[];
  /**
   * How many letters of a code find its transfer on the server: 2, or 3 on a
   * server set for more transfers at once; 0 when it gives no codes (links only).
   * A code is always four letters and four digits.
   */
  codeLetters?: number;
  /**
   * Whether a direct send needs a credential to open its transfer, which the
   * client's `auth` provider is asked for. Receiving never needs one.
   */
  credentialRequired?: boolean;
}

/**
 * Server Web UI capabilities.
 */
export interface WebUICapabilities {
  /** Whether the Web UI is enabled on the server. */
  enabled: boolean;
}

/**
 * Server accounts capabilities. With accounts on, uploading and starting a
 * direct transfer need a sign-in (`credentialRequired`).
 */
export interface AccountsCapabilities {
  /** Whether the server uses accounts. */
  enabled: boolean;
  /** Whether its Web UI has the page admins manage accounts on. */
  webAdmin?: boolean;
}

/**
 * Combined server capabilities object.
 */
export interface ServerCapabilities {
  /** Hosted upload capabilities. */
  upload?: UploadCapabilities;
  /** Direct transfer capabilities. */
  p2p?: DirectCapabilities;
  /** Web UI capabilities. */
  webUI?: WebUICapabilities;
  /** Accounts capabilities. */
  accounts?: AccountsCapabilities;
}

/**
 * Server information returned from the /api/info endpoint.
 */
export interface ServerInfo {
  /** Display name of the server. */
  name?: string;
  /** The server's own version, for display: compatibility depends on `protocols`, never on this. */
  version: string;
  /**
   * The protocol versions the server speaks. A server without them is older
   * than Dropgate 4, and works with no v4 client.
   */
  protocols?: Partial<Record<ProtocolName, ProtocolVersion>>;
  /** Server capabilities. */
  capabilities?: ServerCapabilities;
}

/**
 * Base progress event with common fields for all transfer operations.
 * Provides a consistent interface for upload, download, and direct transfer progress tracking.
 */
export interface BaseProgressEvent {
  /** Completion percentage (0-100). */
  percent: number;
  /** Bytes processed so far (sent, received, or uploaded). */
  processedBytes: number;
  /** Total bytes expected (may be 0 if unknown). */
  totalBytes: number;
}

/** The step an upload is on. */
export type UploadPhase =
  | 'server-info' | 'server-compat' | 'crypto' | 'init' | 'file-start' | 'chunk'
  | 'file-complete' | 'complete' | 'retry-wait' | 'retry' | 'done';

/**
 * Where an upload is: what `handle.snapshot` holds and `subscribe()` gives.
 * It never holds a file name or a key; `fileIndex` says which of the files
 * given it's on.
 */
export interface UploadSnapshot {
  /** One of the steps while it runs, then its outcome's status. */
  status: UploadStatus;
  /** The step it's on. `done` once it has completed; a cancelled or failed upload keeps the step it stopped at. */
  phase: UploadPhase;
  /** What it's doing, for people (such as "Uploading chunk 2 of 5…"). Never a file name. */
  text: string;
  /** Completion percentage (0-100). */
  percent: number;
  /** Bytes of the files sent and accepted so far. */
  processedBytes: number;
  /** Bytes of all the files together. */
  totalBytes: number;
  /** Which file it's on (0-based), for an upload of several files. */
  fileIndex?: number;
  /** How many files, for an upload of several files. */
  totalFiles?: number;
  /** Which chunk of the current file it's on (0-based). */
  chunkIndex?: number;
  /** How many chunks the current file has. */
  totalChunks?: number;
  /**
   * Whether `pause()` can be called now. False until the server has taken the upload,
   * while a pause or resume is settling, once it's finishing or has ended, and
   * on a server with pausing turned off (its `maxPauseMinutes` is 0). True
   * while paused: pausing again asks the server again, which holds the upload
   * from then only if a chunk has reached it since its last pause.
   */
  canPause: boolean;
  /** Who paused it, while it's paused: always `'self'` for an upload. `null` while it isn't paused. */
  pausedBy: PausedBy | null;
  /**
   * When it ends unless something changes, in milliseconds since 1970: while
   * paused, when the server stops holding it; while reconnecting, when the
   * server stops waiting for it. `null` while neither.
   */
  deadline: number | null;
  /** How the client reaches its server. */
  transport: Transport;
}

/** One file of a hosted upload: its name and its size in bytes. */
export interface HostedFile {
  /** The file's name, as it was sent (decrypted, for an encrypted upload). */
  name: string;
  /** The file's size in bytes. */
  size: number;
}

/**
 * What a completed upload gives: its link, and the manage token that deletes
 * it. Keep the token where only this upload's sender can use it: it's never in
 * a snapshot, an error, a log or a link.
 */
export interface UploadResult {
  /** The link: `https://<server>/<id>`, and for an encrypted upload `#` and its secret. */
  downloadUrl: string;
  /** The upload's ID on the server: the link's path. */
  id: string;
  /**
   * The manage token, which only this upload's sender has: 32 random bytes,
   * URL-safe base64. The server keeps only its SHA-256.
   */
  manageToken: string;
  /** The files uploaded, in order. */
  files: HostedFile[];
  /** How the client reached its server. */
  transport: Transport;
}

/** How an upload ended: `completed` with its UploadResult, `cancelled`, or `failed`. */
export type UploadOutcome = Outcome<UploadResult>;

/** Where an upload is: one of the steps while it runs (or `paused`), then its outcome's status. */
export type UploadStatus = 'initializing' | 'uploading' | 'paused' | 'completing' | Outcome<unknown>['status'];

/**
 * The handle `client.hosted.upload()` gives: the upload's one outcome as
 * `result`, where it is as `snapshot` and through `subscribe()`, and `cancel()`.
 */
export type UploadHandle = OperationHandle<UploadResult, UploadSnapshot>;

/**
 * Whether this client and the server speak one protocol's versions that work
 * together: the same major. A different minor still works, with only what the
 * older of the two has.
 */
export interface ProtocolCompatibility {
  /** Whether they work together. */
  compatible: boolean;
  /** The version this client speaks. */
  client: ProtocolVersion;
  /** The version the server speaks, or null if it doesn't say (it's older than Dropgate 4). */
  server: ProtocolVersion | null;
  /**
   * Which side needs updating, when they don't work together: `server` if
   * the server is the older, `client` if this client is.
   */
  update?: 'client' | 'server';
  /** What it means, for people: which side needs updating, or that it's fine. */
  message: string;
}

/**
 * Result of a client/server compatibility check: each protocol on its own,
 * because a server can work for hosted transfers and not for direct ones.
 */
export interface CompatibilityResult {
  /** Hosted transfers (DGUP): uploads, downloads, metadata and links. */
  dgup: ProtocolCompatibility;
  /** Direct transfers (DGDTP). */
  dgdtp: ProtocolCompatibility;
  /** The server's own version, for display only. */
  serverVersion: string;
}

/**
 * Result of resolving a share target (code or URL).
 */
export interface ShareTargetResult {
  /** Whether the share target is valid. */
  valid: boolean;
  /** Type of share target (e.g., 'p2p', 'file'). */
  type?: string;
  /**
   * Where to open it, as a path on the server (e.g. '/<id>', '/b/<id>', '/p2p#<secret>').
   * A typed code is '/p2p#<code>', read by that page and never sent to the server;
   * an older version's '/p2p/<code>' link is its own path, which a Dropgate 4 server
   * answers with its older-version page.
   * When a pasted link carried a key after its #, the key is on the end of this
   * path; it was never sent to the server.
   */
  target?: string;
  /** Reason for invalidity if not valid. */
  reason?: string;
  /** How the client reached its server. */
  transport: Transport;
}

/**
 * Fetch function type compatible with the standard fetch API.
 * @param input - The URL or Request object to fetch.
 * @param init - Optional fetch configuration.
 * @returns A Promise that resolves to a Response.
 */
export type FetchFn = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

/**
 * Base64 adapter for environment-agnostic encoding/decoding.
 * Allows the library to work in both browser and Node.js environments.
 */
export interface Base64Adapter {
  /** Encode bytes to a base64 string. */
  encode(bytes: Uint8Array): string;
  /** Decode a base64 string to bytes. */
  decode(b64: string): Uint8Array;
}

/**
 * Options for constructing a DropgateClient instance.
 */
export interface DropgateClientOptions {
  /**
   * Server URL string (e.g. 'https://drop.example.com') or ServerTarget object.
   * Required. An address without a scheme is `https://`. A plain `http://`
   * one is only used as it is: it's never tried over HTTPS, and an
   * `https://` one is never retried over HTTP.
   */
  server: string | ServerTarget;
  /**
   * Allows a server on plain `http://` on another machine, which isn't secure:
   * anyone on the network between can read and change what's sent. Without
   * it, such a server is refused with INSECURE_TRANSPORT_NOT_ALLOWED before
   * any request is made. `http://` to this machine (`localhost`, `127.0.0.1`,
   * `[::1]`) is secure, and needs no opt-in. Default: false. With it, every
   * snapshot, result and error says `transport.secure: false`, and
   * `client.server.on('insecure-transport')` fires on connecting: tell the
   * people using it.
   */
  allowInsecure?: boolean;
  /**
   * The app using core, such as `{ name: 'Dropgate Client', version: '4.0.0' }`.
   * For display and local logs only: it's never sent anywhere, and
   * compatibility never depends on it.
   */
  appInfo?: AppInfo;
  /** Upload chunk size in bytes (default: 5MB). */
  chunkSize?: number;
  /** Custom fetch implementation (uses global fetch by default). */
  fetchFn?: FetchFn;
  /**
   * Gives a credential for an operation the server says needs one (an upload,
   * where `/api/info` has `capabilities.upload.credentialRequired`, or a
   * direct send, where it has `capabilities.p2p.credentialRequired`), as
   * `{ token }` or `null`. It's asked once as each such operation starts, and
   * once more if the server says its credential has expired; it's never asked
   * for anything else, and without it nothing is sent. The token
   * goes only to this client's server: for an upload only as
   * `Authorization: Bearer <token>`, for a direct send only in the message
   * that opens its transfer on the server. It never appears in a link,
   * snapshot, result, error or URL.
   */
  auth?: CredentialProvider;
  /** Custom base64 encoder/decoder. */
  base64?: Base64Adapter;
  /**
   * Lowers the most this client receives on a browser page with no secure
   * context (`INSECURE_RECEIVE_LIMIT`, 10⁹ bytes): a whole number of bytes,
   * from 1 to that. It can't be raised: anything else is INVALID_ARGUMENT.
   * Where there's a secure context, or none to ask (Node, Electron's main
   * process), nothing is limited. `client.receiveLimit` says what's in force.
   */
  insecureReceiveLimit?: number;
  /**
   * The URL of core's crypto worker script, `dropgate-core-worker.js` from
   * this package's `dist/`, served by your own site. Where core uses its
   * JavaScript crypto (a page with no secure context) and `Worker` exists,
   * every hosted upload's chunk is sealed and hashed and every download's
   * chunk opened in that worker, so the page's thread stays free. With WebCrypto it's never
   * used. A worker that can't start or stops part-way leaves the chunks to
   * this thread, with a turn for the page between them. A string or a URL;
   * anything else is INVALID_ARGUMENT.
   */
  cryptoWorker?: string | URL;
  /**
   * Direct transfers' settings, for every send and receive this client makes;
   * each `send()` and `receive()` can override any of them. Checked here:
   * INVALID_ARGUMENT for a value outside its range.
   */
  direct?: DirectOptions;
  /**
   * The `RTCPeerConnection` class direct transfers use. Browsers and Electron
   * have one, used when this is left out; in Node, pass a library's, such as
   * werift's or node-datachannel's (`node-datachannel/polyfill`). A direct
   * transfer with none is RUNTIME_UNSUPPORTED.
   */
  RTCPeerConnection?: DirectPeerConnectionClass;
}

/**
 * A W3C `RTCPeerConnection` class, as a direct transfer takes it: the
 * browser's, or a Node library's.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DirectPeerConnectionClass = new (configuration: { iceServers: Array<{ urls: string | string[] }> }) => any;

/**
 * Direct transfers' settings: client-wide, or for one transfer. Each side
 * applies its own and tells the other as they connect.
 */
export interface DirectOptions {
  /**
   * How long the transfer may stay paused, by either side, before this device
   * ends it (`PAUSE_LIMIT`): `null` for no limit (the default), or a whole
   * number of seconds from one minute to one week, in milliseconds
   * (60,000 to 604,800,000). Both devices show the earlier of their two limits.
   */
  pauseLimitMs?: number | null;
  /**
   * How long a dropped connection may be recovered for: a whole number of
   * seconds from 10 seconds to an hour, in milliseconds (10,000 to
   * 3,600,000); 2 minutes by default. Each device tells the other its own; a
   * transfer still reconnecting after the smaller of the two, from when it
   * turned reconnecting (or, on the receiver, from a resume's new connection
   * since), ends `RECOVERY_EXHAUSTED`.
   */
  reconnectWindowMs?: number;
  /**
   * Whether to use the server's STUN servers to find a route between two
   * networks (the default, true). False gives the connection no ICE servers
   * at all: nothing is sent to a STUN server, and the two devices must reach
   * each other directly, as on one network.
   */
  stun?: boolean;
}

/** The app using core, for display and local logs. */
export interface AppInfo {
  /** The app's name. */
  name: string;
  /** The app's version. */
  version?: string;
}

/**
 * Common server target options specifying the server to connect to.
 */
export interface ServerTarget {
  /** Server hostname (e.g., 'drop.example.com'). */
  host: string;
  /** Server port number (omit for default 80/443). */
  port?: number;
  /** Whether to use HTTPS (default: true). */
  secure?: boolean;
}

/**
 * Options for `client.hosted.upload()`: one or more files to upload to the
 * server. One file is uploaded on its own; several are uploaded as a bundle.
 */
export interface UploadOptions {
  /** File(s) to upload: FileSources, or browser `File`s or `Blob`s, one or an array. */
  files: UploadSource | UploadSource[];
  /** File lifetime in milliseconds (0 = unlimited, where the server allows it). */
  lifetimeMs: number;
  /** Whether to encrypt the file(s) with E2EE. Defaults to true if server supports E2EE. */
  encrypt?: boolean;
  /** Override filenames sent to the server, keyed by file index. */
  filenameOverrides?: Record<number, string>;
  /** Max downloads before file/bundle is deleted (0 = unlimited). */
  maxDownloads?: number;
  /**
   * An AbortSignal that also cancels the upload. Aborting it cancels the upload
   * as its handle's cancel() would, with the outcome `cancelled`, `by: 'signal'`.
   */
  signal?: AbortSignal;
  /** Timeout settings for various upload phases. */
  timeouts?: {
    /** Timeout for fetching server info (default: 5000ms). */
    serverInfoMs?: number;
    /** Timeout for upload initialization (default: 15000ms). */
    initMs?: number;
    /** Timeout for each chunk upload (default: 60000ms). */
    chunkMs?: number;
    /** Timeout for upload completion (default: 30000ms). */
    completeMs?: number;
  };
  /**
   * How a chunk, or the finish, is retried when it gets no answer (the
   * network, or a timeout) or a 408, 429 or 5xx other than 507. By default
   * it's retried until the server stops waiting for the upload (5 minutes
   * after its last answer); any other error fails the upload at once.
   */
  retry?: RetryOptions;
}

/** How an operation retries what can recover. */
export interface RetryOptions {
  /** At most this many retries of one request (default: no limit, until the server stops waiting). */
  retries?: number;
  /** The first backoff in milliseconds, doubled for each retry after it, with jitter (default: 1000ms). */
  backoffMs?: number;
  /** The longest backoff in milliseconds (default and most: 30000ms). A server's `Retry-After` is waited instead. */
  maxBackoffMs?: number;
}

/**
 * Options for a request that isn't an operation: connecting, asking for the
 * server's info, resolving a link, or reading an upload's metadata.
 */
export interface RequestOptions {
  /** Request timeout in milliseconds (default: 5000ms). */
  timeoutMs?: number;
  /** AbortSignal to cancel the request. */
  signal?: AbortSignal;
}

/**
 * Options for `client.hosted.validate()`: checking an upload against a server's limits before it starts.
 */
export interface ValidateUploadOptions {
  /** File(s) to validate. */
  files: UploadSource | UploadSource[];
  /** Requested file lifetime in milliseconds. */
  lifetimeMs: number;
  /** Whether encryption will be used. Defaults to true if server supports E2EE. */
  encrypt?: boolean;
  /** Server info containing capabilities to validate against. */
  serverInfo: ServerInfo;
}

/**
 * Which hosted upload: one by its `id`, with the `secret` from its link (after
 * the #) if it's encrypted. One file and several are named alike.
 */
export interface HostedTarget {
  /** The upload's ID: its link's path. */
  id: string;
  /** What's after the # in an encrypted upload's link. It never leaves this device. */
  secret?: string;
}

/** Options for `client.hosted.metadata()`. */
export type MetadataOptions = HostedTarget & RequestOptions;

/** Options for `client.hosted.open()`. */
export type OpenOptions = HostedTarget & RequestOptions;

/** What `client.hosted.metadata()` gives: the same shape for one file or several. */
export interface UploadMetadata {
  /** `file` for one file, `bundle` for several. */
  kind: 'file' | 'bundle';
  /** The upload's ID on the server. */
  id: string;
  /** Whether it's end-to-end encrypted. */
  encrypted: boolean;
  /** Its files, in order, with their names decrypted and their sizes as they'll be downloaded. */
  files: HostedFile[];
  /** The files' sizes added up, in bytes. */
  totalSize: number;
  /** How the client reached its server. */
  transport: Transport;
}

/** The step a download is on. */
export type DownloadPhase =
  | 'server-info' | 'server-compat' | 'metadata' | 'file-start' | 'downloading' | 'complete' | 'done';

/** Where a download is: one of the steps while it runs (or `paused`), then its outcome's status. */
export type DownloadStatus = 'initializing' | 'downloading' | 'paused' | 'completing' | Outcome<unknown>['status'];

/**
 * Where a download is: what `handle.snapshot` holds and `subscribe()` gives.
 * Like an upload's, it never holds a file name or a key; `fileIndex` says
 * which of a bundle's files it's on.
 */
export interface DownloadSnapshot {
  /** One of the steps while it runs, then its outcome's status. */
  status: DownloadStatus;
  /** The step it's on. `done` once it has completed; a cancelled or failed download keeps the step it stopped at. */
  phase: DownloadPhase;
  /** What it's doing, for people (such as "Downloading file 2 of 3…"). Never a file name. */
  text: string;
  /** Completion percentage (0-100). */
  percent: number;
  /** Bytes written to the sink so far. */
  processedBytes: number;
  /** Bytes of all the files together, once the metadata is in (0 until then). */
  totalBytes: number;
  /** Which file it's on (0-based), for a bundle. */
  fileIndex?: number;
  /** How many files, for a bundle. */
  totalFiles?: number;
  /**
   * Whether `pause()` can be called now. False until the server has given it its lease,
   * while a pause or resume is settling, once it's finishing or has ended, and
   * on a server with pausing turned off (its `maxPauseMinutes` is 0). True
   * while paused, since pausing again renews the server's deadline.
   */
  canPause: boolean;
  /** Who paused it, while it's paused: always `'self'` for a download. `null` while it isn't paused. */
  pausedBy: PausedBy | null;
  /**
   * When it ends unless something changes, in milliseconds since 1970: while
   * paused, when the server stops holding it; while reconnecting, when the
   * server stops waiting for it. `null` while neither.
   */
  deadline: number | null;
  /** How the client reaches its server. */
  transport: Transport;
}

/**
 * What a download writes, and how: for `client.hosted.download()`, and for an
 * opened upload's `download()`.
 */
export interface DownloadSinkOptions {
  /**
   * Where the bytes go: a sink, or a function giving one for each file as it
   * starts (it's told the file's name and size). Required. A single file takes
   * either; several files as a ZIP (`asZip`) take a sink, and several files
   * apart take a function.
   */
  sink: DownloadSinkOption;
  /**
   * For an upload of several files: which to download, by their index in its
   * list of files, each once (all of them if left out). They're written in
   * the list's order. Only the chunks holding them are asked for.
   */
  files?: number[];
  /** For several files: write them into one ZIP archive, to the one sink. */
  asZip?: boolean;
  /**
   * An AbortSignal that also cancels the download. Aborting it cancels the
   * download as its handle's cancel() would, with the outcome `cancelled`, `by: 'signal'`.
   */
  signal?: AbortSignal;
  /**
   * How long each wait may take, in milliseconds: for each request's answer,
   * and then for each file's next bytes (default: 60000ms; 0 for none). A big
   * file never times out for taking long, only if it stalls, and time spent
   * writing to the sink never counts.
   */
  timeoutMs?: number;
  /**
   * How a download that's cut off, or stalls past `timeoutMs`, is continued:
   * it asks for the rest under the same lease, from the next whole chunk. By
   * default it keeps trying until the server stops holding the lease (5
   * minutes after its last bytes).
   */
  retry?: RetryOptions;
}

/**
 * Options for `client.hosted.download()`: an upload by `id`, with its
 * `secret` if it's encrypted, and the sink its bytes are written to.
 */
export type DownloadOptions = HostedTarget & DownloadSinkOptions;

/**
 * An upload opened with `client.hosted.open()`, as a download page holds it
 * while it's open: its metadata, read with no lease, and downloads of it, all
 * under one lease, so they count as one download however many there are.
 * The lease is taken at its first download, renewed every 2 minutes while it's
 * open, and released by `close()`. Printed, logged or serialised, it shows
 * nothing of the secret or the lease.
 */
export interface OpenedUpload {
  /** What the server holds about the upload, with its files' names opened. */
  readonly metadata: UploadMetadata;
  /**
   * Downloads the upload, or some of its files, into `sink`, under the opened
   * upload's one lease. Gives the download's handle at once, as
   * `client.hosted.download()` does.
   * @throws {DropgateError} INVALID_ARGUMENT, before a download starts, once it has been closed, or
   * for a sink or files list it can't use.
   */
  download(opts: DownloadSinkOptions): DownloadHandle;
  /**
   * Closes it: cancels its downloads still running, and releases its lease,
   * which then counts as one download if it sent anything. Calling it again
   * does nothing. A page calls it on `pagehide`.
   */
  close(): Promise<void>;
}

/** Options for `client.hosted.delete()`: the upload, and the manage token its upload gave. */
export interface DeleteOptions extends RequestOptions {
  /** The upload's ID, from the completed upload's `id`. */
  id: string;
  /** The completed upload's `manageToken`. It's sent only in the `Dropgate-Manage-Token` header. */
  manageToken: string;
}

/**
 * What a completed download gives.
 */
export interface DownloadResult {
  /** The file's name, decrypted if it was encrypted (for one file). */
  filename?: string;
  /** The files' names, decrypted if they were encrypted (for several). */
  filenames?: string[];
  /** Bytes written to the sink, across all the files. */
  receivedBytes: number;
  /** Whether the file(s) were encrypted. */
  wasEncrypted: boolean;
  /** How the client reached its server. */
  transport: Transport;
}

/** How a download ended: `completed` with its DownloadResult, `cancelled`, or `failed`. */
export type DownloadOutcome = Outcome<DownloadResult>;

/**
 * The handle `client.hosted.download()` gives: the download's one outcome as
 * `result`, where it is as `snapshot` and through `subscribe()`, and `cancel()`.
 */
export type DownloadHandle = OperationHandle<DownloadResult, DownloadSnapshot>;

/** Options for `client.direct.send()`: the files, and how they can be reached. */
export interface DirectSendOptions {
  /** File(s) to send: FileSources, or browser `File`s or `Blob`s, one or an array. Empty files are sent too. */
  files: UploadSource | UploadSource[];
  /**
   * Whether to ask the server for a short code as well as the link (default
   * true). The link always works; a code may not be free at once (the
   * snapshot's `code` is then `unavailable`, and one comes when it frees).
   */
  code?: boolean;
  /** An AbortSignal that also cancels the send, as its handle's cancel() would, `by: 'signal'`. */
  signal?: AbortSignal;
  /** This send's direct settings, over the client's. */
  direct?: DirectOptions;
}

/**
 * Options for `client.direct.receive()`: the sender's link or code (one of
 * the two), and how to receive.
 */
export type DirectReceiveOptions = ({ link: string; code?: undefined } | { code: string; link?: undefined }) & {
  /** An AbortSignal that also cancels the receive, as its handle's cancel() would, `by: 'signal'`. */
  signal?: AbortSignal;
  /** This receive's direct settings, over the client's. */
  direct?: DirectOptions;
};

/** Whether a direct send has a code to show: one is `ready`, none is free yet (`unavailable`), or none was asked for (`off`). */
export type DirectCodeState = 'ready' | 'unavailable' | 'off';

/**
 * Where a direct send is: one of the steps while it runs (or `paused`, or
 * `reconnecting` while a dropped connection is being recovered), then its
 * outcome's status.
 */
export type DirectSendStatus =
  | 'waiting' | 'connecting' | 'offered' | 'transferring' | 'paused' | 'reconnecting' | 'finalising' | Outcome<unknown>['status'];

/**
 * Where a direct receive is: one of the steps while it runs (or `paused`,
 * or `reconnecting` while a dropped connection is being recovered), then its
 * outcome's status.
 */
export type DirectReceiveStatus = 'connecting' | 'offered' | 'transferring' | 'paused' | 'reconnecting' | 'finalising' | Outcome<unknown>['status'];

/** What every direct transfer's snapshot has. Never the link, the code, a secret or a file name. */
export interface DirectSnapshot {
  /** What it's doing, for people (such as "Paused by both of you."). Never a link, a code or a file name. */
  text: string;
  /** Completion percentage (0-100), from the bytes the receiver has written. */
  percent: number;
  /** Bytes the receiver has written to its sink so far. */
  processedBytes: number;
  /** Bytes of all the files together (0 on the receiving side until the offer is in). */
  totalBytes: number;
  /** Which file it's on (0-based). */
  fileIndex: number;
  /** How many files (0 on the receiving side until the offer is in). */
  totalFiles: number;
  /** Whether reading the files (sending) or saving them (receiving) has been stuck for 30 s: at 2 minutes it fails. */
  stalled: boolean;
  /** Whether `pause()` can be called now: from the receiver's acceptance until all the data has been sent. */
  canPause: boolean;
  /**
   * Who holds it while it's paused: this device (`self`), the other
   * (`peer`), or both. `null` while it isn't paused. While it's
   * `reconnecting`, still who holds it.
   */
  pausedBy: PausedBy | null;
  /**
   * When the transfer ends unless something changes, in milliseconds since
   * 1970. While paused with a pause limit set on either device: when it ends
   * unless both resume first (the earlier of the two limits, so both devices
   * show the same). While `reconnecting`: when the reconnect window runs out,
   * or the pause limit's if that's sooner. `null` otherwise.
   */
  deadline: number | null;
  /**
   * While `reconnecting`: whether the other device has left the server too
   * (its rendezvous socket closed), so this side is waiting for it to come
   * back. Only a hint for the words: it changes nothing. `false` otherwise.
   */
  peerAway: boolean;
  /** How the client reaches its server. */
  transport: Transport;
}

/**
 * Where a direct send is: what `handle.snapshot` holds and `subscribe()`
 * gives. `paused` while either device holds it; `reconnecting` while a drop
 * is being recovered (whoever holds it). Read `share()` again when
 * `code` changes.
 */
export interface DirectSendSnapshot extends DirectSnapshot {
  status: DirectSendStatus;
  /** Whether there's a code to show: `ready`, `unavailable` while none is free (or the next is coming), `off`. */
  code: DirectCodeState;
  /**
   * How the last try by code ended: the code was `wrong`; its connection
   * `failed`, whether or not the code had been checked; or the receiver
   * `connected`, and may have left since. `null` before the first, while one
   * is connecting, and once a code has lapsed with nobody trying it (this
   * device was asleep, say). A code is used once however the try ends, so a
   * new code alone doesn't mean the last one was typed wrong.
   */
  lastCodeTry: 'wrong' | 'failed' | 'connected' | null;
}

/**
 * Where a direct receive is: what `handle.snapshot` holds and `subscribe()`
 * gives. `paused` while either device holds it; `reconnecting` while a drop
 * is being recovered (whoever holds it).
 */
export interface DirectReceiveSnapshot extends DirectSnapshot {
  status: DirectReceiveStatus;
}

/** What a completed direct transfer gives, on each side. */
export interface DirectResult {
  /** `saved` once the receiver had every file closed in its sink; `handed-off` when its sink handed them to a browser to save. */
  assurance: 'saved' | 'handed-off';
  /** How many files went. */
  files: number;
  /** Bytes of all the files together. */
  totalBytes: number;
  /** How the client reached its server. */
  transport: Transport;
}

/** How a direct transfer ended: `completed` with its DirectResult, `cancelled`, or `failed`. */
export type DirectOutcome = Outcome<DirectResult>;

/** What a direct send's sender shares: the link, and the code if there is one. */
export interface DirectShare {
  /** `https://<server>/p2p#<secret>`: null once a receiver has accepted, or the send has ended. */
  link: string | null;
  /** Such as `ABCD-1234`: null when none is free or none was asked for, and once a receiver has accepted. */
  code: string | null;
}

/** The handle `client.direct.send()` gives. */
export interface DirectSendHandle extends OperationHandle<DirectResult, DirectSendSnapshot> {
  /**
   * The link and code to give the receiver, as they are now. The code
   * changes after anyone tries it, right or wrong, and when one frees after
   * none was: read this again when the snapshot's `code` changes.
   */
  share(): DirectShare;
}

/** One file a direct sender offers: its name, size, and media type (advice only: check what arrives). */
export interface DirectOfferedFile {
  readonly name: string;
  readonly size: number;
  readonly type: string;
}

/** What a direct sender offers: its files in order, and their total size. */
export interface DirectOffer {
  readonly files: readonly DirectOfferedFile[];
  readonly totalSize: number;
  /**
   * Whether the total is over `client.receiveLimit`: then core has already
   * refused it, the sender told (it ends RECEIVER_LIMIT), and this receive
   * ends RECEIVE_TOO_LARGE, so there's nothing to accept.
   */
  readonly tooLarge: boolean;
}

/** Options for a direct receive's `accept()`: where the files go. */
export interface DirectAcceptOptions {
  /**
   * Where the files go: one sink, or a function giving one for each file as
   * it starts (it's told the file's name and size). Required. One file takes
   * either; several files apart take a function; several as a ZIP (`asZip`)
   * take one sink.
   */
  sink: DownloadSinkOption;
  /** Every file into one ZIP archive, written to the one sink. */
  asZip?: boolean;
  /**
   * The sink hands the files to a browser to save (as StreamSaver does), so
   * the transfer can't know they were saved: both sides' result says
   * `handed-off`, never `saved`.
   */
  handOff?: boolean;
}

/** The handle `client.direct.receive()` gives. */
export interface DirectReceiveHandle extends OperationHandle<DirectResult, DirectReceiveSnapshot> {
  /**
   * The sender's files, once connected and the whole list is in and checked:
   * the only place their names are given. Rejects if the transfer ends first.
   * An offer over `client.receiveLimit` resolves with `tooLarge: true`, as the
   * receive ends RECEIVE_TOO_LARGE.
   */
  offer(): Promise<DirectOffer>;
  /**
   * Accepts the offer into `sink`, once it's in. The sender is told, and the
   * files start. Resolves once accepted.
   * @throws {DropgateError} (rejects) INVALID_ARGUMENT, with nothing sent, for no sink, one without
   * write() and close(), several files apart into one sink, a second accept() or decline(), or once
   * it has ended; OUTPUT_WRITE_FAILED if the sink can't be had (the receive fails too).
   */
  accept(opts: DirectAcceptOptions): Promise<void>;
  /**
   * Declines the offer, as soon as the two devices are connected (the list of
   * files needn't be in yet): the sender is told, and this receive ends
   * cancelled, `by: 'self'` (the sender's `by: 'peer'`, `declined: true`).
   * @throws {DropgateError} (rejects) INVALID_ARGUMENT after accept() or decline(), or once it has ended.
   */
  decline(): Promise<void>;
}
