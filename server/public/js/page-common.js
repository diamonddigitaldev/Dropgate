import { DropgateClient } from './dropgate-core.js';

/** Core's crypto worker, beside core in this folder. */
const CRYPTO_WORKER = '/js/dropgate-core-worker.js';

/**
 * A client for the server this page came from. A page served over plain HTTP
 * from another machine came over a connection that isn't secure, as everything
 * it sends will: the operator chose to serve it that way, and whoever opened it
 * typed or followed an http:// address. So its own server is allowed as it is,
 * and nothing else ever is: there's no other server, and no fallback.
 *
 * Without a secure context core encrypts on its own JavaScript crypto, which
 * would hold the page's thread for every chunk: the crypto worker, served
 * beside core, does it there instead. With Web Crypto it's never made.
 *
 * `auth` is core's credential provider, for a page that signs in (the home
 * page, account.js). No other page asks for one: downloading and receiving
 * never need a sign-in.
 */
export function pageClient({ auth } = {}) {
  return new DropgateClient({ server: location.origin, cryptoWorker: CRYPTO_WORKER, allowInsecure: location.protocol === 'http:', ...(auth ? { auth } : {}) });
}

/**
 * Whether this page came over plain HTTP from another machine, so it has no
 * secure context: http://localhost and 127.0.0.1 are secure contexts, as
 * HTTPS is. Core still encrypts here, on its own JavaScript crypto, but
 * someone on the network could change the page itself. So every page says so
 * in its banner, and asks before its first transfer.
 */
export const plainHttp = location.protocol === 'http:' && !window.isSecureContext;

// Every page loads this module, so every page shows the banner.
if (plainHttp) document.getElementById('insecure-banner')?.removeAttribute('hidden');

/**
 * Whether this page can stream a download to disk through core: a secure
 * context, with StreamSaver. Where it can't, an encrypted download is kept in
 * memory and handed to the browser (blob-sink.js), and an unencrypted one is
 * downloaded by the browser itself.
 */
export const canStream = () => window.isSecureContext && Boolean(window.streamSaver?.createWriteStream);

/** The warning's button, for each transfer it comes before, and for signing in. */
export const PLAIN_HTTP_BUTTONS = Object.freeze({
  upload: 'Upload Anyway',
  send: 'Send Anyway',
  download: 'Download Anyway',
  connect: 'Connect Anyway',
  signIn: 'Sign In Anyway',
});

/**
 * What the warning says could be read. On a server with accounts, an upload
 * or a send can ask for the account number too (account.js).
 */
export const PLAIN_HTTP_TEXTS = Object.freeze({
  files: 'Someone on this network could change this page to read your files.',
  filesAndNumber: 'Someone on this network could change this page to read your files and account number.',
  number: 'Someone on this network could change this page to read your account number.',
});

/** What each of PLAIN_HTTP_TEXTS says could be read. */
const PLAIN_HTTP_COVERS = Object.freeze({
  files: ['files'],
  filesAndNumber: ['files', 'number'],
  number: ['number'],
});

/** What a warning pressed through on this page load has named. */
const plainHttpAccepted = new Set();

/**
 * Before a transfer or a sign-in on a plain-HTTP page, the "Connection Not
 * Secure" warning, once per page load for what it names: `ask(button)` shows
 * it with the button for `transfer` and says whether that button was pressed.
 * A warning that named only the account number doesn't cover files, so an
 * upload after a sign-in still asks. Cancel asks again next time. Nothing is
 * kept, so a reload asks again. Elsewhere it never asks.
 * @param {keyof typeof PLAIN_HTTP_BUTTONS} transfer
 * @param {(button: string) => Promise<boolean>} ask
 * @param {keyof typeof PLAIN_HTTP_TEXTS} [what] - What the warning names.
 * @returns {Promise<boolean>} Whether the transfer may go ahead.
 */
export async function acceptPlainHttp(transfer, ask, what = 'files') {
  const names = PLAIN_HTTP_COVERS[what];
  if (!plainHttp || names.every((name) => plainHttpAccepted.has(name))) return true;
  const accepted = await ask(PLAIN_HTTP_BUTTONS[transfer]);
  if (accepted) for (const name of names) plainHttpAccepted.add(name);
  return accepted;
}

/**
 * Copies `value`. A page with no secure context has no navigator.clipboard,
 * so it's copied from a hidden text box there, or when the clipboard refuses.
 * @param {string} value
 * @returns {Promise<boolean>} Whether it was copied: the browser can refuse both.
 */
async function copyToClipboard(value) {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // The text box, then.
    }
  }
  return copyFromTextBox(value);
}

/** How long a Copy button shows its tick. */
export const COPIED_MS = 1500;

/**
 * Copies `value` from a Copy button. Once it's copied, an icon on the button
 * turns into a tick for 1.5 s, as the desktop app's does. Its name stays the
 * same. toasts.js says how it went.
 * @param {HTMLButtonElement} button - Holds one icon (.material-icons-round), or just words.
 * @param {string} value
 * @returns {Promise<boolean>} Whether it was copied.
 */
export async function copyWithTick(button, value) {
  if (!(await copyToClipboard(value))) return false;
  const icon = button.querySelector('.material-icons-round');
  if (!icon) return true;
  clearTimeout(Number(button.dataset.tickTimer));
  icon.textContent = 'check';
  button.dataset.tickTimer = String(setTimeout(() => {
    icon.textContent = 'content_copy';
    delete button.dataset.tickTimer;
  }, COPIED_MS));
  return true;
}

/**
 * Keeps the start of a read-only link box in view when it's focused. A box
 * filled by script has its cursor after the last character, and focusing it
 * scrolls there. The end can still be scrolled to, and the link selected.
 * @param {HTMLInputElement} box
 */
export function startInView(box) {
  const settle = () => {
    const end = box.value.length;
    // The browser scrolls to where the selection ends. A cursor nobody placed
    // goes to the start; the whole link, which Tab selects, stays selected, backwards.
    if (box.selectionEnd === end && [0, end].includes(box.selectionStart)) {
      box.setSelectionRange(0, end - box.selectionStart, 'backward');
    }
    box.scrollLeft = 0;
  };
  box.addEventListener('focus', () => {
    settle();
    // Tab's selection, and Safari's scrolling, can come after the focus.
    setTimeout(settle);
  });
  // Firefox and Safari leave a box where it was scrolled to.
  box.addEventListener('blur', () => { box.scrollLeft = 0; });
}

function copyFromTextBox(value) {
  // In the open modal, if there is one, which takes the focus back from
  // anything outside it, and nothing would be selected.
  const focused = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  (document.querySelector('.modal.show') ?? document.body).append(ta);
  ta.select();
  const copied = document.execCommand('copy');
  ta.remove();
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  return copied;
}

/**
 * The name a bundle's ZIP is saved under, for when it's saved, in local time:
 * "dropgate-bundle-20261010-143205.zip" (YYYYMMDD-HHMMSS), as the desktop app
 * names its own. It says nothing of the files, the upload or the code.
 */
export function bundleZipName(at = new Date()) {
  const two = (n) => String(n).padStart(2, '0');
  const date = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}`;
  return `dropgate-bundle-${date}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}.zip`;
}

/**
 * A StreamSaver write stream that saves a file under `name`. StreamSaver's
 * download address would end with the name, and a browser can ask the server
 * for that address itself: Firefox does when its own Resume restarts a paused
 * download. So the address is a random one, with no name in it, and the name
 * reaches the browser only in the download's Content-Disposition header.
 */
export function saveStream(name, options = {}) {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  return window.streamSaver.createWriteStream(name, { ...options, pathname: random });
}

/**
 * A size in bytes, short, as the desktop app shows it (electron-kit's
 * formatBytes): "512 B", "1.5 KB", "12 MB". In 1024s, as the server's limits
 * and core count, labelled KB, MB, GB and TB; one decimal below 10. A size
 * that isn't known is "0 B".
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  // Rounding up to 1024 of a unit reads as the next one.
  if (Math.round(value) >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

/** How far something has got: "64%", always rounded down, so 100% is all of it. */
export const wholePercent = (percent) => `${Math.floor(percent)}%`;

/**
 * How far something has got, as a card says it: "64% complete.", or with more
 * after it, "64% Complete · File 2 of 3".
 * @param {number} percent
 * @param {string} [more]
 */
export const percentComplete = (percent, more) => (more
  ? `${wholePercent(percent)} Complete · ${more}`
  : `${wholePercent(percent)} complete.`);

/**
 * A count with its word, as the desktop app says it (electron-kit's countOf):
 * "1 folder", "3 folders", "18,000 files".
 */
export function countOf(n, one) {
  const digits = String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${digits} ${n === 1 ? one : `${one}s`}`;
}

// A time as the device's clock shows it, always with a 2-digit hour: "03:29", or "03:29 AM".
const CLOCK = { hour: '2-digit', minute: '2-digit' };

/** When something paused ends (an upload's server stops holding it, a direct transfer's pause limit), as a local time: "03:29", or "03:29 tomorrow". */
export function formatDeadline(ms) {
  const at = new Date(ms);
  const time = at.toLocaleTimeString([], CLOCK);
  const today = new Date();
  if (at.toDateString() === today.toDateString()) return time;
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (at.toDateString() === tomorrow.toDateString()) return `${time} tomorrow`;
  return at.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', ...CLOCK });
}

/** The time from `now` to `deadline` as minutes and seconds, rounded up: "1:52", or "0:00" once it's past. */
export function formatTimeLeft(deadline, now = Date.now()) {
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * A timer for a time left that counts down: `set(true, tick)` calls `tick`
 * every second until `set(false)`. Setting it again while it runs changes
 * nothing.
 */
export function everySecond() {
  let timer = null;
  return (on, tick) => {
    if (on && timer === null) timer = setInterval(tick, 1000);
    else if (!on && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/**
 * Shows the server's version in the footer, from its info: one request, to
 * /api/info. A page that must make no request until someone asks it to (a
 * direct transfer's link, before Connect) calls this only then.
 * @param {import('./dropgate-core.js').DropgateClient} [client]
 */
export async function showServerVersion(client = pageClient()) {
  try {
    const serverInfo = await client.server.info({ timeoutMs: 5000 });
    const v = serverInfo?.version ? `v${serverInfo.version}` : '';

    const el1 = document.getElementById('serverVersion');
    if (el1) el1.textContent = v;

    const el2 = document.getElementById('server-version');
    if (el2) el2.textContent = v;
  } catch {
    // ignore
  }
}
