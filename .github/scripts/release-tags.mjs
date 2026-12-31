// Works out where every tag of the server's Docker image and core's npm package
// should point. The release workflow publishes by it, and its check compares it
// with what's on Docker Hub and npm, so the two can't disagree.
//
//   latest    the newest stable release, or, until there is one, the newest of any kind
//   X, X.Y    the newest stable release of that line (Docker only: npm refuses them)
//   beta      the newest beta or stable release
//   alpha     the newest release of any kind, such as an rc
//   next      the same as alpha, and gone once 4.0.0 is out
//
// So a tag never moves to a lower version, and a fix to an old line moves only
// that line's tags. An exact version's tag is made once, and never moves.
//
// The image's tags go by the published releases, whether or not each has its
// image. If a newer release's image failed, re-run that release, or if it's been
// given up on, add it to NO_IMAGE below.
//
// Publishing to npm sets one tag, and staging can't change another. A version is
// staged with the one npm-tag gives, and the rest are moved by hand once it's
// approved, with the commands npm-after or check prints. Nothing here can delete
// next from Docker Hub either. Once 4.0.0's image is up, delete it there by hand:
// that release's check fails until it's gone, and can then be re-run.
//
//   node .github/scripts/release-tags.mjs image-tags <version>     the image's tags, its version first (with
//                                                                  --published, only if it's a published release,
//                                                                  and none that a newer image on Docker Hub has)
//   node .github/scripts/release-tags.mjs on-docker-hub <version>  whether its image is there: yes or no
//   node .github/scripts/release-tags.mjs npm-tag <version>        the tag to stage core with
//   node .github/scripts/release-tags.mjs npm-after <version>      the commands to run once it's approved
//   node .github/scripts/release-tags.mjs check [image | npm] [--released <version>]
//
// check fails when any tag is wrong, and says what it points to and what it
// should. A release under a day old may still be on its way, so its version can
// be missing. With --released, that version must be there, and Docker Hub gets a
// few minutes to show it. Docker Hub keeps no history, so an exact version that
// was replaced within a week of its release isn't noticed.
//
// Plain Node, with nothing to install. It reads GitHub, Docker Hub and npm with
// no credentials (GH_TOKEN only raises GitHub's rate limit), and changes nothing.
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const REPO = 'diamonddigitaldev/Dropgate';
const IMAGE = 'willtda/dropgate-server';
const PACKAGE = '@dropgate/core';

// The first release with an image, and the first with core on npm.
const FIRST_IMAGE = '2.0.0';
const FIRST_PACKAGE = '2.1.0';

// The stable release that ends next.
const NEXT_ENDS = '4.0.0';

// Releases whose image, or whose core on npm, failed and was given up on. They
// count for nothing there.
const NO_IMAGE = new Set([]);
const NOT_ON_NPM = new Set([]);

// Releases whose image was first pushed over a week late, so it wasn't moved.
const PUSHED_LATE = new Set([]);

const DAY = 24 * 60 * 60 * 1000;
// An exact tag pushed this long after its release was moved, not just late.
const LATE = 7 * DAY;

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** @returns {{ numbers: number[], pre: string[] } | null} null when it isn't a version */
function parse(version) {
    const m = VERSION.exec(version ?? '');
    return m && { numbers: m.slice(1, 4).map(Number), pre: m[4]?.split('.') ?? [] };
}

/** Semantic versioning's order: above 0 when a is higher than b. */
function compare(a, b) {
    const [x, y] = [parse(a), parse(b)];
    for (let i = 0; i < 3; i++) if (x.numbers[i] !== y.numbers[i]) return x.numbers[i] - y.numbers[i];
    if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
    for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
        const [p, q] = [x.pre[i], y.pre[i]];
        if (p === q) continue;
        if (p === undefined) return -1;
        if (q === undefined) return 1;
        const [np, nq] = [/^\d+$/.test(p), /^\d+$/.test(q)];
        if (np && nq) return Number(p) - Number(q);
        if (np !== nq) return np ? -1 : 1;
        return p < q ? -1 : 1;
    }
    return 0;
}

const isStable = (version) => !parse(version).pre.length;
// As the desktop app's updater has it: a pre-release that isn't a beta is for Alpha only.
const isForBeta = (version) => isStable(version) || parse(version).pre[0].toLowerCase() === 'beta';
const newest = (versions) => versions.reduce((best, v) => (best === null || compare(v, best) > 0 ? v : best), null);

/**
 * Where each tag that both have should point. null is a tag that shouldn't be there.
 * @param {string[]} versions
 * @returns {Record<string, string | null>}
 */
export function channelTags(versions) {
    const all = versions.filter(parse);
    const stable = newest(all.filter(isStable));
    const alpha = newest(all);
    return {
        latest: stable ?? alpha,
        beta: newest(all.filter(isForBeta)),
        alpha,
        next: stable && compare(stable, NEXT_ENDS) >= 0 ? null : alpha,
    };
}

/** The same for the image, which also has a tag for each major and minor. */
export function imageTags(versions) {
    const all = versions.filter((v) => parse(v) && !NO_IMAGE.has(v));
    const lines = {};
    for (const version of all.filter(isStable)) {
        const [major, minor] = parse(version).numbers;
        for (const line of [`${major}.${minor}`, `${major}`]) lines[line] = newest([version, lines[line] ?? version]);
    }
    return { ...lines, ...channelTags(all) };
}

/**
 * The tags a release's image gets: its version, then each tag that belongs to it.
 * @param {string} version The release being published
 * @param {string[]} released Every published release's version
 * @returns {string[]}
 */
export function tagsForImage(version, released) {
    if (!parse(version)) throw new Error(`"${version}" isn't a version.`);
    const targets = imageTags([...released, version]);
    return [version, ...Object.keys(targets).filter((tag) => targets[tag] === version)];
}

/**
 * The same for a published release, going by Docker Hub's images too. So running
 * an old release again can't move a tag back when a newer one was withdrawn.
 * check then says where each tag should point, and that's done by hand.
 * @param {string} version
 */
export async function tagsToPublish(version) {
    const released = (await readReleases()).map((r) => r.version);
    if (!released.includes(version)) throw new Error(`${version} isn't a published release.`);
    return tagsForImage(version, [...released, ...(await readDockerHub()).keys()]);
}

/** The tag for a version's own kind. */
const kindOf = (version) => (isStable(version) ? 'latest' : isForBeta(version) ? 'beta' : 'alpha');

/**
 * The one tag to stage a version of core with: its own kind's.
 * @param {string} version
 * @param {string[]} onNpm The versions on npm to go by
 */
export function npmTag(version, onNpm) {
    if (!parse(version)) throw new Error(`"${version}" isn't a version.`);
    const tag = kindOf(version);
    const target = channelTags([...onNpm, version])[tag];
    if (target !== version) throw new Error(`${version} can't be staged: npm needs a tag for it, and ${tag} belongs to ${target}, which is newer.`);
    return tag;
}

/**
 * The same, going by every version on npm. So running an old release again can't
 * stage it with a tag that a newer one has, even when that one was withdrawn.
 * @param {string} version
 */
export async function npmTagToStage(version) {
    return npmTag(version, (await readNpm()).versions);
}

/**
 * The commands that are left once core has been staged, approved and published
 * with its own tag. They only point tags at this version, or end next: check
 * names any other that's wrong.
 * @param {string} version
 * @param {Record<string, string>} tags
 * @param {string[]} onNpm Every version on npm
 */
export function commandsAfter(version, tags, onNpm) {
    const versions = [...new Set([...onNpm, version])];
    const now = { ...tags, [npmTag(version, onNpm)]: version };
    // A tag that belongs to another version is taken as right.
    const own = Object.entries(channelTags(versions)).map(([tag, want]) => [tag, want === version || want === null ? now[tag] : want]);
    return wrongNpmTags(Object.fromEntries(own), versions).map(({ fix }) => fix);
}

function wrongNpmTags(tags, versions) {
    const targets = channelTags(versions);
    const wrong = [];
    for (const tag of new Set([...Object.keys(targets), ...Object.keys(tags)])) {
        const [got, want] = [tags[tag] ?? null, targets[tag] ?? null];
        if (got === want) continue;
        wrong.push({
            problem: `${tag} points to ${got ?? 'nothing'}, and should ${want ? `point to ${want}` : 'be gone'}.`,
            fix: want ? `npm dist-tag add ${PACKAGE}@${want} ${tag}` : `npm dist-tag rm ${PACKAGE} ${tag}`,
        });
    }
    return wrong;
}

/**
 * Splits the releases that aren't there into those that may still be on their
 * way, and those that are missing.
 */
function findMissing(releases, isThere, { now, justReleased }) {
    const missing = releases.filter(({ version }) => !isThere(version));
    const waiting = missing.filter(({ version, at }) => version !== justReleased && now - at < DAY);
    return { waiting: waiting.map((r) => r.version), missing: missing.filter((r) => !waiting.includes(r)).map((r) => r.version) };
}

/** The versions that are published releases, so one put on npm by mistake takes no tag. */
const onlyReleased = (versions, releases) => versions.filter((v) => releases.some((r) => r.version === v));

/**
 * What's wrong with core's versions and tags on npm.
 * @param {{ version: string, at: number }[]} releases Every published release, and when it was
 * @param {{ versions: string[], tags: Record<string, string> }} npm
 * @param {{ now: number, justReleased?: string }} options
 * @returns {{ problems: { problem: string, fix?: string }[], waiting: string[], replaced: string[] }}
 *   replaced: releases that never reached npm, and that a newer version has replaced. One can't be staged
 *   again, and approving it would move its tag back.
 */
export function checkNpm(releases, { versions, tags }, options) {
    const released = onlyReleased(versions, releases);
    const ours = releases.filter((r) => compare(r.version, FIRST_PACKAGE) >= 0 && !NOT_ON_NPM.has(r.version));
    const { waiting, missing } = findMissing(ours, (v) => versions.includes(v), options);
    const isReplaced = (v) => channelTags([...released, v])[kindOf(v)] !== v;
    // The version that has to be there is a problem even so.
    const isExcused = (v) => isReplaced(v) && v !== options.justReleased;
    return {
        waiting: waiting.filter((v) => !isReplaced(v)),
        replaced: [...waiting, ...missing].filter(isExcused),
        problems: [
            // Oldest first, the order to approve them in: the other way round, a tag would move back.
            ...missing.filter((v) => !isExcused(v)).sort(compare).map((v) => ({
                problem: `${v} is released, but isn't on npm.`,
                fix: isReplaced(v)
                    ? 'A newer version has replaced it. If it\'s staged, reject it.'
                    : 'If it\'s staged, approve it on npmjs.com, before any newer one. If it was given up on, add it to NOT_ON_NPM in release-tags.mjs.',
            })),
            ...wrongNpmTags(tags, released),
        ],
    };
}

/**
 * What's wrong with the image's tags on Docker Hub.
 * @param {{ version: string, at: number }[]} releases Every published release, and when it was
 * @param {Map<string, { digest: string, pushed: number }>} tags Every tag on Docker Hub
 * @param {{ now: number, justReleased?: string }} options
 * @returns {{ problems: { problem: string, fix?: string }[], waiting: string[] }}
 */
export function checkImage(releases, tags, options) {
    const ours = releases.filter((r) => compare(r.version, FIRST_IMAGE) >= 0 && !NO_IMAGE.has(r.version));
    const { waiting, missing } = findMissing(ours, (v) => tags.has(v), options);
    const problems = missing.map((v) => ({ problem: `${v} is released, but has no image.`, fix: 'Re-run its release, or add it to NO_IMAGE in release-tags.mjs.' }));

    // An exact tag that moved was pushed again long after its release, or now
    // names another version's image.
    for (const { version, at } of ours) {
        const pushed = tags.get(version)?.pushed;
        if (pushed - at > LATE && !PUSHED_LATE.has(version)) problems.push({
            problem: `${version} was pushed ${Math.floor((pushed - at) / DAY)} days after its release, and an exact version must never move.`,
            fix: 'If that was its first push, add it to PUSHED_LATE in release-tags.mjs.',
        });
    }
    // Left behind by a release that was withdrawn, or pushed by hand.
    const released = new Set(releases.map((r) => r.version));
    for (const [version, { pushed }] of tags) {
        if (parse(version) && !released.has(version) && options.now - pushed >= DAY) problems.push({ problem: `${version} has an image, but isn't a published release.` });
    }
    const versionsOf = Map.groupBy([...tags.keys()].filter(parse), (v) => tags.get(v).digest);
    for (const same of versionsOf.values()) {
        if (same.length > 1) problems.push({ problem: `${same.sort(compare).join(' and ')} are the same image, and an exact version must never move.` });
    }

    const targets = imageTags(ours.map((r) => r.version));
    for (const tag of new Set([...Object.keys(targets), ...[...tags.keys()].filter((t) => !parse(t))])) {
        const [got, want] = [tags.get(tag), targets[tag] ?? null];
        if (want ? got && tags.has(want) && got.digest === tags.get(want).digest : !got) continue;
        if (waiting.includes(want)) continue;
        const now = !got ? 'nothing' : versionsOf.get(got.digest)?.join(' and ') ?? `an image with no version, ${got.digest}`;
        problems.push({
            problem: `${tag} points to ${now}, and should ${want ? `point to ${want}` : 'be gone'}.`,
            fix: !want ? 'Delete it on Docker Hub.' : tags.has(want) ? `docker buildx imagetools create -t ${IMAGE}:${tag} ${IMAGE}:${want}` : undefined,
        });
    }
    return { problems, waiting };
}

/** Fetches JSON, trying again when the answer is a passing failure. A 404 is null. */
async function read(url, headers = {}) {
    for (let attempt = 1; ; attempt++) {
        let failure;
        try {
            const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
            if (response.ok) return await response.json();
            if (response.status === 404) return null;
            failure = new Error(`${new URL(url).host} answered ${response.status} for ${url}.`);
            if (response.status < 500 && response.status !== 429) attempt = 3;
        } catch (error) {
            failure = new Error(`Couldn't read ${url}: ${error.message}`, { cause: error });
        }
        if (attempt >= 3) throw failure;
        await sleep(attempt * 2000);
    }
}

async function readReleases() {
    const token = process.env.GH_TOKEN;
    const headers = { accept: 'application/vnd.github+json', ...(token && { authorization: `Bearer ${token}` }) };
    const releases = [];
    for (let page = 1; ; page++) {
        const some = await read(`https://api.github.com/repos/${REPO}/releases?per_page=100&page=${page}`, headers);
        if (!some) throw new Error(`GitHub has no ${REPO}.`);
        releases.push(...some);
        if (some.length < 100) break;
    }
    const found = releases.filter((r) => !r.draft && parse(r.tag_name)).map((r) => ({ version: r.tag_name, at: Date.parse(r.published_at) }));
    // There are always some, so none is a failed read.
    if (!found.length) throw new Error(`GitHub gave no releases for ${REPO}.`);
    return found;
}

async function readDockerHub() {
    const tags = new Map();
    let url = `https://hub.docker.com/v2/repositories/${IMAGE}/tags?page_size=100`;
    while (url) {
        const page = await read(url);
        if (!page) throw new Error(`Docker Hub has no ${IMAGE}.`);
        for (const { name, digest, tag_last_pushed: pushed } of page.results) {
            if (!digest || !pushed) throw new Error(`Docker Hub gave no digest or date for ${IMAGE}:${name}.`);
            tags.set(name, { digest, pushed: Date.parse(pushed) });
        }
        url = page.next;
    }
    return tags;
}

async function readNpm() {
    // npm serves this for up to 5 minutes from a cache that ignores no-cache. A
    // query of its own misses it.
    const found = await read(`https://registry.npmjs.org/${PACKAGE.replace('/', '%2f')}?t=${Date.now()}`);
    if (!found) throw new Error(`npm has no ${PACKAGE}.`);
    return { versions: Object.keys(found.versions), tags: found['dist-tags'] };
}

const REGISTRIES = {
    image: { name: `${IMAGE} on Docker Hub`, read: readDockerHub, check: checkImage },
    npm: { name: `${PACKAGE} on npm`, read: readNpm, check: checkNpm },
};

/**
 * Checks each registry, and prints what it finds.
 * @param {string[]} which
 * @param {{ justReleased?: string, wait?: number }} options wait: how long to give the registries to catch up, in ms
 * @returns {Promise<boolean>} Whether every tag is right
 */
export async function check(which, { justReleased, wait = 0 } = {}) {
    let right = true;
    const until = Date.now() + wait;
    for (const key of which) {
        const registry = REGISTRIES[key];
        let result;
        for (;;) {
            const releases = await readReleases();
            if (justReleased && !releases.some((r) => r.version === justReleased)) throw new Error(`${justReleased} isn't a published release.`);
            result = registry.check(releases, await registry.read(), { now: Date.now(), justReleased });
            if (!result.problems.length || Date.now() >= until) break;
            await sleep(15_000);
        }
        const { problems, waiting, replaced = [] } = result;
        console.log(`${registry.name}:${problems.length || waiting.length ? '' : ' every tag is right.'}`);
        for (const { problem, fix } of problems) console.log(`  ${problem}${fix ? `\n      ${fix}` : ''}`);
        for (const version of waiting) console.log(`  ${version} was released under a day ago and isn't there yet, so its tags weren't checked.`);
        for (const version of replaced) console.log(`  ${version} never got there, and a newer version has. If it's still staged, reject it.`);
        if (problems.length) right = false;
    }
    return right;
}

// Older versions of Node would skip what's below, and look like a pass.
if (import.meta.main === undefined) throw new Error('release-tags.mjs needs Node.js 24.2 or later.');

if (import.meta.main) {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { released: { type: 'string' }, published: { type: 'boolean' } } });
    const [command, argument] = positionals;
    if (command === 'image-tags') {
        const tags = values.published ? await tagsToPublish(argument) : tagsForImage(argument, (await readReleases()).map((r) => r.version));
        console.log(tags.join('\n'));
    } else if (command === 'on-docker-hub') {
        if (!parse(argument)) throw new Error(`"${argument}" isn't a version.`);
        console.log(await read(`https://hub.docker.com/v2/repositories/${IMAGE}/tags/${argument}`) ? 'yes' : 'no');
    } else if (command === 'npm-tag') {
        console.log(await npmTagToStage(argument));
    } else if (command === 'npm-after') {
        const { versions, tags } = await readNpm();
        console.log(commandsAfter(argument, tags, versions).join('\n'));
    } else if (command === 'check' && (argument === undefined || Object.hasOwn(REGISTRIES, argument))) {
        const right = await check(argument ? [argument] : Object.keys(REGISTRIES), { justReleased: values.released, wait: values.released ? 5 * 60_000 : 0 });
        process.exitCode = right ? 0 : 1;
    } else {
        console.error('Give image-tags, on-docker-hub, npm-tag or npm-after with a version, or check, with image or npm for only one.');
        process.exitCode = 2;
    }
}
