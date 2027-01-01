import { DropgateError } from './dropgate-core.js';
import { askBeforePlainHttp, keepShown, showModal } from './modals.js';
import { countOf } from './page-common.js';
import { copyNumber } from './toasts.js';

// The home page's account, on a server with accounts on: the corner's Sign In
// or menu, the Sign In, Redeem Invite and Rotate Account Number dialogs, the
// invite view (/invite#<secret>), and core's credential provider.
//
// The sign-in lives in this module's memory and nowhere else: no cookie, no
// web storage, nothing in an address. One sign-in covers this visit's uploads
// and direct sends, and a reload asks again. An account number is in the page
// only while its own box shows it, and an invite's secret only until it's used.

const $ = (id) => document.getElementById(id);

/** The sign-in: `{ token, role, name }`, or null when signed out. */
let session = null;
/** The page's client, and its toasts and view (webui-main.js). */
let client = null;
let toast = () => {};
let away = () => {};
let showQR = async () => {};
/** The Accounts view (accounts-view.js), on a page the server serves it with; null on any other. */
let accountsView = null;
/** Whether the server has accounts on, from its info. */
let enabled = false;

/** Sign In's first line, by what opened it. From the corner, there's none. */
const FIRST_LINES = {
  header: '',
  'hosted.upload': 'Sign in to start your upload.',
  'direct.send': 'Sign in to start sending.',
  expired: 'Your sign-in has expired. Sign in again to carry on.',
};

const SIGN_IN_HELP = 'An account number is 16 digits.';
const REDEEM_HELP = 'Paste the link you were sent.';

/** A number as its box shows it: four groups of four. */
const grouped = (number) => String(number).replace(/(\d{4})(?=\d)/g, '$1 ');

/** What went wrong, in core's words, but for too many attempts, which says how long is left. */
export function messageOf(err, fallback) {
  if (DropgateError.is(err, 'RATE_LIMITED')) {
    const ms = Number(err.details?.retryAfterMs);
    const minutes = Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 60000) : 1;
    return `Too many attempts. Try again in ${countOf(minutes, 'minute')}.`;
  }
  return err?.message || fallback;
}

/** Whether `err` says the sign-in has ended, so asking again is the way on. */
export const signInEnded = (err) => DropgateError.is(err, 'AUTH_EXPIRED') || DropgateError.is(err, 'AUTH_REQUIRED') || DropgateError.is(err, 'ACCOUNT_DISABLED');

// -- Busy buttons and field errors ---------------------------------------------

/**
 * A button that's busy shows Bootstrap's spinner and `label` ("Signing In…"),
 * and can't be pressed. Not busy, it's as it was.
 */
export function setBusy(button, busy, label) {
  if (busy) {
    if (button.dataset.idle === undefined) button.dataset.idle = button.textContent;
    const spinner = document.createElement('span');
    spinner.className = 'spinner-border spinner-border-sm me-2';
    spinner.setAttribute('aria-hidden', 'true');
    button.replaceChildren(spinner, label);
    button.disabled = true;
  } else {
    if (button.dataset.idle !== undefined) button.textContent = button.dataset.idle;
    delete button.dataset.idle;
    button.disabled = false;
  }
}

/**
 * A form's button can't be pressed while its one required box is empty, and
 * with it off, Enter in the box does nothing either. setBusy() turns the button
 * back on, so this is asked again after it.
 */
const needs = (button, input) => { button.disabled = !input.value.trim(); };

/**
 * A field's help line, or in its place what's wrong with it, in red: the
 * field is marked invalid too, and its alert says it aloud, so colour never
 * carries it alone.
 */
function fieldLine({ input, help, alert, text }) {
  return {
    error(message) {
      help.textContent = message;
      help.classList.add('is-error');
      input.classList.add('is-invalid');
      input.setAttribute('aria-invalid', 'true');
      // Emptied first, so the same message twice is said twice.
      alert.textContent = '';
      setTimeout(() => { alert.textContent = message; }, 50);
    },
    clear() {
      help.textContent = text;
      help.classList.remove('is-error');
      input.classList.remove('is-invalid');
      // Said outright: with none, a browser may call an empty required box invalid.
      input.setAttribute('aria-invalid', 'false');
      alert.textContent = '';
    },
  };
}

// -- The corner ----------------------------------------------------------------

function paintCorner() {
  const bar = $('accountBar');
  if (!bar) return;
  bar.hidden = !enabled;
  $('signInBtn').hidden = Boolean(session);
  $('accountMenu').hidden = !session;
  const admin = session?.role === 'admin';
  // Not in the invite view, whose number would be lost under it.
  if (accountsView) $('accountsBtn').hidden = !admin || inviteView;
  // Nor this, which would leave that number showing when it no longer works.
  $('rotateNumberBtn').hidden = inviteView;
  // Only an admin sees the accounts, so it closes with the sign-in it was opened by.
  if (!admin) accountsView?.close();
  if (!session) {
    closeMenu(false);
    return;
  }
  const { name } = session;
  $('accountName').textContent = name || 'Account';
  // The button cuts a long name short; the menu says it whole.
  $('accountBtn').title = name || '';
  $('accountSignedInAs').textContent = name ? `Signed in as ${name}` : admin ? 'Signed in as an admin' : 'Signed in';
}

const menuItems = () => Array.from($('accountMenuList').querySelectorAll('[role="menuitem"]:not([hidden])'));
const menuOpen = () => $('accountMenuList').classList.contains('show');

function openMenu() {
  $('accountMenuList').classList.add('show');
  $('accountBtn').setAttribute('aria-expanded', 'true');
  menuItems()[0]?.focus();
}

function closeMenu(focusButton = true) {
  if (!menuOpen()) return;
  $('accountMenuList').classList.remove('show');
  $('accountBtn').setAttribute('aria-expanded', 'false');
  if (focusButton) $('accountBtn').focus();
}

function wireMenu() {
  const button = $('accountBtn');
  button.addEventListener('click', () => (menuOpen() ? closeMenu() : openMenu()));
  button.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openMenu();
      if (e.key === 'ArrowUp') menuItems().at(-1)?.focus();
    }
  });
  $('accountMenuList').addEventListener('keydown', (e) => {
    const items = menuItems();
    const at = items.indexOf(document.activeElement);
    let next = null;
    if (e.key === 'ArrowDown') next = items[(at + 1) % items.length];
    else if (e.key === 'ArrowUp') next = items[(at - 1 + items.length) % items.length];
    else if (e.key === 'Home') next = items[0];
    else if (e.key === 'End') next = items.at(-1);
    else if (e.key === 'Tab') closeMenu(false);
    if (next) {
      e.preventDefault();
      next.focus();
    }
  });
  // A click anywhere else closes it.
  document.addEventListener('click', (e) => {
    if (menuOpen() && !$('accountMenu').contains(e.target)) closeMenu(false);
  });
  $('rotateNumberBtn').addEventListener('click', () => {
    closeMenu(false);
    void openRotate();
  });
  $('signOutBtn').addEventListener('click', () => {
    closeMenu(false);
    void signOut();
  });
}

async function signOut() {
  const held = session;
  if (!held) return;
  session = null;
  paintCorner();
  $('signInBtn').focus();
  toast('Signed out.', 'info');
  // Told to the server too, so the token stops working there. This page has
  // forgotten it either way.
  try {
    await client.account.signOut({ token: held.token });
  } catch {
    // ignore
  }
}

// -- Sign In -------------------------------------------------------------------

/** The sign-in being asked for: one dialog, which every asker waits on. */
let pending = null;
let signInBusy = false;

function settle(value) {
  const asked = pending;
  pending = null;
  asked?.resolve(value);
}

/**
 * Asks for a sign-in: the Sign In dialog, unless it's open already, when this
 * waits for the same one. Gives the sign-in, or null if it's cancelled or
 * `signal` says it isn't needed any more.
 * @param {{ reason?: keyof typeof FIRST_LINES, opener?: HTMLElement, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ token: string } | null>}
 */
function askToSignIn({ reason = 'header', opener, signal } = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  if (!pending) {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    pending = { promise, resolve };
    openSignIn(reason, opener);
  }
  const asked = pending;
  signal?.addEventListener('abort', () => {
    if (pending !== asked) return;
    settle(null);
    // Its dialog closes, unless it's busy, whose outcome still counts.
    if (!signInBusy) hideModal($('signInModal'));
    if (!redeemBusy) hideModal($('redeemModal'));
  }, { once: true });
  return asked.promise;
}

function hideModal(modalEl) {
  if (modalEl?.classList.contains('show')) window.bootstrap.Modal.getInstance(modalEl)?.hide();
}

const signInLine = () => fieldLine({ input: $('signInNumber'), help: $('signInHelp'), alert: $('signInAlert'), text: SIGN_IN_HELP });
const paintSignInGo = () => { if (!signInBusy) needs($('signInGo'), $('signInNumber')); };

function showNumberField(shown) {
  const input = $('signInNumber');
  const toggle = $('signInShow');
  input.type = shown ? 'text' : 'password';
  const label = shown ? 'Hide Number' : 'Show Number';
  toggle.setAttribute('aria-label', label);
  toggle.title = label;
  toggle.querySelector('.material-icons-round').textContent = shown ? 'visibility_off' : 'visibility';
}

/** What the open Sign In dialog does once it's gone: Redeem Invite opens next. */
let afterSignIn = null;

function openSignIn(reason, opener) {
  const modalEl = $('signInModal');
  const line = FIRST_LINES[reason] ?? '';
  $('signInReason').textContent = line;
  $('signInReason').hidden = !line;
  $('signInNumber').value = '';
  showNumberField(false);
  signInLine().clear();
  paintSignInGo();
  afterSignIn = null;

  showModal(modalEl, opener);
  modalEl.addEventListener('shown.bs.modal', () => $('signInNumber').focus(), { once: true });
  modalEl.addEventListener('hidden.bs.modal', () => {
    $('signInNumber').value = '';
    showNumberField(false);
    const next = afterSignIn;
    afterSignIn = null;
    if (next) {
      next();
      return;
    }
    // Signed in from the corner, whose Sign In has gone: the focus goes to its menu button.
    if (session && (!opener || opener === $('signInBtn'))) $('accountBtn').focus();
    settle(session ? { token: session.token } : null);
  }, { once: true });
}

async function submitSignIn() {
  if (signInBusy) return;
  const go = $('signInGo');
  const number = $('signInNumber').value;
  signInBusy = true;
  setBusy(go, true, 'Signing In…');
  $('signInNumber').readOnly = true;
  $('signInCancel').disabled = true;
  $('redeemInviteBtn').disabled = true;
  try {
    const { token, role, name } = await client.account.signIn({ number });
    session = { token, role, name: name || null };
    paintCorner();
    signInBusy = false;
    hideModal($('signInModal'));
  } catch (err) {
    signInBusy = false;
    signInLine().error(messageOf(err, SIGN_IN_HELP));
    $('signInNumber').focus();
  } finally {
    setBusy(go, false);
    paintSignInGo();
    $('signInNumber').readOnly = false;
    $('signInCancel').disabled = false;
    $('redeemInviteBtn').disabled = false;
  }
}

function wireSignIn() {
  $('signInForm').addEventListener('submit', (e) => {
    e.preventDefault();
    void submitSignIn();
  });
  $('signInShow').addEventListener('click', () => showNumberField($('signInNumber').type === 'password'));
  $('signInNumber').addEventListener('input', () => {
    signInLine().clear();
    paintSignInGo();
  });
  // A password manager might say only that it changed.
  $('signInNumber').addEventListener('change', paintSignInGo);
  $('signInCancel').addEventListener('click', () => hideModal($('signInModal')));
  $('redeemInviteBtn').addEventListener('click', () => {
    afterSignIn = () => openRedeem();
    hideModal($('signInModal'));
  });
  // Nothing closes a dialog while it's busy: its outcome would be lost.
  $('signInModal').addEventListener('hide.bs.modal', (e) => { if (signInBusy) e.preventDefault(); });
}

// -- Redeem Invite ---------------------------------------------------------------

let redeemBusy = false;
/** The account Redeem made, shown once its dialog has gone. */
let redeemed = null;

const redeemLine = () => fieldLine({ input: $('redeemLink'), help: $('redeemHelp'), alert: $('redeemAlert'), text: REDEEM_HELP });
const paintRedeemGo = () => { if (!redeemBusy) needs($('redeemGo'), $('redeemLink')); };

function openRedeem() {
  const modalEl = $('redeemModal');
  $('redeemLink').value = '';
  redeemLine().clear();
  paintRedeemGo();
  redeemed = null;
  // The focus goes back to the corner, or to what asked for the sign-in.
  showModal(modalEl, $('signInBtn').hidden ? document.body : $('signInBtn'));
  modalEl.addEventListener('shown.bs.modal', () => $('redeemLink').focus(), { once: true });
  modalEl.addEventListener('hidden.bs.modal', () => {
    $('redeemLink').value = '';
    const made = redeemed;
    redeemed = null;
    // Its number, once, in the invite view; whoever asked for the sign-in waits for Continue.
    if (made) showNumber(made);
    else settle(null);
  }, { once: true });
}

async function submitRedeem() {
  if (redeemBusy) return;
  const go = $('redeemGo');
  redeemBusy = true;
  setBusy(go, true, 'Redeeming…');
  $('redeemLink').readOnly = true;
  $('redeemCancel').disabled = true;
  try {
    const result = await client.account.redeem({ invite: $('redeemLink').value.trim() });
    session = { token: result.token, role: result.role, name: result.name || null };
    paintCorner();
    redeemed = result;
    redeemBusy = false;
    hideModal($('redeemModal'));
  } catch (err) {
    redeemBusy = false;
    redeemLine().error(messageOf(err, REDEEM_HELP));
    $('redeemLink').focus();
  } finally {
    setBusy(go, false);
    paintRedeemGo();
    $('redeemLink').readOnly = false;
    $('redeemCancel').disabled = false;
  }
}

function wireRedeem() {
  $('redeemForm').addEventListener('submit', (e) => {
    e.preventDefault();
    void submitRedeem();
  });
  $('redeemLink').addEventListener('input', () => {
    redeemLine().clear();
    paintRedeemGo();
  });
  $('redeemLink').addEventListener('change', paintRedeemGo);
  $('redeemCancel').addEventListener('click', () => hideModal($('redeemModal')));
  $('redeemModal').addEventListener('hide.bs.modal', (e) => { if (redeemBusy) e.preventDefault(); });
}

// -- The invite view -------------------------------------------------------------

/**
 * An invite's link opened this page: its secret, taken from the address as
 * the page loads, and the address put back to the home page's at once, so the
 * secret isn't left in the address bar, the history or a bookmark. It's kept
 * here until it's used or Not Now.
 */
let inviteSecret = null;
let inviteView = false;
// The server answers /invite/ and /Invite too, as Express matches paths, so
// the page reads those as well.
if (location.pathname.replace(/\/+$/, '').toLowerCase() === '/invite') {
  inviteSecret = location.hash.slice(1);
  history.replaceState(null, '', '/');
  inviteView = true;
}

/** The line under the page's name with each of the invite view's cards. */
const INVITE_LINES = {
  invite: 'This link is an invite.',
  number: 'Your account is ready.',
  invalid: "This link can't be used.",
};

/**
 * Shows one of the invite view's cards, or none to leave it.
 * @param {keyof typeof INVITE_LINES | null} which
 */
function showInviteCard(which) {
  $('inviteCard').hidden = which !== 'invite';
  $('numberCard').hidden = which !== 'number';
  $('inviteInvalidCard').hidden = which !== 'invalid';
  inviteView = which !== null;
  away(which && INVITE_LINES[which]);
  paintCorner();
}

/**
 * Whether `el`, which had the focus, has gone or is going: hidden, taken
 * out, or in a dialog that's closing. A change answered late leaves the
 * focus alone anywhere else, such as in Rotate's dialog, showing the new number.
 */
const lost = (el) => el === document.body || !el.getClientRects().length || Boolean(el.closest('.modal:not(.show)'));

async function acceptInvite() {
  const accept = $('inviteAccept');
  if (accept.disabled) return;
  // Accepting signs in, so over plain HTTP it asks first, as Sign In does.
  if (!(await askBeforePlainHttp('signIn', accept, 'number'))) return;
  if (accept.disabled) return;
  setBusy(accept, true, 'Accepting…');
  $('inviteNotNow').disabled = true;
  try {
    const result = await client.account.redeem({ invite: inviteSecret ?? '' });
    inviteSecret = null;
    // A sign-in this page held is replaced, and signed out on the server too,
    // as Sign Out would.
    const held = session;
    session = { token: result.token, role: result.role, name: result.name || null };
    if (held) client.account.signOut({ token: held.token }).catch(() => {});
    paintCorner();
    showNumber(result);
  } catch (err) {
    // A used, withdrawn or mistyped invite says so now, and only now.
    if (DropgateError.is(err, 'INVITE_INVALID') || DropgateError.is(err, 'INVALID_ARGUMENT')) {
      inviteSecret = null;
      showInviteCard('invalid');
      const next = $('inviteInvalidContinue');
      keepShown([next], undefined, () => { if (lost(document.activeElement)) next.focus(); });
    } else {
      toast(messageOf(err, "The invite couldn't be accepted."), 'danger');
    }
  } finally {
    setBusy(accept, false);
    $('inviteNotNow').disabled = false;
  }
}

/** The new account's number, once, with Copy; Continue goes home, signed in. */
function showNumber({ number, role }) {
  $('newNumber').value = grouped(number);
  $('numberAdmin').hidden = role !== 'admin';
  showInviteCard('number');
  keepShown([$('numberContinue')]);
  $('newNumberCopy').focus();
}

function leaveInviteView() {
  inviteSecret = null;
  $('newNumber').value = '';
  showInviteCard(null);
}

function wireInviteView() {
  $('inviteAccept').addEventListener('click', () => void acceptInvite());
  $('inviteNotNow').addEventListener('click', () => {
    leaveInviteView();
    $('signInBtn').focus();
  });
  $('inviteInvalidContinue').addEventListener('click', () => {
    leaveInviteView();
    $('signInBtn').focus();
  });
  // A form, so a password manager offers to keep the number as it goes.
  $('numberForm').addEventListener('submit', (e) => {
    e.preventDefault();
    leaveInviteView();
    $('accountBtn').focus();
    settle(session ? { token: session.token } : null);
  });
  $('newNumberCopy').addEventListener('click', () => copyNumber($('newNumberCopy'), $('newNumber').value));
}

// -- Rotate Account Number -----------------------------------------------------

let rotateBusy = false;
/** Rotate's answer on its way: until it's in, a token that stopped working may only have been replaced. It never fails. */
let rotating = Promise.resolve();

function rotateStep(showing) {
  $('rotateTitle').textContent = showing ? 'Your Account Number' : 'Rotate Account Number?';
  $('rotateIcon').textContent = showing ? 'check_circle' : 'autorenew';
  $('rotateIcon').classList.toggle('accent', !showing);
  $('rotateIcon').classList.toggle('text-success', showing);
  $('rotateAsk').hidden = showing;
  $('rotateAskButtons').hidden = showing;
  $('rotateShow').hidden = !showing;
  $('rotateShowButtons').hidden = !showing;
}

function openRotate() {
  if (!session) return;
  const modalEl = $('rotateModal');
  rotateStep(false);
  showModal(modalEl, $('accountBtn'));
  modalEl.addEventListener('shown.bs.modal', () => $('rotateGo').focus(), { once: true });
  modalEl.addEventListener('hidden.bs.modal', () => {
    $('rotateNumber').value = '';
    rotateStep(false);
    // Signed out meanwhile, by a change to this account: the button that opened it has gone.
    if (!session) $('signInBtn').focus();
  }, { once: true });
}

async function rotate() {
  const held = session;
  if (rotateBusy || !held) return;
  const go = $('rotateGo');
  rotateBusy = true;
  setBusy(go, true, 'Rotating…');
  $('rotateCancel').disabled = true;
  try {
    const asked = client.account.rotateNumber({ token: held.token });
    rotating = asked.then(() => {}, () => {});
    const { number, token } = await asked;
    // This page stays signed in, with the new token; every other sign-in has ended.
    // It's the same sign-in still, so a change to this account on its way at
    // the same time (the Accounts view's) finds it.
    if (session === held) session.token = token;
    $('rotateNumber').value = grouped(number);
    rotateStep(true);
    keepShown([$('rotateDone')], $('rotateModal'));
    $('rotateCopy').focus();
  } catch (err) {
    if (signInEnded(err)) {
      if (session === held) {
        session = null;
        paintCorner();
      }
      rotateBusy = false;
      hideModal($('rotateModal'));
      $('rotateModal').addEventListener('hidden.bs.modal', () => void askToSignIn({ reason: 'expired', opener: $('signInBtn') }), { once: true });
    } else {
      toast(messageOf(err, "The number couldn't be changed."), 'danger');
    }
  } finally {
    rotateBusy = false;
    setBusy(go, false);
    $('rotateCancel').disabled = false;
  }
}

function wireRotate() {
  $('rotateGo').addEventListener('click', () => void rotate());
  $('rotateCancel').addEventListener('click', () => hideModal($('rotateModal')));
  $('rotateCopy').addEventListener('click', () => copyNumber($('rotateCopy'), $('rotateNumber').value));
  // Done is the form's submit, so a password manager offers to keep the new number.
  $('rotateShow').addEventListener('submit', (e) => {
    e.preventDefault();
    hideModal($('rotateModal'));
  });
  $('rotateModal').addEventListener('hide.bs.modal', (e) => { if (rotateBusy) e.preventDefault(); });
}

// -- What webui-main.js uses -------------------------------------------------------

/**
 * Core's credential provider for the home page's client. With a sign-in held,
 * it's given; once the server says it has ended, it's checked first, since
 * Rotate Account Number gives this page a new token while an upload holds the
 * old one. Otherwise the Sign In dialog asks, and gives the new sign-in, or
 * null if it's cancelled.
 * @type {import('./dropgate-core.js').AuthProvider}
 */
export async function accountAuth({ operation, reason, signal }) {
  const held = session;
  const token = held?.token;
  if (held && reason !== 'expired') return { token };
  if (held) {
    try {
      await client.account.session({ token, signal });
      return { token };
    } catch (err) {
      if (!signInEnded(err)) return { token };
      // Unless Rotate has given it a new token meanwhile.
      await rotating;
      if (session === held && held.token === token) {
        session = null;
        paintCorner();
      }
    }
  }
  if (session) return { token: session.token };
  return askToSignIn({ reason: reason === 'expired' ? 'expired' : operation, opener: document.activeElement, signal });
}

/**
 * Before an upload or a direct send on a server that needs a sign-in for it:
 * Sign In, if this page isn't signed in.
 * @param {'hosted.upload' | 'direct.send'} operation
 * @param {HTMLElement} opener
 * @returns {Promise<boolean>} Whether it's signed in, so the transfer can go ahead.
 */
export async function signInFirst(operation, opener) {
  if (session) return true;
  return Boolean(await askToSignIn({ reason: operation, opener }));
}

/** Whether the server has accounts on. */
export const accountsOn = () => enabled;

/**
 * Escape, with no modal open: it closes the account menu, and does nothing in
 * the invite view or the Accounts view. Gives whether it was used.
 */
export function accountEscape() {
  if (menuOpen()) {
    closeMenu();
    return true;
  }
  return inviteView || Boolean(accountsView?.isOpen());
}

/**
 * Sets the page's account up.
 * @param {object} opts
 * @param {import('./dropgate-core.js').DropgateClient} opts.client - The page's client, made with accountAuth.
 * @param {(text: string, type?: string) => void} opts.showToast
 * @param {(line: string | null) => void} opts.setAway - Hides the home page's cards for the invite and Accounts views, with the view's line under the page's name, and shows them again with null.
 * @param {(url: string, opener: HTMLElement) => Promise<void>} opts.showQRModal - Shows a link as a QR code, until it's closed.
 */
export function mountAccounts(opts) {
  client = opts.client;
  toast = opts.showToast;
  away = opts.setAway;
  showQR = opts.showQRModal;
  // The username a password manager files the number under: this server.
  for (const el of document.querySelectorAll('[data-server-address], #signInServer')) el.value = location.host;

  $('signInBtn').addEventListener('click', async () => {
    const opener = $('signInBtn');
    if (!(await askBeforePlainHttp('signIn', opener, 'number'))) return;
    void askToSignIn({ reason: 'header', opener });
  });
  wireMenu();
  wireSignIn();
  wireRedeem();
  wireRotate();
  wireInviteView();
  if (inviteView) showInviteCard('invite');
}

/**
 * Puts the Accounts view in the account menu, for an admin, and gives it what
 * it needs of the page. Called by accounts-view.js, once this page is set up.
 * @param {{ open: () => Promise<void>, close: () => void, isOpen: () => boolean }} view
 */
export function mountAccountsView(view) {
  accountsView = view;
  $('accountsBtn').addEventListener('click', () => {
    closeMenu(false);
    void view.open();
  });
  paintCorner();
  return {
    client,
    toast,
    showQR,
    setAway: away,
    /** The sign-in now. What it gives says which one later calls are about. */
    session: () => session,
    /** This page's own account was changed: its new role, or name. A user has no Accounts view. */
    changeSession(held, changed) {
      if (session !== held) return;
      const at = document.activeElement;
      Object.assign(session, changed);
      paintCorner();
      if (session.role === 'admin') return;
      // The menu has lost its Accounts.
      if (at === $('accountsBtn')) menuItems()[0].focus();
      else if (lost(at)) $('accountBtn').focus();
    },
    /** This page's own account was disabled or removed, so the server has ended its sign-ins. */
    signedOut(held) {
      if (session !== held) return;
      const at = document.activeElement;
      session = null;
      paintCorner();
      if (lost(at)) $('signInBtn').focus();
      toast('Signed out.', 'info');
    },
    /**
     * The server says `token`, `held`'s when it was asked, has ended: asks for
     * another sign-in, unless Rotate has given it a new token meanwhile, and
     * opens the view again for an admin.
     */
    async signInAgain(held, token) {
      // Rotate may be giving it a new token.
      await rotating;
      if (session === held && held.token === token) {
        session = null;
        paintCorner();
      }
      const signedIn = session ?? await askToSignIn({ reason: 'expired', opener: $('signInBtn') });
      if (signedIn && session?.role === 'admin') await view.open();
    },
  };
}

/** Shows the corner once the server's info says accounts are on. */
export function setAccountsEnabled(on) {
  enabled = Boolean(on);
  paintCorner();
}
