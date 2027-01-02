// The sharing code entry, on the home page and on a bare /p2p: one real text
// field drawn as eight boxes (four letters, a drawn dash, four digits).
// - Typing: the letters A to Z without I and O, upper-cased, then digits;
//   anything else is refused and changes nothing.
// - A filled box that's clicked or moved to is picked: tinted, with the ring and
//   no caret, and what's typed takes its character's place. An empty one has
//   the caret inside it. What's deleted leaves its box empty, and the others
//   where they are.
// - There's no Go: the eighth character sends the code. Enter sends a whole
//   code again after something stopped it, and a whole code that's changed
//   waits for it, saying so, so one only half put right is never sent.
// - Pasting: a code in any form, or text with exactly one code in it, sends
//   it; a piece of a code goes in from the box it's in if it fits; a link opens
//   (a hosted one with its key, a direct one its Ready to Connect, a Dropgate 3
//   one the older-version page); another server's link, and anything else,
//   say so on the line under the boxes.
// - One field to the accessibility tree, axe clean in both themes, and its
//   focus ring on the box where the next character goes.
import AxeBuilder from '@axe-core/playwright';
import crypto from 'node:crypto';
import { THEMES, expectFocusRings, useTheme } from '../helpers/contrast.mjs';
import { secretsOf } from '../helpers/privacy.mjs';
import { expect, test } from '../helpers/test.mjs';
import { pasteInto, typeIntoCodeBoxes } from '../helpers/webui.mjs';

const NOT_A_CODE = "That isn't a code or a Dropgate link.";
const PRESS_ENTER = 'Press Enter to confirm.';
const HINT = 'Four letters, then four digits. You may also paste a code or a link.';

/** Open the home page, once it has the server's settings. */
async function openHome(page) {
    await page.goto('/');
    await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
}

/** The characters the boxes show, in order, '' for an empty one. */
const boxes = (page) => page.locator('.code-cell').allTextContents();

/** Expect the value and what the boxes show to be `value`, with nothing said under them. */
async function expectHolds(page, value) {
    await expect(page.locator('#codeInput')).toHaveValue(value);
    await expect.poll(() => boxes(page)).toEqual([...value.padEnd(8, ' ')].map((c) => c.trim()));
}

/**
 * How the boxes look: each one's character, or '_' with none, in `[]` if it's
 * picked, `()` if it has the caret, and `<>` if it's in a longer selection.
 * Checks each looks as it's marked: the tint and ring, and a caret that's inside its box.
 */
async function looksLike(page, expected) {
    const look = () => page.locator('.code-cell').evaluateAll((all) => all.map((box) => {
        const ch = box.textContent || '_';
        const style = getComputedStyle(box);
        const ring = style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) === 2;
        const tint = style.backgroundColor !== getComputedStyle(document.body).backgroundColor;
        const caret = getComputedStyle(box, '::after');
        const drawn = caret.content !== 'none';
        const inside = drawn && parseFloat(caret.left) > 0 && parseFloat(caret.left) < box.clientWidth;
        if (ring && tint && !drawn) return `[${ch}]`;
        if (ring && !tint && inside) return `(${ch})`;
        if (!ring && tint && !drawn) return `<${ch}>`;
        return ring || tint || drawn ? `?${ch}?` : ch;
    }).join(' '));
    await expect.poll(look).toBe(expected);
}

/** Where in the field a box is, this far across it. */
const boxIn = (page, index, across) => page.locator('#codeInput').evaluate((field, at) => {
    const box = document.querySelectorAll('.code-cell')[at.index].getBoundingClientRect();
    const { x, y } = field.getBoundingClientRect();
    return { x: box.x - x + box.width * at.across, y: box.y - y + box.height / 2 };
}, { index, across });

/**
 * Click a box, this far across it. It's a click on the field, which scrolls it
 * into view first: after a reload or Back, a browser may leave the page at its
 * top, with the boxes below the window.
 */
async function clickBox(page, index, across = 0.5) {
    await page.locator('#codeInput').click({ position: await boxIn(page, index, across) });
}

/** A code made up for one test, noted so the privacy check looks for it in what was sent. */
function madeUpCode(page) {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const code = `${Array.from({ length: 4 }, () => letters[crypto.randomInt(letters.length)]).join('')}-${String(crypto.randomInt(10_000)).padStart(4, '0')}`;
    secretsOf(page).addCode(code);
    return code;
}

test.describe('on the home page', () => {
    test('typing takes the letters, upper-cased, then digits, and refuses anything else without changing a thing', async ({ page }) => {
        await openHome(page);
        await page.locator('#codeInput').click();
        // A digit, an I and an O where letters go; a dash and a space anywhere; a letter where digits go.
        await page.keyboard.type('k1mIOp');
        await expectHolds(page, 'KMP');
        await page.keyboard.type('i r-');
        await expectHolds(page, 'KMPR');
        await page.keyboard.type('xO4');
        await expectHolds(page, 'KMPR4');
        await expect(page.locator('#code-status')).toHaveText('');
        await expect(page.locator('#code-hint')).toHaveText(HINT);
        await expect(page.locator('#code-hint')).toBeVisible();
    });

    test('a filled box that is clicked is picked, wherever on it, and what is typed takes its place', async ({ page }) => {
        await openHome(page);
        await page.locator('#codeInput').click();
        await looksLike(page, '(_) _ _ _ _ _ _ _');
        await page.keyboard.type('KMPR48');
        await looksLike(page, 'K M P R 4 8 (_) _');
        for (const across of [0.1, 0.5, 0.9]) {
            await clickBox(page, 0);
            await looksLike(page, '[K] M P R 4 8 _ _');
            await clickBox(page, 2, across);
            await looksLike(page, 'K M [P] R 4 8 _ _');
        }
        // The wrong kind of character changes nothing, and it stays picked.
        await page.keyboard.type('7');
        await looksLike(page, 'K M [P] R 4 8 _ _');
        // The right one takes its place, and the next box is picked, over the dash too.
        await page.keyboard.type('x');
        await looksLike(page, 'K M X [R] 4 8 _ _');
        await page.keyboard.type('y');
        await looksLike(page, 'K M X Y [4] 8 _ _');
        await page.keyboard.type('a');
        await looksLike(page, 'K M X Y [4] 8 _ _');
        await page.keyboard.type('90');
        await looksLike(page, 'K M X Y 9 0 (_) _');
        await expectHolds(page, 'KMXY90');
        // A click on any empty box goes to the first.
        await clickBox(page, 1);
        await clickBox(page, 7);
        await looksLike(page, 'K M X Y 9 0 (_) _');
        await page.locator('#codeInput').blur();
        await looksLike(page, 'K M X Y 9 0 _ _');
        await expect(page).toHaveURL(/\/$/);
    });

    test('a tap picks a box as a click does', async ({ browser, baseURL }) => {
        const context = await browser.newContext({ hasTouch: true, baseURL, viewport: { width: 375, height: 700 } });
        const page = await context.newPage();
        await openHome(page);
        await page.locator('#codeInput').tap();
        await page.keyboard.type('KMPR4');
        await page.locator('#codeInput').tap({ position: await boxIn(page, 1, 0.8) });
        await looksLike(page, 'K [M] P R 4 _ _ _');
        await page.keyboard.type('x');
        await looksLike(page, 'K X [P] R 4 _ _ _');
        await context.close();
    });

    test('the arrows, Home and End go from box to box, and Shift selects', async ({ page }) => {
        await openHome(page);
        await page.locator('#codeInput').click();
        await page.keyboard.type('KMPR4');
        for (const [key, look] of [
            ['ArrowRight', 'K M P R 4 (_) _ _'],
            ['ArrowLeft', 'K M P R [4] _ _ _'],
            ['ArrowLeft', 'K M P [R] 4 _ _ _'],
            ['ArrowRight', 'K M P R [4] _ _ _'],
            ['ArrowRight', 'K M P R 4 (_) _ _'],
            ['Home', '[K] M P R 4 _ _ _'],
            ['ArrowLeft', '[K] M P R 4 _ _ _'],
            ['ArrowRight', 'K [M] P R 4 _ _ _'],
            ['Shift+ArrowRight', 'K <M> <P> R 4 _ _ _'],
            ['Shift+ArrowLeft', 'K [M] P R 4 _ _ _'],
            ['Shift+ArrowLeft', '<K> <M> P R 4 _ _ _'],
            ['ArrowRight', 'K M [P] R 4 _ _ _'],
            ['Shift+Home', '<K> <M> <P> R 4 _ _ _'],
            ['ArrowLeft', '[K] M P R 4 _ _ _'],
            ['End', 'K M P R 4 (_) _ _'],
            ['Shift+ArrowLeft', 'K M P R [4] _ _ _'],
            ['Shift+ArrowLeft', 'K M P <R> <4> _ _ _'],
            ['Shift+ArrowLeft', 'K M <P> <R> <4> _ _ _'],
        ]) {
            await page.keyboard.press(key);
            await test.step(key, () => looksLike(page, look));
        }
        // Typed over a selection: it all goes, and the rest stays where it is.
        await page.keyboard.type('x');
        await looksLike(page, 'K M X (_) _ _ _ _');
        await page.keyboard.type('y482');
        // Keys faster than the page draws.
        for (const key of ['ArrowLeft', 'ArrowLeft', 'ArrowLeft', '5', '6']) await page.keyboard.press(key);
        await looksLike(page, 'K M X Y 5 6 [2] _');
        // Ctrl+A, or Tab into the field, selects it all, and what's typed takes its place.
        await page.keyboard.press('ControlOrMeta+A');
        await looksLike(page, '<K> <M> <X> <Y> <5> <6> <2> _');
        await page.keyboard.type('r');
        await looksLike(page, 'R (_) _ _ _ _ _ _');
    });

    test('Backspace and Delete leave the box empty, with the caret in it, and the others where they are', async ({ page }) => {
        await openHome(page);
        await page.locator('#codeInput').click();
        await page.keyboard.type('KMPR48');
        await page.keyboard.press('Backspace');
        await looksLike(page, 'K M P R 4 (_) _ _');
        await page.keyboard.type('8');
        await clickBox(page, 3);
        await page.keyboard.press('Backspace');
        await looksLike(page, 'K M P (_) 4 8 _ _');
        await expect(page.locator('#codeInput')).toHaveValue('KMP48');
        await expect(page.locator('.code-cell.is-wrong')).toHaveCount(0);
        // Only what goes there can.
        await page.keyboard.type('7');
        await looksLike(page, 'K M P (_) 4 8 _ _');
        // Again goes back another; Delete takes the next.
        await page.keyboard.press('Backspace');
        await looksLike(page, 'K M (_) _ 4 8 _ _');
        await page.keyboard.press('Delete');
        await looksLike(page, 'K M (_) _ _ 8 _ _');
        // The arrows go through a gap box by box.
        for (const look of ['K M _ (_) _ 8 _ _', 'K M _ _ (_) 8 _ _', 'K M _ _ _ [8] _ _', 'K M _ _ _ 8 (_) _', 'K M _ _ _ 8 (_) _']) {
            await page.keyboard.press('ArrowRight');
            await looksLike(page, look);
        }
        for (const look of ['K M _ _ _ [8] _ _', 'K M _ _ (_) 8 _ _', 'K M _ (_) _ 8 _ _', 'K M (_) _ _ 8 _ _']) {
            await page.keyboard.press('ArrowLeft');
            await looksLike(page, look);
        }
        await page.keyboard.press('ArrowLeft');
        await looksLike(page, 'K [M] _ _ _ 8 _ _');
        await page.keyboard.type('n');
        await looksLike(page, 'K N (_) _ _ 8 _ _');
        await page.keyboard.press('End');
        await looksLike(page, 'K N _ _ _ 8 (_) _');
        await page.keyboard.type('2');
        // A click goes to the very box in a gap, and what's typed goes there.
        await clickBox(page, 4);
        await looksLike(page, 'K N _ _ (_) 8 2 _');
        await page.keyboard.type('4');
        await looksLike(page, 'K N _ _ 4 [8] 2 _');
        await clickBox(page, 2);
        await page.keyboard.type('pr4');
        await looksLike(page, 'K N P R 4 [8] 2 _');
        await expectHolds(page, 'KNPR482');
        await page.keyboard.press('Home');
        await page.keyboard.press('Delete');
        await looksLike(page, '(_) N P R 4 8 2 _');
        // Enter with the code not whole does nothing.
        await page.keyboard.press('Enter');
        await looksLike(page, '(_) N P R 4 8 2 _');
        await expect(page).toHaveURL(/\/$/);
    });

    test('a character deleted beside an empty box is typed again where it was', async ({ page }) => {
        await openHome(page);
        await page.locator('#codeInput').click();
        await page.keyboard.type('KMPR48');
        await clickBox(page, 4);
        await page.keyboard.press('Delete');
        await clickBox(page, 5);
        await page.keyboard.press('Delete');
        await looksLike(page, 'K M P R _ (_) _ _');
        await page.keyboard.type('9');
        await looksLike(page, 'K M P R _ 9 (_) _');
        await clickBox(page, 3);
        await page.keyboard.press('Backspace');
        await clickBox(page, 4);
        await page.keyboard.type('5');
        await looksLike(page, 'K M P _ 5 [9] _ _');
        // All of it selected, with the first box empty: what's typed or pasted starts from the first.
        for (const again of [() => page.keyboard.type('WXY'), () => pasteInto(page.locator('#codeInput'), 'WXY')]) {
            await clickBox(page, 0);
            await page.keyboard.press('Delete');
            await page.keyboard.press('ControlOrMeta+A');
            await again();
            await looksLike(page, 'W X Y (_) _ _ _ _');
            // And the same with them all deleted first.
            await clickBox(page, 0);
            await page.keyboard.press('Delete');
            await page.keyboard.press('ControlOrMeta+A');
            await page.keyboard.press('Delete');
            await looksLike(page, '(_) _ _ _ _ _ _ _');
            await again();
            await looksLike(page, 'W X Y (_) _ _ _ _');
        }
    });

    test('a piece pasted in the middle goes over what is there, and one that does not fit changes nothing', async ({ page }) => {
        await openHome(page);
        await page.locator('#codeInput').click();
        await page.keyboard.type('KMPR482');
        await clickBox(page, 1);
        await pasteInto(page.locator('#codeInput'), 'xy');
        await looksLike(page, 'K X Y [R] 4 8 2 _');
        await pasteInto(page.locator('#codeInput'), 'nn');
        await expect(page.locator('#code-status')).toHaveText(NOT_A_CODE);
        await looksLike(page, 'K X Y [R] 4 8 2 _');
        await pasteInto(page.locator('#codeInput'), 'z-90');
        await looksLike(page, 'K X Y Z 9 0 [2] _');
        await expect(page.locator('#code-status')).toHaveText('');
        // A dash alone does nothing.
        await pasteInto(page.locator('#codeInput'), '-');
        await looksLike(page, 'K X Y Z 9 0 [2] _');
    });

    test('what a keyboard puts in or takes out without a word first is taken box by box too', async ({ page }) => {
        await openHome(page);
        const field = page.locator('#codeInput');
        await field.click();
        await page.keyboard.type('KMPR');
        /** As a phone's keyboard may: the value is changed, then there's only an input event. */
        const change = (value, caret) => field.evaluate((el, to) => {
            el.value = to.value;
            el.setSelectionRange(to.caret, to.caret);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText' }));
        }, { value, caret });
        await page.keyboard.press('Home');
        await page.keyboard.press('Delete');
        await looksLike(page, '(_) M P R _ _ _ _');
        await page.keyboard.press('End');
        await looksLike(page, '_ M P R (_) _ _ _');
        // A space or a dash: nothing moves.
        await change('MPR ', 4);
        await looksLike(page, '_ M P R (_) _ _ _');
        // A Backspace it calls composing.
        await change('MP', 2);
        await looksLike(page, '_ M P (_) _ _ _ _');
        await clickBox(page, 1);
        await looksLike(page, '_ [M] P _ _ _ _ _');
        await change('-P', 1);
        await looksLike(page, '_ [M] P _ _ _ _ _');
        await change('xP', 1);
        await looksLike(page, '_ X [P] _ _ _ _ _');
        // All of it selected, and typed over with the letter it began with.
        await page.keyboard.press('ControlOrMeta+A');
        await looksLike(page, '_ <X> <P> _ _ _ _ _');
        await change('X', 1);
        await looksLike(page, 'X (_) _ _ _ _ _ _');
    });

    test('Undo puts a character back in the box it was in, and picks it', async ({ page }) => {
        await openHome(page);
        const field = page.locator('#codeInput');
        await field.click();
        await page.keyboard.type('KMPR4');
        await clickBox(page, 1);
        await page.keyboard.press('Delete');
        await looksLike(page, 'K (_) P R 4 _ _ _');
        await clickBox(page, 3);
        await page.keyboard.press('Delete');
        await looksLike(page, 'K _ P (_) 4 _ _ _');
        // Browsers differ in what they undo, so each step is put back as one would.
        const undo = (value) => field.evaluate((el, to) => {
            el.value = to;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyUndo' }));
        }, value);
        await undo('KPR4');
        await looksLike(page, 'K _ P [R] 4 _ _ _');
        // Several at once: what's typed next carries on after them.
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Delete');
        await looksLike(page, '(_) _ _ _ _ _ _ _');
        await undo('KPR4');
        await looksLike(page, 'K _ P R 4 (_) _ _');
        // And in the middle: the box after them.
        await clickBox(page, 0);
        await page.keyboard.press('Shift+ArrowRight');
        await looksLike(page, '<K> _ <P> R 4 _ _ _');
        await page.keyboard.press('Delete');
        await looksLike(page, '(_) _ _ R 4 _ _ _');
        await undo('KPR4');
        await looksLike(page, 'K _ P [R] 4 _ _ _');
        // One it has never held: letters in the first four, digits in the last.
        await undo('KM48');
        await looksLike(page, 'K M _ _ 4 8 (_) _');
    });

    test("a phone keyboard's composed character goes in the picked box, as a typed one does", async ({ page, browserName }) => {
        test.skip(browserName !== 'chromium', 'Only Chromium lets a test compose text');
        await openHome(page);
        await page.locator('#codeInput').click();
        await page.keyboard.type('KMPR4');
        await clickBox(page, 1);
        await looksLike(page, 'K [M] P R 4 _ _ _');
        const cdp = await page.context().newCDPSession(page);
        const compose = async (text) => {
            await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
            await cdp.send('Input.insertText', { text: '' }).catch(() => {});
        };
        await compose('x');
        await looksLike(page, 'K X [P] R 4 _ _ _');
        // One of the wrong kind is put back.
        await compose('7');
        await looksLike(page, 'K X [P] R 4 _ _ _');
        await page.keyboard.press('End');
        await compose('8');
        await looksLike(page, 'K X P R 4 8 (_) _');
    });

    test('the eighth character opens the receive page with the code after the #, with no Go to press', async ({ page, server }) => {
        await openHome(page);
        await expect(page.getByRole('button', { name: 'Go' })).toHaveCount(0);
        const code = madeUpCode(page);
        const opened = page.waitForRequest((r) => r.isNavigationRequest() && new URL(r.url()).pathname === '/p2p');
        await typeIntoCodeBoxes(page, code.toLowerCase());
        await opened;
        // The receive page takes the code out of its address before anything else.
        await expect(page).toHaveURL(`${server.baseUrl}/p2p`);
    });

    for (const [what, pasted] of [
        ['a code in lower case with spaces', (code) => ` ${code.toLowerCase().replace('-', ' ')} `],
        ['a code without its dash', (code) => code.replace('-', '')],
        ['text with one code in it', (code) => `Your code is ${code}. See you soon!`],
        ['a code on its own line', (code) => `Here it is:\n${code}\nThanks`],
        // An upload's ID with a code's shape between its dashes doesn't count as a second code.
        ['one code before an upload\'s ID', (code) => `${code} for cf8a1b76-edff-4471-9c2f-1a6b8d0e5f73`],
        ['one code after an upload\'s ID', (code) => `cf8a1b76-edff-4471-9c2f-1a6b8d0e5f73 is the upload, ${code} the code`],
    ]) {
        test(`pasting ${what} opens the receive page`, async ({ page, server }) => {
            await openHome(page);
            const code = madeUpCode(page);
            await pasteInto(page.locator('#codeInput'), pasted(code));
            await expect(page).toHaveURL(`${server.baseUrl}/p2p`);
        });
    }

    test('a real paste from the clipboard, Ctrl+V, goes the same way', async ({ page, context, browserName, server }) => {
        test.skip(browserName !== 'chromium', 'Only Chromium lets a test put text on the system clipboard');
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await openHome(page);
        const code = madeUpCode(page);
        await page.evaluate((text) => navigator.clipboard.writeText(text), `The code: ${code}`);
        await page.locator('#codeInput').focus();
        await page.keyboard.press('ControlOrMeta+V');
        await expect(page).toHaveURL(`${server.baseUrl}/p2p`);
    });

    test('pasting a piece of a code puts it in where the caret is if it fits there, and otherwise says so and changes nothing', async ({ page, server }) => {
        await openHome(page);
        const code = madeUpCode(page);
        const field = page.locator('#codeInput');
        await pasteInto(field, code.slice(0, 4).toLowerCase());
        await expectHolds(page, code.slice(0, 4));
        // Letters where the digits go don't fit.
        await pasteInto(field, 'AB');
        await expect(page.locator('#code-status')).toHaveText(NOT_A_CODE);
        await expect(page.locator('#code-hint')).toBeHidden();
        await expect(field).toHaveAttribute('aria-invalid', 'true');
        await expectHolds(page, code.slice(0, 4));
        // The digits do, and make it whole, so it opens.
        await pasteInto(field, code.slice(5));
        await expect(page).toHaveURL(`${server.baseUrl}/p2p`);
    });

    test("pasting anything that isn't a code or a link says so under the boxes, until the next change", async ({ page }) => {
        await openHome(page);
        const field = page.locator('#codeInput');
        for (const pasted of [
            'hello there',
            // Two codes: it can't tell which.
            'ABCD-1234 or EFGH-5678',
            // An upload's bare ID can't be typed or pasted any more: its link can.
            '3f2a9c1e-7b4d-4e8a-9c2f-1a6b8d0e5f73',
            'ABCO-1234',
            // A code's shape inside a longer run of digits isn't a code, nor is one a dash joins to more.
            'Ref ABCD-12345',
            'Ref X-ABCD-1234',
            'Ref ABCD-1234-5',
        ]) {
            await pasteInto(field, pasted);
            await expect(page.locator('#code-status'), pasted).toHaveText(NOT_A_CODE);
            await expectHolds(page, '');
        }
        await page.keyboard.type('K');
        await expect(page.locator('#code-status')).toHaveText('');
        await expect(field).not.toHaveAttribute('aria-invalid', 'true');
        await expect(page.locator('#code-hint')).toBeVisible();
    });

    for (const [how, keys] of [['typed over', []], ['deleted and typed again', ['Delete']]]) test(`back at the home page after a code failed, a code with a character ${how} waits for Enter`, async ({ page, server }) => {
        await openHome(page);
        const code = madeUpCode(page);
        await typeIntoCodeBoxes(page, code);
        await expect(page).toHaveURL(`${server.baseUrl}/p2p`);
        await page.goBack();
        await expect(page).toHaveURL(`${server.baseUrl}/`);
        await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
        const value = code.replace('-', '');
        // The browser puts the code back in the field, the boxes show it, and it waits.
        await expectHolds(page, value);
        await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
        await clickBox(page, 0);
        const first = value[0] === 'K' ? 'M' : 'K';
        secretsOf(page).addCode(first + code.slice(1));
        for (const key of keys) await page.keyboard.press(key);
        await page.keyboard.type(first);
        await expectHolds(page, first + value.slice(1));
        await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
        await expect(page).toHaveURL(`${server.baseUrl}/`);
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(`${server.baseUrl}/p2p`);
    });

    test("an upload's ID with a code's shape between its dashes isn't a code: nothing opens, and no try is spent", async ({ page, server }) => {
        await openHome(page);
        let sockets = 0;
        page.on('websocket', () => { sockets += 1; });
        const field = page.locator('#codeInput');
        // "EDFF-4471" sits between the ID's dashes.
        await pasteInto(field, 'cf8a1b76-edff-4471-9c2f-1a6b8d0e5f73');
        await expect(page.locator('#code-status')).toHaveText(NOT_A_CODE);
        await expectHolds(page, '');
        await expect(page).toHaveURL(`${server.baseUrl}/`);
        expect(sockets, 'connections opened').toBe(0);
    });

    test("pasting another server's link says it must be from this one, and a link this server doesn't know isn't a Dropgate link", async ({ page, server }) => {
        await openHome(page);
        const field = page.locator('#codeInput');
        await pasteInto(field, `https://other.example.net/${crypto.randomUUID()}`);
        await expect(page.locator('#code-status')).toHaveText('URL must be from this server.');
        await pasteInto(field, `${server.baseUrl}/not-a-share`);
        await expect(page.locator('#code-status')).toHaveText(NOT_A_CODE);
        await expect(page).toHaveURL(`${server.baseUrl}/`);
    });

    test("pasting a direct transfer's link opens its Ready to Connect page, and nothing is connected", async ({ page, server }) => {
        await openHome(page);
        const secret = crypto.randomBytes(32).toString('base64url');
        const link = `${server.baseUrl}/p2p#${secret}`;
        secretsOf(page).addLink(link);
        let sockets = 0;
        page.on('websocket', () => { sockets += 1; });
        await pasteInto(page.locator('#codeInput'), link);
        await expect(page).toHaveURL(link);
        await expect(page.locator('#title')).toHaveText(/ready to connect|can't connect/i);
        expect(sockets, 'connections opened').toBe(0);
    });

    test('the field is one text box to the accessibility tree, with its label and hint, and axe finds nothing in either theme', async ({ page }) => {
        await openHome(page);
        await expect(page.locator('#codeCard')).toMatchAriaSnapshot(`
          - heading "Enter Sharing Code" [level=2]
          - text: Sharing code
          - textbox "Sharing code"
          - status
          - text: ${HINT}
        `);
        await expect(page.locator('#codeCard').getByRole('textbox')).toHaveCount(1);
        // The input lies over the cells, so every click and tap on them reaches it.
        // Both measured in one go: two separate measurements can straddle the page moving as it settles (a font arriving).
        const [input, cells] = await page.evaluate(() => ['#codeInput', '.code-cells'].map((selector) => {
            const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
            return { x, y, width, height };
        }));
        for (const side of ['x', 'y', 'width', 'height']) expect(Math.abs(input[side] - cells[side]), side).toBeLessThan(1);
        await expect(page.locator('#codeInput')).toHaveAccessibleDescription(HINT);
        await expect(page.locator('#codeInput')).toHaveAttribute('autocomplete', 'one-time-code');
        await expect(page.locator('#codeInput')).toHaveAttribute('autocapitalize', 'characters');
        await expect(page.locator('#codeInput')).toHaveAttribute('spellcheck', 'false');

        const found = [];
        for (const theme of THEMES) {
            await useTheme(page, theme);
            for (const [state, bring] of [
                ['empty', async () => { await page.locator('#codeInput').blur(); }],
                ['part-typed and focused', async () => { await page.locator('#codeInput').focus(); await page.keyboard.type('KMP'); }],
                ['with an error', async () => { await pasteInto(page.locator('#codeInput'), 'hello'); }],
            ]) {
                await bring();
                const { violations } = await new AxeBuilder({ page }).include('#codeCard').analyze();
                for (const v of violations) found.push(`${theme}, ${state}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
                await page.locator('#codeInput').fill('');
            }
        }
        expect(found).toEqual([]);
    });

    test("the field's focus ring shows on the box where the next character goes", async ({ page }) => {
        await openHome(page);
        await page.locator('#codeInput').focus();
        await page.keyboard.type('KM');
        await expect(page.locator('.code-cell.is-active')).toHaveCount(1);
        expect(await page.locator('.code-cell').evaluateAll((all) => all.findIndex((box) => box.classList.contains('is-active')))).toBe(2);
        await page.locator('#codeInput').fill('');
        await page.locator('#codeInput').blur();
        await expect(page.locator('.code-cell.is-active')).toHaveCount(0);
        // Every Tab stop on the page, the code's field among them.
        await expectFocusRings(page, 'the home page');
    });

    test.describe('with direct transfer off', () => {
        test.use({ serverEnv: { ENABLE_P2P: 'false' } });

        test('a whole code that can\'t be opened stays, with why under it, and Enter tries it again', async ({ page }) => {
            await openHome(page);
            const code = madeUpCode(page);
            await typeIntoCodeBoxes(page, code);
            await expect(page.locator('#code-status')).toHaveText('Direct transfer is disabled on this server.');
            await expectHolds(page, code.replace('-', ''));
            // Everything the line says from here on.
            await page.evaluate(() => {
                window.__said = [];
                const line = document.querySelector('#code-status');
                new MutationObserver(() => window.__said.push(line.textContent)).observe(line, { subtree: true, childList: true, characterData: true });
            });
            await page.keyboard.press('Enter');
            await expect.poll(() => page.evaluate(() => window.__said)).toContain('Opening the transfer…');
            await expect(page.locator('#code-status')).toHaveText('Direct transfer is disabled on this server.');
        });

        /** What the line under the boxes says from here on, each change to it, as a screen reader would hear it. */
        async function listen(page) {
            await page.evaluate(() => {
                window.__said = [];
                const line = document.querySelector('#code-status');
                new MutationObserver(() => window.__said.push(line.textContent)).observe(line, { subtree: true, childList: true, characterData: true });
            });
            return () => page.evaluate(() => window.__said.splice(0));
        }

        /** Another character of the same kind. */
        const other = (ch) => (/[0-9]/.test(ch) ? String((Number(ch) + 1) % 10) : ch === 'K' ? 'M' : 'K');

        /** The home page with a whole code in the boxes, which couldn't be opened. */
        async function withFailedCode(page) {
            await openHome(page);
            const code = madeUpCode(page).replace('-', '');
            await typeIntoCodeBoxes(page, code);
            await expect(page.locator('#code-status')).toHaveText('Direct transfer is disabled on this server.');
            return code;
        }

        test('a whole code that is changed waits for Enter, says so once, and is never sent half put right', async ({ page }) => {
            const code = await withFailedCode(page);
            // Nothing is left to pick after the eighth: it's the last box, with no caret outside it.
            await looksLike(page, `${[...code.slice(0, 7)].join(' ')} [${code[7]}]`);
            const said = await listen(page);
            const fixed = code.slice(0, 1) + other(code[1]) + code.slice(2, 6) + other(code[6]) + code[7];
            secretsOf(page).addCode(`${fixed.slice(0, 4)}-${fixed.slice(4)}`);
            await clickBox(page, 1);
            await page.keyboard.type(fixed[1]);
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            await expect(page.locator('#code-hint')).toBeHidden();
            await expect(page.locator('#codeInput')).not.toHaveAttribute('aria-invalid', 'true');
            await clickBox(page, 6);
            // The wrong kind of character changes nothing, and it still waits.
            await page.keyboard.type('x');
            await page.keyboard.type(fixed[6]);
            await expectHolds(page, fixed);
            expect(await said()).toEqual([PRESS_ENTER]);
            await page.keyboard.press('Enter');
            await expect(page.locator('#code-status')).toHaveText('Direct transfer is disabled on this server.');
            expect(await said()).toEqual(['Opening the transfer…', 'Direct transfer is disabled on this server.']);
        });

        test('a whole code changed and changed back, or with a character deleted and typed again, waits for Enter too', async ({ page }) => {
            const code = await withFailedCode(page);
            const said = await listen(page);
            await clickBox(page, 2);
            await page.keyboard.type(other(code[2]));
            await page.keyboard.press('ArrowLeft');
            await page.keyboard.type(code[2]);
            await expectHolds(page, code);
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            expect(await said()).toEqual([PRESS_ENTER]);

            await clickBox(page, 5);
            await page.keyboard.press('Backspace');
            // Not whole, there's nothing to confirm: the hint is back, and Enter does nothing.
            await expect(page.locator('#code-status')).toHaveText('');
            await expect(page.locator('#code-hint')).toBeVisible();
            await page.keyboard.press('Enter');
            await page.keyboard.type(code[5]);
            await expectHolds(page, code);
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            // A piece pasted over some of it waits as well.
            await clickBox(page, 4);
            await pasteInto(page.locator('#codeInput'), code.slice(4, 6));
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            expect(await said()).not.toContain('Opening the transfer…');
        });

        test('a code Undo brings back waits for Enter', async ({ page }) => {
            const code = await withFailedCode(page);
            const said = await listen(page);
            await page.keyboard.press('ControlOrMeta+A');
            await page.keyboard.press('Delete');
            await expectHolds(page, '');
            await page.keyboard.press('ControlOrMeta+Z');
            // Whether a browser undoes this is its own affair: brought back as one would, it's the same.
            await page.locator('#codeInput').evaluate((el, value) => {
                el.value = value;
                el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyUndo' }));
            }, code);
            await expectHolds(page, code);
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            expect(await said()).not.toContain('Opening the transfer…');
        });

        test('a code half put right when the page was reloaded still waits for Enter', async ({ page }) => {
            const code = await withFailedCode(page);
            // Put back as a browser would: into the field, with no input event, in a page that never saw the whole code.
            await page.reload();
            await expect(page.locator('#securityText')).not.toHaveText(/checking/i);
            await page.locator('#codeInput').evaluate((el, value) => {
                // Firefox puts the whole code back by itself: emptied first, as if it hadn't.
                el.value = '';
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.value = value;
                window.dispatchEvent(new PageTransitionEvent('pageshow'));
            }, code.slice(0, 1) + code.slice(2));
            await looksLike(page, [...code.slice(0, 1), ...code.slice(2, 4), '_', ...code.slice(4)].join(' '));
            await expect(page.locator('#code-status')).toHaveText('');
            // At the top, where a browser may leave it.
            await page.evaluate(() => window.scrollTo(0, 0));
            await clickBox(page, 3);
            await page.keyboard.type('K');
            await expectHolds(page, code.slice(0, 1) + code.slice(2, 4) + 'K' + code.slice(4));
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
        });

        test('a whole code already in the field as the page starts waits for Enter, and says so', async ({ page }) => {
            const code = madeUpCode(page).replace('-', '');
            // As a browser would put it back before the page's own script has run.
            await page.addInitScript((value) => {
                new MutationObserver((_, observer) => {
                    const field = document.querySelector('#codeInput');
                    if (!field) return;
                    observer.disconnect();
                    field.value = value;
                }).observe(document, { subtree: true, childList: true });
            }, code);
            await openHome(page);
            await expectHolds(page, code);
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            await page.locator('#codeInput').focus();
            await page.keyboard.press('Enter');
            await expect(page.locator('#code-status')).toHaveText('Direct transfer is disabled on this server.');
        });

        test("the line is still there when Back brings the page from the browser's cache", async ({ page }) => {
            const code = await withFailedCode(page);
            /** As a browser says it, with the page just as it was left. */
            const comeBack = () => page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
            await clickBox(page, 2);
            await page.keyboard.type(other(code[2]));
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            const said = await listen(page);
            await comeBack();
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            expect(await said()).toEqual([]);
            // One that couldn't be opened waits for Enter as well.
            await page.keyboard.press('Enter');
            await expect(page.locator('#code-status')).toHaveText('Direct transfer is disabled on this server.');
            await comeBack();
            await expect(page.locator('#code-status')).toHaveText(PRESS_ENTER);
            // One left part-way has nothing to say.
            await page.keyboard.press('Backspace');
            await comeBack();
            await expect(page.locator('#code-status')).toHaveText('');
        });

        test('a code filled in by something that says so twice is sent once', async ({ page }) => {
            await openHome(page);
            const said = await listen(page);
            await page.locator('#codeInput').evaluate((el, value) => {
                for (let i = 0; i < 2; i++) {
                    el.value = value;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                }
            }, madeUpCode(page).replace('-', ''));
            await expect(page.locator('#code-status')).toHaveText('Direct transfer is disabled on this server.');
            expect(await said()).toEqual(['Opening the transfer…', 'Direct transfer is disabled on this server.']);
        });

        test('a whole code pasted over another goes at once, and so does a new one typed after the boxes were emptied or all selected', async ({ page }) => {
            await withFailedCode(page);
            const said = await listen(page);
            const sentOnce = async (what) => {
                await expect(page.locator('#code-status'), what).toHaveText('Direct transfer is disabled on this server.');
                await expect.poll(async () => (await said()).filter((text) => text === 'Opening the transfer…').length, what).toBe(1);
            };
            await clickBox(page, 3);
            await pasteInto(page.locator('#codeInput'), madeUpCode(page));
            await sentOnce('pasted');
            for (const [what, keys] of [['emptied', ['ControlOrMeta+A', 'Backspace']], ['all selected', ['ControlOrMeta+A']]]) {
                for (const key of keys) await page.keyboard.press(key);
                await page.keyboard.type(madeUpCode(page));
                await sentOnce(what);
            }
        });
    });
});

test.describe('on a bare /p2p', () => {
    test.beforeEach(async ({ page }) => {
        await page.goto('/p2p');
        const canConnect = await page.evaluate(() => typeof window.RTCPeerConnection === 'function');
        test.skip(!canConnect, "This browser can't make direct transfers, so the page never asks for a code");
        await expect(page.locator('#code-card')).toBeVisible();
    });

    test('typing a code connects here, and a code nobody is sending brings the boxes back with what to do', async ({ page, server }) => {
        const code = madeUpCode(page);
        await page.locator('#codeInput').click();
        await page.keyboard.type(code.toLowerCase());
        await expect(page.locator('#title')).toHaveText('Transfer Failed', { timeout: 30_000 });
        await expect(page.locator('#code-card')).toBeVisible();
        await expect(page.locator('#code-status')).toHaveText('Ask the sender for the code their page shows now.');
        await expectHolds(page, '');
        await expect(page).toHaveURL(`${server.baseUrl}/p2p`);
    });

    test("pasting a direct link opens its Ready to Connect here; pasting anything else says so, and nothing is typed while a link is opening", async ({ page, server }) => {
        await pasteInto(page.locator('#codeInput'), 'hello');
        await expect(page.locator('#code-status')).toHaveText(NOT_A_CODE);
        await pasteInto(page.locator('#codeInput'), `${server.baseUrl}/not-a-share`);
        await expect(page.locator('#code-status')).toHaveText(NOT_A_CODE);
        await pasteInto(page.locator('#codeInput'), `https://other.example.net/${crypto.randomUUID()}`);
        await expect(page.locator('#code-status')).toHaveText('URL must be from this server.');

        // This page asked the server nothing yet, so a direct link waits on its answer (is direct transfer on?):
        // held here, the link is still opening, and nothing can be typed meanwhile.
        let release;
        const held = new Promise((resolve) => { release = resolve; });
        await page.route('**/api/info', async (route) => { await held; await route.continue(); });
        const secret = crypto.randomBytes(32).toString('base64url');
        const link = `${server.baseUrl}/p2p#${secret}`;
        secretsOf(page).addLink(link);
        await pasteInto(page.locator('#codeInput'), link);
        await expect(page.locator('#code-status')).toHaveText('Opening the link…');
        await page.keyboard.type('KMPR');
        await expectHolds(page, '');
        release();
        await expect(page.locator('#title')).toHaveText('Ready to Connect');
        await expect(page.locator('#code-card')).toBeHidden();
        await expect(page).toHaveURL(link);
    });

    test('the field is the same one text box there, and axe finds nothing in either theme', async ({ page }) => {
        await expect(page.locator('#code-card').getByRole('textbox')).toHaveCount(1);
        await expect(page.locator('#code-card').getByRole('textbox')).toHaveAccessibleName('Sharing code');
        const found = [];
        for (const theme of THEMES) {
            await useTheme(page, theme);
            const { violations } = await new AxeBuilder({ page }).include('#code-card').analyze();
            for (const v of violations) found.push(`${theme}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
        }
        expect(found).toEqual([]);
    });
});
