// Direct transfers' settings: what core is given for one (core/direct-settings.js),
// and how their fields read a number and its unit (direct-limits.js).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { DIRECT_LIMITS, DropgateClient } from '../src/dropgate-core.js';
import { PAUSE_LIMIT, RECONNECT_TIME, amountOf, timeIn } from '../src/direct-limits.js';
import { readSource } from './helpers/source.mjs';

const require = createRequire(import.meta.url);
const { SETTINGS_DEFAULTS } = require('../src/constants.js');
const { directOf, limits, mended } = require('../src/core/direct-settings.js');

/** Whether core takes it: a client can't be made with settings it refuses. */
const taken = (direct) => new DropgateClient({ clientVersion: '4.0.0', server: 'https://dropgate.test', direct });

test('core is given the settings, a transfer\'s own limits over them, and nothing it refuses', () => {
    assert.deepEqual(directOf(SETTINGS_DEFAULTS), { pauseLimitMs: null, reconnectWindowMs: 120_000, stun: true });
    const settings = { directPauseLimitMs: 3_600_000, directReconnectMs: 30_000, directStun: false };
    assert.deepEqual(directOf(settings), { pauseLimitMs: 3_600_000, reconnectWindowMs: 30_000, stun: false });
    assert.deepEqual(directOf(settings, {}), directOf(settings));
    assert.deepEqual(directOf(settings, { pauseLimitMs: 0 }), { pauseLimitMs: null, reconnectWindowMs: 30_000, stun: false }, 'no limit of its own, over a limit');
    assert.deepEqual(directOf(settings, { reconnectMs: 10_000 }), { pauseLimitMs: 3_600_000, reconnectWindowMs: 10_000, stun: false });
    for (const direct of [directOf(SETTINGS_DEFAULTS), directOf(settings), directOf(settings, { pauseLimitMs: limits().pauseLimitMs.max, reconnectMs: limits().reconnectMs.max })]) taken(direct);
    // A settings file edited by hand: core's own hold, and no STUN server is asked without a clear yes.
    const edited = directOf({ directPauseLimitMs: 5, directReconnectMs: 'soon', directStun: 'yes' });
    assert.deepEqual(edited, { stun: false });
    taken(edited);
});

test('every direct transfer main starts is given them, a send with its own limits', () => {
    const main = readSource('main.js');
    assert.deepEqual([...main.matchAll(/host\.direct(?:Send|Connect)\([^;]*;/g)].map(([call]) => call.match(/directOf\(kit\.settings\.get\(\)[^)]*\)/)?.[0]),
        ['directOf(kit.settings.get())', 'directOf(kit.settings.get(), card.limits)', 'directOf(kit.settings.get())']);
});

test('a limit edited by hand to one core doesn\'t take goes back to its default, and nothing else changes', () => {
    const defaults = { directPauseLimitMs: 0, directReconnectMs: 120_000, directStun: true };
    for (const pause of [30_000, 90_500, -1]) assert.deepEqual(mended({ ...defaults, directPauseLimitMs: pause, directStun: false }, defaults), { directPauseLimitMs: 0 }, String(pause));
    assert.deepEqual(mended({ ...defaults, directReconnectMs: 5 }, defaults), { directReconnectMs: 120_000 });
    assert.deepEqual(mended({ ...defaults, directPauseLimitMs: 60_000 }, defaults), {});
});

test('a field shows a time in the largest unit it is whole in, and reads it back', () => {
    for (const [ms, units, value, unit] of [
        [0, PAUSE_LIMIT.units, '', 'none'], [60_000, PAUSE_LIMIT.units, '1', 'minutes'], [5_400_000, PAUSE_LIMIT.units, '90', 'minutes'], [3_600_000, PAUSE_LIMIT.units, '1', 'hours'],
        [604_800_000, PAUSE_LIMIT.units, '7', 'days'], [120_000, RECONNECT_TIME.units, '2', 'minutes'], [90_000, RECONNECT_TIME.units, '90', 'seconds'], [3_600_000, RECONNECT_TIME.units, '60', 'minutes'],
    ]) {
        assert.deepEqual(amountOf(ms, units), { value, unit });
        assert.equal(timeIn({ value, unit }, units === PAUSE_LIMIT.units ? limits().pauseLimitMs : limits().reconnectMs), ms);
    }
});

test('a time that is whole in no unit shows in the smallest', () => {
    assert.deepEqual(amountOf(1_500, RECONNECT_TIME.units), { value: '1.5', unit: 'seconds' });
});

test('a field takes only what core allows, to the second', () => {
    assert.deepEqual(limits(), { pauseLimitMs: { ...DIRECT_LIMITS.pauseLimitMs }, reconnectMs: { ...DIRECT_LIMITS.reconnectWindowMs } });
    const { pauseLimitMs, reconnectMs } = limits();
    for (const [value, unit] of [['', 'minutes'], ['0', 'minutes'], ['0.5', 'minutes'], ['-1', 'days'], ['8', 'days'], ['1e99', 'days'], ['two', 'hours'], ['1', 'weeks'], ['1', '']]) assert.equal(timeIn({ value, unit }, pauseLimitMs), null, `${value} ${unit}`);
    for (const [value, unit] of [['9', 'seconds'], ['61', 'minutes'], ['0.1', 'minutes']]) assert.equal(timeIn({ value, unit }, reconnectMs), null, `${value} ${unit}`);
    assert.equal(timeIn({ value: '1.5', unit: 'hours' }, pauseLimitMs), 5_400_000);
    assert.equal(timeIn({ value: '0.1234', unit: 'days' }, pauseLimitMs) % 1_000, 0);
});
