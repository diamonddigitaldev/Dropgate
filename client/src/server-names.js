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

/** A name as it's shown: blanks of any kind are one space, and what can't be seen but moves the text around it is left out, so what follows stays in its place. */
const shown = (name) => String(name ?? '').replace(/[\s\u115F\u1160\u2800\u3164\uFFA0]+/g, ' ')
    .replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu, '').trim();

/** A name as it's compared: capitals, spaces and characters that don't show make no difference. */
const folded = (name) => shown(name).normalize('NFKC').replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, '').toLowerCase();

/** An address as it's compared: an IPv6 one without its brackets, and a name without the dot that may end it. */
const plain = (address) => address.replace(/[[\]]/g, '').replace(/\.(?=:|$)/, '').toLowerCase();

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
    const words = shown(name).split(/[\s()<>,;"']+/).filter(Boolean);
    const places = words.map(parsed).filter(Boolean).flatMap((at) => [plain(at.host), plain(at.hostname)]);
    const whole = plain(folded(name));
    return (address) => whole === address || (words.length === 1 && places.includes(address))
        || (/[.:]/.test(address) && (whole.includes(address) || places.includes(address)));
}

/**
 * A server's name in a list or on a card. Its address follows in brackets where
 * another saved server has the same name, or where its name says another saved
 * server's address. Two that share both their name and their host (one on
 * http://, one on https://) have their full address there.
 * @param {{ id: string, name: string, url?: string, host?: string }} server
 * @param {{ id: string, name: string, url: string }[]} saved - Every saved server, this one or not.
 * @returns {string}
 */
export function serverLabel(server, saved) {
    const address = hostOf(server.url ?? server.host);
    const name = shown(server.name);
    const same = folded(name);
    if (!same) return address;
    const own = placeOf(server);
    const others = saved.filter(({ id }) => id !== server.id).map((other) => ({ same: folded(other.name) || folded(hostOf(other.url)), ...placeOf(other) }));
    const twins = others.filter((other) => other.same === same);
    if (server.url && twins.some(({ host }) => host === own.host)) return `${name} (${server.url})`;
    // Named by its own address, which says all there is to say.
    if (plain(same) === own.host) return name;
    const says = saysOf(name);
    const another = others.some(({ host, hostname }) => (host !== own.host && says(host)) || (hostname !== own.hostname && says(hostname)));
    return twins.length > 0 || another ? `${name} (${address})` : name;
}
