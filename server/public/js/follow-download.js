import { everySecond, formatTimeLeft } from './page-common.js';

/**
 * Follows one download core makes, from its snapshots: into the stats box, and
 * onto the page as `show` says. Core gives a deadline only while the download
 * is reconnecting (these pages never pause one): when the server stops
 * holding it.
 * @param {{ update: Function, end: Function }} counted - The stats box's count of it (stats-box.js).
 * @param {object} show
 * @param {(snapshot: object) => void} show.progress - Its bytes.
 * @param {(left: string) => void} show.reconnecting - "4:32 left.", each second while it's reconnecting.
 * @param {() => void} show.back - The connection is back: as it was before.
 * @returns {{ snapshot: (snapshot: object) => void, stop: () => void }} `stop` once it has ended.
 */
export function followDownload(counted, show) {
  const eachSecond = everySecond();
  let deadline = null;
  /** What it last said was left, or null while it's connected. */
  let said = null;
  const tell = () => {
    const left = `${formatTimeLeft(deadline)} left.`;
    if (left === said) return;
    said = left;
    show.reconnecting(left);
  };
  return {
    snapshot(snapshot) {
      deadline = snapshot.deadline ?? null;
      const lost = deadline !== null;
      const { processedBytes: done, totalBytes: total, status } = snapshot;
      let state = done > 0 && !lost ? 'moving' : 'waiting';
      if (status === 'completing' || status === 'completed') state = 'finishing';
      counted.update({ done, total, state });
      eachSecond(lost, tell);
      if (lost) {
        tell();
        return;
      }
      show.progress(snapshot);
      if (said === null) return;
      said = null;
      show.back();
    },
    stop() {
      eachSecond(false);
      counted.end();
    },
  };
}
