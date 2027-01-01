// How the app names a server. A server gives itself its name, so the name alone
// doesn't always say which one it is.
// - Security, sign-in and remove messages use hostOf(): its address.
// - Lists and cards use serverLabel(): its name, with its address where the
//   name alone could be taken for another saved server's.
//
// Main and the page both read this file, so it touches neither Electron nor a page.

/**
 * A server's address as messages say it: its host, with its port unless that's
 * the usual one. One with no scheme is HTTPS, as the client reads it.
 * @param {string} url
 * @returns {string}
 */
export function hostOf(url) {
    return parsed(url)?.host || url;
}

function parsed(url) {
    try {
        return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
    } catch {
        return null;
    }
}

/** A name as it's shown: what can't be seen but moves or splits the text around it is left out, and a run of blanks of any kind is one space, so what follows stays beside it. */
const shown = (name) => String(name ?? '').replace(/(?!\s)[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFFF9-\uFFFC]/gu, '')
    .replace(/[\s\u115F\u1160\u2800\u3164\uFFA0][\s\u2800\p{Default_Ignorable_Code_Point}]*/gu, ' ').trim();

/** Letters, digits and signs of the scripts written from right to left. */
const RIGHT_TO_LEFT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
/** A name as it's put in a label: one written from right to left has a mark after it that doesn't show, as what follows would be drawn before it otherwise. Nothing goes before the name, so typing its first letter finds it in a list. */
const apart = (name) => (RIGHT_TO_LEFT.test(name) ? `${name}\u200E` : name);

/** A name as it's compared: capitals, spaces and characters that don't show make no difference. */
const folded = (name) => shown(name).normalize('NFKC').replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, '').toLowerCase();

/**
 * A name as it's compared with another's. One with letters written from right
 * to left is drawn in another order than it's written in, and brackets in it
 * are turned around: "שרת 2" and "2 שרת" are drawn the same. So two such names
 * are the same once they have the same characters, in any order.
 */
const drawn = (name) => {
    const same = folded(name);
    return RIGHT_TO_LEFT.test(same) ? [...same.replace(/\p{Bidi_Mirrored}/gu, '(')].sort().join('') : same;
};

/** An address as it's compared: an IPv6 one with no port is without its brackets, and a name without the dot that may end it. */
const plain = (address) => address.replace(/^\[([^\]]*)\]$/, '$1').replace(/\.(?=:|$)/, '').toLowerCase();

/** A server's host and hostname, as they're compared: a saved one's from its url, or the host kept with an upload whose server was removed. */
function placeOf({ url, host }) {
    const at = parsed(url ?? host);
    return { host: plain(at?.host || (url ?? host)), hostname: plain(at?.hostname || (url ?? host)) };
}

/**
 * Whether a name says an address: has it in it, or has one that leads to the
 * same place, such as "münchen.example" for "xn--mnchen-3ya.example". An
 * address of a single word with no port ("nas") has to be the whole name, as
 * many names have such a word in them.
 */
function saysOf(name) {
    const whole = plain(folded(name));
    // Only what the name's own text doesn't show is read as an address: one with a scheme, or not in plain letters, with its port or whatever is beside it.
    const words = shown(name).split(/[\s()<>,;"']+/).filter((word) => /^https?:\/\//i.test(word) || /[^\0-\x7F]/.test(word));
    const hosts = shown(name).split(/[^\p{L}\p{M}\p{N}.-]+/u).filter((word) => /[^\0-\x7F]/.test(word));
    const places = [...words, ...hosts].map((word) => parsed(word)).filter(Boolean).flatMap((at) => [plain(at.host), plain(at.hostname)]);
    const only = /^https?:\/\/[^\s/]+\/?$/i.test(shown(name)) || hosts[0] === shown(name);
    return (address) => whole === address || (only && places.includes(address))
        || (/[.:]/.test(address) && (whole.includes(address) || places.includes(address)));
}

/**
 * A server's name in a list or on a card. Its address follows in brackets where
 * another saved server has the same name or one drawn the same, or where its name says another saved
 * server's address, or has "(Default)" in it, which is how the "To" list marks
 * the default server. Two that share both their name and their host (one on
 * http://, one on https://) have their full address there.
 * @param {{ id: string, name: string, url?: string, host?: string }} server
 * @param {{ id: string, name: string, url: string }[]} saved - Every saved server, this one or not.
 * @returns {string}
 */
export function serverLabel(server, saved) {
    const address = hostOf(server.url ?? server.host);
    const name = shown(server.name);
    const label = apart(name);
    const same = folded(name);
    const own = placeOf(server);
    const others = saved.filter(({ id }) => id !== server.id).map((other) => ({ drawn: drawn(other.name) || drawn(hostOf(other.url)), ...placeOf(other) }));
    // With nothing to see in its name, its address is all there is to show.
    if (!same) return server.url && others.some(({ host }) => host === own.host) ? server.url : address;
    const twins = others.filter((other) => other.drawn === drawn(name));
    if (server.url && twins.some(({ host }) => host === own.host)) return `${label} (${server.url})`;
    // Named by its own address, which says all there is to say.
    if (plain(same) === own.host) return label;
    const says = saysOf(name);
    const another = others.some(({ host, hostname }) => (host !== own.host && says(host)) || (hostname !== own.hostname && says(hostname)));
    return twins.length > 0 || another || same.includes('(default)') ? `${label} (${address})` : label;
}
