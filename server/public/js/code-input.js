// The sharing code entry: one real <input>, drawn as eight boxes (four
// letters, a drawn dash, four digits). Screen readers and password managers
// see one text field; the boxes are a picture of its value, kept in step with
// it, and the input lies over them, its own text and caret invisible.
// - Typing: the first four take the code's letters (A to Z without I and O),
//   upper-cased; the last four digits only. Anything else is refused: the box
//   flashes and nothing changes. A dash or a space is passed over.
// - A filled box that's clicked or moved to is picked: its character is the
//   input's selection, and what's typed takes its place. Only an empty box has
//   a caret, inside it.
// - Backspace, Delete, Home, End and selecting are the field's own. What's
//   deleted leaves its box empty, and the others where they are. The arrows go
//   from box to box.
// - Pasting (or dropping text): a code in any form fills it; a link goes to
//   the page (onLink); a piece of a code that fits from the box it's in goes in
//   over what's there; text with exactly one code in it gives that code (not one a dash
//   joins to more letters or digits, as in an upload's ID); anything else
//   says "That isn't a code or a Dropgate link."
// - There's no Go: once all eight are in, however they got there, the code
//   goes (onGo). Enter sends a whole code again, after something stopped it.
// - A whole code that's then changed waits for Enter, and the status line says
//   so: a code takes one try, and sending it at each change would spend that on
//   one only half put right. A whole code pasted in still goes at once, and
//   emptying the boxes starts afresh.
// - The status line under the boxes says what's happening, or what went wrong.

const LETTER = 'A-HJ-NP-Z';
const PREFIX = new RegExp(`^(?:[${LETTER}]{0,4}|[${LETTER}]{4}[0-9]{0,4})$`);
const WHOLE = new RegExp(`^[${LETTER}]{4}[0-9]{4}$`);
const TYPED_CODE = new RegExp(`^([${LETTER}]{4})-?([0-9]{4})$`, 'i');
// A code in text stands apart: no letter or digit against it, and no dash joining it to more of them
// (an upload's ID, "cf8a1b76-edff-4471-…", isn't a code, nor is "Ref ABCD-12345").
const CODE_IN_TEXT = new RegExp(`(?<![A-Za-z0-9])(?<![A-Za-z0-9]-)([${LETTER}]{4})[-\\s]?([0-9]{4})(?![A-Za-z0-9])(?!-[A-Za-z0-9])`, 'gi');
// A code with some of it missing anywhere: its letters, then its digits.
const PARTLY = new RegExp(`^([${LETTER}]{0,4})([0-9]{0,4})$`);
const A_LETTER = new RegExp(`^[${LETTER}]$`);
const A_DIGIT = /^[0-9]$/;
const LINK = /^https?:\/\/\S+$/i;
const LENGTH = 8;

export const NOT_A_CODE = "That isn't a code or a Dropgate link.";
const PRESS_ENTER = 'Press Enter to confirm.';

/** Whether `value` is a whole code as the input holds it: eight characters, no dash. */
export function isWholeCode(value) {
  return WHOLE.test(value);
}

/** The code as people read it, with its dash: `ABCD-1234`. */
export function withDash(value) {
  return `${value.slice(0, 4)}-${value.slice(4)}`;
}

/** Whether `piece` can go in the boxes from box `at`: each character of the right kind for its own. */
function fits(piece, at) {
  return at + piece.length <= LENGTH && [...piece].every((ch, i) => (at + i < 4 ? A_LETTER : A_DIGIT).test(ch));
}

/** `value` in the boxes: letters from the first, digits from the fifth. What isn't either's goes from the first, with no gaps. */
function laidOut(value) {
  const partly = PARTLY.exec(value);
  const across = partly ? partly[1].padEnd(4) + partly[2] : value;
  return Array.from({ length: LENGTH }, (_, i) => (across[i] ?? '').trim());
}

/**
 * What a paste (or dropped text) does, going in from box `at`:
 * - `{ kind: 'code', value }`: the boxes take a whole code;
 * - `{ kind: 'piece', piece }`: a piece of a code, put in as typed;
 * - `{ kind: 'link', link }`: a link, for the page to open;
 * - `{ kind: 'refused' }`: none of these;
 * - `{ kind: 'nothing' }`: nothing pasted, or only a dash.
 */
export function readPaste(text, at) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return { kind: 'nothing' };
  const typed = TYPED_CODE.exec(trimmed.replace(/\s+/g, ''));
  if (typed) return { kind: 'code', value: (typed[1] + typed[2]).toUpperCase() };
  if (LINK.test(trimmed)) return { kind: 'link', link: trimmed };
  const piece = trimmed.replace(/[\s-]+/g, '').toUpperCase();
  if (!piece) return { kind: 'nothing' };
  if (fits(piece, at)) return { kind: 'piece', piece };
  const found = new Set([...trimmed.matchAll(CODE_IN_TEXT)].map((m) => (m[1] + m[2]).toUpperCase()));
  if (found.size === 1) return { kind: 'code', value: [...found][0] };
  return { kind: 'refused' };
}

/**
 * Draws the boxes. `active` is the box what's typed goes in, or -1: picked if
 * it's filled, and with the caret in it if not. `selected` has the boxes of a
 * longer selection, and `refusedAt` is the box that flashes for a refused key,
 * or -1.
 */
export function paintCode(field, { cells, active = -1, selected = [], focused, refusedAt = -1 }) {
  field.querySelectorAll('.code-cell').forEach((box, i) => {
    const ch = cells[i];
    if (box.textContent !== ch) box.textContent = ch;
    box.classList.toggle('is-filled', ch !== '');
    box.classList.toggle('is-wrong', ch !== '' && !fits(ch, i));
    box.classList.toggle('is-selected', selected.includes(i));
    box.classList.toggle('is-active', active === i);
    box.classList.toggle('is-picked', active === i && ch !== '');
    box.classList.toggle('caret-in', active === i && ch === '');
    box.classList.toggle('is-refused', refusedAt === i);
  });
  field.classList.toggle('is-focused', focused);
}

/**
 * Shows a status under the boxes: `{ message, busy }` while something runs
 * (with a spinner), `{ message, error: true }` for what went wrong, or
 * nothing at all.
 */
export function paintStatus(root, { message = '', busy = false, error = false } = {}) {
  const line = root.querySelector('.code-status');
  const field = root.querySelector('.code-field');
  const input = field.querySelector('input');
  line.querySelector('.code-status-text').textContent = message;
  line.classList.toggle('is-busy', busy && Boolean(message));
  line.classList.toggle('is-error', error && Boolean(message));
  field.classList.toggle('is-invalid', error && Boolean(message));
  field.classList.toggle('is-busy', busy);
  if (error && message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
  input.readOnly = busy;
  root.classList.toggle('has-status', Boolean(message));
}

/**
 * Brings a code entry to life. `root` holds the field (`.code-field` with its
 * input and boxes) and the status line (`.code-status`). `onGo(code)` gets a
 * whole code, upper case with its dash, as soon as it's in; `onLink(link)` a
 * pasted link. Returns the entry's controls.
 */
export function mountCodeInput(root, { onGo, onLink }) {
  const field = root.querySelector('.code-field');
  const input = field.querySelector('input');
  // What's in each box. The input's value is these without the gaps.
  let cells = laidOut(input.value);
  // The empty box the caret was put in, or -1: the input's own caret can't tell the boxes of a gap apart.
  let spot = -1;
  // The boxes each value was last in, for Undo, which knows the value only.
  const laid = new Map();
  // The value and selection before the change under way, and its boxes.
  let before = { value: input.value, start: 0, end: 0, cells, spot };
  let refusedAt = -1;
  let refusedTimer = 0;
  let busy = false;
  let frame = 0;
  // A whole code has been in the boxes since they were last empty, so a changed one waits for Enter.
  // (One the browser put back after a reload may have been whole before it.)
  let hadWhole = input.value !== '';
  // One has been in them at all, so Undo may bring it back.
  let everWhole = hadWhole;
  // The status line says to press Enter.
  let waiting = false;
  // While a mouse button is down the selection is the browser's to make, and while a keyboard composes, the keyboard's.
  let pressing = false;
  let composing = false;

  const focused = () => document.activeElement === input;
  const selection = () => ({ start: input.selectionStart ?? input.value.length, end: input.selectionEnd ?? input.value.length });

  /** The box of the value's character `index`. */
  const boxOf = (index) => cells.map((ch, i) => (ch ? i : -1)).filter((i) => i !== -1)[index];
  /** How many characters are in the boxes before `box`. */
  const indexAt = (box) => cells.slice(0, box).filter(Boolean).length;
  /** The box a caret at `index` is in: where it was put, or the one after the character before it, or the last. */
  const caretBox = (index) => (spot !== -1 && !cells[spot] && indexAt(spot) === index ? spot
    : Math.min(index > 0 ? boxOf(index - 1) + 1 : 0, LENGTH - 1));

  /** The boxes as they are, or from the first when the value was changed by something else. */
  function sync() {
    if (cells.join('') === input.value) return;
    cells = laidOut(input.value.slice(0, LENGTH));
    spot = -1;
    if (input.value) hadWhole = everWhole = true;
    if (isWholeCode(input.value) && !busy) askForEnter();
  }

  /** The boxes a selection is over, and the one what's typed goes in. */
  function where({ start, end } = selection()) {
    if (start === end) return { active: caretBox(start), selected: [] };
    const selected = Array.from({ length: end - start }, (_, i) => boxOf(start + i));
    return { active: selected.length === 1 ? selected[0] : -1, selected };
  }

  /** The box what's put in goes from: the first, over everything there, or where the selection starts. */
  function startBox(from = selection()) {
    const { active, selected } = where(from);
    return selected.length > 1 && selected.length === input.value.length ? 0 : selected[0] ?? active;
  }

  /** Goes to a box: picks it if it's filled, and puts the caret in it if not. */
  function goTo(box) {
    const index = indexAt(box);
    spot = cells[box] ? -1 : box;
    input.setSelectionRange(index, index + (cells[box] ? 1 : 0), 'forward');
  }

  /** The box after the last filled one, or the last: the furthest that's gone to. */
  const furthest = () => Math.min(cells.findLastIndex(Boolean) + 1, LENGTH - 1);

  /** A caret the browser left at a filled box picks it. */
  function settle() {
    if (!focused() || pressing || composing) return;
    sync();
    const { start, end } = selection();
    if (start === end && cells[caretBox(start)]) goTo(caretBox(start));
  }

  const note = () => { before = { value: input.value, ...selection(), cells: [...cells], spot }; laid.set(before.value, before.cells); };
  /** Undoes a change: the value, the boxes and the selection as noted. */
  const putBack = (was) => {
    input.value = was.value;
    cells = [...was.cells];
    spot = was.spot;
    if (focused()) input.setSelectionRange(was.start, was.end, 'forward');
  };

  function paint() {
    frame = 0;
    sync();
    settle();
    // A press moves the input's own caret, which isn't where the box is, until it's let go.
    if (pressing && selection().start === selection().end) return;
    const on = focused();
    const { active, selected } = on ? where() : { active: -1, selected: [] };
    if (on && !composing) note();
    paintCode(field, { cells, active, selected: selected.length > 1 ? selected : [], focused: on, refusedAt });
  }
  const repaint = () => { if (!frame) frame = requestAnimationFrame(paint); };

  function setStatus(status) {
    waiting = false;
    busy = Boolean(status?.busy);
    paintStatus(root, status ?? {});
  }

  /** A whole code is waiting for Enter: the line says so, once, not again at each key meanwhile. */
  function askForEnter() {
    if (waiting) return;
    setStatus({ message: PRESS_ENTER });
    waiting = true;
  }

  function go() {
    if (!busy && isWholeCode(input.value)) onGo?.(withDash(input.value));
  }

  /** Notes what the boxes held before a change, or hold after one. */
  function keepTrack(value) {
    if (!value) { hadWhole = false; spot = -1; }
    else if (isWholeCode(value)) hadWhole = everWhole = true;
  }

  /**
   * New boxes, put in by the code, and the caret in `box`: the old status goes,
   * and a whole code goes at once, or waits for Enter if it's a changed one.
   */
  function setCells(next, box) {
    const whole = isWholeCode(next.join(''));
    const wait = whole && hadWhole;
    cells = next;
    input.value = cells.join('');
    composing = pressing = false;
    spot = -1;
    if (focused()) goTo(Math.min(box, furthest()));
    if (wait) askForEnter();
    else setStatus(null);
    keepTrack(input.value);
    paint();
    note();
    if (!wait) go();
  }
  const setCode = (value) => setCells(laidOut(value), LENGTH);

  /**
   * Puts `piece` in the boxes from where `from` (a value, selection and boxes)
   * is, over what's selected and then what's there. If it doesn't fit, nothing
   * changes.
   */
  function put(piece, from) {
    putBack(from);
    const { selected } = where(from);
    const at = startBox(from);
    if (!fits(piece, at)) { refuse(at); return; }
    // Over everything that was there is as good as emptied first.
    keepTrack(selected.length === from.value.length ? '' : from.value);
    const next = [...cells];
    for (const box of selected) next[box] = '';
    [...piece].forEach((ch, i) => { next[at + i] = ch; });
    setCells(next, at + piece.length);
  }

  function refuse(box) {
    refusedAt = box;
    clearTimeout(refusedTimer);
    refusedTimer = setTimeout(() => { refusedAt = -1; repaint(); }, 300);
    repaint();
  }

  // A key typed, or text put in by the browser or a password manager: the
  // value it would make is checked first, and a refused one never lands.
  input.addEventListener('beforeinput', (event) => {
    // While it opens, nothing goes in: Chromium fires this even on a read-only input.
    if (busy) { event.preventDefault(); return; }
    settle();
    note();
    if (event.inputType !== 'insertText' && event.inputType !== 'insertReplacementText') return;
    const data = event.data ?? event.dataTransfer?.getData('text/plain') ?? '';
    const piece = data.replace(/[\s-]+/g, '').toUpperCase();
    event.preventDefault();
    // A dash or a space: the dash is drawn, so it's passed over.
    if (!piece) return;
    const typed = TYPED_CODE.exec(data.replace(/\s+/g, ''));
    if (typed && before.start === 0 && before.end === before.value.length) { keepTrack(''); setCode((typed[1] + typed[2]).toUpperCase()); }
    else put(piece, before);
  });

  // Whatever wasn't checked first (a keyboard's composition, a fill that
  // skipped beforeinput): what it put in goes in the boxes as if typed, or is
  // taken if the whole makes a code or the start of one, and otherwise it's
  // put back. Deleting is always the field's own.
  input.addEventListener('input', (event) => {
    const value = input.value;
    const was = before;
    const type = String(event.inputType || '');
    // Nothing goes in while it opens, whatever put it there.
    if (busy) { putBack(was); return; }
    const compact = value.replace(/[\s-]+/g, '').toUpperCase();
    // Undo and Redo may bring back a code that was sent, or one only half put right.
    if (type.startsWith('history') && PARTLY.test(compact)) {
      hadWhole = everWhole;
      const next = [...(laid.get(compact) ?? laidOut(compact))];
      // To the box that changed, or the one after them if several characters came back.
      const changed = next.map((_, i) => i).filter((i) => next[i] !== was.cells[i]);
      const back = changed.filter((i) => next[i]);
      setCells(next, back.length > 1 ? back.at(-1) + 1 : changed[0] ?? LENGTH);
      return;
    }
    // Some of it went, whatever a keyboard calls that: its boxes are left empty.
    // (With all of it selected, what's left was typed over it.)
    const over = value !== '' && was.start === 0 && was.end === was.value.length;
    const { start } = selection();
    const gone = was.value.length - value.length;
    if (gone > 0 && !over && was.value.slice(0, start) + was.value.slice(start + gone) === value) {
      cells = [...was.cells];
      spot = was.spot;
      const from = where(was).active;
      const boxes = Array.from({ length: gone }, (_, i) => boxOf(start + i));
      for (const box of boxes) cells[box] = '';
      // Delete from an empty box stays in it.
      spot = was.start === was.end && start === was.start ? from : boxes[0];
      keepTrack(was.value);
      keepTrack(value);
      setStatus(null);
      paint();
      note();
      return;
    }
    const head = was.value.slice(0, was.start);
    const tail = was.value.slice(was.end);
    if (value.length > head.length + tail.length && value.startsWith(head) && value.endsWith(tail)) {
      const piece = value.slice(head.length, value.length - tail.length).replace(/[\s-]+/g, '').toUpperCase();
      composing = false;
      if (piece) { put(piece, was); return; }
      // Only a dash or a space.
      putBack(was);
      repaint();
      return;
    }
    if (PREFIX.test(compact)) { keepTrack(was.value); setCode(compact); return; }
    putBack(was);
    refuse(startBox(was));
  });
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; repaint(); });

  function takePasted(text) {
    if (busy) return;
    sync();
    settle();
    note();
    const read = readPaste(text, startBox());
    if (read.kind === 'nothing') return;
    if (read.kind === 'code') { keepTrack(''); setCode(read.value); }
    else if (read.kind === 'piece') put(read.piece, before);
    else if (read.kind === 'link') { setStatus(null); onLink?.(read.link); }
    else setStatus({ message: NOT_A_CODE, error: true });
  }

  input.addEventListener('paste', (event) => {
    event.preventDefault();
    takePasted(event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text') || '');
  });
  input.addEventListener('drop', (event) => {
    const text = event.dataTransfer?.getData('text/plain');
    if (text === undefined) return;
    event.preventDefault();
    input.focus();
    takePasted(text);
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      go();
      return;
    }
    pressing = false;
    settle();
    const { start, end } = selection();
    const picked = end - start === 1;
    const { key } = event;
    const word = event.ctrlKey || event.metaKey || event.altKey;
    if (event.shiftKey) {
      // Selecting back from a picked box takes that box too.
      if (!picked || input.selectionDirection === 'backward') return;
      if (key === 'ArrowLeft' || key === 'Home' || key === 'ArrowUp') {
        event.preventDefault();
        input.setSelectionRange(key === 'ArrowLeft' && !word ? Math.max(start - 1, 0) : 0, end, 'backward');
      }
      return;
    }
    if (key === 'Home' || key === 'End' || key === 'ArrowUp' || key === 'ArrowDown') spot = -1;
    if (word || (!picked && start !== end)) return;
    const { active } = where();
    if (key === 'ArrowLeft') {
      event.preventDefault();
      goTo(Math.max(active - 1, 0));
    } else if (key === 'ArrowRight') {
      event.preventDefault();
      goTo(Math.min(active + 1, Math.max(active, furthest())));
    }
  });

  // A click is on the box clicked, wherever on it, not where the input's own
  // (invisible, narrower) text would put the caret.
  input.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    // A press on the input's own selected text would keep it selected, or drag it away.
    if (event.detail === 1 && !event.shiftKey) { const { start } = selection(); input.setSelectionRange(start, start); }
    pressing = true;
  });
  input.addEventListener('click', (event) => {
    pressing = false;
    if (input.selectionStart !== input.selectionEnd) return;
    sync();
    const boxes = [...field.querySelectorAll('.code-cell')];
    const box = boxes.findIndex((el) => event.clientX < el.getBoundingClientRect().right);
    goTo(box === -1 ? furthest() : Math.min(box, furthest()));
    repaint();
  });
  for (const type of ['blur', 'contextmenu']) input.addEventListener(type, () => { pressing = false; });
  // Let go somewhere else, with no click here.
  window.addEventListener('mouseup', () => {
    if (pressing) setTimeout(() => { pressing = false; repaint(); });
  });

  for (const type of ['focus', 'blur', 'select', 'keyup', 'keydown', 'mouseup']) input.addEventListener(type, repaint);
  document.addEventListener('selectionchange', () => { if (focused()) repaint(); });

  // Back at this page, the browser may put the field's old value in after this has run.
  window.addEventListener('pageshow', repaint);

  paint();
  if (isWholeCode(input.value)) askForEnter();

  return {
    /** Empties it, with no status. */
    clear() { input.value = ''; pressing = everWhole = false; laid.clear(); keepTrack(''); setStatus(null); paint(); note(); },
    /** `{ message, busy }` while something runs, `{ message, error: true }` for what went wrong, or null. */
    setStatus,
    /** Back at the page, with what was opening left: it can be used again, and a whole code waits for Enter. */
    resume() {
      if (!isWholeCode(input.value)) { setStatus(null); return; }
      hadWhole = everWhole = true;
      askForEnter();
    },
    focus() { input.focus(); },
    get value() { return input.value; },
  };
}
