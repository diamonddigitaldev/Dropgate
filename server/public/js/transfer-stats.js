// The sums behind the stats box (stats-box.js): how fast the page's transfers
// go, and when the last of them ends. Nothing here touches the page or reads
// a clock: every time is passed in, in milliseconds.

/** How far back the average speed looks. */
export const WINDOW_MS = 5_000;
/** The least time a speed is worked out over. */
const LEAST_MS = 500;
/** With nothing new for this long, or for three times the longest gap between pieces, it has stalled. */
const QUIET_MS = 3_000;
const QUIET_GAPS = 3;
/** Progress that comes closer together than this counts as one point. */
const APART_MS = 200;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * One transfer's average speed over its last few seconds. An upload moves once
 * for each piece it sends, so between two pieces the speed holds.
 */
class Speed {
  /** @type {{ at: number, done: number }[]} */
  #points = [];

  /** Measures afresh from here, so a pause, or what was already there, isn't counted. */
  restart(done, now) {
    this.#points = [{ at: now, done }];
  }

  add(done, now) {
    const last = this.#points.at(-1);
    if (!last || now < last.at || this.#stalled(now)) {
      this.restart(done, now);
      return;
    }
    if (done === last.done) return;
    // A piece sent again: the count goes back, and the speed doesn't.
    if (done < last.done) {
      for (const point of this.#points) point.done -= last.done - done;
      return;
    }
    const before = this.#points.at(-2);
    if (before && last.at - before.at < APART_MS) this.#points.pop();
    this.#points.push({ at: now, done });
    // One point from before the window stays, to measure from.
    while (this.#points.length > 2 && this.#points[1].at <= now - WINDOW_MS) this.#points.shift();
  }

  /** Bytes a second, 0 once it has stalled, or null with nothing measured yet. */
  at(now) {
    if (this.#points.length < 2) return null;
    if (this.#stalled(now)) return 0;
    const first = this.#points[0];
    const last = this.#points.at(-1);
    const ms = last.at - first.at;
    return ms < LEAST_MS ? null : ((last.done - first.done) / ms) * 1000;
  }

  #stalled(now) {
    if (this.#points.length < 2) return false;
    let gap = 0;
    for (let i = 1; i < this.#points.length; i++) gap = Math.max(gap, this.#points[i].at - this.#points[i - 1].at);
    return now - this.#points.at(-1).at > Math.max(QUIET_MS, gap * QUIET_GAPS);
  }
}

/**
 * Every transfer the page has running, as one speed and one end.
 *
 * A transfer is `moving`, `stalled` (its connection says nothing is coming),
 * or `waiting`: paused, reconnecting or finishing.
 */
export class TransferStats {
  #running = new Map();
  /** The estimate the ETA shown came from, and the ETA itself. */
  #held = null;

  /** @param {{ done: number, total: number, state: 'moving' | 'stalled' | 'waiting' }} progress */
  update(key, { done, total, state }, now) {
    let transfer = this.#running.get(key);
    if (!transfer) {
      transfer = { speed: new Speed() };
      this.#running.set(key, transfer);
    }
    if (state === 'moving') {
      if (transfer.state === 'moving') transfer.speed.add(done, now);
      else transfer.speed.restart(done, now);
    }
    Object.assign(transfer, { done, total, state });
    // Once nothing moves, the ETA held is let go: the next one is new.
    if (![...this.#running.values()].some((t) => t.state === 'moving')) this.#held = null;
  }

  end(key) {
    this.#running.delete(key);
    if (this.#running.size === 0) this.#held = null;
  }

  /**
   * The speed in bytes a second and when the last transfer ends, each null
   * when it isn't known. The end is on the minute, rounded up.
   * @returns {{ speed: number | null, endsAt: number | null }}
   */
  read(now) {
    let speed = null;
    let left = 0;
    for (const { speed: measured, state, done, total } of this.#running.values()) {
      left += Math.max(0, total - done);
      const own = state === 'moving' ? measured.at(now) : state === 'stalled' ? 0 : null;
      if (own !== null) speed = (speed ?? 0) + own;
    }
    if (!speed || !left) {
      this.#held = null;
      return { speed, endsAt: null };
    }
    return { speed, endsAt: this.#steady(now + (left / speed) * 1000, now) };
  }

  /** The end already shown, until the estimate is a minute, or a twentieth of what's left, away from it. */
  #steady(estimate, now) {
    const held = this.#held;
    const slack = Math.max(MINUTE, (estimate - now) / 20);
    if (!held || held.endsAt < now || Math.abs(estimate - held.estimate) > slack) {
      this.#held = { estimate, endsAt: Math.ceil(estimate / MINUTE) * MINUTE };
    }
    return this.#held.endsAt;
  }
}

/**
 * When it ends, on the device's own clock, always in 24 hours: "14:32", with
 * the day once it's past midnight, "Sat 00:20", or the date alone a week or
 * more away, "3 Jan".
 */
export function formatEta(endsAt, now, locale = []) {
  const at = new Date(endsAt);
  const today = new Date(now);
  // Counted in UTC, where every day is as long.
  const dayOf = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
  const days = dayOf(at) - dayOf(today);
  if (days >= 7) return at.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
  const time = at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return days <= 0 ? time : `${at.toLocaleDateString(locale, { weekday: 'short' })} ${time}`;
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
