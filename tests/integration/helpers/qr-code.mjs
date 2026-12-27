// What a link's QR code popup holds, and how it looks and moves: the web
// pages' (Bootstrap's modal) and the desktop app's are read the same way, so a
// test can hold one to the other.
import { createRequire } from 'node:module';

const qrcode = createRequire(new URL('../../../server/package.json', import.meta.url))('qrcode-generator');

/** Where each app has the popup's parts. */
export const WEB_POPUP = {
    popup: '#qrModal .modal-content', header: '#qrModal .modal-header', title: '#qrModalLabel', close: '#qrModal .btn-close',
    body: '#qrModal .modal-body', box: '#qrContainer', code: '#qrCanvas > svg', hint: '#qrHint',
};
export const DESKTOP_POPUP = {
    popup: '.qr-dialog', header: '.qr-header', title: '.qr-title', close: '.qr-dialog .btn-close',
    body: '.qr-body', box: '.qr-code', code: '.qr-code > svg', hint: '.qr-body p',
};

/**
 * How many dots of a drawn QR code aren't a link's, as a camera sees it.
 * @param {import('@playwright/test').Page} page - Any page, to read the picture in.
 * @param {Buffer} picture - A screenshot of the code.
 * @param {string} link
 */
export async function dotsNotOf(page, picture, link) {
    const code = qrcode(0, 'Q');
    code.addData(link, 'Byte');
    code.make();
    const count = code.getModuleCount();
    const drawn = await page.evaluate(async ({ base64, n }) => {
        const image = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d');
        canvas.drawImage(image, 0, 0);
        // qr-code-styling draws whole dots on 320, with what's left over round them.
        const dot = Math.floor(320 / n);
        const edge = Math.floor((320 - n * dot) / 2);
        const at = (i) => ((edge + (i + 0.5) * dot) / 320) * image.width;
        return Array.from({ length: n * n }, (_, i) => {
            const [red, green, blue] = canvas.getImageData(Math.floor(at(i % n)), Math.floor(at(Math.floor(i / n))), 1, 1).data;
            return red + green + blue < 384;
        });
    }, { base64: picture.toString('base64'), n: count });
    return drawn.filter((dark, i) => dark !== code.isDark(Math.floor(i / count), i % count)).length;
}

/**
 * How the popup looks once it's open: each part's place in it and its size,
 * colours and type, but for the font's own widths.
 * @param {import('@playwright/test').Page} page
 * @param {typeof WEB_POPUP} parts
 */
export const looksOf = (page, parts) => page.evaluate((selectors) => {
    const round = (value) => Math.round(value * 10) / 10;
    const popup = document.querySelector(selectors.popup).getBoundingClientRect();
    const looks = {
        'in the middle': [round(popup.left + popup.right - document.documentElement.clientWidth), round(popup.top + popup.bottom - innerHeight)].every((off) => Math.abs(off) <= 1),
    };
    for (const [part, selector] of Object.entries(selectors)) {
        const element = document.querySelector(selector);
        const box = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        looks[part] = {
            top: round(box.top - popup.top),
            height: round(box.height),
            // The title is as wide as its words are in the app's font.
            ...(part === 'title' ? {} : { left: round(box.left - popup.left), width: round(box.width) }),
            colour: style.color,
            background: style.backgroundColor,
            border: ['Top', 'Right', 'Bottom', 'Left'].map((side) => (style[`border${side}Width`] === '0px' ? 'none' : `${style[`border${side}Width`]} ${style[`border${side}Style`]} ${style[`border${side}Color`]}`)),
            radius: style.borderTopLeftRadius,
            type: `${style.fontSize} ${style.fontWeight} ${style.lineHeight} ${style.textAlign}`,
            opacity: style.opacity,
        };
        // The header's own corners are cut by the popup's.
        if (part === 'header') delete looks[part].radius;
    }
    return looks;
}, parts);

/** The words the popup shows. */
export const wordsOf = (page, parts) => page.evaluate(({ title, hint, close }) => [title, hint].map((part) => document.querySelector(part).textContent.trim())
    .concat(document.querySelector(close).getAttribute('aria-label')), parts);

/** From now on, note every move the popup and the shade behind it make. */
export const watchMoves = (page) => page.evaluate(() => {
    const moves = [];
    globalThis.__qrMoves = moves;
    document.addEventListener('transitionrun', ({ target, pseudoElement, propertyName }) => {
        const what = pseudoElement === '::backdrop' || target.matches('.modal-backdrop') ? 'the shade' : target.matches('.qr-dialog, #qrModal, #qrModal .modal-dialog') ? 'the popup' : null;
        if (!what) return;
        for (const move of target.getAnimations({ subtree: Boolean(pseudoElement) })) {
            const property = move.transitionProperty;
            if ((move.effect.pseudoElement ?? '') !== pseudoElement || property !== propertyName) continue;
            const { delay, duration, easing } = move.effect.getTiming();
            const frames = move.effect.getKeyframes();
            const value = (frame) => (property === 'transform' ? new DOMMatrix(frame.transform).m42 : Number(frame[property]));
            const seen = { what, property, from: value(frames[0]), to: value(frames.at(-1)), duration, easing: easing === 'linear' ? frames[0].easing : easing, at: null, over: false };
            moves.push(seen);
            // Read now: a move that's over keeps none of it.
            move.ready.then(() => { seen.at = move.startTime + delay; });
            move.finished.finally(() => { seen.over = true; });
        }
    }, true);
});

/** How many moves are noted, and whether they're all over. */
export const movesOver = (page) => page.evaluate(() => (globalThis.__qrMoves.every(({ over }) => over) ? globalThis.__qrMoves.length : 'moving'));

/**
 * The moves noted since the last time, in order: what moved, which of its
 * properties, from what to what, for how long and how, and how long after the
 * first of them it began.
 */
export const movesOf = (page) => page.evaluate(() => {
    const moves = globalThis.__qrMoves.splice(0);
    const first = Math.min(...moves.map(({ at }) => at));
    return moves.map(({ over, ...move }) => ({ ...move, at: Math.round(move.at - first) }))
        .sort((a, b) => a.at - b.at || a.property.localeCompare(b.property));
});
