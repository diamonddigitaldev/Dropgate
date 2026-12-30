// Whether an upload is connected to its server. Core says when a try failed
// and when the next one starts, but not how that one is going: its piece is
// answered only once the server has all of it, which can take most of a minute
// on a slow link. So as each try starts, the server is asked for its info
// too, and an answer is the sign that it's back.
//
// Nothing here touches a page or makes a request itself: both are passed in.
// The web page and the desktop app each have a copy of this file, the same.

/** How long the server has to answer, and how far apart it's asked. */
export const ASK_MS = 5_000;

/**
 * @param {object} o
 * @param {(signal: AbortSignal) => Promise<boolean>} o.ask - Whether the server answers now. It never rejects.
 * @param {() => void} o.changed - It has turned out to be connected, with no new snapshot.
 * @param {() => number} [o.now]
 */
export function followConnection({ ask, changed, now = Date.now }) {
  let last = null;
  let lost = false;
  /** While it's lost, the server has answered since this try started. */
  let back = false;
  /** This piece failed after the server had answered once: only its being taken says it's back, so it doesn't go to and fro. */
  let doubted = false;
  let lastPieceDeadline = null;
  /** The try under way: when it started, and when the server first answered since. */
  let current = null;

  const stop = () => {
    current?.stopped.abort();
    current = null;
  };

  const start = async () => {
    const attempt = { from: now(), heard: null, stopped: new AbortController() };
    current = attempt;
    const { signal } = attempt.stopped;
    while (!signal.aborted) {
      // The next time it's asked is as this one is given up on.
      const asking = new AbortController();
      const next = new Promise((resolve) => {
        const over = () => { clearTimeout(timer); asking.abort(); resolve(); };
        const timer = setTimeout(over, ASK_MS);
        signal.addEventListener('abort', over, { once: true });
      });
      const answered = await ask(asking.signal);
      if (signal.aborted) return;
      if (answered) {
        attempt.heard = now();
        if (doubted) return;
        back = true;
        changed();
        return;
      }
      await next;
    }
  };

  return {
    /**
     * Takes each of the upload's snapshots; one it has had already changes nothing.
     * @returns {{ reconnecting: boolean, since?: number }} `since` once a piece that was
     * sent again has been taken: when its sending started, if that's known well enough to time it by.
     */
    follow(snapshot) {
      const told = () => ({ reconnecting: lost && !back });
      if (snapshot === last) return told();
      const { status, phase, deadline, text } = snapshot;
      // A failed pause is told every 100 ms, in the phase the piece was in: only a wait's end starts a try.
      const trying = status === 'uploading' && phase === 'retry' && last?.phase === 'retry-wait';
      last = snapshot;
      // A pause has been asked for: it's as it was, until the server has answered.
      if (lost && /^Pausing\W*$/.test(text)) {
        stop();
        return told();
      }

      // While it's uploading, core gives a deadline only from the first failed try until the next
      // piece starts. (A paused upload has one too.) While it's finishing, one left from its last
      // piece, which the server has answered since, says nothing: only a new one does.
      if (status === 'uploading') lastPieceDeadline = deadline;
      lost = deadline !== null && (status === 'uploading' || (status === 'completing' && deadline !== lastPieceDeadline));
      const tried = current;
      stop();
      if (!lost) {
        back = false;
        doubted = false;
        if (status !== 'uploading' || phase !== 'chunk' || !tried || tried.heard === null) return told();
        // It started between the try and the answer: near enough, if that's little of the time it took.
        const near = tried.heard - tried.from <= (now() - tried.from) / 10;
        return near ? { ...told(), since: tried.from } : told();
      }
      if (back) doubted = true;
      back = false;
      if (trying) void start();
      return told();
    },
  };
}
