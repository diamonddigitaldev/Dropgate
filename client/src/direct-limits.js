// A direct transfer's two limits, as fields: how long it may stay paused, and
// how long a lost connection is waited for. Settings › Transfers has them for
// every transfer, and a send's Advanced Options for that one. Each is a number
// and its unit, in the range core allows, which main gives (getDirectLimits()).

const UNIT_MS = { seconds: 1_000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
const UNIT_NAMES = { seconds: 'Seconds', minutes: 'Minutes', hours: 'Hours', days: 'Days', none: 'No limit' };

/** What a field says where its transfers differ. */
const MIXED = '(Mixed)';

/** No pause limit, as the settings have it. */
const NO_LIMIT = 0;

export const PAUSE_LIMIT = {
    label: 'Pause limit',
    units: ['minutes', 'hours', 'days', 'none'],
    wrong: 'Enter 1 minute to 1 week.',
    help: (ms) => (ms === NO_LIMIT
        ? "A paused transfer waits until it's resumed, unless the other device has a limit."
        : "A transfer paused for longer than this ends. The shorter of the two devices' limits is used."),
};

export const RECONNECT_TIME = {
    label: 'Reconnect time',
    units: ['seconds', 'minutes'],
    wrong: 'Enter 10 seconds to 1 hour.',
    help: () => "How long to wait if the connection drops. The shorter of the two devices' times is used.",
};

/** A time as its field shows it: in the largest unit it's a whole number of. */
export function amountOf(ms, units) {
    if (ms === NO_LIMIT) return { value: '', unit: 'none' };
    const unit = units.filter((name) => UNIT_MS[name] && ms % UNIT_MS[name] === 0).at(-1) ?? units[0];
    return { value: String(ms / UNIT_MS[unit]), unit };
}

/** What a field says, in ms to the second, or null when it isn't a time in range. */
export function timeIn({ value, unit }, { min, max }) {
    if (unit === 'none') return NO_LIMIT;
    if (!UNIT_MS[unit] || value.trim() === '') return null;
    const ms = Math.round((Number(value) * UNIT_MS[unit]) / 1_000) * 1_000;
    return Number.isSafeInteger(ms) && ms >= min && ms <= max ? ms : null;
}

/**
 * One limit's field.
 * @param {typeof PAUSE_LIMIT | typeof RECONNECT_TIME} limit
 * @param {object} options
 * @param {string} options.id
 * @param {number[]} options.values - What it's for has now, in ms: one, or each of several transfers', which may differ.
 * @param {{ min: number, max: number }} options.range
 * @param {{ element: Function, formField: Function, setHelp: Function }} page - The page's own form parts.
 * @param {() => void} [onChange] - It says something else now.
 * @returns {{ element: HTMLElement, read: () => number | null, fits: () => boolean }} read() gives the time it says, or null when there's none to take: transfers that differ, left as they were, or what isn't in range.
 */
export function limitField(limit, { id, values, range }, { element, formField, setHelp }, onChange = () => {}) {
    const mixed = values.some((ms) => ms !== values[0]);
    const first = amountOf(values[0], limit.units);

    const number = element('input', 'form-control');
    number.type = 'number';
    number.id = id;
    number.min = '0';
    number.step = 'any';
    const unit = element('select', 'form-select');
    unit.id = `${id}-unit`;
    unit.setAttribute('aria-label', `${limit.label} unit`);
    for (const name of [...(mixed ? [''] : []), ...limit.units]) {
        const option = element('option', '', name === '' ? MIXED : UNIT_NAMES[name]);
        option.value = name;
        option.hidden = name === '';
        unit.append(option);
    }
    number.value = mixed ? '' : first.value;
    unit.value = mixed ? '' : first.unit;
    const group = element('div', 'input-group input-group-sm limit-group');
    group.append(number, unit);
    const field = formField(limit.label, group, id);
    field.wrap.classList.add('options-field');

    /** Several that differ, and nothing typed or picked yet: each keeps its own. */
    const left = () => unit.value === '' && number.value === '' && !number.validity.badInput;
    const read = () => (left() ? null : timeIn({ value: number.value, unit: unit.value }, range));
    const fits = () => left() || read() !== null;

    const draw = () => {
        number.disabled = unit.value === 'none';
        if (number.disabled) number.value = '';
        number.placeholder = left() ? MIXED : '';
        const ms = read();
        const wrong = !fits();
        setHelp(field.help, wrong ? limit.wrong : limit.help(ms ?? range.min), wrong);
        number.classList.toggle('is-invalid', wrong);
    };
    number.addEventListener('input', () => {
        draw();
        onChange();
    });
    unit.addEventListener('change', () => {
        // From No limit, there's no number yet: one of the unit picked.
        if (number.disabled && unit.value !== 'none') number.value = '1';
        draw();
        onChange();
    });
    draw();
    return { element: field.wrap, read, fits };
}
