import { DropgateError, lifetime, sizes } from './dropgate-core.js';
import { NOT_A_CODE, mountCodeInput } from './code-input.js';
import { askBeforePlainHttp, confirmWithModal, escapeClosesModals, showModal } from './modals.js';
import { copyWithTick, countOf, everySecond, formatBytes, formatDeadline, formatTimeLeft, pageClient, plainHttp, wholePercent } from './page-common.js';
import { directState, mountStatsBox } from './stats-box.js';
import { accountAuth, accountEscape, accountsOn, mountAccounts, setAccountsEnabled, signInFirst } from './account.js';

const $ = (id) => document.getElementById(id);

const els = {
  tagline: $('tagline'),
  dropzone: $('dropzone'),
  selectFileBtn: $('selectFileBtn'),
  fileInput: $('fileInput'),
  dzEmpty: $('dzEmpty'),
  dzHasFiles: $('dzHasFiles'),
  dzFileCount: $('dzFileCount'),
  browseMoreBtn: $('browseMoreBtn'),
  btnClearAll: $('btnClearAll'),
  fileListSection: $('fileListSection'),
  fileListContainer: $('fileListContainer'),
  fileChosenTotal: $('fileChosenTotal'),
  maxUploadHint: $('maxUploadHint'),

  modeStandard: $('modeStandard'),
  modeP2P: $('modeP2P'),
  optUploadMode: $('optUploadMode'),

  optLifetime: $('optLifetime'),
  lifetimeValue: $('lifetimeValue'),
  lifetimeUnit: $('lifetimeUnit'),
  lifetimeHelp: $('lifetimeHelp'),

  optMaxDownloads: $('optMaxDownloads'),
  maxDownloadsValue: $('maxDownloadsValue'),
  maxDownloadsHelp: $('maxDownloadsHelp'),

  securityStatus: $('securityStatus'),
  securityIcon: $('securityIcon'),
  securityText: $('securityText'),
  insecureUploadModal: $('insecureUploadModal'),
  insecureModalBody: $('insecureModalBody'),
  confirmInsecureUpload: $('confirmInsecureUpload'),

  p2pInfo: $('p2pInfo'),
  startBtn: $('startBtn'),
  codeCard: $('codeCard'),

  panels: $('panels'),
  progressCard: $('progressCard'),
  progressIcon: $('progressIcon'),
  progressTitle: $('progressTitle'),
  progressSub: $('progressSub'),
  progressNote: $('progressNote'),
  progressFill: $('progressFill'),
  progressBytes: $('progressBytes'),
  pauseStandardUpload: $('pauseStandardUpload'),
  resumeStandardUpload: $('resumeStandardUpload'),
  cancelStandardUpload: $('cancelStandardUpload'),
  cancelP2PSend: $('cancelP2PSend'),

  p2pWaitCard: $('p2pWaitCard'),
  p2pWaitTitle: $('p2pWaitTitle'),
  p2pWaitSub: $('p2pWaitSub'),
  p2pCode: $('p2pCode'),
  p2pCodeNote: $('p2pCodeNote'),
  p2pLinkLabel: $('p2pLinkLabel'),
  p2pLink: $('p2pLink'),
  copyP2PLink: $('copyP2PLink'),
  qrP2PLink: $('qrP2PLink'),
  cancelP2P: $('cancelP2P'),

  shareCard: $('shareCard'),
  shareIcon: $('shareIcon'),
  shareTitle: $('shareTitle'),
  shareSub: $('shareSub'),
  shareLinkGroup: $('shareLinkGroup'),
  shareLink: $('shareLink'),
  copyShare: $('copyShare'),
  qrShare: $('qrShare'),
  newUpload: $('newUpload'),
  deleteUpload: $('deleteUpload'),
  deleteUploadModal: $('deleteUploadModal'),
  deleteUploadText: $('deleteUploadText'),
  confirmDeleteUpload: $('confirmDeleteUpload'),

  qrModal: $('qrModal'),
  qrCanvas: $('qrCanvas'),

  codeEntry: $('code-entry'),
  toastHost: $('toast-host'),
};

const state = {
  info: null,
  files: [],
  fileTooLargeForStandard: false,
  mode: 'standard',
  encrypt: true,
  uploadEnabled: false,
  p2pEnabled: false,
  maxSizeMB: null,
  maxLifetimeHours: null,
  maxFileDownloads: 1,
  e2ee: false,
  // The direct send under way: its handle, while it runs.
  direct: null,
  upload: null,
  // The upload just finished, with the manage token that deletes it: held in
  // this page's memory only, so a reload or "Send More Files" drops it.
  uploaded: null,
};

// Title progress tracking
const originalTitle = document.title;
let currentTransferProgress = null; // { percent, doneBytes, totalBytes }

const updateTitleProgress = (percent) => {
  if (percent > 1 && percent < 100) {
    document.title = `${wholePercent(percent)} - ${originalTitle}`;
  } else {
    document.title = originalTitle;
  }
};

const resetTitleProgress = () => {
  document.title = originalTitle;
  currentTransferProgress = null;
};

// Visibility change handler - sync UI immediately when tab becomes visible
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && currentTransferProgress) {
    // Tab became visible and we have an active transfer
    // Force UI update with current progress
    const { percent, doneBytes, totalBytes, showProgress: showProgressFn } = currentTransferProgress;
    if (showProgressFn) {
      showProgressFn(percent, doneBytes, totalBytes);
    }
  }
});

// On a server with accounts, an upload or a direct send asks the page's sign-in (account.js).
const coreClient = pageClient({ auth: accountAuth });
/** Counts the time left down while an upload or a direct send is reconnecting. */
const reconnectTimer = everySecond();
const statsBox = mountStatsBox();

// The desktop app's words, wherever the two say the same thing, and its copy
// rules (client/test/webui-wording.test.mjs checks both).

/** The text core gives with the one-character ellipsis, as the desktop app writes it. */
const tidy = (text) => String(text ?? '').replace(/\.\.\.$/, '…');
/** A reason after a colon starts with a capital. */
const sentence = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);
/** A number of hours: a server's limit can be part of one, which countOf() would round. */
const hours = (n) => (Number.isInteger(n) ? countOf(n, 'hour') : `${n} hours`);
/** An upload's name, as the desktop app's card gives it: its file's, or how many files. */
const nameOf = (files) => (files.length === 1 ? files[0].name : countOf(files.length, 'file'));

/**
 * A drop's files, and how many folders it held, which aren't uploaded. A
 * folder is told by its entry, which the browser gives with the drop, so
 * nothing of any file is read: a large file with no type, such as an ISO, is
 * a file like any other. An item with no entry (Chromium gives none to a drop
 * made by script) is taken as the file it holds. Called while the drop event
 * runs, since its items are gone once it returns.
 * @param {DataTransfer | null} dataTransfer
 * @returns {{ files: File[], folders: number }}
 */
function droppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []).filter((item) => item.kind === 'file');
  if (!items.length) return { files: Array.from(dataTransfer?.files || []), folders: 0 };
  const files = [];
  let folders = 0;
  for (const item of items) {
    if (item.webkitGetAsEntry?.()?.isDirectory) {
      folders++;
      continue;
    }
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return { files, folders };
}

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
function showToast(text, type = 'info') {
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
  els.toastHost.append(note);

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

function setHidden(el, hidden) {
  if (!el) return;
  if (hidden) el.setAttribute('hidden', '');
  else el.removeAttribute('hidden');
}

function setDisabled(el, disabled) {
  if (!el) return;
  if (disabled) {
    el.setAttribute('disabled', '');
    el.classList.add('disabled');
  } else {
    el.removeAttribute('disabled');
    el.classList.remove('disabled');
  }
}

function setSelected(btnA, btnB, aSelected) {
  btnA?.classList.toggle("active", aSelected);
  btnB?.classList.toggle("active", !aSelected);
  btnA?.setAttribute("aria-selected", aSelected ? "true" : "false");
  btnB?.setAttribute("aria-selected", !aSelected ? "true" : "false");
}

/** The card the page shows: 'main' | 'progress' | 'p2pwait' | 'share'. */
let panelShown = 'main';
/** Whether the invite view (account.js) or the Accounts view (accounts-view.js) has the cards hidden. */
let away = false;

function showPanels(which) {
  panelShown = which;
  paintPanels();
}

function paintPanels() {
  const which = away ? null : panelShown;
  setHidden(els.panels, which !== 'main');
  setHidden(els.progressCard, which !== 'progress');
  // How it ended has a card of its own, and the stats box goes back in from there.
  if (panelShown === 'progress') statsBox.moveTo(els.progressCard);
  else if (panelShown === 'share') statsBox.moveTo(els.shareCard);
  setHidden(els.p2pWaitCard, which !== 'p2pwait');
  setHidden(els.shareCard, which !== 'share');
  setHidden(els.tagline, away);
  // Hide code card when not in main view
  setHidden(els.codeCard, which !== 'main');
}

/** The invite and Accounts views hide the page's cards, and leaving one shows them as they were. */
function setAway(on) {
  away = on;
  paintPanels();
  statsBox.setAway(on);
}

function updateFileUI() {
  const count = state.files.length;
  const isEmpty = count === 0;

  els.dropzone?.classList.remove('dragover');

  // Toggle drop zone states
  if (els.dzEmpty) els.dzEmpty.classList.toggle('d-none', !isEmpty);
  if (els.dzHasFiles) els.dzHasFiles.classList.toggle('d-none', isEmpty);
  if (els.fileListSection) els.fileListSection.classList.toggle('d-none', isEmpty);

  if (isEmpty) return;

  if (els.dzFileCount) els.dzFileCount.textContent = `${countOf(count, 'File')} Selected`;

  els.fileListContainer.innerHTML = '';
  for (let i = 0; i < state.files.length; i++) {
    const f = state.files[i];

    const row = document.createElement('div');
    row.className = 'file-row';

    const icon = document.createElement('span');
    icon.className = 'material-icons-round text-secondary';
    icon.textContent = 'insert_drive_file';

    const name = document.createElement('span');
    name.className = 'file-row-name';
    name.textContent = f.name;
    name.title = f.name;

    const size = document.createElement('span');
    size.className = 'file-row-size';
    size.textContent = formatBytes(f.size);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'file-remove-btn';
    removeBtn.title = 'Remove';
    removeBtn.setAttribute('aria-label', `Remove ${f.name}`);
    removeBtn.innerHTML = '<span class="material-icons-round">close</span>';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.files.splice(i, 1);
      updateFileUI();
      state.fileTooLargeForStandard = Boolean(state.files.length && areFilesTooLargeForStandard(state.files));
      updateStartEnabled();
    });

    row.appendChild(icon);
    row.appendChild(name);
    row.appendChild(size);
    row.appendChild(removeBtn);
    els.fileListContainer.appendChild(row);
  }

  const totalSize = state.files.reduce((sum, f) => sum + f.size, 0);
  els.fileChosenTotal.textContent = `Total: ${formatBytes(totalSize)}`;
}

function areFilesTooLargeForStandard(files) {
  if (!files.length || !state.uploadEnabled) return false;
  // The server's limit counts in 1024s.
  const maxBytes = Number.isFinite(state.maxSizeMB) && state.maxSizeMB > 0
    ? state.maxSizeMB * 1024 * 1024
    : null;
  if (!maxBytes) return false;
  // One file or several, an upload is stored as one object, checked whole.
  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  return sizes.estimateUpload(totalSize, { encrypted: Boolean(state.encrypt), chunkSize: state.info?.capabilities?.upload?.chunkSize, maxBytes }) > maxBytes;
}

function updateStartEnabled() {
  const hasFile = state.files.length > 0;
  if (state.mode === 'standard') {
    const lifetimeOk = validateLifetimeInput();
    const maxDownloadsOk = validateMaxDownloadsInput();
    const canUpload = state.uploadEnabled && !state.fileTooLargeForStandard && lifetimeOk && maxDownloadsOk;
    setDisabled(els.startBtn, !(hasFile && canUpload));
  } else {
    setDisabled(els.startBtn, !(hasFile && state.p2pEnabled));
  }
}

function handleFileSelection(files) {
  if (!files || files.length === 0) {
    state.files = [];
  } else {
    const incoming = Array.from(files);

    // Filter out empty (0-byte) files
    const valid = incoming.filter(f => f.size > 0);
    const skipped = incoming.length - valid.length;
    if (skipped > 0) {
      showToast(`Skipped ${countOf(skipped, 'empty file')}.`, 'warning');
    }
    if (valid.length === 0) return;

    // Append new files to existing selection
    state.files = [...state.files, ...valid];
  }
  updateFileUI();

  state.fileTooLargeForStandard = false;
  if (state.files.length && state.mode === 'standard' && areFilesTooLargeForStandard(state.files)) {
    state.fileTooLargeForStandard = true;
    if (state.p2pEnabled) {
      setMode('p2p');
      showToast('Over the upload limit. Switched to direct transfer.');
    } else {
      showToast("Over this server's upload limit.", 'danger');
    }
  }

  updateStartEnabled();
}

function setMode(mode) {
  state.mode = mode;
  const isStandard = mode === 'standard';

  setSelected(els.modeStandard, els.modeP2P, isStandard);

  // Options shown in Standard mode only
  setHidden(els.optLifetime, !isStandard);
  setHidden(els.optMaxDownloads, !isStandard || !state.uploadEnabled);
  updateSecurityStatus();
  setHidden(els.p2pInfo, isStandard);

  if (isStandard) {
    els.startBtn.textContent = 'Start Upload';
  } else {
    els.startBtn.textContent = 'Start Transfer';
  }

  state.fileTooLargeForStandard = Boolean(state.files.length && areFilesTooLargeForStandard(state.files));
  if (state.fileTooLargeForStandard && isStandard) {
    if (state.p2pEnabled) {
      showToast('Over the upload limit. Switched to direct transfer.');
      state.fileTooLargeForStandard = false;
      setMode('p2p');
      return;
    }
    showToast("Over this server's upload limit.", 'danger');
  }

  updateStartEnabled();
}

/**
 * Update the security status card based on E2EE and HTTPS availability.
 */
function updateSecurityStatus() {
  const icon = els.securityIcon;
  const text = els.securityText;
  const card = els.securityStatus;

  if (!icon || !text || !card) return;

  // Hide if uploads are disabled or in P2P mode
  if (!state.uploadEnabled || state.mode === 'p2p') {
    card.style.display = 'none';
    return;
  }
  card.style.display = 'flex'; // Ensure it's visible otherwise

  const isHttps = location.protocol === 'https:';
  const hasE2EE = state.uploadEnabled && state.e2ee;

  // In the desktop app's words (its Advanced Options), with this server's address.
  if (hasE2EE && plainHttp) {
    // Amber: encrypted, but over plain HTTP from another machine, so the page could be changed.
    icon.textContent = 'warning';
    icon.className = 'material-icons-round text-warning';
    text.textContent = `End-to-end encrypted, but ${location.host} is plain HTTP.`;
    card.className = 'security-status-card security-yellow mb-3';
  } else if (hasE2EE) {
    // Green: Full E2EE
    icon.textContent = 'verified';
    icon.className = 'material-icons-round text-success';
    text.textContent = `End-to-end encrypted. ${location.host} can't read your files or their names.`;
    card.className = 'security-status-card security-green mb-3';
  } else if (isHttps) {
    // Yellow: HTTPS but no E2EE
    icon.textContent = 'warning';
    icon.className = 'material-icons-round text-warning';
    text.textContent = `Not encrypted: ${location.host} doesn't support end-to-end encryption, so the server can read your files.`;
    card.className = 'security-status-card security-yellow mb-3';
  } else {
    // Red: HTTP, no encryption at all
    icon.textContent = 'gpp_bad';
    icon.className = 'material-icons-round text-danger';
    text.textContent = `Not encrypted: ${location.host} is plain HTTP, so the server can read your files.`;
    card.className = 'security-status-card security-red mb-3';
  }
}

/**
 * Show the insecure upload warning modal and return a promise.
 * @returns {Promise<boolean>} True if user confirms, false if cancelled.
 */
function showInsecureUploadModal() {
  // If the modal doesn't exist, proceed anyway.
  return confirmWithModal(els.insecureUploadModal, els.confirmInsecureUpload, true, els.startBtn);
}

/**
 * Before the page's first upload or direct send over plain HTTP from another
 * machine: "Connection Not Secure", with the transfer's own button.
 * @param {'upload' | 'send'} transfer
 * @returns {Promise<boolean>} Whether the transfer may go ahead.
 */
function acceptPlainHttpFor(transfer) {
  // With accounts on, the page could be changed to read the number too.
  return askBeforePlainHttp(transfer, els.startBtn, accountsOn() ? 'filesAndNumber' : 'files');
}

/**
 * Why a transfer failed, in core's words, but for one that needed a sign-in
 * it didn't get, which says so as the desktop app's card does.
 */
function failureReason(err, fallback) {
  if (DropgateError.is(err, 'AUTH_REQUIRED') || DropgateError.is(err, 'AUTH_EXPIRED')) {
    return `${state.info?.name || location.host} needs a sign-in.`;
  }
  return sentence(err?.message || fallback);
}

function updateCapabilitiesUI() {
  // Upload
  if (state.uploadEnabled) {
    const maxText = (state.maxSizeMB === 0)
      ? 'No size limit.'
      // The server's limit counts in 1024s, as every size the page shows does.
      : `Max upload size: ${formatBytes(state.maxSizeMB * 1024 * 1024)}.`;

    els.maxUploadHint.textContent = state.p2pEnabled && state.maxSizeMB > 0
      ? `${maxText} Larger files go by direct transfer.`
      : maxText;
  } else {
    els.maxUploadHint.textContent = state.p2pEnabled
      ? 'This server takes direct transfers only.'
      : 'File uploads are disabled on this server.';
  }

  // Lifetime
  if (state.uploadEnabled) {
    const unlimitedOption = els.lifetimeUnit?.querySelector('option[value="unlimited"]');
    if (state.maxLifetimeHours > 0) {
      if (unlimitedOption) {
        unlimitedOption.disabled = true;
        unlimitedOption.textContent = 'Unlimited (not allowed by the server)';
      }
    } else if (unlimitedOption) {
      unlimitedOption.disabled = false;
      unlimitedOption.textContent = 'Unlimited';
    }
  }

  // Encrypted wherever the server allows it: over plain HTTP from another
  // machine too, where core encrypts on its own JavaScript crypto.
  state.encrypt = state.uploadEnabled && state.e2ee;
  updateSecurityStatus();

  // Mode toggle availability
  setDisabled(els.modeP2P, !state.p2pEnabled);

  if (!state.uploadEnabled) {
    setDisabled(els.modeStandard, true);
    if (state.p2pEnabled) setMode('p2p');
  } else {
    setDisabled(els.modeStandard, false);
  }

  setDisabled(els.lifetimeValue, !state.uploadEnabled || els.lifetimeUnit.value === 'unlimited');
  setDisabled(els.lifetimeUnit, !state.uploadEnabled);

  // Max Downloads UI (only for standard uploads, not P2P)
  if (state.uploadEnabled && state.mode === 'standard') {
    if (state.maxFileDownloads === 1) {
      // Server forces single-download: disable input, show message
      setDisabled(els.maxDownloadsValue, true);
      els.maxDownloadsValue.value = '1';
      els.maxDownloadsValue.min = '1';
      els.maxDownloadsHelp.textContent = 'This server allows 1 download.';
      setHidden(els.optMaxDownloads, false);
    } else if (state.maxFileDownloads === 0) {
      // Server allows unlimited
      setDisabled(els.maxDownloadsValue, false);
      els.maxDownloadsValue.min = '0';
      els.maxDownloadsHelp.textContent = '0 means unlimited downloads.';
      setHidden(els.optMaxDownloads, false);
    } else {
      // Server has a limit > 1 (0 is not allowed)
      setDisabled(els.maxDownloadsValue, false);
      els.maxDownloadsValue.min = '1';
      els.maxDownloadsHelp.textContent = `Up to ${countOf(state.maxFileDownloads, 'download')}.`;
      setHidden(els.optMaxDownloads, false);
    }
  } else {
    setHidden(els.optMaxDownloads, true);
  }

  validateLifetimeInput();
}

function applyLifetimeDefaults() {
  if (!state.uploadEnabled) return;
  const maxH = state.maxLifetimeHours;
  const safeValue = Number.isFinite(maxH) && maxH > 0
    ? Math.max(0.5, Math.min(24, maxH))
    : 24;
  els.lifetimeUnit.value = 'hours';
  els.lifetimeValue.value = String(safeValue);
  setDisabled(els.lifetimeValue, els.lifetimeUnit.value === 'unlimited');
  validateLifetimeInput();
}

async function loadServerInfo() {
  const { serverInfo: info } = await coreClient.server.connect({ timeoutMs: 5000 });
  state.info = info;

  const upload = info?.capabilities?.upload;
  state.uploadEnabled = Boolean(upload?.enabled);
  state.maxSizeMB = state.uploadEnabled ? (upload?.maxSizeMB ?? null) : null;
  state.maxLifetimeHours = state.uploadEnabled ? (upload?.maxLifetimeHours ?? null) : null;
  state.maxFileDownloads = state.uploadEnabled ? (upload?.maxFileDownloads ?? 1) : 1;
  state.e2ee = state.uploadEnabled ? Boolean(upload?.e2ee) : false;

  const p2p = info?.capabilities?.p2p;
  state.p2pEnabled = Boolean(p2p?.enabled);

  setAccountsEnabled(info?.capabilities?.accounts?.enabled);

  updateCapabilitiesUI();
  applyLifetimeDefaults();
  updateStartEnabled();
}

/** The lifetime as its boxes say it, or null when it isn't one: read as the desktop app reads it. */
function readLifetime() {
  const unit = els.lifetimeUnit.value;
  if (unit === 'unlimited') return { value: 0, unit };
  const raw = els.lifetimeValue.value;
  const value = Number(raw);
  return raw.trim() !== '' && Number.isFinite(value) && value > 0 ? { value, unit } : null;
}

/** Max downloads as its box says it, or null when it isn't a whole number: read as the desktop app reads it. */
function readMaxDownloads() {
  const raw = els.maxDownloadsValue.value;
  const n = Number(raw);
  return raw.trim() !== '' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** The lifetime asked for, in ms (0 for unlimited). Only once validateLifetimeInput() has passed it. */
function lifetimeMsFromUI() {
  const life = readLifetime();
  return !life || life.unit === 'unlimited' ? 0 : lifetime.toMs(life.value, life.unit);
}

/** Why a lifetime is outside the server's limit of `maxH` hours. */
const lifetimeTooLong = (maxH) => `Too long: This server keeps files up to ${hours(maxH)}.`;

/**
 * A field's help line, in red when it says what's wrong with the field, which
 * is marked invalid too, so colour never carries it alone.
 */
function markField(input, help, wrong) {
  help.className = wrong ? 'form-text is-error' : 'form-text text-body-secondary';
  if (wrong) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

/**
 * Lifetime's help line says what the server allows, or in red why the value
 * isn't one it takes, as the desktop app's does. What's typed is never changed.
 */
function validateLifetimeInput() {
  if (!state.uploadEnabled) return true;
  const maxH = state.maxLifetimeHours;
  const limited = Number.isFinite(maxH) && maxH > 0;
  const life = readLifetime();
  let why = null;
  if (!life) why = 'Enter a lifetime of more than 0.';
  else if (limited && life.unit === 'unlimited') why = `This server doesn't allow unlimited. It keeps files up to ${hours(maxH)}.`;
  else if (limited && lifetimeMsFromUI() > maxH * 60 * 60 * 1000) why = lifetimeTooLong(maxH);

  if (why) els.lifetimeHelp.textContent = why;
  else if (maxH === 0) els.lifetimeHelp.textContent = 'No time limit on this server.';
  else if (limited) els.lifetimeHelp.textContent = `Up to ${hours(maxH)}.`;
  markField(els.lifetimeValue, els.lifetimeHelp, Boolean(why));
  return !why;
}

function validateMaxDownloadsInput() {
  if (!state.uploadEnabled || state.mode !== 'standard') return true;

  const max = state.maxFileDownloads;
  // What's typed is never changed: one that isn't a whole number is said in red, as the desktop app does.
  const value = readMaxDownloads();
  if (value === null) {
    els.maxDownloadsHelp.textContent = max === 0 ? 'Enter a whole number: 0 or more.' : `Enter a whole number from 1 to ${max}.`;
    markField(els.maxDownloadsValue, els.maxDownloadsHelp, true);
    return false;
  }

  // Server allows unlimited (0) - any value is valid
  if (max === 0) {
    els.maxDownloadsHelp.textContent = '0 means unlimited downloads.';
    markField(els.maxDownloadsValue, els.maxDownloadsHelp, false);
    return true;
  }

  // Server has limit of 1 - input should be disabled anyway
  if (max === 1) {
    els.maxDownloadsHelp.textContent = 'This server allows 1 download.';
    markField(els.maxDownloadsValue, els.maxDownloadsHelp, false);
    return true;
  }

  // Server has limit > 1
  if (value === 0) {
    els.maxDownloadsHelp.textContent = `This server doesn't allow unlimited downloads. It allows up to ${countOf(max, 'download')}.`;
    markField(els.maxDownloadsValue, els.maxDownloadsHelp, true);
    return false;
  }

  if (value > max) {
    els.maxDownloadsHelp.textContent = `Too many: This server allows up to ${countOf(max, 'download')}.`;
    markField(els.maxDownloadsValue, els.maxDownloadsHelp, true);
    return false;
  }

  els.maxDownloadsHelp.textContent = `Up to ${countOf(max, 'download')}.`;
  markField(els.maxDownloadsValue, els.maxDownloadsHelp, false);
  return true;
}

function showProgress({ title, sub, note = '', percent, doneBytes, totalBytes, icon, iconColor }) {
  showPanels('progress');
  if (icon != null) {
    // icon can be a Material icon name or fallback emoji
    if (typeof icon === 'string' && icon.match(/^[a-z_]+$/)) {
      const colorClass = iconColor ? ` ${iconColor}` : ' text-primary';
      els.progressIcon.innerHTML = `<span class="material-icons-round${colorClass}">${icon}</span>`;
      els.progressIcon.className = `mb-2${colorClass}`;
    } else {
      els.progressIcon.textContent = icon;
    }
  }

  // Update progress card border color based on iconColor
  els.progressCard.classList.remove('border-danger', 'border-success', 'border-primary', 'border-warning', 'border-secondary');
  els.progressCard.classList.add('border', iconColor ? iconColor.replace('text-', 'border-') : 'border-primary');

  if (title) els.progressTitle.textContent = title;
  if (sub) els.progressSub.textContent = sub;
  els.progressNote.textContent = note;
  setHidden(els.progressNote, note === '');
  if (typeof percent === 'number') els.progressFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  if (Number.isFinite(doneBytes) && Number.isFinite(totalBytes)) {
    els.progressBytes.textContent = `${formatBytes(doneBytes)} / ${formatBytes(totalBytes)}`;
  }
}

function showShare({ link = '', title = 'Upload Complete', sub = 'Share this link:', showLinkGroup = true } = {}) {
  showPanels('share');
  setShareIcon('check_circle', 'text-success');
  if (els.shareTitle) els.shareTitle.textContent = title;
  if (els.shareSub) els.shareSub.textContent = sub;
  if (els.shareLinkGroup) setHidden(els.shareLinkGroup, !showLinkGroup);
  els.shareCard.classList.remove('border-danger', 'border-success', 'border-primary', 'border-secondary');
  els.shareCard.classList.add('border', 'border-success');
  els.shareLink.value = link || '';
  // Delete is there only for the upload this page just made, while it holds its manage token.
  setHidden(els.deleteUpload, !state.uploaded);
  setDisabled(els.deleteUpload, false);
  // Hide code entry when upload complete
  if (els.codeCard) setHidden(els.codeCard, true);
}

function setShareIcon(icon, color) {
  if (!els.shareIcon) return;
  els.shareIcon.className = `${color} mb-2`;
  els.shareIcon.innerHTML = `<span class="material-icons-round">${icon}</span>`;
}

/** Deletes the upload this page just made, once confirmed, with the manage token only this page holds. */
async function deleteUploaded() {
  const uploaded = state.uploaded;
  if (!uploaded) return;
  els.deleteUploadText.textContent = `${location.host} removes it at once, and its link stops working.`;
  const confirmed = await confirmWithModal(els.deleteUploadModal, els.confirmDeleteUpload, false, els.deleteUpload);
  if (!confirmed || state.uploaded !== uploaded) return;

  setDisabled(els.deleteUpload, true);
  let alreadyGone = false;
  try {
    await coreClient.hosted.delete({ id: uploaded.id, manageToken: uploaded.manageToken });
  } catch (err) {
    // An upload that has expired, or been downloaded as many times as it allows, is already gone.
    if (err?.code !== 'NOT_FOUND') {
      setDisabled(els.deleteUpload, false);
      showToast(`Couldn't delete ${uploaded.name}: ${sentence(err?.message || "The upload couldn't be deleted.")}`, 'danger');
      return;
    }
    alreadyGone = true;
  }

  state.uploaded = null;
  setHidden(els.deleteUpload, true);
  setHidden(els.shareLinkGroup, true);
  els.shareLink.value = '';
  setShareIcon('delete', 'text-body-secondary');
  els.shareCard.classList.remove('border-success');
  els.shareCard.classList.add('border-secondary');
  if (els.shareTitle) els.shareTitle.textContent = 'Upload Deleted';
  if (els.shareSub) els.shareSub.textContent = alreadyGone ? 'It was already gone from the server.' : 'Deleted from the server. Its link no longer works.';
  showToast(alreadyGone ? 'The upload was already gone.' : 'Upload deleted.', 'success');
}

function resetToMain() {
  stopP2P();
  state.uploaded = null;
  setHidden(els.deleteUpload, true);
  state.files = [];
  state.fileTooLargeForStandard = false;
  updateFileUI();
  els.tagline.textContent = 'Send files securely, or enter a sharing code to receive.';
  showPanels('main');
  els.shareLink.value = '';
  els.p2pLink.value = '';
  els.progressFill.style.width = '0%';
  els.progressBytes.textContent = '0 / 0';
  updateStartEnabled();
}

/** Ends the direct send under way, if there is one, its outcome unshown: the page is starting again. */
function stopP2P() {
  const send = state.direct;
  state.direct = null;
  send?.cancel();
  hidePauseControls();
  els.cancelP2PSend.style.display = 'none';
  resetTitleProgress();
}

/**
 * Shows a link as a QR code.
 * @returns {Promise<void>} Once it's closed, and the code has gone from the page.
 */
async function showQRModal(url, opener) {
  if (!els.qrModal || !els.qrCanvas) return;

  const QRCodeStylingCtor = globalThis.QRCodeStyling;
  if (!QRCodeStylingCtor) {
    showToast?.("The QR code couldn't be shown.", 'warning');
    return;
  }

  // render at a max size; CSS scales it responsively
  const baseSize = 320;

  const qrCode = new QRCodeStylingCtor({
    width: baseSize,
    height: baseSize,
    type: 'svg',
    data: url,
    dotsOptions: { color: '#222222', type: 'rounded' },
  });

  els.qrCanvas.innerHTML = '';
  qrCode.append(els.qrCanvas);

  showModal(els.qrModal, opener);
  await new Promise((resolve) => { els.qrModal.addEventListener('hidden.bs.modal', resolve, { once: true }); });
  els.qrCanvas.replaceChildren();
}

async function startStandardUpload() {
  if (!state.uploadEnabled) {
    showToast('File uploads are disabled on this server.', 'warning');
    return;
  }

  const files = state.files;
  if (!files.length) {
    showToast('Select a file first.', 'warning');
    return;
  }

  // Upload is off while either is red; its line says why.
  if (!validateLifetimeInput() || !validateMaxDownloadsInput()) return;

  // Encrypted wherever the server allows it, plain HTTP included.
  const encrypt = state.uploadEnabled && state.e2ee;
  // The server's limit counts in 1024s.
  const maxBytes = Number.isFinite(state.maxSizeMB) && state.maxSizeMB > 0
    ? state.maxSizeMB * 1024 * 1024
    : null;
  if (maxBytes) {
    // One file or several, an upload is stored as one object, checked whole.
    const totalEstimated = sizes.estimateUpload(files.reduce((sum, f) => sum + f.size, 0), {
      encrypted: encrypt, chunkSize: state.info?.capabilities?.upload?.chunkSize, maxBytes,
    });
    if (totalEstimated > maxBytes) {
      if (state.p2pEnabled) {
        setMode('p2p');
        showToast('Over the upload limit. Switched to direct transfer.');
        return startP2PSendFlow();
      }
      showToast("Over this server's upload limit.", 'danger');
      return;
    }
  }

  const totalSize = files.reduce((sum, f) => sum + f.size, 0);

  // Asked once nothing else stops the upload. Over plain HTTP from another
  // machine, the page could be changed: asked first. Then, unencrypted, the
  // server could read the files.
  if (!(await acceptPlainHttpFor('upload'))) return;
  if (!encrypt && !(await showInsecureUploadModal())) return;
  // Signed out on a server that needs a sign-in: Sign In first. Cancel leaves the page as it is.
  if (state.info?.capabilities?.upload?.credentialRequired && !(await signInFirst('hosted.upload', els.startBtn))) return;

  const lifetimeMs = lifetimeMsFromUI();
  els.tagline.textContent = 'Standard Upload';

  showProgress({ title: 'Uploading…', sub: 'Starting…', percent: 0, doneBytes: 0, totalBytes: totalSize, icon: 'cloud_upload', iconColor: 'text-primary' });

  const counted = statsBox.track({ speedLabel: 'Upload Speed', encrypted: encrypt });
  try {
    const upload = coreClient.hosted.upload({
      files,
      encrypt,
      lifetimeMs,
      maxDownloads: readMaxDownloads(),
    });

    // Where the upload is, as the desktop app's card says it: while its chunks
    // go, how far, and with several files, which of how many; otherwise core's step.
    let lastPieceDeadline = null;
    const render = (snapshot) => {
      const { phase, text, percent, fileIndex, status, deadline } = snapshot;
      if (status === 'uploading') lastPieceDeadline = deadline;
      const p = (typeof percent === 'number') ? percent : 0;
      const paused = status === 'paused';
      const reconnecting = uploadReconnecting(snapshot, lastPieceDeadline);
      reconnectTimer(reconnecting, () => render(upload.snapshot));
      let sub = tidy(text || phase) || 'Starting…';
      if (reconnecting) {
        sub = `${formatTimeLeft(deadline)} left.`;
      } else if (['chunk', 'retry-wait', 'retry'].includes(phase) && typeof percent === 'number') {
        const of = files.length > 1 && Number.isInteger(fileIndex) ? ` · File ${fileIndex + 1} of ${files.length}` : '';
        sub = `${wholePercent(percent)}${of}`;
      }
      // Paused, the server holds the upload until its deadline, and nothing resumes it but Resume.
      if (paused && text === 'Paused.' && deadline) sub = `Paused. Kept until ${formatDeadline(deadline)}.`;
      let view = { title: 'Uploading…', icon: 'cloud_upload', iconColor: 'text-primary' };
      if (paused) view = { title: 'Upload Paused', icon: 'pause_circle', iconColor: 'text-warning' };
      else if (reconnecting) view = { title: 'Reconnecting…', icon: 'sync_problem', iconColor: 'text-warning' };

      // Update title and store progress for visibility handler
      if (paused) document.title = `Paused - ${originalTitle}`;
      else updateTitleProgress(p);
      currentTransferProgress = {
        percent: p,
        doneBytes: Math.floor((p / 100) * totalSize),
        totalBytes: totalSize,
        showProgress: (pct, done, total) => {
          showProgress({ ...view, sub, percent: pct, doneBytes: done, totalBytes: total });
        }
      };

      showProgress({
        ...view,
        sub,
        percent: p,
        doneBytes: Math.floor((p / 100) * totalSize),
        totalBytes: totalSize,
      });
      showPauseControls(snapshot);
      counted.update({ done: snapshot.processedBytes ?? 0, total: totalSize, state: uploadState(snapshot) });
    };
    upload.subscribe(render);

    // Store the upload and show cancel button
    state.upload = upload;
    els.cancelStandardUpload.style.display = 'inline-block';

    // Wire up the progress card's buttons
    els.cancelStandardUpload.onclick = () => upload.cancel();
    els.pauseStandardUpload.onclick = () => pauseOrResume(upload, 'pause');
    els.resumeStandardUpload.onclick = () => pauseOrResume(upload, 'resume');

    // The upload's one outcome: completed, cancelled or failed.
    const outcome = await upload.result;

    els.cancelStandardUpload.style.display = 'none';
    hidePauseControls();
    state.upload = null;
    resetTitleProgress();

    if (outcome.status === 'completed') {
      showProgress({ title: 'Uploading…', sub: encrypt ? 'Uploaded · End-to-End Encrypted' : 'Uploaded · Not Encrypted', percent: 100, doneBytes: totalSize, totalBytes: totalSize, icon: 'cloud_upload' });
      // The manage token, for this page's Delete: in its memory only.
      const { id, manageToken } = outcome.value;
      state.uploaded = { id, manageToken, name: nameOf(files) };
      showShare({ link: outcome.value.downloadUrl });
      counted.end();
    } else if (outcome.status === 'cancelled') {
      showToast('Upload cancelled.', 'warning');
      resetToMain();
      counted.end({ cut: true });
    } else {
      showUploadFailed(outcome.error, totalSize);
      counted.end();
    }
  } catch (err) {
    // Only an upload that never started gets here, such as one with no files.
    els.cancelStandardUpload.style.display = 'none';
    hidePauseControls();
    state.upload = null;
    resetTitleProgress();
    showUploadFailed(err, totalSize);
    counted.end();
  }
}

/**
 * Whether an upload has lost its connection. While it's uploading, core gives
 * a deadline only then, from the first failed try until the next piece starts.
 * (A paused upload has a deadline too.) While it's finishing, one left from
 * its last piece, which the server has answered since, says nothing: only a new one does.
 */
function uploadReconnecting({ status, deadline }, lastPieceDeadline = null) {
  if (deadline === null) return false;
  return status === 'uploading' || (status === 'completing' && deadline !== lastPieceDeadline);
}

/** An upload's state for the stats box: a piece is on its way, or it's paused, reconnecting, or finishing. */
function uploadState(snapshot) {
  const { status, phase } = snapshot;
  if (status === 'uploading' && phase === 'chunk' && !uploadReconnecting(snapshot)) return 'moving';
  return status === 'completing' || status === 'completed' ? 'finishing' : 'waiting';
}

/** Whether the server lets an upload pause: its pause length is 0 when the operator has turned pausing off. */
function pausingOn() {
  return (state.info?.capabilities?.upload?.maxPauseMinutes ?? 0) > 0;
}

/**
 * Pause while the upload runs, and Resume while it's paused, each usable only
 * when core's snapshot says it can pause (or, paused, go on) now. Neither is
 * there on a server with pausing turned off.
 */
function showPauseControls({ status, canPause }) {
  const paused = status === 'paused';
  const running = status === 'initializing' || status === 'uploading';
  setHidden(els.pauseStandardUpload, !pausingOn() || !running);
  setDisabled(els.pauseStandardUpload, !canPause);
  setHidden(els.resumeStandardUpload, !paused);
  setDisabled(els.resumeStandardUpload, !(paused && canPause));
}

function hidePauseControls() {
  setHidden(els.pauseStandardUpload, true);
  setHidden(els.resumeStandardUpload, true);
}

/** Pauses or resumes the upload. Its snapshots show the result; an upload that ends meanwhile shows its outcome. */
async function pauseOrResume(upload, action) {
  setDisabled(action === 'pause' ? els.pauseStandardUpload : els.resumeStandardUpload, true);
  try {
    await upload[action]();
  } catch (err) {
    const { status } = upload.snapshot;
    const ended = !['initializing', 'uploading', 'paused', 'completing'].includes(status);
    // It moved on before the click landed (it's finishing, or a pause is already settling).
    if (ended || DropgateError.is(err, 'PAUSE_UNAVAILABLE')) return;
    // The server refused the pause, or couldn't be asked to resume: nothing changed.
    console.error(err);
    showToast(err?.message || (action === 'pause' ? "The upload couldn't be paused." : "The upload couldn't be resumed."), 'warning');
  } finally {
    if (state.upload === upload) showPauseControls(upload.snapshot);
  }
}

function showUploadFailed(err, totalSize) {
  console.error(err);
  const reason = failureReason(err, 'The upload stopped.');
  showProgress({ title: 'Upload Failed', sub: reason, percent: 0, doneBytes: 0, totalBytes: totalSize, icon: 'error', iconColor: 'text-danger' });
  showToast(`Upload failed: ${reason}`, 'danger');
}

/**
 * The direct send's wait card: the code (large) and the link, while it waits
 * for a receiver; the line under it says what's happening.
 */
function showDirectWaiting(send, snapshot, shown) {
  showPanels('p2pwait');
  const { status, text, code: codeState } = snapshot;
  const waiting = status === 'waiting';
  const connected = status === 'offered';
  const { link, code } = send.share();

  if (connected) {
    els.p2pWaitTitle.textContent = 'Transfer Connected';
    els.p2pWaitSub.textContent = 'Connected. Waiting for them to accept.';
  } else if (status === 'connecting') {
    els.p2pWaitTitle.textContent = 'Connecting…';
    els.p2pWaitSub.textContent = tidy(text);
  } else {
    els.p2pWaitTitle.textContent = 'Waiting for the Recipient…';
    els.p2pWaitSub.textContent = code ? 'Share this code:' : 'Share this link:';
  }

  // A code once tried, right or wrong, is spent, and never shown again; core
  // asks for the next at once, so it can come while that try is still
  // connecting. Whether the try was wrong is known only once the send is
  // waiting again: a wrong code never gets as far as the offer (a receiver who
  // connected and left before accepting had the right one). With none free,
  // the link works. A note stays until the code changes again.
  if (shown.code && code !== shown.code && !shown.spent) {
    shown.spent = true;
    shown.offered = false;
  }
  if (connected) shown.offered = true;
  if (shown.spent && waiting && code) {
    shown.note = shown.offered ? '' : "Someone entered the wrong code. Here's a new one.";
    shown.spent = false;
    shown.code = code;
  } else if (code && !shown.code) {
    shown.code = code;
  } else if (!code && codeState === 'unavailable' && !shown.code) {
    shown.note = 'No code is free yet. Share the link, or wait for a code.';
  }
  const note = waiting ? shown.note : '';

  els.p2pCode.textContent = code ?? '';
  setHidden(els.p2pCode, connected || !code);
  els.p2pCodeNote.textContent = note;
  setHidden(els.p2pCodeNote, connected || !note);
  els.p2pLinkLabel.textContent = code ? 'or share this link:' : 'Link:';
  setHidden(els.p2pLinkLabel, connected || !link);
  if (link) els.p2pLink.value = link;
  for (const el of [els.p2pLink, els.copyP2PLink, els.qrP2PLink]) setHidden(el, connected || !link);
}

/** The direct send's progress card, once a receiver has accepted. */
function showDirectProgress(snapshot) {
  const { status, text, percent, processedBytes, totalBytes, pausedBy, deadline, stalled, canPause, peerAway } = snapshot;
  const paused = status === 'paused';
  const reconnecting = status === 'reconnecting';
  let sub = `${wholePercent(percent)} · ${stalled ? 'Stalled' : 'Keep this tab open.'}`;
  if (paused) {
    // Who paused it, and with a pause limit, when it ends.
    sub = deadline ? `${text} The transfer ends at ${formatDeadline(deadline)} unless it's resumed.` : text;
  } else if (reconnecting) {
    const left = deadline ? `${formatTimeLeft(deadline)} left.` : '';
    sub = (peerAway ? `Waiting for the recipient to come back. ${left}` : left).trim();
  } else if (status === 'finalising') {
    sub = tidy(text);
  }
  // Blue while it goes; yellow paused, reconnecting or stalled. A pause made while reconnecting is said under the time left.
  let view = { title: 'Sending…', icon: 'sync_alt', iconColor: stalled ? 'text-warning' : 'text-primary' };
  if (paused) view = { title: 'Transfer Paused', icon: 'pause_circle', iconColor: 'text-warning' };
  else if (reconnecting) view = { title: 'Reconnecting…', icon: 'sync_problem', iconColor: 'text-warning', note: pauseWords(pausedBy) };

  if (paused) document.title = `Paused - ${originalTitle}`;
  else updateTitleProgress(percent);
  currentTransferProgress = {
    percent,
    doneBytes: processedBytes,
    totalBytes,
    showProgress: (pct, done, total) => showProgress({ ...view, sub, percent: pct, doneBytes: done, totalBytes: total }),
  };
  showProgress({ ...view, sub, percent, doneBytes: processedBytes, totalBytes });

  // Pause while it runs, Resume while this side holds it; the other side's hold is its own.
  const ownHold = pausedBy === 'self' || pausedBy === 'both';
  const running = status === 'transferring' || paused || reconnecting;
  setHidden(els.pauseStandardUpload, !running || ownHold);
  setDisabled(els.pauseStandardUpload, !canPause);
  setHidden(els.resumeStandardUpload, !running || !ownHold);
  setDisabled(els.resumeStandardUpload, false);
  els.cancelStandardUpload.style.display = 'none';
  els.cancelP2PSend.style.display = 'inline-block';
}

/** Who holds a pause, in core's words for the sending side; nothing when no one does. */
function pauseWords(pausedBy) {
  if (pausedBy === 'both') return 'Paused by both of you.';
  if (pausedBy === 'self') return 'You paused the transfer.';
  if (pausedBy === 'peer') return 'The recipient paused the transfer.';
  return '';
}

/** Pauses or resumes a direct send. Its snapshots show the result. */
async function directPauseOrResume(send, action) {
  setDisabled(action === 'pause' ? els.pauseStandardUpload : els.resumeStandardUpload, true);
  try {
    await send[action]();
  } catch (err) {
    // It moved on before the click landed.
    if (!DropgateError.is(err, 'PAUSE_UNAVAILABLE')) console.error(err);
  } finally {
    if (state.direct === send) showDirectProgress(send.snapshot);
  }
}

/** How a direct send ended, on the share card, with Send More Files. */
function showDirectEnd({ icon, color, title, sub }) {
  showPanels('share');
  setShareIcon(icon, color);
  els.shareTitle.textContent = title;
  els.shareSub.textContent = sub;
  setHidden(els.shareLinkGroup, true);
  setHidden(els.deleteUpload, true);
  els.shareCard.classList.remove('border-danger', 'border-success', 'border-primary', 'border-secondary', 'border-warning');
  els.shareCard.classList.add('border', color.replace('text-', 'border-'));
}

/**
 * Sends the chosen files straight to another device, on core's direct send:
 * its code and link while it waits, its progress once a receiver accepts,
 * Pause, Resume and Cancel, and how it ended, in core's words. The web UI
 * passes no direct settings, so core's own apply (no pause limit).
 */
async function startP2PSendFlow() {
  if (!state.p2pEnabled) {
    showToast('Direct transfer is disabled on this server.', 'warning');
    return;
  }
  if (!state.files.length) {
    showToast('Select a file first.', 'warning');
    return;
  }
  if (!(await acceptPlainHttpFor('send'))) return;
  if (state.info?.capabilities?.p2p?.credentialRequired && !(await signInFirst('direct.send', els.startBtn))) return;

  const files = [...state.files];
  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  els.tagline.textContent = 'Direct Transfer (P2P)';
  showProgress({ title: 'Starting Transfer…', sub: 'Opening the transfer…', percent: 0, doneBytes: 0, totalBytes: totalSize, icon: 'sync_alt', iconColor: 'text-primary' });
  hidePauseControls();

  let send;
  try {
    send = await coreClient.direct.send({ files });
  } catch (err) {
    console.error(err);
    showDirectEnd({ icon: 'error', color: 'text-danger', title: 'Transfer Failed', sub: failureReason(err, "The transfer couldn't start.") });
    return;
  }
  state.direct = send;

  // Copy and the QR code read the link as it's shown.
  els.copyP2PLink.onclick = () => copyWithTick(els.copyP2PLink, els.p2pLink.value).then(() => showToast('Link copied.', 'success'));
  els.qrP2PLink.onclick = () => showQRModal(els.p2pLink.value, els.qrP2PLink);
  els.cancelP2P.onclick = () => send.cancel();
  els.cancelP2PSend.onclick = () => send.cancel();
  els.pauseStandardUpload.onclick = () => directPauseOrResume(send, 'pause');
  els.resumeStandardUpload.onclick = () => directPauseOrResume(send, 'resume');

  const shown = { code: null, note: '', spent: false, offered: false };
  const counted = statsBox.track({ speedLabel: 'Transfer Speed' });
  const render = (snapshot) => {
    if (state.direct !== send) return;
    // While reconnecting, the time left counts down.
    reconnectTimer(snapshot.status === 'reconnecting', () => render(send.snapshot));
    if (['waiting', 'connecting', 'offered'].includes(snapshot.status)) showDirectWaiting(send, snapshot, shown);
    else if (['transferring', 'paused', 'reconnecting', 'finalising'].includes(snapshot.status)) {
      showDirectProgress(snapshot);
      counted.update({ done: snapshot.processedBytes, total: snapshot.totalBytes, state: directState(snapshot) });
    }
  };
  send.subscribe(render);
  render(send.snapshot);

  const outcome = await send.result;
  reconnectTimer(false);
  if (state.direct !== send) {
    counted.end({ cut: true });
    return;
  }
  state.direct = null;
  els.cancelP2PSend.style.display = 'none';
  hidePauseControls();
  resetTitleProgress();
  const { text } = send.snapshot;

  if (outcome.status === 'completed') {
    state.uploaded = null;
    showShare({ title: 'Transfer Complete', sub: text, showLinkGroup: false });
  } else if (outcome.status === 'cancelled' && outcome.cancellation.by !== 'peer') {
    showToast('Transfer cancelled.', 'warning');
    resetToMain();
    counted.end({ cut: true });
  } else if (outcome.status === 'cancelled') {
    const declined = outcome.cancellation.declined === true;
    showDirectEnd({ icon: 'cancel', color: 'text-secondary', title: declined ? 'Transfer Declined' : 'Transfer Cancelled', sub: text });
  } else {
    console.error(outcome.error);
    showDirectEnd({ icon: 'error', color: 'text-danger', title: 'Transfer Failed', sub: failureReason(outcome.error, 'The transfer stopped.') });
  }
  counted.end();
}

function wireUI() {
  // File selection
  els.selectFileBtn?.addEventListener('click', (e) => { e.stopPropagation(); els.fileInput?.click(); });
  els.browseMoreBtn?.addEventListener('click', (e) => { e.stopPropagation(); els.fileInput?.click(); });
  els.btnClearAll?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.files = [];
    state.fileTooLargeForStandard = false;
    updateFileUI();
    updateStartEnabled();
  });
  els.dropzone?.addEventListener('click', (e) => {
    // Don't steal button clicks
    if (e.target?.closest('button')) return;
    els.fileInput?.click();
  });

  els.fileInput?.addEventListener('change', () => {
    const fileList = els.fileInput.files;
    if (!fileList || !fileList.length) return;
    handleFileSelection(fileList);
    // Reset the input so the same files can be selected again
    els.fileInput.value = '';
  });

  // Drag & drop
  ['dragenter', 'dragover'].forEach((ev) => {
    els.dropzone?.addEventListener(ev, (e) => {
      e.preventDefault();
      els.dropzone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    els.dropzone?.addEventListener(ev, (e) => {
      e.preventDefault();
      els.dropzone.classList.remove('dragover');
    });
  });
  els.dropzone?.addEventListener('drop', (e) => {
    const { files, folders } = droppedFiles(e.dataTransfer);
    if (folders > 0) showToast(`Skipped ${countOf(folders, 'folder')}: Folders can't be uploaded.`, 'warning');
    if (files.length) handleFileSelection(files);
  });

  // Mode toggles
  els.modeStandard?.addEventListener('click', () => {
    if (els.modeStandard.hasAttribute('disabled')) return;
    setMode('standard');
  });
  els.modeP2P?.addEventListener('click', () => {
    if (els.modeP2P.hasAttribute('disabled')) return;
    setMode('p2p');
  });

  // Lifetime and Max downloads, as the desktop app's: what's typed is never
  // changed. A value that isn't one the server takes is said in red, and
  // Upload is off until it is. Unlimited empties the Lifetime box.
  els.lifetimeValue?.addEventListener('input', () => {
    if (!state.uploadEnabled) return;
    validateLifetimeInput();
    updateStartEnabled();
  });

  els.lifetimeUnit?.addEventListener('change', () => {
    if (!state.uploadEnabled) return;
    const unlimited = els.lifetimeUnit.value === 'unlimited';
    setDisabled(els.lifetimeValue, unlimited);
    if (unlimited) els.lifetimeValue.value = '';
    validateLifetimeInput();
    updateStartEnabled();
  });

  els.maxDownloadsValue?.addEventListener('input', () => {
    if (!state.uploadEnabled) return;
    validateMaxDownloadsInput();
    updateStartEnabled();
  });

  // Help buttons are integrated into the existing help buttons in HTML
  // They send tooltips that are handled by the tooltip functionality

  // Start
  els.startBtn?.addEventListener('click', async () => {
    try {
      if (state.mode === 'standard') await startStandardUpload();
      else await startP2PSendFlow();
    } catch (err) {
      console.error(err);
      showToast(err?.message || 'Something went wrong.', 'danger');
      resetToMain();
    }
  });

  // Share actions
  els.copyShare?.addEventListener('click', () => copyWithTick(els.copyShare, els.shareLink.value).then(() => showToast('Link copied.', 'success')));
  els.qrShare?.addEventListener('click', () => showQRModal(els.shareLink.value, els.qrShare));
  els.newUpload?.addEventListener('click', resetToMain);
  els.deleteUpload?.addEventListener('click', deleteUploaded);

  // The sharing code: once all eight are in it opens the receive page
  // (/p2p#<code>); a pasted link opens its own page. Core reads either here,
  // and asks the server only whether it works with this page and has direct
  // transfer on: nothing of the code or link is sent.
  const openShare = async (value, message) => {
    codeEntry.setStatus({ message, busy: true });
    try {
      const result = await coreClient.links.resolve(value, { timeoutMs: 5000 });
      if (!result?.valid || !result?.target) {
        const reason = result?.reason;
        codeEntry.setStatus({ message: !reason || reason.startsWith('Unrecognised') ? NOT_A_CODE : reason, error: true });
        return;
      }
      window.location.href = result.target;
    } catch (err) {
      console.error(err);
      codeEntry.setStatus({ message: err?.message || "That code or link couldn't be checked.", error: true });
    }
  };
  const codeEntry = mountCodeInput(els.codeEntry, {
    onGo: (code) => void openShare(code, 'Opening the transfer…'),
    onLink: (link) => void openShare(link, 'Opening the link…'),
  });
  // Back from the back-forward cache, the page it opened was left: the code can be used again.
  window.addEventListener('pageshow', (event) => { if (event.persisted) codeEntry.setStatus(null); });

  // Escape closes the modal that's open, as Cancel. With no modal, it resets
  // the page, but never under an upload or a direct send, whose card (and,
  // paused, its Resume) would go while it carries on: Cancel ends a direct send.
  // The account menu takes it first, and the invite and Accounts views ignore it.
  escapeClosesModals(() => {
    if (accountEscape()) return;
    if (!state.upload && !state.direct) resetToMain();
  });

  // Closing the page, or leaving it, ends a direct send, and tells its receiver so (best effort).
  window.addEventListener('pagehide', () => coreClient.direct.appClosing());
}

async function init() {
  wireUI();
  mountAccounts({ client: coreClient, showToast, setAway, showQRModal });

  try {
    await loadServerInfo();
  } catch (err) {
    console.error(err);
    els.maxUploadHint.textContent = "Couldn't connect to the server.";
    showToast("Couldn't connect to the server.", 'warning');
  }

  // Defaults
  setMode('standard');
  setSelected(els.encYes, els.encNo, true);
  state.encrypt = true;

  // If standard is disabled, updateCapabilitiesUI will force P2P mode.
  updateCapabilitiesUI();
  updateStartEnabled();
}

init();
