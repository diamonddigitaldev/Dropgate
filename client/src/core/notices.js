'use strict';

// What a notification says when transfers end: transfers ending
// within a few seconds of each other are told of in one, with counts and
// Title Case titles, never a file's name, nor a folder's. One on its own is
// told of as before: "Upload Successful", or "Upload Failed" with core's
// reason, which names no file; a download's likewise. A cancelled one is told
// of by no one: whoever cancelled it knows. An upload's says its link is
// copied only if it is (core/link-copies.js). A direct transfer's says what its
// card does, and one the other device ended is told of too. Kept apart from
// Electron, so the client's tests can read every text.

const { APP_NAME } = require('../constants');
const { receiveStatus } = require('../direct-receive.js');
const { directStatus } = require('../direct-send.js');

/** A kind's word, in Title Case, one or several. */
const NOUN = Object.freeze({ upload: ['Upload', 'Uploads'], download: ['Download', 'Downloads'], transfer: ['Transfer', 'Transfers'] });

/** How a direct transfer ended, in its card's words: a send's files with the recipient, or the other device's cancel or decline. */
const directWords = ({ kind, status, assurance, declined }) => (kind === 'upload' ? directStatus : receiveStatus)(
    status === 'success' ? { state: 'done', assurance } : { state: 'cancelled', endedBy: 'peer', declined }, {},
).text;

/**
 * The one notification for transfers that ended together, or null for none.
 * @param {{ kind: 'upload' | 'download', status: 'success' | 'error' | 'cancelled', error?: string, link?: 'copied' | 'later' | 'failed' | 'replaced', direct?: boolean, by?: 'peer', declined?: boolean, assurance?: string }[]} ends - `link`: a finished
 * upload's, as LinkCopies answers. `direct`: a direct transfer's, with `by` when the other device cancelled or declined it.
 * @returns {{ title: string, body: string } | null}
 */
function endNotice(ends) {
    const told = ends.filter(({ status, by }) => status !== 'cancelled' || by === 'peer');
    if (told.length === 0) return null;
    const kinds = new Set(told.map(({ kind, direct }) => (direct ? 'transfer' : kind)));
    const [one, several] = NOUN[kinds.size === 1 ? [...kinds][0] : 'transfer'];
    const failed = told.filter(({ status }) => status === 'error').length;
    const cancelled = told.filter(({ status }) => status === 'cancelled').length;
    const succeeded = told.length - failed - cancelled;
    // Only an upload to a server that finished has a link, and the clipboard holds the latest.
    const linked = told.findLast(({ kind, status, direct }) => kind === 'upload' && status === 'success' && !direct);

    if (told.length === 1) {
        const [end] = told;
        if (cancelled === 1) return { title: `${one} Cancelled`, body: directWords(end) };
        if (end.direct && end.kind === 'upload' && succeeded === 1) return { title: `${one} Successful`, body: directWords(end) };
        if (succeeded === 0) return { title: `${one} Failed`, body: told[0].error || 'Something unexpected went wrong.' };
        return told[0].kind === 'upload'
            ? { title: `${one} Successful`, body: { copied: 'Link copied to clipboard.', later: `Open ${APP_NAME} to copy the link.` }[linked.link] ?? "The link couldn't be copied." }
            : { title: `${one} Successful`, body: "It's saved in its folder." };
    }
    if (failed === told.length) {
        return { title: `${told.length} ${several} Failed`, body: kinds.has('download') || kinds.has('transfer') ? 'None of them finished.' : `None of them finished, so there's no link.` };
    }
    if (cancelled === told.length) return { title: `${told.length} ${several} Cancelled`, body: 'None of them finished.' };
    const latest = linked
        ? { copied: ' The latest link is copied to the clipboard.', later: ` Open ${APP_NAME} to copy the latest link.` }[linked.link] ?? " The latest link couldn't be copied."
        : '';
    if (succeeded === told.length) {
        // A direct send's files are in no folder here.
        const sent = told.some(({ kind, direct }) => kind === 'upload' && direct);
        return { title: `${told.length} ${several} Finished`, body: linked ? latest.trim() : sent ? 'Every transfer succeeded.' : 'Each is saved in its folder.' };
    }
    const how = [[succeeded, 'succeeded'], [failed, 'failed'], [cancelled, 'cancelled']].filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`);
    return { title: `${told.length} ${several} Finished`, body: `${how.join(', ')}.${latest}` };
}

/**
 * The tray's line for what's going: counts in Title Case between bullets,
 * such as "2 Uploading · 1 Downloading · 1 Paused · 1 Queued", or "Nothing Running".
 * Direct ones are Sending or Receiving, and Waiting until they're accepted.
 * @param {{ running: number, paused: number, queued: number, sharing?: number, downloading?: number, sending?: number, receiving?: number }} counts
 */
function countsLine({ running, paused, queued, sharing = 0, downloading = 0, sending = 0, receiving = 0 }) {
    const parts = [];
    const uploading = running - downloading - sending - receiving;
    if (uploading) parts.push(`${uploading} Uploading`);
    if (downloading) parts.push(`${downloading} Downloading`);
    if (sending) parts.push(`${sending} Sending`);
    if (receiving) parts.push(`${receiving} Receiving`);
    if (sharing) parts.push(`${sharing} Waiting`);
    if (paused) parts.push(`${paused} Paused`);
    if (queued) parts.push(`${queued} Queued`);
    return parts.length ? parts.join(' · ') : 'Nothing Running';
}

module.exports = { endNotice, countsLine };
