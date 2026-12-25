import { formatBytes, plainHttp } from './page-common.js';
import { TransferStats, encryptionOf, formatEta } from './transfer-stats.js';

// The stats box: the speed, the ETA and the encryption of what's transferring,
// in the bottom of the card that shows it. It comes out a second after the
// first transfer starts moving, and goes as soon as the last one ends.
//
// The page is centred, so a card that grew would push its own buttons up as
// someone clicks them. Instead the card's top stays where it is and the box
// comes out below it (stats-box.css): only what's under the card makes room.

/**
 * A direct transfer's state for its count, from core's snapshot: both the
 * page that sends and the page that receives.
 */
export function directState({ status, stalled }) {
  if (status === 'transferring') return stalled ? 'stalled' : 'moving';
  return status === 'finalising' ? 'finishing' : 'waiting';
}

/** How long a transfer runs before the box comes out, so a short one never shows it. */
export const SHOW_AFTER_MS = 1_000;
const REFRESH_MS = 1_000;

/**
 * The page's one stats box (partials/stats-box.ejs).
 */
export function mountStatsBox() {
  const box = document.getElementById('stats-box');
  const content = box.firstElementChild;
  const main = document.querySelector('main');
  const container = main.querySelector('.container-main');
  const footer = document.querySelector('.footer');
  const el = (id) => document.getElementById(id);

  const stats = new TransferStats();
  /** The transfers that have started moving. */
  const started = new Set();
  let showTimer = null;
  let refreshTimer = null;
  let open = false;

  const write = (id, text) => {
    const value = el(id);
    if (value.dataset.value === (text ?? '')) return;
    value.dataset.value = text ?? '';
    if (text !== null) {
      value.textContent = text;
      return;
    }
    const dash = document.createElement('span');
    dash.setAttribute('aria-hidden', 'true');
    dash.textContent = '–';
    const words = document.createElement('span');
    words.className = 'visually-hidden';
    words.textContent = 'Not known';
    value.replaceChildren(dash, words);
  };

  const refresh = () => {
    const now = Date.now();
    const { speed, endsAt } = stats.read(now);
    write('stats-speed', speed === null ? null : `${formatBytes(speed)}/s`);
    write('stats-eta', endsAt === null ? null : formatEta(endsAt, now));
  };

  /** How far down the page's content sits when it's centred, without the box. */
  const centred = () => {
    const { paddingTop, paddingBottom } = getComputedStyle(document.body);
    const room = document.body.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom) - footer.offsetHeight;
    return Math.max(0, (room - container.offsetHeight) / 2);
  };
  const hold = (top) => main.style.setProperty('--stats-hold', `${top}px`);
  const place = () => {
    if (!open) return;
    const top = centred();
    if (content.offsetHeight) main.style.setProperty('--stats-height', `${content.offsetHeight}px`);
    hold(top);
  };
  const observer = new ResizeObserver(place);
  window.addEventListener('resize', place);

  /** Once it has gone all the way back in, it's hidden, and the page is centred as usual. */
  const settle = async () => {
    // The card says how it ended in the same step, so it's measured after that, before the
    // next frame: measuring at once would hold the page longer as the transfer ends. If the
    // card is taller now, it goes back to the middle at once, as it does with no box.
    await new Promise((resolve) => { requestAnimationFrame(resolve); });
    if (open) return;
    hold(Math.min(parseFloat(main.style.getPropertyValue('--stats-hold')) || 0, centred()));
    // With reduced motion, or in a browser that can't animate it, there's no slide to wait for.
    const slide = main.getAnimations?.().find((a) => a.transitionProperty === '--stats-open');
    try {
      await slide?.finished;
    } catch {
      return; // It turned back.
    }
    if (open) return;
    box.hidden = true;
    main.style.removeProperty('--stats-hold');
  };

  /** The first time it's laid out takes longest, so that's done once ahead of when it shows, with nothing drawn. */
  const layOutAhead = () => {
    if (open || !box.hidden) return;
    box.hidden = false;
    void content.offsetHeight;
    box.hidden = true;
  };

  const show = () => {
    showTimer = null;
    open = true;
    box.hidden = false;
    // Its tiles are measured before they're first painted, each time it comes out.
    observer.unobserve(content);
    observer.observe(content);
    refresh();
    // It goes in with no height, and starts to come out a frame later: both at once would
    // hold a slow device's page for longer.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (open) main.classList.add('stats-open');
      });
    });
    refreshTimer = setInterval(refresh, REFRESH_MS);
  };

  const close = ({ cut }) => {
    clearTimeout(showTimer);
    showTimer = null;
    if (!open) return;
    open = false;
    clearInterval(refreshTimer);
    main.classList.toggle('stats-cut', cut);
    main.classList.remove('stats-open');
    void settle();
  };

  return {
    /**
     * Counts one transfer in, until its `end()`.
     * @param {{ speedLabel: string, encrypted?: boolean }} what - `encrypted` is end-to-end.
     */
    track({ speedLabel, encrypted = true }) {
      const key = {};
      let state = null;
      let before = 0;
      let ended = false;
      return {
        /**
         * @param {{ done: number, total: number, state: 'moving' | 'stalled' | 'waiting' | 'finishing', since?: number }} progress -
         * `since`: moving again, and what has come since the last report took from then.
         */
        update(progress) {
          if (ended) return;
          const { done, total } = progress;
          // Until it has moved, it's still starting.
          if (!started.has(key) && progress.state !== 'moving') return;
          if (progress.since !== undefined) stats.update(key, { done: before, total, state: 'moving' }, progress.since);
          before = done;
          stats.update(key, { done, total, state: progress.state === 'finishing' ? 'waiting' : progress.state }, Date.now());
          const changed = state !== progress.state;
          state = progress.state;
          if (!started.has(key)) {
            if (started.size === 0) {
              const { text, icon, tone } = encryptionOf({ encrypted, plainHttp });
              el('stats-speed-label').textContent = speedLabel;
              el('stats-encryption').textContent = text;
              el('stats-encryption-icon').textContent = icon;
              el('stats-encryption-icon').className = `material-icons-round stats-icon ${tone}`;
            }
            started.add(key);
            if (!open && showTimer === null) {
              showTimer = setTimeout(show, SHOW_AFTER_MS);
              setTimeout(layOutAhead, SHOW_AFTER_MS / 2);
            }
          } else if (open && changed && state !== 'finishing') {
            refresh();
          }
        },
        /**
         * It's over, however it ended. The last one's end takes the box away,
         * with the values it had. `cut` skips the slide, for a card that goes.
         */
        end({ cut = false } = {}) {
          if (ended) return;
          ended = true;
          stats.end(key);
          started.delete(key);
          if (started.size === 0) close({ cut });
        },
      };
    },
    /** Moves the box to the card the page shows now, as it is. */
    moveTo(card) {
      if (box.parentElement !== card) card.append(box);
    },
    /** While another view has the page's cards hidden, the page keeps no room for the box. */
    setAway(away) {
      main.classList.toggle('stats-away', away);
      if (!away) place();
    },
  };
}
