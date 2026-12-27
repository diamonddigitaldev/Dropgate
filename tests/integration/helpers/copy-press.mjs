// A press on a Copy button. Its icon is a tick for only 1.5 s, and a toast from an earlier copy says the same as the
// new one, so a test that looks after the press can miss the tick, or wait for the wrong toast. These watch from before it.
import { expect } from './test.mjs';

/** The toasts shown since watchCopy(), in a locator of their host. */
export const NEW_TOAST = '.toast-note:not([data-earlier])';

/** Before Copy is pressed: sets apart the toasts showing now, and from here on notes each icon the button shows, its name with it, and when. */
export const watchCopy = (button) => button.evaluate((el) => {
    for (const note of document.querySelectorAll('.toast-note')) note.dataset.earlier = '';
    el.iconWatch?.disconnect();
    const seen = [];
    el.iconsSeen = seen;
    el.iconWatch = new MutationObserver(() => {
        const icon = el.textContent.trim();
        if (icon !== seen.at(-1)?.icon) seen.push({ icon, name: el.getAttribute('aria-label'), at: performance.now() });
    });
    el.iconWatch.observe(el, { childList: true, characterData: true, subtree: true });
});

/** Each icon the button has shown since watchCopy(), in order: none if it never changed. */
export const iconsSeen = (button) => button.evaluate((el) => el.iconsSeen.map(({ icon }) => icon));

/** Since watchCopy(), the button was a tick for at least about 1.5 s, once, then the copy icon again, and called `name` throughout. */
export async function expectTicked(button, name) {
    await expect.poll(() => iconsSeen(button), { message: 'the icons Copy showed' }).toEqual(['check', 'content_copy']);
    const [tick, back] = await button.evaluate((el) => el.iconsSeen);
    expect([tick.name, back.name], "the button's name").toEqual([name, name]);
    // By the page's own clock, with some slack. A slow machine can only make it longer.
    expect(back.at - tick.at, 'how long the tick showed, in ms').toBeGreaterThan(1_400);
}
