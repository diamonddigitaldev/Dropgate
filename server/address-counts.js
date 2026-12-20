// How the server counts by address without keeping one: the uploads an address
// has in progress, its unused codes, its tries by code and its failed sign-ins.
const { createHmac, randomBytes } = require('crypto');
const { ipKeyGenerator } = require('express-rate-limit');

/** An address's count key is cut to this many bytes. */
const COUNT_KEY_BYTES = 16;

/**
 * Makes the function that gives an address's count key: HMAC-SHA-256 of the
 * address (an IPv6 address by its /56, as the rate limiter counts it) under a
 * secret made here at random and never written anywhere. Each limit has its
 * own, so the keys of one say nothing about another's.
 */
const createCountKeys = () => {
    const secret = randomBytes(32);
    return (address) => createHmac('sha256', secret).update(ipKeyGenerator(String(address ?? ''))).digest().toString('latin1', 0, COUNT_KEY_BYTES);
};

/** How many of something each count key has now. An entry goes when its count reaches 0. */
const createCounts = () => {
    const counts = new Map();
    return {
        of: (key) => counts.get(key) ?? 0,
        add: (key, by) => {
            const count = (counts.get(key) ?? 0) + by;
            if (count > 0) counts.set(key, count);
            else counts.delete(key);
        },
        size: () => counts.size,
        entries: () => [...counts],
    };
};

/** The tries each count key has made, each forgotten after `memoryMs`. An entry goes with its last try. */
const createTries = (memoryMs) => {
    // Each key's tries, oldest first.
    const tries = new Map();
    let total = 0;

    /** Lets go of a try early. One already forgotten changes nothing. */
    const forget = (one) => {
        const held = tries.get(one.key);
        if (!held?.delete(one)) return;
        clearTimeout(one.timer);
        total--;
        if (held.size === 0) tries.delete(one.key);
    };

    return {
        of: (key) => tries.get(key)?.size ?? 0,
        /** Every key's tries together. */
        total: () => total,
        /** How long until this key's oldest try is forgotten, in milliseconds. */
        msLeft: (key) => {
            const [oldest] = tries.get(key) ?? [];
            return oldest ? Math.max(0, oldest.endsAt - Date.now()) : 0;
        },
        /** Counts a try, and gives it, for forget(). */
        add: (key) => {
            const one = { key, endsAt: Date.now() + memoryMs, timer: null };
            one.timer = setTimeout(() => forget(one), memoryMs);
            one.timer.unref?.();
            if (!tries.has(key)) tries.set(key, new Set());
            tries.get(key).add(one);
            total++;
            return one;
        },
        forget,
        size: () => tries.size,
        entries: () => [...tries].map(([key, held]) => [key, held.size]),
    };
};

module.exports = { createCountKeys, createCounts, createTries };
