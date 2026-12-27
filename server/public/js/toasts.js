import { copyWithTick } from './page-common.js';

/** Each toast type's glyph, as electron-kit's. */
const TOAST_ICONS = { info: 'info', success: 'check_circle', warning: 'warning', danger: 'error' };

/** How long a toast stays: electron-kit's --timing-toast. */
const TOAST_MS = 4500;

/**
 * Show a toast, as electron-kit's kit.ui.toast() does: under the others, for
 * 4.5 s or until its close button is pressed. A danger toast is announced at
 * once (role="alert"); the rest politely, through the host's live region. The
 * message is text, never markup.
 * @param {string} text
 * @param {'info' | 'success' | 'warning' | 'danger'} [type]
 */
export function showToast(text, type = 'info') {
  if (!Object.hasOwn(TOAST_ICONS, type)) type = 'info';
  const icon = document.createElement('span');
  icon.className = 'material-icons-round toast-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = TOAST_ICONS[type];

  const body = document.createElement('div');
  body.className = 'toast-body';
  body.textContent = String(text || '');

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.title = 'Dismiss';
  close.setAttribute('aria-label', 'Dismiss');
  close.innerHTML = '<span class="material-icons-round" aria-hidden="true">close</span>';

  const note = document.createElement('div');
  note.className = `toast-note toast-${type}`;
  if (type === 'danger') note.setAttribute('role', 'alert');
  note.append(icon, body, close);
  document.getElementById('toast-host').append(note);

  let closed = false;
  const dismiss = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    note.classList.add('leaving');
    const gone = () => note.remove();
    note.addEventListener('transitionend', gone, { once: true });
    // In case nothing transitions (reduced motion, a hidden page).
    setTimeout(gone, 1000);
  };
  close.addEventListener('click', dismiss);
  const timer = setTimeout(dismiss, TOAST_MS);
}

/** Copy a link from its Copy button (copyWithTick()), and say whether it was copied. */
export async function copyLink(button, link) {
  if (await copyWithTick(button, link)) showToast('Link copied.', 'success');
  else showToast("Couldn't copy the link.", 'danger');
}

/** Copy an account number from its Copy button, as copyLink() does a link. */
export async function copyNumber(button, number) {
  if (await copyWithTick(button, number)) showToast('Number copied.', 'success');
  else showToast("Couldn't copy the number.", 'danger');
}
