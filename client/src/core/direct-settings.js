'use strict';

// Direct transfers' settings: how long one may stay paused, how long a lost
// connection is waited for, and whether a STUN server is asked. Settings has
// them for every one, and Advanced Options changes the first two for one send.
// The ranges are core's. Kept apart from Electron, so the client's tests can
// drive it.

const { DIRECT_LIMITS } = require('../dropgate-core.js');

/** No pause limit: a paused transfer waits until it's resumed. Settings are numbers, so it isn't core's null. */
const NO_LIMIT = 0;

/** What the window offers, in ms, as core allows. */
const limits = () => ({
    pauseLimitMs: { ...DIRECT_LIMITS.pauseLimitMs },
    reconnectMs: { ...DIRECT_LIMITS.reconnectWindowMs },
});

/** Whole seconds in core's range. */
const within = (ms, { min, max }) => Number.isSafeInteger(ms) && ms % 1000 === 0 && ms >= min && ms <= max;

const isPauseLimit = (ms) => ms === NO_LIMIT || within(ms, DIRECT_LIMITS.pauseLimitMs);
const isReconnectTime = (ms) => within(ms, DIRECT_LIMITS.reconnectWindowMs);

/** What each of the settings takes, beyond its kind (the kit's settings.checks). */
const DIRECT_CHECKS = Object.freeze({
    directPauseLimitMs: isPauseLimit,
    directReconnectMs: isReconnectTime,
});

/**
 * Core's `direct` option for one transfer: its own limits where it has them,
 * and the settings' for the rest. A setting edited by hand to something core
 * doesn't take is left out, so core's own applies.
 * @param {{ directPauseLimitMs: number, directReconnectMs: number, directStun: boolean }} settings
 * @param {{ pauseLimitMs?: number, reconnectMs?: number } | null} [own]
 * @returns {{ pauseLimitMs?: number | null, reconnectWindowMs?: number, stun: boolean }}
 */
function directOf(settings, own = null) {
    const pause = own?.pauseLimitMs ?? settings.directPauseLimitMs;
    const reconnect = own?.reconnectMs ?? settings.directReconnectMs;
    return {
        ...(isPauseLimit(pause) ? { pauseLimitMs: pause === NO_LIMIT ? null : pause } : {}),
        ...(isReconnectTime(reconnect) ? { reconnectWindowMs: reconnect } : {}),
        // Only a clear yes asks one.
        stun: settings.directStun === true,
    };
}

/** The settings that are out of range, as only an edit by hand leaves them, each as it is by default: what the window shows is then what's used. */
function mended(settings, defaults) {
    return Object.fromEntries(Object.entries(DIRECT_CHECKS).filter(([key, fits]) => !fits(settings[key])).map(([key]) => [key, defaults[key]]));
}

module.exports = { DIRECT_CHECKS, directOf, mended, isPauseLimit, isReconnectTime, limits };
