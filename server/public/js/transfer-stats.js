// The sums behind the stats box (stats-box.js): how fast the page's transfers
// go, and when the last of them ends. Nothing here touches the page or reads
// a clock: every time is passed in, in milliseconds.

/** How far back the average speed looks. */
export const WINDOW_MS = 5_000;
/** The least time a speed is worked out over. */
const LEAST_MS = 500;
/** For this long with nothing new, the speed holds. */
const HOLD_MS = 3_000;
/** It hasn't stopped until nothing has come for this many of its longest recent gaps, or for the time below. */
const STOPPED_GAPS = 10;
const STOPPED_MS = 30_000;
/** Progress that comes closer together than this counts as one point. */
const APART_MS = 200;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * One transfer's average speed over its last few seconds. Progress comes a
 * piece at a time, and a piece can be 5 MB, so how long it may be quiet goes by
 * the gaps between its last ones. Past that, the speed falls to what it would
 * be if the next piece came now, and then to 0.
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
    // A stop longer than the window isn't averaged in. A shorter one is: it may be how its pieces come.
    if (!last || now < last.at || (now - last.at > WINDOW_MS && this.at(now) === 0)) {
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

  /** Bytes a second, 0 once it has stopped, or null with nothing measured yet. */
  at(now) {
    if (this.#points.length < 2) return null;
    const first = this.#points[0];
    const last = this.#points.at(-1);
    let gap = 0;
    let piece = 0;
    for (let i = 1; i < this.#points.length; i++) {
      gap = Math.max(gap, this.#points[i].at - this.#points[i - 1].at);
      piece = Math.max(piece, this.#points[i].done - this.#points[i - 1].done);
    }
    const quiet = now - last.at;
    if (quiet > Math.max(HOLD_MS, Math.min(gap * STOPPED_GAPS, STOPPED_MS), gap * 3)) return 0;
    if (last.at - first.at < LEAST_MS) return null;
    const speed = ((last.done - first.done) / (last.at - first.at)) * 1000;
    // Pieces aren't evenly spaced, so the next has half as long again to come.
    if (quiet <= Math.max(HOLD_MS, gap * 1.5)) return speed;
    return Math.min(speed, ((piece * 1.5) / quiet) * 1000);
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

/** Dates and times in one language. They're slow to make, so the device's own are made with the page, not mid-transfer. */
const formatsFor = (locale) => ({
  date: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }),
  day: new Intl.DateTimeFormat(locale, { weekday: 'short' }),
  time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
});
const OWN_FORMATS = formatsFor([]);

/**
 * When it ends, on the device's own clock, always in 24 hours: "14:32", with
 * the day once it's past midnight, "Sat 00:20", or the date alone a week or
 * more away, "3 Jan".
 */
export function formatEta(endsAt, now, locale) {
  const formats = locale ? formatsFor(locale) : OWN_FORMATS;
  const at = new Date(endsAt);
  const today = new Date(now);
  // Counted in UTC, where every day is as long.
  const dayOf = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
  const days = dayOf(at) - dayOf(today);
  if (days >= 7) return formats.date.format(at);
  const time = formats.time.format(at);
  return days <= 0 ? time : `${formats.day.format(at)} ${time}`;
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
