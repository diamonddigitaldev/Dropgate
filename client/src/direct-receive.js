// A direct transfer received, on its card in Download: what its status says at
// each step, and the files its sender offers.

import { movingStatus } from './direct-send.js';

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
        // A link's connects as it's added.
        case 'waiting':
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
