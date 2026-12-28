// A download kept in the page's memory, for a page that can't write to disk
// as the bytes come: one over plain HTTP from another machine has no service
// worker, so no StreamSaver. Core writes the file here, and once it's all in,
// the page reads a little of it back and hands it to the browser to save.
//
// Nothing is kept anywhere else: the bytes are in memory only, dropped when
// the download fails or the page goes, and the address the browser saves from
// is let go a minute after it's handed over, or as the page goes.

import { DropgateError } from './dropgate-core.js';

/** The screen for a download over the most a page with no secure context takes (core's receive limit). */
export const TOO_LARGE = Object.freeze({ title: 'Download Too Large', message: 'Without HTTPS, a browser can take up to 1 GB.' });

/** The text for a download kept in memory that the browser couldn't keep. */
export const COULDNT_KEEP = 'Your browser may have run out of memory.';

/**
 * Whether a download into memory failed because the browser couldn't keep it:
 * its read-back failed (downloadIntoMemory()), or a write to memory did.
 */
export const couldntKeep = (error) => error?.keptInMemory === true || DropgateError.is(error, 'OUTPUT_WRITE_FAILED');

/** The bytes kept as one Blob each, so no single piece of memory has to hold the whole file. */
export const PART_BYTES = 16 * 1024 * 1024;

/**
 * A turn for the page to paint and take input: a message to itself, which a
 * background tab doesn't slow as it does a timer.
 */
const turn = () => new Promise((resolve) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    resolve();
  };
  port2.postMessage(null);
  port2.close();
});

/** How long the browser has to start saving a file handed to it, before its address is let go. */
export const HAND_OVER_MS = 60_000;

/** How many bytes are read back from each place checked. */
const SAMPLE_BYTES = 16;

/** Addresses handed to the browser and not yet let go. */
const handedOver = new Set();
/** The downloads being kept, each one's `drop()`. */
const keeping = new Set();

window.addEventListener('pagehide', () => {
  for (const url of handedOver) URL.revokeObjectURL(url);
  handedOver.clear();
  for (const drop of keeping) drop();
});

/** The first `n` bytes of `chunks`, read in order. */
function firstBytes(chunks, n) {
  const out = [];
  let left = n;
  for (const chunk of chunks) {
    if (left <= 0) break;
    const piece = chunk.subarray(0, left);
    out.push(...piece);
    left -= piece.length;
  }
  return Uint8Array.from(out);
}

/** The last `n` bytes of `chunks`. */
function lastBytes(chunks, n) {
  const out = [];
  let left = n;
  for (let i = chunks.length - 1; i >= 0 && left > 0; i--) {
    const piece = chunks[i].subarray(Math.max(0, chunks[i].length - left));
    out.unshift(...piece);
    left -= piece.length;
  }
  return Uint8Array.from(out);
}

/**
 * Somewhere to keep a download: `sink` is core's sink for it (one file, or a
 * ZIP), and `finish()` gives the whole Blob once core has closed it, after
 * reading 16 bytes back from its start, middle and end. A browser that
 * couldn't keep it all fails that read, or reads back something else, and
 * `finish()` throws: never a Blob that isn't the file.
 */
export function keepInMemory() {
  let parts = [];
  let pending = [];
  let pendingBytes = 0;
  let written = 0;
  // Where to read back, and what was written there: each part's first bytes and last bytes.
  let samples = [];
  let closed = false;

  const flush = () => {
    if (pendingBytes === 0) return;
    const start = written - pendingBytes;
    samples.push({ at: start, bytes: firstBytes(pending, SAMPLE_BYTES) });
    const end = lastBytes(pending, SAMPLE_BYTES);
    samples.push({ at: written - end.length, bytes: end });
    parts.push(new Blob(pending));
    pending = [];
    pendingBytes = 0;
  };

  const drop = () => {
    parts = [];
    pending = [];
    pendingBytes = 0;
    samples = [];
    keeping.delete(drop);
  };
  keeping.add(drop);

  const sink = {
    async write(chunk) {
      let at = 0;
      do {
        // A chunk can be several parts. Copying them all, and again into their
        // Blobs, in one go would hold the page.
        if (at > 0) await turn();
        if (closed) throw new Error('The download was already finished.');
        // A copy: the bytes core hands over may be reused once this is done.
        const copy = chunk.slice(at, at + PART_BYTES - pendingBytes);
        pending.push(copy);
        pendingBytes += copy.length;
        written += copy.length;
        at += copy.length;
        if (pendingBytes >= PART_BYTES) flush();
      } while (at < chunk.length);
    },
    close() {
      flush();
      closed = true;
    },
    abort() {
      closed = true;
      drop();
    },
  };

  return {
    sink,
    /** Throws away what was kept. */
    drop,
    /**
     * The whole download as one Blob, read back first.
     * @returns {Promise<Blob>}
     */
    async finish() {
      if (!closed) throw new Error('The download isn\'t finished.');
      const blob = new Blob(parts, { type: 'application/octet-stream' });
      // The start, the middle and the end, as they were written.
      const middle = samples.filter((_, i) => i % 2 === 0)[Math.floor(samples.length / 4)];
      const checks = samples.length ? [samples[0], middle, samples[samples.length - 1]] : [];
      try {
        if (blob.size !== written) throw new Error(`The browser kept ${blob.size} of ${written} bytes.`);
        for (const { at, bytes } of checks) {
          const read = new Uint8Array(await blob.slice(at, at + bytes.length).arrayBuffer());
          if (read.length !== bytes.length || read.some((b, i) => b !== bytes[i])) {
            throw new Error(`The browser gave back other bytes at ${at}.`);
          }
        }
      } catch (err) {
        drop();
        throw err;
      }
      drop();
      return blob;
    },
  };
}

/**
 * Downloads with core into the page's memory, then hands the file to the
 * browser. Throws as the download fails; when the browser couldn't keep it,
 * with an error that has `keptInMemory` and says so (COULDNT_KEEP).
 * @param {(sink: object) => { subscribe: Function, result: Promise }} start - Starts core's download into `sink`.
 * @param {string} name - What the browser saves it as.
 * @param {(snapshot: object) => void} [onProgress]
 */
export async function downloadIntoMemory(start, name, onProgress) {
  const kept = keepInMemory();
  try {
    const download = start(kept.sink);
    if (onProgress) download.subscribe(onProgress);
    const outcome = await download.result;
    if (outcome.status !== 'completed') throw outcome.error ?? new Error('Download cancelled.');
    let blob;
    try {
      blob = await kept.finish();
    } catch (err) {
      console.error(err);
      throw Object.assign(new Error(COULDNT_KEEP), { keptInMemory: true });
    }
    handOver(blob, name);
  } finally {
    kept.drop();
  }
}

/**
 * Hands a Blob to the browser to save as `name`, as a link with a download
 * name that's clicked. Its address is let go a minute later, or as the page
 * goes, whichever comes first.
 * @param {Blob} blob
 * @param {string} name
 */
export function handOver(blob, name) {
  const url = URL.createObjectURL(blob);
  handedOver.add(url);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    if (handedOver.delete(url)) URL.revokeObjectURL(url);
  }, HAND_OVER_MS);
}
