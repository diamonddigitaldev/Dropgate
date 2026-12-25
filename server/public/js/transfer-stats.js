// The sums behind the stats box (stats-box.js): how fast the page's transfers
// go, and when the last of them ends. Nothing here touches the page or reads
// a clock: every time is passed in, in milliseconds.

/** How far back the average speed looks. */
export const WINDOW_MS = 5_000;
/** The least time a speed is worked out over: less may be no more than one burst. */
const LEAST_MS = 2_000;
/** With nothing for this long, it has stopped. */
const STOPPED_MS = 30_000;
/** Progress that comes together, within this long, counts as one point. */
const TOGETHER_MS = 200;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * One transfer's average speed over its last few seconds. Progress comes a
 * piece at a time, and a piece can be 5 MB, so a quiet time counts only once
 * it's longer than the gaps between its last pieces. When there's too little
 * to go by, the speed isn't known, rather than a guess.
 */
class Speed {
  /** What came together is one point: since when, until when, and the bytes by then. @type {{ from: number, at: number, done: number }[]} */
  #points = [];
  /** The longest gap between two of them. */
  #longest = 0;
  /** The speed as the last point came. @type {number | null} */
  #before = null;

  /** Measures afresh from here, so a pause, or what was already there, isn't counted. */
  restart(done, now) {
    this.#points = [{ from: now, at: now, done }];
    this.#longest = 0;
    this.#before = null;
  }

  add(done, now) {
    const points = this.#points;
    const last = points.at(-1);
    if (!last || now < last.at || this.#lost(now)) {
      this.restart(done, now);
      return;
    }
    if (done === last.done) return;
    // A piece sent again: the count goes back, and the speed doesn't.
    if (done < last.done) {
      for (const point of points) point.done -= last.done - done;
      return;
    }
    if (this.#together(last, now)) {
      Object.assign(last, { at: now, done });
      return;
    }
    this.#before = this.at(now);
    points.push({ from: now, at: now, done });
    // The window is kept, and one point from before it to measure from.
    while (points.length > 2 && points[1].at <= now - WINDOW_MS) points.shift();
    this.#longest = Math.max(...points.slice(1).map((point, i) => point.at - points[i].at));
  }

  /** Bytes a second, 0 once it has stopped, or null when it isn't known. */
  at(now) {
    const points = this.#points;
    if (!this.#measured()) return null;
    const first = points[0];
    const last = points.at(-1);
    const quiet = now - last.at;
    // More may be coming together with the last, so until then it's as it was.
    if (quiet < TOGETHER_MS && this.#together(last, now)) return this.#before;
    if (this.#lost(now)) return quiet > STOPPED_MS ? 0 : null;
    return ((last.done - first.done) / (last.at - first.at + Math.max(0, quiet - this.#longest))) * 1000;
  }

  #measured() {
    return this.#points.length > 1 && this.#points.at(-1).at - this.#points[0].at >= LEAST_MS;
  }

  /** The longer the gaps between pieces, the longer one may take to be written. */
  #together(last, now) {
    return now - last.from < Math.max(TOGETHER_MS, this.#longest / 4);
  }

  /** Nothing has come for so long that what was measured says nothing about now. */
  #lost(now) {
    return this.#measured() && now - this.#points.at(-1).at > Math.max(WINDOW_MS, this.#longest * 2);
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
    let told = true;
    for (const { speed: measured, state, done, total } of this.#running.values()) {
      left += Math.max(0, total - done);
      const own = state === 'moving' ? measured.at(now) : state === 'stalled' ? 0 : null;
      if (own !== null) speed = (speed ?? 0) + own;
      // When they all end can't be told while one of them has no speed.
      if (!own && done < total) told = false;
    }
    if (!speed || !left || !told) {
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
/** The device's own, and its offset from UTC when they were made: it can move to another time zone. */
let own = { offset: new Date().getTimezoneOffset(), formats: formatsFor([]) };
const ownFormats = (offset) => {
  if (offset !== own.offset) own = { offset, formats: formatsFor([]) };
  return own.formats;
};

/**
 * When it ends, on the device's own clock, always in 24 hours: "14:32", with
 * the day once it's past midnight, "Sat 00:20", or the date alone a week or
 * more away, "3 Jan".
 */
export function formatEta(endsAt, now, locale) {
  const at = new Date(endsAt);
  const today = new Date(now);
  const formats = locale ? formatsFor(locale) : ownFormats(today.getTimezoneOffset());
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
