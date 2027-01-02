// A direct send on its card: how it goes (Upload Mode), what its status says at
// each step, and what it gives out while it waits, its code and its link.

/** Upload Mode's choices, as the kit's menu shows them. */
export const UPLOAD_MODES = [
    { value: 'standard', icon: 'cloud_upload', name: 'Standard', help: 'Upload to the server, then share a link.' },
    { value: 'direct', icon: 'wifi_tethering', name: 'Direct Transfer', help: 'Send straight to the other device.' },
];

/** Why a choice can't be made on this server. */
export const NOT_SUPPORTED = 'Not Supported';

/** What a card put back to Standard by hand says while it's over its server's upload limit. */
export const OVER_LIMIT = 'Over the upload limit.';

/** What a card waiting says when its mode was switched by itself, by main's reason (servers.js' modeInstead()). */
export const SWITCHED = {
    'over-limit': 'Over the upload limit. Switched to direct transfer.',
    'no-direct': "Direct transfer isn't supported here. Switched to Standard.",
};

/** What the new code says of the last one, by how the try with it ended. Someone who connected and left needs no note. */
const CODE_TRY_NOTES = {
    wrong: "Someone entered the wrong code. Here's a new one.",
    failed: "The connection failed. Here's a new code.",
};
const NO_CODE = 'No code is free yet. Share the link, or wait for a code.';

/** How long there's no code before the card says so: every try leaves a moment without one. */
const NO_CODE_AFTER_MS = 2_000;

/** The code a direct transfer is refused with while a network adapter is chosen: constants.js' DIRECT_NEEDS_ANY_INTERFACE. */
export const NEEDS_ANY_INTERFACE = 'DIRECT_NEEDS_ANY_INTERFACE';

/** Whether it was refused for that. What its card says then is too long for a status line, so it's a row of its own, and a button goes to the setting. */
export const refusedForAdapter = (view) => view.state === 'failed' && view.code === NEEDS_ANY_INTERFACE;

/** Whether this device holds the pause. */
export const heldHere = (view) => ['self', 'both'].includes(view.pausedBy);

/**
 * The status line of a direct transfer whose files are accepted, sent or
 * received: how far it has got, who holds it, or how long the other device is
 * waited for.
 * @param {any} view - The transfer, as main says it is.
 * @param {{ verb: string, other: 'recipient' | 'sender' }} side - What this device does, and who the other person is.
 * @param {{ timeLeft: (ms: number) => string, timeAt: (ms: number) => string }} say - As directStatus() takes it.
 * @returns {{ text: string, tone: string }}
 */
export function movingStatus(view, { verb, other }, { timeLeft, timeAt }) {
    const { status, step, deadline } = view;
    switch (status) {
        case 'transferring': {
            const of = view.files.length > 1 && Number.isInteger(view.fileIndex) ? ` · File ${view.fileIndex + 1} of ${view.files.length}` : '';
            const text = `${verb} · ${Math.floor(view.percent ?? 0)}% Complete${of}`;
            return view.stalled ? { text: `${text} · Stalled`, tone: 'warning' } : { text, tone: 'running' };
        }
        case 'paused': return { text: deadline ? `${step} Ends at ${timeAt(deadline)}.` : step, tone: 'warning' };
        case 'reconnecting': {
            const what = view.peerAway ? `Waiting for the ${other} to come back.` : 'Reconnecting…';
            return { text: deadline ? `${what} ${timeLeft(deadline)} left.` : what, tone: 'warning' };
        }
        // Connecting, and finishing: core's words.
        default: return { text: step || 'Starting…', tone: 'running' };
    }
}

/**
 * A direct send's status line, from when it's started to its end.
 * @param {any} view - The upload, as main says it is.
 * @param {{ timeLeft: (ms: number) => string, timeAt: (ms: number) => string }} say - A deadline in words: how long is left ("1:42"), and when it is ("14:32").
 * @returns {{ text: string, tone: string }}
 */
export function directStatus(view, { timeLeft, timeAt }) {
    const { state, status } = view;
    if (state === 'done') {
        return { text: view.assurance === 'saved' ? 'The recipient has the files.' : "Delivered to the recipient's browser.", tone: 'success' };
    }
    if (state === 'cancelled') {
        if (view.endedBy !== 'peer') return { text: 'Transfer cancelled.', tone: 'muted' };
        return { text: view.declined ? 'The recipient declined the transfer.' : 'The recipient cancelled the transfer.', tone: 'muted' };
    }
    if (state === 'failed') return { text: view.message ?? 'The transfer stopped.', tone: 'danger' };
    if (view.signingIn) return { text: 'Waiting for Sign-In…', tone: 'warning' };
    switch (status) {
        case 'waiting': return { text: 'Waiting for the recipient…', tone: 'running' };
        case 'offered': return { text: 'Waiting for them to accept…', tone: 'running' };
        default: return movingStatus(view, { verb: 'Sending', other: 'recipient' }, { timeLeft, timeAt });
    }
}

/**
 * What a direct send gives out while it waits for its recipient: its code, a
 * line about it when there's something to say, and its link. The page has
 * them only while they work: once main gives neither, the boxes are emptied,
 * and the link's QR code is closed.
 * @param {object} parts - The page's own, each with its value to set (input).
 * @param {{ group: HTMLElement, input: HTMLInputElement }} parts.code
 * @param {{ group: HTMLElement, input: HTMLInputElement, closeQr: () => void }} parts.link
 * @param {(text: string, before: string) => void} parts.say - Have a screen reader say the line about the code, in place of the one before.
 * @param {() => void} again - Draw the card again: the line about the code has something new to say.
 * @returns {(view: any) => HTMLElement[]} The rows to show under a card's status, for the upload as it is now.
 */
export function shareRows({ code: codeBox, link: linkBox, say }, again) {
    const note = document.createElement('div');
    note.className = 'share-note';
    codeBox.group.classList.add('share-code');

    /** The code shown last, whether it has been used, what its new one says of it, and since when there has been none. */
    let last = { code: null, spent: false, note: '', noCodeTimer: null, noCode: false };
    const hasCode = () => {
        clearTimeout(last.noCodeTimer);
        last.noCodeTimer = null;
        last.noCode = false;
    };

    /** The line about the code, set only as it changes, so it's read out once. */
    const tell = (says) => {
        const before = note.textContent;
        if (says === before) return;
        note.textContent = says;
        say(says, before);
    };

    return (view) => {
        const { share, status } = view;
        if (view.state !== 'sharing' || !share || !['waiting', 'connecting'].includes(status)) {
            hasCode();
            // Between tries, what it has said is kept: a new transfer starts afresh.
            if (view.state !== 'sharing') last = { code: null, spent: false, note: '', noCodeTimer: null, noCode: false };
            codeBox.input.value = '';
            linkBox.input.value = '';
            linkBox.closeQr();
            tell('');
            return [];
        }
        const { code, codeState, lastTry } = share;
        const waiting = status === 'waiting';
        // A code once tried is used up, and the next can come while that try still connects: how it ended is known once this waits again.
        if (last.code && code !== last.code) last.spent = true;
        if (code && !last.code) last.code = code;
        else if (last.spent && waiting && code) Object.assign(last, { code, spent: false, note: CODE_TRY_NOTES[lastTry] ?? '' });

        if (!waiting || code || codeState !== 'unavailable') hasCode();
        else last.noCodeTimer ??= setTimeout(() => {
            last.noCode = true;
            again();
        }, NO_CODE_AFTER_MS);

        const says = !waiting ? '' : code ? last.note : last.noCode ? NO_CODE : '';
        tell(says);
        if (codeBox.input.value !== (code ?? '')) codeBox.input.value = code ?? '';
        if (linkBox.input.value !== share.link) linkBox.input.value = share.link;
        return [...(code ? [codeBox.group] : []), ...(says ? [note] : []), linkBox.group];
    };
}
