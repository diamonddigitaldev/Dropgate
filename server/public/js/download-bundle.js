import { DropgateError, filenames } from './dropgate-core.js';
import { COULDNT_KEEP, couldntKeep, downloadIntoMemory, TOO_LARGE } from './blob-sink.js';
import { followDownload } from './follow-download.js';
import { askBeforePlainHttp } from './modals.js';
import { bundleZipName, canStream, countOf, percentComplete, saveStream } from './page-common.js';
import { setStatusError, setStatusReconnecting, setStatusSuccess, StatusType, Icons, updateStatusCard } from './status-card.js';

// The download page's half for an upload of several files. Every download it
// makes counts as one download of the upload, however many there are: core's
// opened upload holds one lease from the first download until the page goes.

const statusTitle = document.getElementById('status-title');
const statusMessage = document.getElementById('status-message');
const pageLead = document.getElementById('page-lead');
const bundleDetails = document.getElementById('bundle-details');
const bundleFileCount = document.getElementById('bundle-file-count');
const bundleTotalSize = document.getElementById('bundle-total-size');
const bundleEncryption = document.getElementById('bundle-encryption');
const fileListContainer = document.getElementById('file-list-container');
const toggleFileListBtn = document.getElementById('toggle-file-list');
const fileList = document.getElementById('file-list');
const fileListItems = document.getElementById('file-list-items');
const downloadActions = document.getElementById('download-actions');
const downloadAllButton = document.getElementById('download-all-button');
const progressContainer = document.getElementById('progress-container');
const progressBar = document.getElementById('progress-bar');
const progressText = document.getElementById('progress-text');
const progressFileName = document.getElementById('progress-file-name');
const iconContainer = document.getElementById('icon-container');
const card = document.getElementById('status-card');
const tooLargeActions = document.getElementById('too-large-actions');

// How often the page renews the lease its browser downloads are under: well
// inside the 5 minutes the server holds one with no request.
const LEASE_RENEW_MS = 2 * 60 * 1000;

const bundleState = {
  id: null,
  opened: null,
  isEncrypted: false,
  filenames: [],
  files: [],
  // The most this page can keep in memory of a download, or null: core's receive limit.
  limit: null,
  // The lease the browser's own downloads are under, on a page with no secure context.
  lease: null,
  leaseTaking: null,
  leaseTimer: null,
};

let fileListVisible = false;
let formatBytes = (bytes) => `${bytes} bytes`;
let statsBox = null;
let takeLease = async () => { throw new Error("The download couldn't start."); };

/** Whether a download of `bytes` fits in what this page can keep in memory. */
const fits = (bytes) => bundleState.limit === null || bytes <= bundleState.limit;

function showError(title, message) {
  setStatusError({
    card,
    iconContainer,
    titleEl: statusTitle,
    messageEl: statusMessage,
    title,
    message,
  });
  downloadActions.style.display = 'none';
  progressContainer.style.display = 'none';
  fileListContainer.style.display = 'none';
}

function toggleFileList() {
  fileListVisible = !fileListVisible;
  fileList.style.display = fileListVisible ? 'block' : 'none';
  toggleFileListBtn.innerHTML = fileListVisible
    ? '<span class="material-icons-round" style="font-size: 1rem; vertical-align: middle;">expand_less</span> Hide Files'
    : '<span class="material-icons-round" style="font-size: 1rem; vertical-align: middle;">expand_more</span> Show Files';
  statsBox.listToggled();
}

function buildFileList() {
  fileListItems.innerHTML = '';
  for (let i = 0; i < bundleState.filenames.length; i++) {
    const name = bundleState.filenames[i];
    const size = bundleState.files[i].size;

    const li = document.createElement('li');
    li.className = 'list-group-item py-2';
    li.id = `file-item-${i}`;

    const row = document.createElement('div');
    row.className = 'd-flex justify-content-between align-items-center';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'text-truncate me-2';
    nameSpan.textContent = name;
    nameSpan.title = name;

    const rightSide = document.createElement('span');
    rightSide.className = 'd-flex align-items-center gap-2 flex-shrink-0';

    const sizeSpan = document.createElement('span');
    sizeSpan.className = 'text-body-secondary small';
    sizeSpan.textContent = formatBytes(size);
    rightSide.appendChild(sizeSpan);

    // A file over the most this page can keep in memory has no button.
    if (fits(size)) {
      const dlBtn = document.createElement('button');
      dlBtn.className = 'btn btn-sm btn-outline-primary d-inline-flex align-items-center justify-content-center';
      dlBtn.title = `Download ${name}`;
      dlBtn.innerHTML = '<span class="material-icons-round" style="font-size: 1rem; line-height: 1;">download</span>';
      dlBtn.addEventListener('click', () => downloadSingleFile(i, dlBtn));
      rightSide.appendChild(dlBtn);
    }

    row.appendChild(nameSpan);
    row.appendChild(rightSide);
    li.appendChild(row);

    // Per-file progress bar (hidden by default)
    const fileProgress = document.createElement('div');
    fileProgress.className = 'mt-2';
    fileProgress.id = `file-progress-${i}`;
    fileProgress.style.display = 'none';
    fileProgress.innerHTML = `
      <div class="progress" style="height: 4px;">
        <div class="progress-bar" id="file-progress-bar-${i}" style="width: 0%"></div>
      </div>
      <div class="text-body-secondary small mt-1" id="file-progress-text-${i}"></div>
    `;
    li.appendChild(fileProgress);

    fileListItems.appendChild(li);
  }
}

/**
 * The lease the browser's own downloads are under, taken at the first and
 * renewed while the page is open, so every file it downloads counts as one.
 */
async function pageLease() {
  if (bundleState.lease) return bundleState.lease;
  bundleState.leaseTaking ??= takeLease(bundleState.id).finally(() => { bundleState.leaseTaking = null; });
  bundleState.lease = await bundleState.leaseTaking;
  bundleState.leaseTimer ??= setInterval(renewPageLease, LEASE_RENEW_MS);
  return bundleState.lease;
}

async function renewPageLease() {
  const lease = bundleState.lease;
  if (!lease) return;
  try {
    const res = await fetch('/api/v4/lease/renew', {
      method: 'POST',
      credentials: 'omit',
      headers: { Accept: 'application/json', 'Dropgate-Lease': lease },
    });
    // It ended (the upload went, or it ran out): the next download takes another.
    if (res.status === 404 && bundleState.lease === lease) bundleState.lease = null;
  } catch { /* Tried again in 2 minutes; the server holds it for 5. */ }
}

/** Hands file `index` to the browser to download itself, under the page's lease. */
function browserDownload(lease, index) {
  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.src = `/api/v4/leases/${encodeURIComponent(lease)}/files/${index}`;
  document.body.appendChild(iframe);
}

async function downloadSingleFile(index, dlBtn) {
  const name = bundleState.filenames[index];
  const size = bundleState.files[index].size;

  const fileProgressEl = document.getElementById(`file-progress-${index}`);
  const fileProgressBar = document.getElementById(`file-progress-bar-${index}`);
  const fileProgressText = document.getElementById(`file-progress-text-${index}`);
  const failed = (message) => {
    if (fileProgressText) {
      fileProgressText.textContent = message;
      fileProgressText.classList.remove('text-success-emphasis');
      fileProgressText.classList.add('text-danger-emphasis');
    }
  };

  // Over plain HTTP from another machine, it asks first. Cancel leaves the page as it was.
  if (!(await askBeforePlainHttp('download', dlBtn))) return;

  if (dlBtn) dlBtn.disabled = true;
  if (fileProgressEl) fileProgressEl.style.display = 'block';
  if (fileProgressBar) fileProgressBar.style.width = '0%';
  if (fileProgressText) fileProgressText.textContent = 'Starting…';

  // With no secure context, an unencrypted file goes to the browser itself.
  if (!bundleState.isEncrypted && !canStream()) {
    try {
      browserDownload(await pageLease(), index);
      if (fileProgressBar) fileProgressBar.style.width = '100%';
      if (fileProgressText) fileProgressText.textContent = "Download started. Check your browser's downloads.";
    } catch (error) {
      console.error(error);
      failed(error.message || "The download couldn't start.");
    } finally {
      if (dlBtn) dlBtn.disabled = false;
    }
    return;
  }

  // Through core, under the page's one lease: only this file's chunks are asked for.
  const showLost = (lost) => {
    fileProgressBar?.classList.toggle('bg-warning', lost);
    fileProgressText?.classList.toggle('text-body-secondary', !lost);
    fileProgressText?.classList.toggle('text-warning-emphasis', lost);
  };
  fileProgressText?.classList.remove('text-danger-emphasis', 'text-success-emphasis');
  // Its button is one of a list's: the card stays still, so the next one's doesn't move from under a click.
  const follow = followDownload(statsBox.track({ speedLabel: 'Download Speed', encrypted: bundleState.isEncrypted, still: true }), {
    progress({ percent, processedBytes, totalBytes }) {
      if (fileProgressBar) fileProgressBar.style.width = `${percent}%`;
      if (fileProgressText) fileProgressText.textContent = `${formatBytes(processedBytes)} / ${formatBytes(totalBytes)}`;
    },
    reconnecting(left) {
      showLost(true);
      if (fileProgressText) fileProgressText.textContent = `Reconnecting… ${left}`;
    },
    // Its bytes are back in their place already.
    back: () => showLost(false),
  });
  const succeeded = (message) => {
    if (fileProgressBar) fileProgressBar.style.width = '100%';
    if (fileProgressText) {
      fileProgressText.textContent = message;
      fileProgressText.classList.remove('text-danger-emphasis');
      fileProgressText.classList.add('text-success-emphasis');
    }
  };
  try {
    if (canStream()) {
      const download = bundleState.opened.download({
        files: [index],
        timeoutMs: 0,
        sink: () => saveStream(name, size ? { size } : undefined).getWriter(),
      });
      download.subscribe(follow.snapshot);
      const outcome = await download.result;
      if (outcome.status !== 'completed') throw outcome.error ?? new Error('Download cancelled.');
      succeeded('Download complete.');
    } else {
      // No way to write to disk as it comes: kept in memory, then handed to the browser.
      await downloadIntoMemory((sink) => bundleState.opened.download({ files: [index], timeoutMs: 0, sink }), name, follow.snapshot);
      succeeded("Download handed over. Check your browser's downloads.");
    }
  } catch (error) {
    console.error('Single file download failed:', error);
    if (!canStream() && couldntKeep(error)) failed(`Download failed. ${COULDNT_KEEP}`);
    else failed(error.message || `Couldn't download "${name}".`);
  } finally {
    follow.stop();
    showLost(false);
    if (dlBtn) dlBtn.disabled = false;
  }
}

async function downloadAllAsZip() {
  // Over plain HTTP from another machine, it asks first. Cancel leaves the page as it was.
  if (!(await askBeforePlainHttp('download', downloadAllButton))) return;

  downloadAllButton.style.display = 'none';
  progressContainer.style.display = 'block';
  progressBar.style.width = '0%';
  progressText.textContent = 'Starting…';

  updateStatusCard({ card, iconContainer, status: StatusType.PRIMARY, icon: Icons.DOWNLOAD });

  // With no secure context, each unencrypted file goes to the browser itself, one after another, under the page's lease.
  if (!bundleState.isEncrypted && !canStream()) {
    progressContainer.style.display = 'none';
    statusTitle.textContent = 'Downloading Files…';
    statusMessage.textContent = 'Your browser downloads them one by one.';
    try {
      const lease = await pageLease();
      for (let i = 0; i < bundleState.files.length; i++) {
        browserDownload(lease, i);
        // Staggered, so the browser doesn't hold any back.
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } catch (error) {
      console.error(error);
      showError('Download Failed', error.message || "The download couldn't start.");
      return;
    }

    setStatusSuccess({
      card,
      iconContainer,
      titleEl: statusTitle,
      messageEl: statusMessage,
      title: 'Downloads Started',
      message: "Check your browser's downloads.",
    });
    return;
  }

  // Core's snapshots never name a file, so the name comes from this page's own list.
  const zipName = bundleZipName();
  const title = 'Downloading…';
  // Until its first bytes, what the browser is about to ask; then how far it has got.
  const asks = canStream() ? `Your browser will ask you where to save "${zipName}".` : '';
  let message = asks;
  const follow = followDownload(statsBox.track({ speedLabel: 'Download Speed', encrypted: bundleState.isEncrypted }), {
    progress({ percent, processedBytes, totalBytes, fileIndex }) {
      progressBar.style.width = `${percent}%`;
      progressText.textContent = `${formatBytes(processedBytes)} / ${formatBytes(totalBytes)}`;
      message = totalBytes && (processedBytes > 0 || !asks) ? percentComplete(percent) : asks;
      statusMessage.textContent = message;
      if (Number.isInteger(fileIndex) && bundleState.filenames[fileIndex] !== undefined) {
        progressFileName.textContent = bundleState.filenames[fileIndex];
      }
    },
    reconnecting(left) {
      setStatusReconnecting({ card, iconContainer, titleEl: statusTitle, messageEl: statusMessage, message: left });
    },
    back() {
      updateStatusCard({ card, iconContainer, titleEl: statusTitle, messageEl: statusMessage, status: StatusType.PRIMARY, icon: Icons.DOWNLOAD, title, message });
    },
  });
  const done = (title, message) => {
    follow.stop();
    progressBar.style.width = '100%';
    progressFileName.textContent = '';
    setStatusSuccess({ card, iconContainer, titleEl: statusTitle, messageEl: statusMessage, title, message });
  };

  try {
    statusTitle.textContent = title;
    statusMessage.textContent = message;

    if (canStream()) {
      const download = bundleState.opened.download({
        asZip: true,
        timeoutMs: 0,
        sink: saveStream(zipName).getWriter(),
      });
      download.subscribe(follow.snapshot);
      const outcome = await download.result;
      if (outcome.status !== 'completed') throw outcome.error ?? new Error('Download cancelled.');
      done('Download Complete', `All ${countOf(bundleState.files.length, 'file')} saved as "${zipName}".`);
      return;
    }

    // No way to write to disk as it comes: the ZIP is kept in memory, then handed to the browser.
    await downloadIntoMemory((sink) => bundleState.opened.download({ asZip: true, timeoutMs: 0, sink }), zipName, follow.snapshot);
    done('Download Handed Over', "Check your browser's downloads.");
  } catch (error) {
    if (error) console.error(error);
    follow.stop();
    progressContainer.style.display = 'none';
    progressFileName.textContent = '';
    if (DropgateError.is(error, 'RECEIVE_TOO_LARGE')) {
      showTooLarge();
      return;
    }
    const memory = !canStream() && couldntKeep(error);
    downloadActions.style.display = 'block';
    downloadAllButton.style.display = 'inline-block';
    downloadAllButton.textContent = memory ? 'Try Again' : 'Retry';

    setStatusError({
      card,
      iconContainer,
      titleEl: statusTitle,
      messageEl: statusMessage,
      title: 'Download Failed',
      message: memory ? COULDNT_KEEP : error?.message || 'The download failed. The upload may have expired.',
    });
  }
}

/**
 * The files together are over the most this page can keep in memory, so
 * there's no ZIP: the link to copy, and the desktop app, which can take it.
 * Each file that fits on its own keeps its button.
 */
function showTooLarge() {
  setStatusError({ card, iconContainer, titleEl: statusTitle, messageEl: statusMessage, ...TOO_LARGE });
  downloadActions.style.display = 'none';
  progressContainer.style.display = 'none';
  tooLargeActions.hidden = false;
}

/**
 * Shows an upload of several files, opened with core: its list, a button for
 * each file, and Download All. `takeLease` takes a lease for the browser's
 * own downloads, on a page with no secure context. `limit` is the most the
 * page can keep in memory of one download (a file, or the ZIP), or null.
 * `statsBox` is the page's (stats-box.js), which every download here shares.
 */
export function showBundle({ id, opened, format, takeLease: take, limit = null, statsBox: box }) {
  const meta = opened.metadata;
  bundleState.id = id;
  bundleState.opened = opened;
  bundleState.isEncrypted = meta.encrypted;
  bundleState.files = meta.files.map(({ size }) => ({ size }));
  // Shown and saved under their safe names: the one file name rule.
  bundleState.filenames = meta.files.map(({ name }) => filenames.sanitize(name));
  bundleState.limit = limit;
  formatBytes = format;
  takeLease = take;
  statsBox = box;

  // Leaving the page closes the opened upload: its lease is released, and
  // counts as one download if anything was downloaded. The browser's own
  // downloads go on after the page, so their lease isn't released: it runs
  // out by itself, 5 minutes after their last bytes.
  window.addEventListener('pagehide', () => {
    opened.close();
    clearInterval(bundleState.leaseTimer);
    bundleState.leaseTimer = null;
  });
  // Back from the back-forward cache, it's closed: the page starts again.
  window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload(); });

  pageLead.textContent = 'This link has several files.';
  iconContainer.innerHTML = '<span class="material-icons-round">folder_zip</span>';

  bundleFileCount.textContent = `${meta.files.length}`;
  bundleTotalSize.textContent = formatBytes(meta.totalSize);
  bundleEncryption.textContent = meta.encrypted ? 'End-to-End Encrypted' : 'Not Encrypted';

  bundleDetails.style.display = 'block';
  fileListContainer.style.display = 'block';
  if (!bundleState.isEncrypted && !canStream()) downloadAllButton.textContent = 'Download All';

  buildFileList();
  toggleFileListBtn.addEventListener('click', toggleFileList);
  downloadAllButton.addEventListener('click', downloadAllAsZip);

  // Too large together to keep in memory: said now, before anything is downloaded.
  if (!fits(meta.totalSize)) {
    showTooLarge();
    return;
  }

  downloadActions.style.display = 'block';
  statusTitle.textContent = 'Ready to Download';
  statusMessage.textContent = `${countOf(meta.files.length, 'file')} ready.`;
}
