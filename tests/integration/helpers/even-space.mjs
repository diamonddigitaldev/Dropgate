// Whether a status box has as much space below its last line as above its
// first. What counts is what can be seen: text, a control, an image or a
// progress bar, each measured by its own box (or, for text, the box of the
// element holding it, past any inline ones). An empty element, a margin left
// after the last line, or a hidden one's wrapper still taking room shows as
// space below that isn't above.
import { expect } from './test.mjs';

/** The space between a card's border and what it shows, above and below, in CSS pixels. */
function measure(card) {
    const shown = (el) => {
        if (!el.getClientRects().length) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.opacity !== '0';
    };
    const box = card.getBoundingClientRect();
    const style = getComputedStyle(card);
    const inner = { top: box.top + parseFloat(style.borderTopWidth), bottom: box.bottom - parseFloat(style.borderBottomWidth) };
    // The stats box fills the card's foot, with space of its own: what's above it is measured.
    const stats = card.querySelector('.stats-box:not([hidden])');
    if (stats) inner.bottom = stats.getBoundingClientRect().top;
    let top = Infinity;
    let bottom = -Infinity;
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        let el;
        if (node.nodeType === Node.TEXT_NODE) {
            if (!node.textContent.trim()) continue;
            el = node.parentElement;
        } else if (node.matches('button, input, select, textarea, img, svg, canvas, .progress')) {
            el = node;
        } else {
            continue;
        }
        if (!shown(el) || stats?.contains(el)) continue;
        while (el !== card && getComputedStyle(el).display === 'inline') el = el.parentElement;
        const at = el.getBoundingClientRect();
        if (!at.height) continue;
        top = Math.min(top, at.top);
        bottom = Math.max(bottom, at.bottom);
    }
    return { above: Math.round((top - inner.top) * 10) / 10, below: Math.round((inner.bottom - bottom) * 10) / 10 };
}

/**
 * Expect a status box to have the same space below its last line as above its
 * first, to within a pixel.
 * @param {import('@playwright/test').Locator} card
 * @param {string} what - Which box, in which status, for the message.
 */
export async function expectEvenSpace(card, what) {
    await expect(card).toBeVisible();
    await expect(async () => {
        const { above, below } = await card.evaluate(measure);        expect(Math.abs(below - above), `${what}: ${below}px below its last line, ${above}px above its first`).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 2_000 });
}
