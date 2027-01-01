// A direct transfer received, on Download: the code boxes over the list, which
// connect to its sender, and on its card, what its status says at each step and
// the files its sender offers.

import { mountCodeInput } from './code-input.js';
import { movingStatus } from './direct-send.js';

/** The code boxes' line with no server saved: a code is only ever one server's. */
const NO_SERVER = 'Add a server in Settings › Servers to use a code.';
const SENDER_CANCELLED = 'The sender cancelled the transfer.';

/** How many of the files offered are listed; the rest are counted. */
const FILES_LISTED = 5;

/**
 * A direct receive's status line, until it's saved.
 * @param {any} view - The download, as main says it is.
 * @param {{ timeLeft: (ms: number) => string, timeAt: (ms: number) => string, declinedHere: boolean }} say - A deadline in words, as directStatus() takes it, and whether its files were declined here.
 * @returns {{ text: string, tone: string }}
 */
export function receiveStatus(view, { timeLeft, timeAt, declinedHere }) {
    switch (view.state) {
        case 'waiting': return { text: 'Ready to Connect', tone: 'ready' };
        case 'sharing': return view.offered ? { text: 'The sender is waiting.', tone: 'ready' } : { text: 'Connecting to the sender…', tone: 'running' };
        case 'cancelled': {
            const here = declinedHere ? 'You declined the transfer.' : 'Transfer cancelled.';
            return { text: view.endedBy === 'peer' ? SENDER_CANCELLED : here, tone: 'muted' };
        }
        case 'failed': return { text: view.message ?? 'The transfer stopped.', tone: 'danger' };
        default:
            // Accepted here, until the first of it comes: core's words are still those of an offer.
            if (view.status === null || view.status === 'offered') return { text: 'Starting…', tone: 'running' };
            return movingStatus(view, { verb: 'Receiving', other: 'sender' }, { timeLeft, timeAt });
    }
}

/**
 * The files a sender offers, for its card: the first few by name and size, then
 * how many more. Their names are the sender's, so they're only ever text.
 * @param {{ name: string, size: number }[]} files
 * @param {(bytes: number) => string} sizeOf
 * @returns {HTMLElement}
 */
export function offeredFiles(files, sizeOf) {
    const part = (tag, className, text = '') => {
        const made = document.createElement(tag);
        made.className = className;
        made.textContent = text;
        return made;
    };
    const list = part('ul', 'offer-files');
    for (const { name, size } of files.slice(0, FILES_LISTED)) {
        const row = part('li', '');
        const named = part('span', 'offer-file-name', name);
        named.title = name;
        row.append(named, part('span', 'offer-file-size', sizeOf(size)));
        list.append(row);
    }
    if (files.length > FILES_LISTED) list.append(part('li', 'offer-more', `and ${files.length - FILES_LISTED} more`));
    return list;
}

/**
 * The code boxes: the eighth character connects, on the server chosen and no
 * other, as one wrong try spends a code. Connected, they empty, and its
 * download is main's to show; otherwise their line says why, and they keep the
 * code, selected.
 * @param {HTMLElement} root - #code-entry, in the page.
 * @param {object} does
 * @param {(server: string, code: string) => Promise<{ id: string } | { cancelled: true, by?: 'peer' } | { message: string }>} does.connect
 * @param {() => void} does.cancel
 * @param {(id: string, here: boolean) => void} does.connected - Its download is made; whether the focus was still on the boxes.
 * @param {(link: string) => void} does.onLink - A link was pasted into the boxes.
 */
export function mountCodeEntry(root, { connect, cancel, connected, onLink }) {
    const input = root.querySelector('.code-field input');
    const server = root.querySelector('#code-server');
    const stop = root.querySelector('#code-cancel');
    /** The try going on, and the server picked here, if one was. */
    let going = null;
    let picked = null;

    const boxes = mountCodeInput(root, { onGo: go, onLink });

    /** The try is over: the boxes take a code again, this one selected to be typed over. Gives whether the focus was still here. */
    function settle(status) {
        going = null;
        const here = document.activeElement === document.body || root.contains(document.activeElement);
        stop.hidden = true;
        server.disabled = false;
        boxes.setStatus(status);
        // Selecting takes the focus as well, so it's left alone if that has gone elsewhere.
        if (here) {
            input.focus();
            input.select();
        }
        return here;
    }

    async function go(code) {
        if (!server.value) {
            settle({ message: NO_SERVER, error: true });
            return;
        }
        const own = {};
        going = own;
        stop.hidden = false;
        server.disabled = true;
        boxes.setStatus({ message: 'Connecting…', busy: true });
        const answer = await connect(server.value, code).catch((error) => ({ message: error?.message || "Couldn't connect to the other device." }));
        // Another code has taken its place.
        if (going !== own) return;
        if (answer.id) {
            const here = settle(null);
            boxes.clear();
            connected(answer.id, here);
        } else if (answer.cancelled) {
            settle(answer.by === 'peer' ? { message: SENDER_CANCELLED, error: true } : null);
        } else {
            settle({ message: answer.message, error: true });
        }
    }

    stop.addEventListener('click', () => cancel());
    server.addEventListener('change', () => { picked = server.value; });

    return {
        /** A code from elsewhere: into the boxes, which connect with it. One going on gives way to it, as main allows one at a time. */
        take(code) {
            going = null;
            boxes.clear();
            input.focus();
            input.value = code;
            input.dispatchEvent(new Event('input'));
        },
        /** Whether a code is being tried: it has no card yet. */
        connecting: () => going !== null,
        /** The saved servers changed: `fill(select, chosen)` lists them, with the one picked here chosen while it's saved, or the default. Shown only when there's a choice. */
        servers(fill) {
            fill(server, picked);
            if (server.value !== picked) picked = null;
            server.parentElement.hidden = server.options.length < 2;
        },
    };
}
