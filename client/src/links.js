// A link the page shows: its box (an upload card's, Invite Ready's), which shows
// the link's start, and its QR code.

/**
 * Keep the start of a read-only box in view when it's focused. A box filled by
 * script has its cursor after the last character, and focusing it scrolls
 * there. The end can still be scrolled to, and the text selected.
 * @param {HTMLInputElement} box
 */
export function startInView(box) {
    const settle = () => {
        const end = box.value.length;
        // Chromium scrolls to where the selection ends. A cursor nobody placed
        // goes to the start; the whole link, which Tab selects, stays selected, backwards.
        if (box.selectionEnd === end && [0, end].includes(box.selectionStart)) {
            box.setSelectionRange(0, end - box.selectionStart, 'backward');
        }
        box.scrollLeft = 0;
    };
    box.addEventListener('focus', () => {
        settle();
        // Tab's selection can come after the focus.
        setTimeout(settle);
    });
    box.addEventListener('blur', () => { box.scrollLeft = 0; });
}

/** An element with its class and text. */
function part(tag, className, text) {
    const made = document.createElement(tag);
    made.className = className;
    if (text) made.textContent = text;
    return made;
}

/**
 * A link as a QR code, in the popup the web pages have, over whatever is open.
 * The link can hold a file's key: the code is drawn here, by qr-code-styling,
 * which the page loads, and leaves the page with the popup.
 * @param {string} link
 * @param {() => void} [onClosed] - Called once it has closed, however it did.
 * @returns {(() => void) | null} What closes it, for a link that stops working while it's shown; null when it couldn't be drawn.
 */
export function showQrCode(link, onClosed = () => {}) {
    const code = part('div', 'qr-code');
    try {
        new globalThis.QRCodeStyling({
            width: 320,
            height: 320,
            type: 'svg',
            data: link,
            dotsOptions: { color: '#222222', type: 'rounded' },
        }).append(code);
    } catch {
        return null;
    }

    const title = part('h5', 'qr-title', 'Share via QR Code');
    title.id = 'qr-title';
    const close = part('button', 'btn-close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    const header = part('div', 'qr-header');
    header.append(title, close);
    const body = part('div', 'qr-body');
    body.append(code, part('p', 'small text-body-secondary', 'Scan to open the link.'));
    // The page's own is out of reach while this is open: the line about a direct send's code is read out here.
    const said = part('div', 'share-said visually-hidden');
    said.setAttribute('role', 'status');

    const dialog = part('dialog', 'qr-dialog');
    dialog.setAttribute('aria-labelledby', title.id);
    dialog.tabIndex = -1;
    dialog.append(header, body, said);

    const leave = () => {
        if (dialog.classList.contains('leaving')) return;
        dialog.classList.add('leaving');
        // Once it has faded out, the shade behind it last; at once with reduced motion. Nothing moves in a hidden page.
        const gone = Promise.allSettled(dialog.getAnimations({ subtree: true }).map((move) => move.finished));
        Promise.race([gone, new Promise((resolve) => { setTimeout(resolve, 1_000); })]).then(() => dialog.close());
    };
    close.addEventListener('click', leave);
    dialog.addEventListener('click', (event) => {
        if (event.target === dialog) leave();
    });
    dialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        leave();
    });
    // However it closed: Chromium closes it itself at a second Escape.
    dialog.addEventListener('close', () => {
        dialog.remove();
        onClosed();
    });
    document.body.append(dialog);
    dialog.showModal();
    // On the popup itself, as on the web pages, not its close button.
    dialog.focus();
    return leave;
}
