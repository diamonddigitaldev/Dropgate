import { TransferStats, formatEta } from './dropgate-core.js';
import { formatBytes, plainHttp } from './page-common.js';

// The stats box: the speed, the ETA and the encryption of what's transferring,
// in the bottom of the card that shows it. It comes out a second after the
// first transfer starts moving, and goes as soon as the last one ends.
//
// The page is centred, so the card glides up a little as the box comes out, and
// back as it goes: the two are one movement (stats-box.css). A file downloaded
// from a list is `still` instead: the card's top stays where it is and only
// what's under it makes room, so the next file's button doesn't move from
// under a click. One that starts with the card already up leaves it there, even
// once the box has gone, until the window changes size or the list is opened or
// closed.

/**
 * A direct transfer's state for its count, from core's snapshot: both the
 * page that sends and the page that receives.
 */
export function directState({ status, stalled }) {
  if (status === 'transferring') return stalled ? 'stalled' : 'moving';
  return status === 'finalising' ? 'finishing' : 'waiting';
}

/** What the Encryption tile says. Each has an icon of its own, so it never goes by colour alone. */
const ENCRYPTION = Object.freeze({
  endToEnd: { text: 'End-to-End', icon: 'lock', tone: 'good' },
  // Over plain HTTP, someone on the network could change the page itself.
  plainHttp: { text: 'End-to-End', icon: 'gpp_maybe', tone: 'warn' },
  none: { text: 'None', icon: 'no_encryption', tone: 'bad' },
});

/** How a transfer is encrypted, for its tile. A direct transfer always is. */
export function encryptionOf({ encrypted, plainHttp }) {
  if (!encrypted) return ENCRYPTION.none;
  return plainHttp ? ENCRYPTION.plainHttp : ENCRYPTION.endToEnd;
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
  // The device's date formats are slow to make, so they're made with the page, not mid-transfer.
  formatEta(Date.now(), Date.now());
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

  /** Whether the card's top is held as the box moves, rather than gliding: set as it comes out. */
  const isStill = () => main.classList.contains('stats-still');
  /** Whether it's held where a glide had taken it, over the middle. */
  const isUp = () => main.classList.contains('stats-up');
  /** The space over the page's content when it's centred, without the box: below 0 when it's taller than the screen. */
  const centred = () => {
    const { paddingBottom } = getComputedStyle(document.body);
    // From main's top: on the home page, the account button can be over it.
    const room = document.body.clientHeight - main.offsetTop - parseFloat(paddingBottom) - footer.offsetHeight;
    // Held still, the box takes no room of its own.
    const height = container.offsetHeight - (isStill() ? 0 : box.offsetHeight);
    return (room - height) / 2;
  };
  const hold = (top) => main.style.setProperty('--stats-hold', `${Math.max(0, top)}px`);
  const place = () => {
    if (!open) return;
    const top = isStill() && !isUp() ? centred() : null;
    if (content.offsetHeight) main.style.setProperty('--stats-height', `${content.offsetHeight}px`);
    if (top !== null) hold(top);
  };
  const observer = new ResizeObserver(place);
  /** Back to the middle. */
  const letDown = () => {
    if (!isUp()) return;
    main.classList.remove('stats-up');
    if (open) {
      place();
      return;
    }
    if (!box.hidden) return;
    main.classList.remove('stats-still');
    main.style.removeProperty('--stats-hold');
  };
  /** Holds the card where it is now, whether it has glided all the way or not. */
  const holdUp = () => {
    if (isStill()) return;
    hold(container.getBoundingClientRect().top - main.getBoundingClientRect().top);
    main.classList.add('stats-still', 'stats-up');
  };

  // A page taller than the screen can be scrolled to its end as the box goes. The browser would
  // pull it down by the box's height, so that much room is kept under the card (--stats-keep)
  // until it's scrolled out of sight.
  const viewport = document.documentElement;
  /** Whether the page is scrolled at all, noted as it is: asking as a transfer ends would lay the page out. */
  let scrolled = window.scrollY > 0;
  /** How much of the page can be seen: on Android the root's own height leaves out what a hidden address bar gives. */
  const seen = () => Math.max(viewport.clientHeight, window.innerHeight);
  const kept = () => parseFloat(main.style.getPropertyValue('--stats-keep')) || 0;
  const keep = (px) => main.style.setProperty('--stats-keep', `${px}px`);
  const letGo = () => {
    main.style.removeProperty('--stats-keep');
    keptObserver.disconnect();
  };
  /** Keeps the room the page needs to stay where it's scrolled to. More than enough is kept as it's called, so nothing has moved yet. */
  const keepRoom = () => {
    const needed = centred() > 0 ? 0 : window.scrollY + seen() - (viewport.scrollHeight - kept());
    if (needed <= 0) {
      letGo();
      return;
    }
    keep(needed);
    keptObserver.observe(container);
  };
  /** Lets it go once the footer would come back out of sight, or the page is at its top or now fits without it. */
  const checkKept = () => {
    if (!kept() || !box.hidden) return;
    if (centred() > 0 || window.scrollY <= 0 || footer.getBoundingClientRect().top - kept() >= seen()) letGo();
  };
  const keptObserver = new ResizeObserver(checkKept);
  window.addEventListener('scroll', () => {
    scrolled = window.scrollY > 0;
    checkKept();
  }, { passive: true });
  // A phone's address bar coming and going is a resize too, but the page stays as tall (100vh), so nothing goes anywhere.
  const pageSize = () => `${window.innerWidth} ${getComputedStyle(document.body).minHeight}`;
  let size = pageSize();
  window.addEventListener('resize', () => {
    const now = pageSize();
    if (now !== size) letDown();
    size = now;
    place();
    checkKept();
  });

  /** Once it has gone all the way back in, it's hidden, and the page is centred as usual. */
  let closes = 0;
  const settle = async ({ cut }) => {
    closes += 1;
    const mine = closes;
    const keeps = scrolled && !cut && !main.classList.contains('stats-away');
    // Enough that the page can't be cut short before it's measured.
    if (keeps) keep(window.innerHeight);
    // The card says how it ended in the same step, so it's measured after that, before the
    // next frame: measuring at once would hold the page longer as the transfer ends. If a
    // still card is too tall for where it is now, it goes up to the middle at once.
    await new Promise((resolve) => { requestAnimationFrame(resolve); });
    if (keeps) keepRoom();
    if (open) return;
    if (isStill()) hold(Math.min(parseFloat(main.style.getPropertyValue('--stats-hold')) || 0, centred()));
    // With reduced motion, or in a browser that can't animate it, there's no slide to wait for.
    const slide = main.getAnimations?.().find((a) => a.transitionProperty === '--stats-open');
    try {
      await slide?.finished;
    } catch {
      // It turned back, or another view was opened, which stops the slide.
    }
    if (open || mine !== closes) return;
    box.hidden = true;
    if (!isUp()) {
      main.classList.remove('stats-still');
      main.style.removeProperty('--stats-hold');
    }
    checkKept();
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
    // On its way back in, it comes out again as it was. A card held up is where a glide would take it.
    if (box.hidden && !isUp()) main.classList.toggle('stats-still', [...started].some((key) => key.still));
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
    void settle({ cut });
  };

  return {
    /**
     * Counts one transfer in, until its `end()`.
     * @param {{ speedLabel: string, encrypted?: boolean, still?: boolean }} what - `encrypted` is
     * end-to-end; `still` holds the card's top as the box moves.
     */
    track({ speedLabel, encrypted = true, still = false }) {
      const key = { still };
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
            if (open && still) holdUp();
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
    /** The list in the card was opened or closed: the card goes to the middle for its new size. */
    listToggled() {
      letDown();
      place();
    },
    /** While another view has the page's cards hidden, the page keeps no room for the box. */
    setAway(away) {
      main.classList.toggle('stats-away', away);
      if (away) letGo();
      if (!away) place();
    },
  };
}
