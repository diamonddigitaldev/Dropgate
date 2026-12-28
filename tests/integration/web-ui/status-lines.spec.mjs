// What a status card says under its title, and any note under that, breaks into
// even lines, so no word is left alone on the last: on every page and card, on
// a phone 393 px wide. A long file or server name still wraps inside the card,
// and nothing breaks somewhere else as a transfer's numbers change.
import crypto from 'node:crypto';
import { madeUpFile } from '../helpers/files.mjs';
import { uploadWithCore } from '../helpers/hosted.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';
import { openLink } from '../helpers/webui.mjs';

test.use({ viewport: { width: 393, height: 852 } });

/** The home page's cards, and what each says under its title. */
const HOME = [
    '#progressSub', '#progressNote', '#progressBytes', '#p2pWaitSub', '#p2pCodeNote', '#p2pLinkLabel', '#shareSub',
    '#inviteCard h2 + .text-body-secondary', '#numberAdmin', '#numberCard .small.text-body-secondary', '#inviteInvalidCard h2 + .text-body-secondary',
];

/**
 * Shows `line` and its card, and gives how it breaks in each case:
 * - `plain` and `even`: the widths of its lines without the rule and with it,
 *   for a text cut where, without it, one word is left alone on the last line.
 * - `over`: whether a long name runs out of the line.
 * - `moved`: the texts that broke at another word than the one before them.
 */
const linesOf = (line) => line.evaluate(async (el) => {
    const { percentComplete, formatTimeLeft } = await import('/js/page-common.js');
    for (const hidden of [el, el.closest('.card')]) hidden.hidden = false;

    /** Each line of the text: its width, and the word it starts with. */
    const lines = () => {
        const text = el.firstChild;
        const range = document.createRange();
        const found = [];
        for (const word of text.data.matchAll(/\S+/g)) {
            range.setStart(text, word.index);
            range.setEnd(text, word.index + word[0].length);
            const { top, left, right } = range.getBoundingClientRect();
            const last = found.at(-1);
            if (last && Math.abs(last.top - top) < 2) last.right = right;
            else found.push({ top, left, right, at: word.index, word: word[0] });
        }
        return found.map((l) => ({ ...l, width: l.right - l.left }));
    };
    const say = (text) => {
        el.textContent = text;
        return lines();
    };

    // Words added one by one, until the last is alone on a second line.
    const words = 'This message is made of words that are short so that one of them is left on a line of its own in any font it is shown in'.split(' ');
    const width = (all) => all.map((l) => Math.round(l.width));
    el.style.textWrap = 'wrap';
    let plain = [];
    let count = 1;
    while (plain.length < 2 && count < words.length) plain = say(words.slice(0, ++count).join(' '));
    el.style.textWrap = '';
    const even = lines();

    const name = `${'anamewithnowheretobreak'.repeat(8)}.bin`;
    say(`Saved as "${name}".`);
    const over = el.scrollWidth > el.clientWidth;

    const moved = [];
    const percents = Array.from({ length: 101 }, (_, i) => percentComplete(i, 'Keep this tab open.'));
    const left = Array.from({ length: 301 }, (_, s) => `Waiting for the recipient to come back. ${formatTimeLeft((300 - s) * 1000, 0)} left.`);
    for (const texts of [percents, left]) {
        let before = null;
        for (const text of texts) {
            const breaksOf = () => say(text).slice(1).map((l) => text.slice(0, l.at).split(' ').length).join();
            let breaks = breaksOf();
            // Now and then WebKit breaks a text that fits on one line at any word, and is right the next time it's
            // laid out. A break that really moved is there again.
            if (before !== null && breaks !== before) breaks = breaksOf();
            if (before !== null && breaks !== before) moved.push(text);
            before = breaks;
        }
    }
    return { plain: width(plain), even: width(even), over, moved };
});

async function expectEvenLines(page, selector, what) {
    const { plain, even, over, moved } = await linesOf(page.locator(selector));
    const how = (widths) => Math.min(...widths) / Math.max(...widths);
    expect(plain, `${what}: the text takes two lines`).toHaveLength(2);
    expect.soft(even, `${what}: evened out, it still takes two lines`).toHaveLength(2);
    expect.soft(how(even), `${what}: how even its lines are (${even} px; ${plain} px without the rule)`).toBeGreaterThan(0.6);
    expect.soft(over, `${what}: a long name runs over`).toBe(false);
    expect.soft(moved, `${what}: what broke at another word as its numbers changed`).toEqual([]);
}

test("the home page's cards", async ({ page }) => {
    await page.goto('/');
    for (const line of HOME) await expectEvenLines(page, line, line);
});

test('the download page', async ({ page, server }) => {
    const { link } = await uploadWithCore(server, [madeUpFile('Even lines é.bin', 1000, 981)]);
    secretsOf(page).addLink(link);
    await openLink(page, link);
    await expect(page.locator('#download-button')).toBeVisible();
    await expectEvenLines(page, '#status-message', 'the download page');
});

test('the direct transfer page', async ({ page }) => {
    await page.goto('/p2p');
    await expect(page.locator('#title')).not.toHaveText('Direct Transfer');
    for (const line of ['#message', '#pause-note']) await expectEvenLines(page, line, line);
});

test('the not-found page, and a link from an older version', async ({ page }) => {
    await openLink(page, `/${crypto.randomUUID()}`);
    await expectEvenLines(page, '#status-message', 'the not-found page');
    await openLink(page, `/b/${crypto.randomUUID()}`);
    await expectEvenLines(page, '#status-message', 'the older-version page');
});
