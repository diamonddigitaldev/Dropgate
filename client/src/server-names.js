// How the app names a server. A server gives itself its name, so that alone
// never says which one it is: two can share a name, and one can call itself
// another's address.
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

/** A name as it's compared: capitals, spaces and characters that don't show make no difference. */
const folded = (name) => String(name ?? '').normalize('NFKC').replace(/[\s\p{Cf}]+/gu, '').toLowerCase();

/** Whether a name says an address. One of a single word with no port ("nas") has to be the whole name, as many names have such a word in them. */
const says = (name, address) => name === address || (/[.:]/.test(address) && name.includes(address));

/** A server's host and hostname: a saved one's from its url, or the host kept with an upload whose server was removed. */
function placeOf({ url, host }) {
    const at = parsed(url ?? host);
    return { host: at?.host || (url ?? host), hostname: at?.hostname || (url ?? host) };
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
    const own = placeOf(server);
    if (!server.name) return own.host;
    const name = folded(server.name);
    const others = saved.filter(({ id }) => id !== server.id).map((other) => ({ name: folded(other.name || hostOf(other.url)), ...placeOf(other) }));
    const twins = others.filter((other) => other.name === name);
    if (server.url && twins.some(({ host }) => host === own.host)) return `${server.name} (${server.url})`;
    // Named by its own address, which says all there is to say.
    if (name === own.host) return server.name;
    const posing = others.some(({ host, hostname }) => (host !== own.host && says(name, host)) || (hostname !== own.hostname && says(name, hostname)));
    return twins.length > 0 || posing ? `${server.name} (${own.host})` : server.name;
}
