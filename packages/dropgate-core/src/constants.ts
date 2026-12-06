/**
 * Default chunk size for file uploads (5MB)
 */
export const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024;

/**
 * AES-GCM initialization vector size in bytes
 */
export const AES_GCM_IV_BYTES = 12;

/**
 * AES-GCM authentication tag size in bytes
 */
export const AES_GCM_TAG_BYTES = 16;

/**
 * The most a browser page with no secure context (plain `http://` from
 * another machine) receives: 10⁹ bytes, 1 GB. Such a page can't write to disk
 * as bytes arrive, so a receive is kept whole in memory. A client's
 * `insecureReceiveLimit` can lower it, never raise it.
 */
export const INSECURE_RECEIVE_LIMIT = 1_000_000_000;
