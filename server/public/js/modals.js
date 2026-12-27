import { acceptPlainHttp, PLAIN_HTTP_TEXTS } from './page-common.js';

// The pages' Bootstrap modals: the home page's, and the download page's
// "Connection Not Secure". A page that uses this loads Bootstrap's script.

/** The modal open now, which Escape closes: `{ el, modal, shown, closing }`. */
let openModal = null;

/**
 * Closes the open modal, as Cancel. Bootstrap ignores hide() while a modal is
 * still opening, so one asked to close then closes as soon as it's open.
 */
function closeOpenModal() {
  if (!openModal) return;
  if (openModal.shown) openModal.modal.hide();
  else openModal.closing = true;
}

/**
 * Closes `modalEl`, as Cancel, if it's the modal that's open, and waits until
 * it has gone.
 * @param {HTMLElement} modalEl
 * @returns {Promise<void>}
 */
export function closeModal(modalEl) {
  if (openModal?.el !== modalEl) return Promise.resolve();
  return new Promise((resolve) => {
    modalEl.addEventListener('hidden.bs.modal', () => resolve(), { once: true });
    closeOpenModal();
  });
}

/** Longer than the gap between a double-click's two clicks. */
const STEP_MS = 500;

/**
 * After a click brings up something shown only once, such as a new account
 * number, keeps a double-click's second click from closing it unread: for a
 * moment `closers` are off and, in a modal, so are its close button and its
 * backdrop. Escape still closes it.
 * @param {HTMLButtonElement[]} closers
 * @param {HTMLElement} [modalEl]
 * @param {() => void} [then] Called once they're back on: a button that's off can't take the focus.
 */
export function keepShown(closers, modalEl, then) {
  const off = [...closers, ...(modalEl?.querySelectorAll('.btn-close') ?? [])];
  // Bootstrap takes a press on the backdrop from the modal's own element.
  const ignore = (e) => { if (e.target === modalEl) e.stopImmediatePropagation(); };
  for (const el of off) el.disabled = true;
  modalEl?.addEventListener('mousedown', ignore, true);
  setTimeout(() => {
    for (const el of off) el.disabled = false;
    modalEl?.removeEventListener('mousedown', ignore, true);
    then?.();
  }, STEP_MS);
}

/**
 * Show a modal. Its close button, its backdrop and Escape close it, each as
 * Cancel, and the focus then goes back to what opened it, as electron-kit's
 * prompts do. The opener is the button that was pressed: WebKit doesn't focus
 * a button that's clicked.
 * @returns The modal's Bootstrap instance.
 */
export function showModal(modalEl, opener = document.activeElement) {
  const modal = window.bootstrap.Modal.getOrCreateInstance(modalEl);
  const open = { el: modalEl, modal, shown: false, closing: false };
  openModal = open;
  modalEl.addEventListener('shown.bs.modal', () => {
    open.shown = true;
    if (open.closing) modal.hide();
  }, { once: true });
  modalEl.addEventListener('hidden.bs.modal', () => {
    if (openModal === open) openModal = null;
    // Unless it's gone or been turned off meanwhile, such as Delete once it's deleted.
    if (opener instanceof HTMLElement && opener !== document.body) opener.focus();
  }, { once: true });
  modal.show();
  return modal;
}

/**
 * Show a modal asking to confirm, and return a promise. It settles once the
 * modal has gone, so another can open straight after.
 * @returns {Promise<boolean>} True if `confirmEl` was clicked, false if the modal closed otherwise.
 */
export function confirmWithModal(modalEl, confirmEl, withoutModal, opener) {
  return new Promise((resolve) => {
    if (!modalEl) {
      resolve(withoutModal);
      return;
    }

    const modal = showModal(modalEl, opener);
    let confirmed = false;

    const onConfirm = () => {
      confirmed = true;
      modal.hide();
    };

    confirmEl?.addEventListener('click', onConfirm, { once: true });
    modalEl.addEventListener('hidden.bs.modal', () => {
      confirmEl?.removeEventListener('click', onConfirm);
      resolve(confirmed);
    }, { once: true });
  });
}

/**
 * Escape closes the modal that's open, as Cancel, wherever the focus is, and
 * does nothing else; it's caught first, so Bootstrap's own handler on the
 * modal never sees it. With no modal open, `otherwise` is called.
 * @param {() => void} [otherwise]
 */
export function escapeClosesModals(otherwise = () => {}) {
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (openModal) {
      e.preventDefault();
      e.stopPropagation();
      closeOpenModal();
      return;
    }
    otherwise();
  }, true);
}

/**
 * Before a transfer or a sign-in on a plain-HTTP page: "Connection Not
 * Secure" (partials/plain-http-warning.ejs), with its own button, once per
 * page load for what it names (acceptPlainHttp()).
 * @param {'upload' | 'send' | 'download' | 'connect' | 'signIn'} transfer
 * @param {HTMLElement} opener - The button that was pressed, which gets the focus back.
 * @param {keyof typeof PLAIN_HTTP_TEXTS} [what] - What it says could be read: the files, unless it's said.
 * @returns {Promise<boolean>} Whether the transfer may go ahead.
 */
export function askBeforePlainHttp(transfer, opener, what = 'files') {
  return acceptPlainHttp(transfer, (button) => {
    const confirm = document.getElementById('confirmPlainHttp');
    confirm.textContent = button;
    document.getElementById('plainHttpText').textContent = PLAIN_HTTP_TEXTS[what];
    return confirmWithModal(document.getElementById('plainHttpModal'), confirm, false, opener);
  }, what);
}
