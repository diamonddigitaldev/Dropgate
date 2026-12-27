// A box that only shows a link (an upload card's, Invite Ready's), and an
// account number's.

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
