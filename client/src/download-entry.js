// Download's one box, for a direct transfer's code or any Dropgate link, with
// its Add. It's in the middle of the page while there are no downloads, and a
// slim row over them once there are: the styles move it, never the page's
// markup, so it keeps the focus, the caret and what's typed.
// - Nothing is asked of anyone until Add, or Enter. Then a link makes a
//   download, and a code connects to its sender, on the server chosen and no
//   other, as one wrong try spends a code.
// - A code typed or pasted in any form is shown as people read it, KWTP-4821.
//   The servers show once it can only be a code: until its first digit, it may
//   be the start of a link.
// - The line under the box says it's connecting, or what went wrong, and the
//   box keeps what was in it, selected. Otherwise the line is empty.

import { NEEDS_ANY_INTERFACE } from './direct-send.js';

const LETTER = 'A-HJ-NP-Z';
const CODE = new RegExp(`^[${LETTER}]{4}-?\\d{4}$`, 'i');
/** A code, or its start from the first digit on, with a dash, a space or nothing between its halves. */
const FROM_A_DIGIT = new RegExp(`^([${LETTER}]{4})[-\\s]*(\\d{1,4})$`, 'i');
const START_OF_A_CODE = new RegExp(`^(?:[${LETTER}]{1,4}|[${LETTER}]{4}-?\\d{0,3})$`, 'i');
// A code in text stands apart: no letter, digit or slash against it, and no dash joining it to more of them (an upload's ID).
const CODE_IN_TEXT = new RegExp(`(?<![A-Za-z0-9/])(?<![A-Za-z0-9]-)([${LETTER}]{4})[-\\s]?(\\d{4})(?![A-Za-z0-9])(?!-[A-Za-z0-9])`, 'gi');
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** A link Add takes, in text: an upload's or a direct one, whole, so not an older one whose key goes on, nor one with more after its ID. */
const LINK_IN_TEXT = new RegExp(`https?://[^\\s/?#@<>]+/(?:${ID}(?:#[\\w-]{43}|(?!\\.\\w|\\?[#&=]))|p2p#[\\w-]{43})(?![\\w=%+/#-]|\\?[\\w%])`, 'gi');
/** Any web address in text, up to a comma, a semicolon or a character no address is written with. */
const ADDRESS = /https?:\/\/[!-+\--:=?-~]+/gi;
/** The punctuation after an address. Looked for only from its start, so a long run of it takes no time. */
const AFTER_ONE = /(?<![.:!?)\]}'"*])[.:!?)\]}'"*]+$/;

const NOT_ONE = "That isn't a code or a Dropgate link.";
const OLDER = "This app can't open links from older versions of Dropgate.";
/** A code with no server saved: a code is only ever one server's. */
const NO_SERVER = 'Add a server in Settings › Servers to use a code.';
const SENDER_CANCELLED = 'The sender cancelled the transfer.';

/**
 * What's in the box, by its shape: an upload's link, a direct transfer's, a
 * code, a link an older Dropgate made, or null.
 * @param {string} value
 * @returns {'hosted' | 'direct' | 'code' | 'older' | null}
 */
export function kindOf(value) {
    // Dropgate 3's direct transfer has its code in the path, and its bundle's page is /b/<id>. The server takes
    // anything there for one. Today's direct link is /p2p, with its key after the #.
    if (/^https?:\/\/[^/\s?#@]+\/(?:p2p|b)\/[^/\s?#]+\/?(?:[?#].*)?$/i.test(value)) return 'older';
    if (CODE.test(value)) return 'code';
    if (/^https?:\/\/[^/\s]+\/p2p(?:[/#?]|$)/i.test(value)) return 'direct';
    if (new RegExp(`^https?://[^/\\s?#@]+/${ID}(?:#[A-Za-z0-9_-]{43})?$`, 'i').test(value)) return 'hosted';
    // A Dropgate 3 file's key is standard base64 (44 characters), whose = and / a chat app may have percent-encoded.
    const [address, ...after] = value.split('#');
    let key = after.join('#');
    try {
        key = decodeURIComponent(key);
    } catch {
        // Not percent-encoding: the key as it was written.
    }
    if (new RegExp(`^https?://[^/\\s?#@]+/${ID}$`, 'i').test(address) && /^[A-Za-z0-9+/]{43}=$/.test(key)) return 'older';
    return null;
}

/** A code, or its start from the first digit on, as people read it ("kwtp 48" is "KWTP-48"); or null. */
export function asCode(value) {
    const [, letters, digits] = FROM_A_DIGIT.exec(value.trim()) ?? [];
    return letters ? `${letters.toUpperCase()}-${digits}` : null;
}

/** Whether Add has something to go on: not nothing, nor only the start of a code. Anything else is sent, or said to be wrong. */
export function canAdd(value) {
    const typed = value.trim();
    return typed !== '' && !START_OF_A_CODE.test(typed);
}

/**
 * What a paste puts in place of all that was in the box: a code, a link, or
 * from a message its one link, or else its one code, or else its one link from
 * an older Dropgate, for Add to say so. Or null, for a piece of text that goes
 * in where the caret is.
 */
export function pasted(text) {
    const trimmed = text.trim();
    const code = asCode(trimmed);
    if (code && CODE.test(code)) return code;
    const oneOf = (found) => {
        const different = new Set(found);
        return different.size === 1 ? [...different][0] : null;
    };
    const links = trimmed.match(LINK_IN_TEXT);
    if (links) return oneOf(links);
    if (!/\s/.test(trimmed) && kindOf(trimmed) === 'older') return trimmed;
    const older = oneOf((trimmed.match(ADDRESS) ?? []).map((address) => address.replace(AFTER_ONE, '')).filter((address) => kindOf(address) === 'older'));
    // What looks like a code inside an address isn't one. Beside an older link, nor is one with a space in it, as in "June 2024".
    const codes = [...trimmed.replace(ADDRESS, ' ').matchAll(CODE_IN_TEXT)].filter(([found]) => !older || !/\s/.test(found));
    if (codes.length > 0) return oneOf(codes.map(([, letters, digits]) => `${letters}-${digits}`.toUpperCase()));
    if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
    return older;
}

/**
 * Bring the box to life.
 * @param {HTMLElement} root - #download-entry, in the page.
 * @param {object} does
 * @param {(link: string) => Promise<{ id: string }>} does.addLink - Make a download of a link, or throw when it isn't one.
 * @param {(server: string, code: string) => Promise<{ id: string } | { cancelled: true, by?: 'peer' } | { message: string }>} does.connect - Connect by a code: its download is main's to show.
 * @param {() => void} does.cancel - Stop connecting.
 * @param {(id: string) => void} does.show - Bring a download just made into view: it's last in the list.
 * @param {() => void} does.openNetwork - Open Settings > Network, where the adapter that refused a code is chosen.
 */
export function mountDownloadEntry(root, { addLink, connect, cancel, show, openNetwork }) {
    const part = (id) => root.querySelector(`#${id}`);
    const [input, server, add, stop, line, network] = ['entry-input', 'entry-server', 'entry-add', 'entry-cancel', 'entry-status', 'entry-network'].map(part);
    const said = line.querySelector('.entry-status-text');
    /** What's being added, and whether it's a code connecting, which has no card yet. */
    let going = null;
    /** The server picked here, if one was. */
    let picked = null;

    /** The line under the box: `{ message, error }`, `{ message, busy }`, or nothing. With core's or main's code for an error, a button where a setting is why. */
    function say({ message = '', busy = false, error = false, code = null } = {}) {
        said.textContent = message;
        network.hidden = !(error && code === NEEDS_ANY_INTERFACE);
        line.classList.toggle('is-busy', busy);
        line.classList.toggle('is-error', error);
        input.classList.toggle('is-invalid', error);
        if (error) input.setAttribute('aria-invalid', 'true');
        else input.removeAttribute('aria-invalid');
    }

    /** What can be used now. While a code connects, only Cancel, and the box still has the focus it had. */
    function paint() {
        const connecting = going?.code === true;
        input.readOnly = connecting;
        server.disabled = connecting;
        server.hidden = server.options.length < 2 || asCode(input.value) === null;
        add.disabled = !canAdd(input.value);
        add.hidden = connecting;
        stop.hidden = !connecting;
    }

    /** Whether the focus is still here: on this, or on nothing, as a button that goes or is greyed out leaves it. */
    const here = () => document.activeElement === document.body || root.contains(document.activeElement);

    /** It's over: done, the box is emptied for the next; otherwise it keeps what's in it, selected to be typed over, and says why. */
    function settle(status, { done = false } = {}) {
        going = null;
        const focus = here();
        if (done) input.value = '';
        say(status);
        paint();
        // Selecting takes the focus as well, so it's left alone if that has gone elsewhere.
        if (!focus) return;
        input.focus();
        if (!done) input.select();
    }

    async function go() {
        if (going || !canAdd(input.value)) return;
        // A code as it's sent, whatever it was typed with between its halves.
        const typed = input.value;
        const value = asCode(typed) ?? typed.trim();
        const kind = kindOf(value);
        if (kind === null || kind === 'older') {
            settle({ message: kind === 'older' ? OLDER : NOT_ONE, error: true });
            return;
        }
        if (kind !== 'code') {
            going = { code: false };
            const made = await addLink(value).catch(() => null);
            if (!made) {
                settle({ message: NOT_ONE, error: true });
                return;
            }
            // Something else typed meanwhile stays.
            if (input.value === typed) settle(undefined, { done: true });
            else going = null;
            show(made.id);
            return;
        }
        if (!server.value) {
            settle({ message: NO_SERVER, error: true });
            return;
        }
        going = { code: true };
        const focus = here();
        say({ message: 'Connecting…', busy: true });
        paint();
        // Add has given way to Cancel, which mustn't be what a second press of Enter does.
        if (focus) input.focus();
        const answer = await connect(server.value, value).catch((error) => ({ message: error?.message || "Couldn't connect to the other device." }));
        if (answer.id) {
            settle(undefined, { done: true });
            show(answer.id);
        } else if (answer.cancelled) settle(answer.by === 'peer' ? { message: SENDER_CANCELLED, error: true } : undefined);
        else settle({ message: answer.message, error: true, code: answer.code });
    }

    /** What's in the box changed: what was said of it goes. */
    function changed() {
        say();
        paint();
    }

    /** A code, or its start, put as people read it, with the caret where it was in it. */
    function tidy() {
        const code = asCode(input.value);
        if (!code || code === input.value) return;
        const before = input.value.slice(0, input.selectionStart ?? input.value.length).replace(/[\s-]/g, '').length;
        const caret = before > 4 ? before + 1 : before;
        input.value = code;
        input.setSelectionRange(caret, caret);
    }

    input.addEventListener('input', (event) => {
        // Deleting is always the field's own, and so is a keyboard's composition until it's done.
        if (!event.isComposing && !String(event.inputType ?? '').startsWith('delete')) tidy();
        changed();
    });
    input.addEventListener('compositionend', () => {
        tidy();
        changed();
    });
    input.addEventListener('paste', (event) => {
        const value = pasted(event.clipboardData?.getData('text/plain') ?? '');
        if (value === null || input.readOnly) return;
        event.preventDefault();
        input.value = value;
        input.setSelectionRange(value.length, value.length);
        changed();
    });
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing) go();
    });
    add.addEventListener('click', go);
    stop.addEventListener('click', () => cancel());
    network.addEventListener('click', () => openNetwork());
    server.addEventListener('change', () => { picked = server.value; });
    paint();

    return {
        /** Whether a code is being tried: it has no card yet. */
        connecting: () => going?.code === true,
        /** There are downloads, or none: the box is a slim row over them, or in the middle of the page. */
        slim(on) {
            input.placeholder = on ? 'Enter a code or paste a link' : 'KWTP-4821 or https://…';
        },
        /** The saved servers changed: `fill(select, chosen)` lists them, with the one picked here chosen while it's saved, or the default. */
        servers(fill) {
            fill(server, picked);
            if (server.value !== picked) picked = null;
            paint();
        },
    };
}
