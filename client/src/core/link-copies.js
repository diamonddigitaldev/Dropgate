'use strict';

// Copying a finished upload's link, and telling whether it really was copied,
// since the notification says so. On Linux under Wayland, an app may set the
// clipboard only as the person presses a key or a button in its focused
// window: a copy made any other way never reaches the clipboard, though
// Electron says it was written and reads it back. So there a copy counts only
// after a press since the window was last focused. A link that couldn't be
// copied is copied once it can be: as the window is next opened, or, under
// Wayland, at the first press in it. Only the latest is kept for that, by its
// upload's ID, and a copy the person makes meanwhile replaces it. Kept apart
// from Electron, so the client's tests can run it.

const NOT_PLAIN = ['Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'ContextMenu', 'Paste'];

/**
 * Whether a key press is just a key, not a shortcut's nor the start of one,
 * nor the menu's: it may be about to paste what the person copied elsewhere.
 * @param {{ key: string, control: boolean, shift: boolean, alt: boolean, meta: boolean }} input - Electron's before-input-event's.
 */
const isPlainKey = ({ key, control, shift, alt, meta }) => !(control || shift || alt || meta || NOT_PLAIN.includes(key));

class LinkCopies {
    #copy;
    #linkOf;
    #copied;
    #needsPress;
    #pressed = false;
    /** The upload whose link is still to be copied. */
    #due = null;
    /** Counts the copies asked for, so one that fails late never replaces a newer one. */
    #turn = 0;

    /**
     * @param {object} options
     * @param {(link: string) => Promise<void>} options.copy - Copy it, rejecting if it couldn't be.
     * @param {(id: string) => string | null | undefined} options.linkOf - An upload's link, while it has one.
     * @param {(id: string, copied: boolean) => void} options.copied - A link kept for later has been copied, or still couldn't be.
     * @param {boolean} [options.needsPress] - Whether a copy needs a press in the window (Wayland).
     */
    constructor({ copy, linkOf, copied, needsPress = false }) {
        this.#copy = copy;
        this.#linkOf = linkOf;
        this.#copied = copied;
        this.#needsPress = needsPress;
    }

    /**
     * An upload finished: copy its link.
     * @param {string} id
     * @param {() => boolean} canWait - Whether, now that it couldn't be, the window can still be opened for it.
     * @returns {Promise<'copied' | 'later' | 'failed' | 'replaced'>} 'later': it's copied once it can be. 'replaced': it couldn't be, but something newer was being copied by then.
     */
    async finished(id, canWait) {
        const turn = this.replaced();
        if ((!this.#needsPress || this.#pressed) && await this.#try(this.#linkOf(id))) return 'copied';
        if (turn !== this.#turn) return 'replaced';
        if (!canWait()) return 'failed';
        this.#due = id;
        return 'later';
    }

    /** Whether this upload's link is still to be copied. */
    waiting(id) {
        return this.#due === id;
    }

    /** Something newer is being copied: a link kept for later no longer is. */
    replaced() {
        this.#due = null;
        return ++this.#turn;
    }

    /** The window was opened. */
    opened() {
        return this.#needsPress ? undefined : this.#copyDue();
    }

    /**
     * A press in the window.
     * @param {boolean} [plain] - A left-click or a plain key (isPlainKey()): any other may be about to paste.
     */
    pressed(plain = true) {
        this.#pressed = true;
        return plain ? this.#copyDue() : undefined;
    }

    /** The window lost the focus. */
    left() {
        this.#pressed = false;
    }

    async #copyDue() {
        const id = this.#due;
        if (id === null) return;
        this.replaced();
        const link = this.#linkOf(id);
        // Deleted from its server, or its card removed, meanwhile.
        if (link) this.#copied(id, await this.#try(link));
    }

    async #try(link) {
        try {
            await this.#copy(link);
            return true;
        } catch {
            return false;
        }
    }
}

module.exports = { LinkCopies, isPlainKey };
