// Client
export { DropgateClient } from './client/DropgateClient.js';
export { INSECURE_RECEIVE_LIMIT } from './constants.js';
export { DIRECT_LIMITS } from './client/direct.js';
export type {
  HostedApi, DirectApi, LinksApi, ServerApi, ServerConnection, ServerInfoResult, InsecureTransportEvent,
} from './client/DropgateClient.js';

// Versions, and how the server is reached
export type { ProtocolName, ProtocolVersion, Protocols } from './version.js';
export type { Transport } from './transport.js';

// Standalone helpers, by what they're for
export { sources, lifetime, sizes, filenames, codes, hosts, zip } from './helpers.js';

// A transfer's speed, and when it ends
export { TransferStats, formatEta } from './transfer-stats.js';
export type { TransferProgress, TransferSpeed } from './transfer-stats.js';

// Credentials, for a server that needs one to accept an upload
export type { CredentialProvider, Credential, CredentialRequest, CredentialOperation } from './credentials.js';

// Accounts, on a server that uses them
export type {
  AccountApi, AdminApi, AccountRole, AccountSession, AccountSignIn, NewAccount, NewAccountNumber, ServerAccount, UpdatedAccount, ServerInvite, NewInvite, AccountsList,
  SignInOptions, TokenOptions, RedeemOptions, InviteOptions, RevokeInviteOptions, UpdateAccountOptions, RemoveAccountOptions,
} from './client/accounts.js';

// Errors
export { DropgateError, ERROR_CODES } from './errors.js';
export type { DropgateErrorOptions, DropgateErrorCode, ErrorOrigin } from './errors.js';

// Outcomes and cancellation
export type { Outcome, CompletedOutcome, CancelledOutcome, FailedOutcome } from './outcome.js';
export type { Cancellation, CancelledBy } from './cancel.js';

// Operation handles, and client.operations
export type { OperationHandle, OperationKind } from './operation.js';
export type { PausedBy } from './pause.js';
export type { Operations, OperationInfo } from './operations.js';

// File sources, and download sinks
export type { FileSource, BlobLike, UploadSource, FileHandleLike } from './source.js';
export type { DownloadSink, DownloadSinkOption, DownloadFileInfo } from './sink.js';
export type { StreamingZipWriter } from './zip/stream-zip.js';

// Types
export type {
  UploadCapabilities,
  DirectCapabilities,
  WebUICapabilities,
  AccountsCapabilities,
  ServerCapabilities,
  ServerInfo,
  BaseProgressEvent,
  CompatibilityResult,
  ProtocolCompatibility,
  AppInfo,
  ShareTargetResult,
  FetchFn,
  Base64Adapter,
  DropgateClientOptions,
  ServerTarget,
  RequestOptions,
  ValidateUploadOptions,
  UploadOptions,
  RetryOptions,
  UploadResult,
  UploadHandle,
  UploadSnapshot,
  UploadPhase,
  UploadStatus,
  UploadOutcome,
  HostedTarget,
  MetadataOptions,
  OpenOptions,
  OpenedUpload,
  UploadMetadata,
  HostedFile,
  DownloadOptions,
  DownloadSinkOptions,
  DownloadResult,
  DownloadHandle,
  DownloadSnapshot,
  DownloadPhase,
  DownloadStatus,
  DownloadOutcome,
  DeleteOptions,
  DirectOptions,
  DirectPeerConnectionClass,
  DirectSendOptions,
  DirectReceiveOptions,
  DirectCodeState,
  DirectSendStatus,
  DirectReceiveStatus,
  DirectSnapshot,
  DirectSendSnapshot,
  DirectReceiveSnapshot,
  DirectResult,
  DirectOutcome,
  DirectShare,
  DirectSendHandle,
  DirectOfferedFile,
  DirectOffer,
  DirectAcceptOptions,
  DirectReceiveHandle,
} from './types.js';
