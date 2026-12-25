// Reads a trace the desktop app saved (desktop-pauses.cjs), for what a page's
// main thread was doing. Electron writes Perfetto's own format, a stream of
// protobuf messages, so this reads only the few fields it needs, by number:
// each thread's name, and each piece of work's name, start and end. Open the
// whole trace at https://ui.perfetto.dev, which reads it in the browser.
import fs from 'node:fs';

/** Each field of a protobuf message: its number, and its value (a number, or the bytes of anything longer). */
function* fields(bytes) {
    let at = 0;
    // Precise to 53 bits: enough for a time in ns, and to tell two IDs apart.
    const varint = () => {
        let value = 0;
        for (let scale = 1; at < bytes.length; scale *= 128) {
            const byte = bytes[at++];
            value += (byte & 127) * scale;
            if (byte < 128) break;
        }
        return value;
    };
    while (at < bytes.length) {
        const key = varint();
        const field = Math.floor(key / 8);
        const type = key % 8;
        if (type === 0) yield [field, varint()];
        else if (type === 1) { yield [field, Number(bytes.readBigUInt64LE(at))]; at += 8; }
        else if (type === 2) { const length = varint(); yield [field, bytes.subarray(at, at += length)]; }
        else if (type === 5) { yield [field, bytes.readUInt32LE(at)]; at += 4; }
        else throw new Error(`a field of type ${type}, which protobuf doesn't have now`);
    }
}
/** A message's fields by number: the last value of each. */
const message = (bytes) => Object.fromEntries(fields(bytes));

const BEGIN = 1;
const END = 2;
/** A packet's flag: its writer names everything again from here. */
const RESTARTS = 1;

/**
 * The work on a process's main thread, as the trace has it: each piece's name,
 * how deep it is inside others, and when it began and ended, in ms from the
 * trace's last event (so 0 or less). A piece still going has no end.
 * @param {string} file
 * @param {number} pid - The page's process.
 * @returns {{ name: string, depth: number, from: number, to: number | null }[]}
 */
export function mainThreadWork(file, pid) {
    // Each writer (a thread, as a rule) numbers its names and times by itself.
    const writers = new Map();
    const threads = new Map();
    const events = [];
    let last = 0;
    for (const [, packet] of fields(fs.readFileSync(file))) {
        const { 6: clocks, 8: time, 10: writerId, 11: event, 12: names, 13: flags = 0, 58: clock, 59: defaults, 60: track } = message(packet);
        // The writer's names and times start again.
        if (flags & RESTARTS) writers.set(writerId, { names: new Map(), track: undefined, clock: undefined, times: new Map() });
        const writer = writers.get(writerId);
        // Its names went with the oldest part of the trace, which the latest has replaced.
        if (!writer) continue;
        if (defaults) {
            const { 11: eventDefaults, 58: defaultClock } = message(defaults);
            if (eventDefaults) writer.track = message(eventDefaults)[11];
            writer.clock = defaultClock;
        }
        if (clocks) {
            for (const [field, bytes] of fields(clocks)) {
                if (field !== 1) continue;
                const { 1: id, 2: value, 3: incremental, 4: unit = 1 } = message(bytes);
                writer.times.set(id, { now: value * unit, incremental, unit });
            }
        }
        if (names) {
            for (const [field, bytes] of fields(names)) {
                if (field !== 2) continue;
                const { 1: id, 2: name } = message(bytes);
                writer.names.set(id, String(name));
            }
        }
        if (track) {
            const { 1: id, 4: thread } = message(track);
            if (thread) {
                const { 1: process, 5: name } = message(thread);
                threads.set(id, { process, name: String(name ?? '') });
            }
        }
        if (!event) continue;
        const { 9: type, 10: nameId, 11: on = writer.track, 23: ownName } = message(event);
        const source = writer.times.get(clock ?? writer.clock);
        let at = time;
        if (source) {
            at = (time ?? 0) * source.unit + (source.incremental ? source.now : 0);
            if (source.incremental) source.now = at;
        }
        last = Math.max(last, at);
        if (type === BEGIN || type === END) events.push({ on, type, at, name: ownName ? String(ownName) : writer.names.get(nameId) ?? 'unnamed' });
    }
    const work = [];
    const open = [];
    for (const { on, type, at, name } of events) {
        const thread = threads.get(on);
        if (thread?.process !== pid || thread.name !== 'CrRendererMain') continue;
        const ms = (at - last) / 1e6;
        if (type === BEGIN) {
            const piece = { name, depth: open.length, from: ms, to: null };
            open.push(piece);
            work.push(piece);
        } else if (open.length) open.pop().to = ms;
    }
    return work;
}
