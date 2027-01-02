import { messageOf, mountAccountsView, setBusy, signInEnded } from './account.js';
import { DropgateError } from './dropgate-core.js';
import { closeModal, keepShown, showModal } from './modals.js';
import { countOf, startInView } from './page-common.js';
import { copyLink } from './toasts.js';

// The home page's Accounts view: an admin's list of the server's accounts and
// waiting invites, opened from the account menu, with New Invite, Rename
// Account and Remove. The server serves this script and its markup
// (partials/accounts-view.ejs) only with ACCOUNTS_ENABLE_WEB_ADMIN on.
//
// What it lists is in the page only while the view is open, and an invite's
// link only while Invite Ready or its QR code shows it.

const $ = (id) => document.getElementById(id);

/** This opening of the view, or null while it's closed: what comes back after it has closed is dropped. */
let visit = null;
/** What the lists show, as client.admin.list() gives them. */
let accounts = [];
let invites = [];
/** Whether the lists or a change are on their way: one goes at a time, so none is drawn over by an older answer. */
let busy = false;
/** The view's dialog that's open now, or null. */
let dialog = null;

// -- The lists -------------------------------------------------------------------

/** An element with a class and its content: text, elements, or neither. */
function make(tag, className, ...content) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...content);
  return el;
}

function icon(name) {
  const el = make('span', 'material-icons-round acc-icon', name);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

const pill = (kind, text) => make('span', `badge rounded-pill acc-pill acc-pill-${kind}`, text);

/** When an invite ends, to the nearest of its largest unit: "Ends in 6 days", "Ends in 23 hours". */
function endsIn(expiresAt) {
  const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
  const hours = Math.round(minutes / 60);
  if (minutes < 60) return `Ends in ${countOf(minutes, 'minute')}`;
  if (hours < 24) return `Ends in ${countOf(hours, 'hour')}`;
  return `Ends in ${countOf(Math.round(minutes / 1440), 'day')}`;
}

/** A row: who it's for, then its buttons, each described by the name so they can be told apart. */
function row({ id, name }, glyph, details, buttons) {
  const nameEl = name ? make('span', 'acc-name', name) : make('span', 'acc-name acc-no-name', 'No name');
  nameEl.id = `acc-name-${id}`;
  const actions = buttons.map(({ act, text, danger = false }) => {
    const button = make('button', `btn btn-sm ${danger ? 'btn-outline-danger' : 'btn-outline-secondary'}`, text);
    button.type = 'button';
    button.dataset.act = act;
    button.dataset.id = id;
    button.setAttribute('aria-describedby', nameEl.id);
    return button;
  });
  return make('li', 'acc-row', make('div', 'acc-line', icon(glyph), nameEl, ...details), make('div', 'acc-actions', ...actions));
}

function accountRow(account) {
  const { role, disabled, you } = account;
  const admin = role === 'admin';
  const el = row(account, admin ? 'admin_panel_settings' : 'person', [
    ...(admin ? [pill('admin', 'Admin')] : []),
    ...(you ? [pill('plain', 'You')] : []),
    ...(disabled ? [pill('off', 'Disabled')] : []),
  ], [
    { act: 'rename', text: 'Rename' },
    { act: 'role', text: admin ? 'Make User' : 'Make Admin' },
    { act: 'disable', text: disabled ? 'Enable' : 'Disable' },
    { act: 'remove', text: 'Remove', danger: true },
  ]);
  el.classList.toggle('is-off', disabled);
  return el;
}

const inviteRow = (invite) => row(invite, 'mail', [
  invite.role === 'admin' ? pill('admin', 'Admin') : pill('plain', 'User'),
  make('span', 'acc-meta', endsIn(invite.expiresAt)),
], [{ act: 'withdraw', text: 'Withdraw', danger: true }]);

const buttonFor = (act, id) => $('accountsCard').querySelector(`button[data-act="${act}"][data-id="${id}"]`);

/**
 * Draws the lists. The focus stays on the button it was on, drawn again; one
 * whose row has gone gives it to `orElse`. A focus moved elsewhere on the page,
 * such as into the account menu, is left there.
 * @param {{ act: string, id: string } | null} [key] - The button that was pressed, when the focus has left it.
 * @param {HTMLElement} [orElse]
 */
function paint(key = null, orElse = $('accountsTitle')) {
  const focused = document.activeElement;
  const inLists = $('accountsLists').contains(focused);
  let at = null;
  if (key && (inLists || focused === document.body || focused === $('accountsTitle'))) at = key;
  else if (inLists && focused.dataset.act) at = { act: focused.dataset.act, id: focused.dataset.id };
  $('accountsLoading').hidden = true;
  $('accountsLists').hidden = false;
  $('accountsList').replaceChildren(...accounts.map(accountRow));
  $('invitesList').replaceChildren(...invites.map(inviteRow));
  $('invitesList').hidden = invites.length === 0;
  $('invitesNone').hidden = invites.length > 0;
  if (at) (buttonFor(at.act, at.id) ?? orElse).focus();
}

// -- Asking the server -------------------------------------------------------------

/** The page's sign-in, client and toasts (account.js), once it has mounted the view. */
let page = null;

const say = (err) => page.toast(messageOf(err, 'Something went wrong.'), 'danger');

/**
 * Asks for the lists and draws them.
 * @returns {Promise<boolean>} Whether they came, with the view still open.
 */
async function load() {
  if (busy) return true;
  const at = visit;
  const held = page.session();
  const { token } = held;
  busy = true;
  let lists;
  let error = null;
  try {
    lists = await page.client.admin.list({ token });
  } catch (err) {
    error = err;
  }
  if (visit !== at) return false;
  busy = false;
  if (error) {
    await failed(error, held, token);
    return false;
  }
  ({ accounts, invites } = lists);
  paint();
  return true;
}

/**
 * What a call that failed leads to. A sign-in that has ended is asked for
 * again, and the view opens once more after it; someone who's no longer an
 * admin leaves it; and an account or invite that has gone, or the last admin,
 * says so. Anything else says why, and leaves a dialog open to try again.
 */
async function failed(err, held, token) {
  if (signInEnded(err)) {
    await closeDialog();
    await page.signInAgain(held, token);
  } else if (DropgateError.is(err, 'AUTH_DENIED')) {
    await closeDialog();
    page.changeSession(held, { role: 'user' });
    page.toast('Only an admin can do this.', 'danger');
  } else if (DropgateError.is(err, 'NOT_FOUND')) {
    await closeDialog();
    say(err);
    if (visit) await load();
  } else {
    if (DropgateError.is(err, 'LAST_ADMIN')) await closeDialog();
    say(err);
  }
}

/**
 * Makes one change, with `button` busy and `others` off until it's answered.
 * @template T
 * @param {HTMLButtonElement} button
 * @param {string} label - What the button says meanwhile.
 * @param {(token: string) => Promise<T>} call
 * @param {Array<HTMLButtonElement | HTMLInputElement>} [others]
 * @returns {Promise<{ result: T, held: object, at: object } | null>} What it gave, the sign-in it was made
 *   with and the visit it was made in; null if it failed, which has been said, after Back too.
 */
async function change(button, label, call, others = []) {
  if (busy || !visit) return null;
  const at = visit;
  const held = page.session();
  const { token } = held;
  busy = true;
  setBusy(button, true, label);
  for (const el of others) el.disabled = true;
  let result;
  let error = null;
  try {
    result = await call(token);
  } catch (err) {
    error = err;
  }
  setBusy(button, false);
  for (const el of others) el.disabled = false;
  // Left with Back, or signed out, meanwhile. A change to this page's own
  // account still counts, and one that wasn't made is said all the same.
  if (visit !== at) {
    if (!error) return { result, held, at };
    if (signInEnded(error)) page.toast("The change wasn't made. Try again.", 'danger');
    else if (DropgateError.is(error, 'AUTH_DENIED')) page.toast('Only an admin can do this.', 'danger');
    else say(error);
    return null;
  }
  busy = false;
  if (error) {
    if (document.activeElement === document.body) button.focus();
    await failed(error, held, token);
    return null;
  }
  return { result, held, at };
}

/**
 * With an admin removed, disabled or made a user, the server withdraws every
 * waiting admin invite, so with one in the list the lists are asked for again.
 */
async function adminGone() {
  if (invites.some(({ role }) => role === 'admin')) await load();
}

/** An account's new state, as the server gave it: in the list, and for this page's own, in its sign-in. */
function accountChanged({ result: account, held, at }, key) {
  if (account.you) {
    if (account.disabled) {
      page.signedOut(held);
      return;
    }
    page.changeSession(held, { role: account.role, name: account.name });
  }
  if (visit !== at) return;
  accounts = accounts.map((a) => (a.id === account.id ? account : a));
  paint(key);
}

async function pressed(button) {
  const { act, id } = button.dataset;
  if (busy) return;
  if (act === 'withdraw') {
    const done = await change(button, button.textContent, (token) => page.client.admin.revokeInvite({ token, id }));
    if (!done || visit !== done.at) return;
    invites = invites.filter((invite) => invite.id !== id);
    paint({ act, id }, $('invitesTitle'));
    page.toast('Invite withdrawn.', 'info');
    return;
  }
  const account = accounts.find((a) => a.id === id);
  if (!account) return;
  if (act === 'rename') openRename(account, button);
  else if (act === 'remove') openRemove(account, button);
  else {
    const to = act === 'role' ? { role: account.role === 'admin' ? 'user' : 'admin' } : { disabled: !account.disabled };
    const done = await change(button, button.textContent, (token) => page.client.admin.update({ token, id, ...to }));
    if (!done) return;
    accountChanged(done, { act, id });
    if (visit === done.at && (to.role === 'user' || to.disabled)) await adminGone();
  }
}

// -- The dialogs -------------------------------------------------------------------

/**
 * Opens one of the view's dialogs. `focus` gets the focus once it's open, and
 * `gone` is called once it has closed. Nothing closes it while it's busy, as
 * its outcome would be lost.
 */
function openDialog(modalEl, opener, { focus, gone }) {
  dialog = modalEl;
  showModal(modalEl, opener);
  if (focus) modalEl.addEventListener('shown.bs.modal', () => focus.focus(), { once: true });
  modalEl.addEventListener('hidden.bs.modal', () => {
    if (dialog === modalEl) dialog = null;
    gone();
  }, { once: true });
}

/** Closes the view's open dialog, if there is one, and waits until it has gone. */
const closeDialog = () => (dialog ? closeModal(dialog) : Promise.resolve());

/** A name as its field has it, or null for none. One pasted with a tab or a line in it has a space there. */
const nameIn = (input) => input.value.replace(/\p{Cc}+/gu, ' ').trim() || null;

/** The account the open Rename or Remove is for. */
let target = null;

function openRename(account, opener) {
  target = account;
  $('renameName').value = account.name ?? '';
  openDialog($('renameModal'), opener, {
    focus: $('renameName'),
    gone() {
      target = null;
      $('renameName').value = '';
    },
  });
}

async function rename() {
  const { id } = target ?? {};
  if (!id) return;
  const name = nameIn($('renameName'));
  const done = await change($('renameGo'), 'Save', (token) => page.client.admin.update({ token, id, name }), [$('renameName'), $('renameCancel')]);
  if (!done) return;
  await closeDialog();
  accountChanged(done, { act: 'rename', id });
}

function openRemove(account, opener) {
  target = account;
  const { name, you } = account;
  $('removeTitle').textContent = you ? 'Remove Your Account?' : 'Remove This Account?';
  $('removeText').textContent = you
    ? "You're signed out at once."
    : name ? `${name} is signed out and can't sign in again.` : "This account is signed out and can't sign in again.";
  openDialog($('removeModal'), opener, {
    gone() {
      target = null;
      $('removeText').textContent = '';
    },
  });
}

async function remove() {
  const { id, you } = target ?? {};
  if (!id) return;
  const done = await change($('removeGo'), 'Remove', (token) => page.client.admin.remove({ token, id }), [$('removeCancel')]);
  if (!done) return;
  await closeDialog();
  if (you) {
    page.signedOut(done.held);
    return;
  }
  if (visit !== done.at) return;
  accounts = accounts.filter((a) => a.id !== id);
  paint({ act: 'remove', id });
  await adminGone();
}

/** Whether Invite Ready is only making way for its QR code. */
let showingQr = false;

/** New Invite's two steps: what to make, then the link. */
function inviteStep(ready) {
  $('inviteNewTitle').textContent = ready ? 'Invite Ready' : 'New Invite';
  $('inviteNewIcon').textContent = ready ? 'link' : 'person_add';
  $('inviteNewForm').hidden = ready;
  $('inviteNewButtons').hidden = ready;
  $('inviteReady').hidden = !ready;
  $('inviteReadyButtons').hidden = !ready;
}

/** Shows New Invite, at the step it's on. */
function showInviteDialog(focus) {
  openDialog($('inviteNewModal'), $('inviteNewBtn'), {
    focus,
    gone() {
      if (showingQr) return;
      $('inviteNewForm').reset();
      $('inviteReadyLink').value = '';
      inviteStep(false);
    },
  });
}

async function makeInvite() {
  const name = nameIn($('inviteNewName'));
  const role = $('inviteNewAdmin').checked ? 'admin' : 'user';
  const done = await change($('inviteNewGo'), 'Making Invite…', (token) => page.client.admin.invite({ token, role, name }),
    [$('inviteNewName'), $('inviteNewUser'), $('inviteNewAdmin'), $('inviteNewCancel')]);
  if (!done || visit !== done.at) return;
  const { id, link, expiresAt } = done.result;
  // It's made by now, so it's in the list however the dialog closes. The
  // server's lists are in the order of their IDs.
  invites = [...invites, { id, role, name, expiresAt }].sort((a, b) => (a.id < b.id ? -1 : 1));
  paint();
  $('inviteReadyLink').value = link;
  inviteStep(true);
  keepShown([$('inviteReadyDone')], $('inviteNewModal'));
  $('inviteReadyCopy').focus();
}

/** The link as a QR code, as an upload's is; Invite Ready comes back once it's closed. */
async function showInviteQr() {
  if (showingQr) return;
  const at = visit;
  showingQr = true;
  try {
    await closeDialog();
    if (visit === at) {
      dialog = $('qrModal');
      await page.showQR($('inviteReadyLink').value, document.body);
    }
  } catch {
    page.toast("The QR code couldn't be shown.", 'warning');
  } finally {
    dialog = null;
    showingQr = false;
  }
  if (visit === at) {
    showInviteDialog($('inviteReadyQr'));
  } else {
    // Signed out meanwhile: the link goes with the view.
    $('inviteReadyLink').value = '';
    inviteStep(false);
  }
}

// -- Opening and closing -------------------------------------------------------------

/** The focus is in an open dialog. */
const inDialog = () => Boolean(document.activeElement?.closest('.modal.show'));

async function open() {
  if (!visit) {
    visit = {};
    page.setAway("Manage this server's accounts and invites.");
    $('accountsLoading').hidden = false;
    $('accountsLists').hidden = true;
    $('accountsCard').hidden = false;
  }
  const at = visit;
  // Had again under a dialog, such as Rotate's with the new number to copy, it leaves the focus there.
  if (!inDialog()) $('accountsTitle').focus();
  // Nothing to show: back to the home page, which says why.
  if (!(await load()) && visit === at && $('accountsLists').hidden) back();
}

/** Closes the view, and forgets what it listed. */
function close() {
  if (!visit) return;
  visit = null;
  busy = false;
  accounts = [];
  invites = [];
  void closeDialog();
  $('accountsList').replaceChildren();
  $('invitesList').replaceChildren();
  $('accountsCard').hidden = true;
  page.setAway(null);
}

function back() {
  close();
  // Rotate's dialog may be over the view, with the new number to copy.
  if (!inDialog()) $('accountBtn').focus();
}

page = mountAccountsView({ open, close, isOpen: () => visit !== null });

$('accountsBack').addEventListener('click', back);
$('inviteNewBtn').addEventListener('click', () => {
  if (busy || $('accountsLists').hidden) return;
  inviteStep(false);
  showInviteDialog($('inviteNewName'));
});
$('accountsLists').addEventListener('click', (e) => {
  const button = e.target.closest('button[data-act]');
  // A double-click's second press may land on another row, drawn in the first's place.
  if (button && e.detail <= 1) void pressed(button);
});

/** Wires a form's submit to `go`, which a browser would otherwise send. */
const onSubmit = (form, go) => form.addEventListener('submit', (e) => {
  e.preventDefault();
  void go();
});
onSubmit($('renameForm'), rename);
onSubmit($('inviteNewForm'), makeInvite);
$('removeGo').addEventListener('click', () => void remove());
startInView($('inviteReadyLink'));
$('inviteReadyCopy').addEventListener('click', () => copyLink($('inviteReadyCopy'), $('inviteReadyLink').value));
$('inviteReadyQr').addEventListener('click', () => void showInviteQr());
for (const modalEl of [$('renameModal'), $('removeModal'), $('inviteNewModal')]) {
  modalEl.addEventListener('hide.bs.modal', (e) => { if (busy) e.preventDefault(); });
}
