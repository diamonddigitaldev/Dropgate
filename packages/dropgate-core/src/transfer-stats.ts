// How fast transfers go, and when the last of them ends, as the web page and
// the desktop app both show it. Nothing here reads a clock: every time is
// passed in, in milliseconds. Nothing is kept once a transfer has ended.

/** How far back the average speed looks. */
const WINDOW_MS = 5_000;
/** The least time a speed is worked out over: less may be no more than one burst. */
const LEAST_MS = 2_000;
/** With nothing for this long, it has stopped. */
const STOPPED_MS = 30_000;
/** Progress that comes together, within this long, counts as one point. */
const TOGETHER_MS = 200;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** What came together, as one point: since when, until when, and the bytes by then. */
interface Point {
  from: number;
  at: number;
  done: number;
}

/**
 * One transfer's average speed over its last few seconds. Progress comes a
 * piece at a time, and a piece can be 5 MB, so a quiet time counts only once
 * it's longer than the gaps between its last pieces. When there's too little
 * to go by, the speed isn't known, rather than a guess.
 */
class Speed {
  #points: Point[] = [];
  /** The longest gap between two of them. */
  #longest = 0;
  /** The speed as the last point came. */
  #before: number | null = null;

  /** Measures afresh from here, so a pause, or what was already there, isn't counted. */
  restart(done: number, now: number): void {
    this.#points = [{ from: now, at: now, done }];
    this.#longest = 0;
    this.#before = null;
  }

  add(done: number, now: number): void {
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
  at(now: number): number | null {
    const [first] = this.#points;
    const last = this.#points.at(-1);
    if (!first || !last || !this.#measured()) return null;
    const quiet = now - last.at;
    // More may be coming together with the last, so until then it's as it was.
    if (quiet < TOGETHER_MS && this.#together(last, now)) return this.#before;
    if (this.#lost(now)) return quiet > STOPPED_MS ? 0 : null;
    return ((last.done - first.done) / (last.at - first.at + Math.max(0, quiet - this.#longest))) * 1000;
  }

  #measured(): boolean {
    const [first] = this.#points;
    const last = this.#points.at(-1);
    return first !== undefined && last !== undefined && this.#points.length > 1 && last.at - first.at >= LEAST_MS;
  }

  /** The longer the gaps between pieces, the longer one may take to be written. */
  #together(last: Point, now: number): boolean {
    return now - last.from < Math.max(TOGETHER_MS, this.#longest / 4);
  }

  /** Nothing has come for so long that what was measured says nothing about now. */
  #lost(now: number): boolean {
    const last = this.#points.at(-1);
    return last !== undefined && this.#measured() && now - last.at > Math.max(WINDOW_MS, this.#longest * 2);
  }
}

/** Where a transfer is, for `TransferStats`. */
export interface TransferProgress {
  /** The bytes it has moved. */
  done: number;
  /** The bytes it moves in all. */
  total: number;
  /**
   * `moving`, `stalled` (its connection says nothing is coming), or `waiting`:
   * paused, reconnecting or finishing.
   */
  state: 'moving' | 'stalled' | 'waiting';
}

/** What `TransferStats` gives: each null when it isn't known. */
export interface TransferSpeed {
  /** Bytes a second. */
  speed: number | null;
  /** When the last transfer ends, in milliseconds since 1970, on the minute, rounded up. */
  endsAt: number | null;
}

/**
 * Every transfer it's told of, as one speed and one end. Each transfer goes by
 * a key of the caller's own, and every `now` is the caller's, in milliseconds
 * since 1970.
 */
export class TransferStats {
  #running = new Map<unknown, TransferProgress & { measured: Speed }>();
  /** The estimate the ETA shown came from, and the ETA itself. */
  #held: { estimate: number; endsAt: number } | null = null;

  /** Takes a transfer's progress, as often as it comes. */
  update(key: unknown, { done, total, state }: TransferProgress, now: number): void {
    const before = this.#running.get(key);
    const measured = before?.measured ?? new Speed();
    if (state === 'moving') {
      if (before?.state === 'moving') measured.add(done, now);
      else measured.restart(done, now);
    }
    this.#running.set(key, { done, total, state, measured });
    // Once nothing moves, the ETA held is let go: the next one is new.
    if (![...this.#running.values()].some((t) => t.state === 'moving')) this.#held = null;
  }

  /** A transfer is over, however it ended: its speed and its bytes go with it. */
  end(key: unknown): void {
    this.#running.delete(key);
    if (this.#running.size === 0) this.#held = null;
  }

  /**
   * The speed and when the last transfer ends, as of now. It changes with time
   * alone, so read it about once a second.
   */
  read(now: number): TransferSpeed {
    let speed: number | null = null;
    let left = 0;
    let told = true;
    for (const { measured, state, done, total } of this.#running.values()) {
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
  #steady(estimate: number, now: number): number {
    const held = this.#held;
    const slack = Math.max(MINUTE, (estimate - now) / 20);
    if (held && held.endsAt >= now && Math.abs(estimate - held.estimate) <= slack) return held.endsAt;
    const endsAt = Math.ceil(estimate / MINUTE) * MINUTE;
    this.#held = { estimate, endsAt };
    return endsAt;
  }
}

interface Formats {
  date: Intl.DateTimeFormat;
  day: Intl.DateTimeFormat;
  time: Intl.DateTimeFormat;
}

/** Dates and times in one language, or the device's own. */
const formatsFor = (locale?: string): Formats => ({
  date: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }),
  day: new Intl.DateTimeFormat(locale, { weekday: 'short' }),
  time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
});
/** The device's own, kept as they're slow to make, and its offset from UTC when they were made: it can move to another time zone. */
let own: { offset: number; formats: Formats } | null = null;
const ownFormats = (offset: number): Formats => {
  if (own?.offset !== offset) own = { offset, formats: formatsFor() };
  return own.formats;
};

/**
 * When it ends, on the device's own clock, always in 24 hours: "14:32", with
 * the day once it's past midnight, "Sat 00:20", or the date alone a week or
 * more away, "3 Jan". Both times are in milliseconds since 1970. `locale` is
 * the device's own unless given.
 */
export function formatEta(endsAt: number, now: number, locale?: string): string {
  const at = new Date(endsAt);
  const today = new Date(now);
  const formats = locale ? formatsFor(locale) : ownFormats(today.getTimezoneOffset());
  // Counted in UTC, where every day is as long.
  const dayOf = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
  const days = dayOf(at) - dayOf(today);
  if (days >= 7) return formats.date.format(at);
  const time = formats.time.format(at);
  return days <= 0 ? time : `${formats.day.format(at)} ${time}`;
}
