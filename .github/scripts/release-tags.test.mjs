// Where the image's and core's tags should point (release-tags.mjs), what a
// release gets, and what the check finds wrong.
//
//   node --test ".github/scripts/*.test.mjs"
import assert from 'node:assert/strict';
import test from 'node:test';
import { channelTags, check, checkImage, checkNpm, commandsAfter, imageTags, npmTag, npmTagToStage, tagsForImage, tagsToPublish } from './release-tags.mjs';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-29T12:00:00Z');
const RELEASED = ['2.2.0', '2.2.1', '3.0.12', '3.0.13', '3.0.14', '4.0.0-alpha.3', '4.0.0-alpha.4'];

const image = (version, released = RELEASED) => tagsForImage(version, released).sort().join(' ');
const problems = ({ problems: found }) => found.map(({ problem }) => problem);
const fixes = ({ problems: found }) => found.map(({ fix }) => fix);

/** Releases that came out a month ago, apart from those given an age in days. */
const releases = (versions, ages = {}) => versions.map((version) => ({ version, at: NOW - (ages[version] ?? 30) * DAY }));

/** Docker Hub with an image for each release, and every tag right, but for the changes. */
function hub(versions, changes = {}, ages = {}) {
    const tags = new Map(releases(versions, ages).map(({ version, at }) => [version, { digest: `sha256:${version}`, pushed: at }]));
    for (const [tag, version] of Object.entries({ ...imageTags(versions), ...changes })) {
        if (version) tags.set(tag, { digest: `sha256:${version}`, pushed: NOW });
        else tags.delete(tag);
    }
    return tags;
}
const checkHub = (versions, changes, options) => checkImage(releases(versions), hub(versions, changes), { now: NOW, ...options });

test('an alpha moves only alpha and next', () => {
    assert.equal(image('4.0.0-alpha.5'), '4.0.0-alpha.5 alpha next');
});

test('a beta moves beta, alpha and next', () => {
    assert.equal(image('4.0.0-beta.1'), '4.0.0-beta.1 alpha beta next');
});

test('an rc moves alpha and next, as in the desktop app\'s channels', () => {
    assert.equal(image('4.0.0-rc.1', [...RELEASED, '4.0.0-beta.1']), '4.0.0-rc.1 alpha next');
});

test('4.0.0 moves every tag but next, which ends with it', () => {
    assert.equal(image('4.0.0'), '4 4.0 4.0.0 alpha beta latest');
    assert.equal(channelTags([...RELEASED, '4.0.0']).next, null);
    assert.equal(image('4.1.0-alpha.1', [...RELEASED, '4.0.0']), '4.1.0-alpha.1 alpha');
});

test('a fix to version 3 while 4.0.0 is in alpha moves its line, latest and beta, and leaves alpha', () => {
    assert.equal(image('3.0.15'), '3 3.0 3.0.15 beta latest');
    assert.equal(image('3.0.15', [...RELEASED, '4.0.0-beta.1']), '3 3.0 3.0.15 latest');
    assert.equal(imageTags([...RELEASED, '3.0.15']).next, '4.0.0-alpha.4');
});

test('a release from an old line moves only that line\'s tags', () => {
    assert.equal(image('2.2.2'), '2 2.2 2.2.2');
    assert.equal(image('2.1.1'), '2.1 2.1.1');
    assert.equal(image('3.0.11'), '3.0.11');
    assert.equal(image('4.0.0-alpha.2'), '4.0.0-alpha.2');
});

test('numbers are compared as numbers', () => {
    assert.equal(image('4.0.0-alpha.10', ['4.0.0-alpha.9']), '4.0.0-alpha.10 alpha latest next');
    assert.equal(image('4.0.0-alpha.9', ['4.0.0-alpha.10']), '4.0.0-alpha.9');
    assert.equal(image('3.0.10', ['3.0.9']), '3 3.0 3.0.10 alpha beta latest next');
    assert.equal(image('3.0.9', ['3.0.10']), '3.0.9');
});

test('while there are only pre-releases, latest is the newest of them', () => {
    assert.deepEqual(channelTags(['0.1.0-beta.1', '0.2.0-alpha.1']), { latest: '0.2.0-alpha.1', beta: '0.1.0-beta.1', alpha: '0.2.0-alpha.1', next: '0.2.0-alpha.1' });
});

test('what isn\'t a version is refused', () => {
    for (const version of ['next', 'v4.0.0', '4.0', undefined]) {
        assert.throws(() => tagsForImage(version, RELEASED), /isn't a version/);
        assert.throws(() => npmTag(version, RELEASED), /isn't a version/);
    }
});

test('publishing and the check agree: after any run of releases, each with its tags, nothing is wrong', () => {
    const order = ['2.2.0', '2.2.1', '3.0.0', '3.0.1', '2.2.2', '4.0.0-alpha.1', '3.0.2', '4.0.0-beta.1', '4.0.0-alpha.2', '3.1.0', '4.0.0-rc.1', '4.0.0', '3.1.1', '4.1.0-beta.1', '4.0.1', '4.1.0'];
    const tags = new Map();
    for (const [i, version] of order.entries()) {
        const released = order.slice(0, i + 1);
        for (const tag of tagsForImage(version, released)) tags.set(tag, { digest: `sha256:${version}`, pushed: NOW - 30 * DAY });
        if (version === '4.0.0') {
            assert.deepEqual(problems(checkImage(releases(released), tags, { now: NOW })), ['next points to 4.0.0-rc.1, and should be gone.']);
            tags.delete('next');
        }
        assert.deepEqual(checkImage(releases(released), tags, { now: NOW }), { problems: [], waiting: [] }, `after ${version}`);
    }
});

test('the check fails when latest moved to 3.0.14, but 3 and 3.0 stayed on 3.0.13', () => {
    const found = checkHub(RELEASED, { 3: '3.0.13', '3.0': '3.0.13' });
    assert.deepEqual(problems(found), ['3 points to 3.0.13, and should point to 3.0.14.', '3.0 points to 3.0.13, and should point to 3.0.14.']);
    assert.deepEqual(fixes(found), [
        'docker buildx imagetools create -t willtda/dropgate-server:3 willtda/dropgate-server:3.0.14',
        'docker buildx imagetools create -t willtda/dropgate-server:3.0 willtda/dropgate-server:3.0.14',
    ]);
});

test('the check finds each kind of image tag that\'s behind, or missing', () => {
    assert.deepEqual(checkHub(RELEASED), { problems: [], waiting: [] });
    for (const [tag, old, want] of [
        ['latest', '3.0.13', '3.0.14'],
        ['2', '2.2.0', '2.2.1'],
        ['2.2', '2.2.0', '2.2.1'],
        ['beta', '3.0.13', '3.0.14'],
        ['alpha', '4.0.0-alpha.3', '4.0.0-alpha.4'],
        ['next', '4.0.0-alpha.3', '4.0.0-alpha.4'],
    ]) {
        assert.deepEqual(problems(checkHub(RELEASED, { [tag]: old })), [`${tag} points to ${old}, and should point to ${want}.`]);
        assert.deepEqual(problems(checkHub(RELEASED, { [tag]: null })), [`${tag} points to nothing, and should point to ${want}.`]);
    }
});

test('latest on a pre-release is wrong', () => {
    assert.deepEqual(problems(checkHub(RELEASED, { latest: '4.0.0-alpha.4' })), ['latest points to 4.0.0-alpha.4, and should point to 3.0.14.']);
});

test('a tag no release gives is wrong, as is one on an image with no version', () => {
    assert.deepEqual(problems(checkHub(RELEASED, { stable: '3.0.14' })), ['stable points to 3.0.14, and should be gone.']);
    assert.deepEqual(problems(checkHub(RELEASED, { latest: 'by-hand' })), ['latest points to an image with no version, sha256:by-hand, and should point to 3.0.14.']);
});

test('once 4.0.0 is out, next is right when it\'s gone, and wrong while it\'s there', () => {
    const versions = [...RELEASED, '4.0.0'];
    assert.deepEqual(problems(checkHub(versions)), []);
    assert.deepEqual(problems(checkHub(versions, { next: '4.0.0' })), ['next points to 4.0.0, and should be gone.']);
});

test('an exact version must be there', () => {
    const tags = hub(RELEASED);
    tags.delete('3.0.12');
    assert.deepEqual(problems(checkImage(releases(RELEASED), tags, { now: NOW })), ['3.0.12 is released, but has no image.']);
    // Releases from before the image aren't expected to have one.
    assert.deepEqual(problems(checkImage(releases(['1.0.2', ...RELEASED]), hub(RELEASED), { now: NOW })), []);
});

test('an exact version must not have moved', () => {
    const again = hub(RELEASED);
    again.set('3.0.12', { digest: 'sha256:rebuilt', pushed: NOW });
    assert.deepEqual(problems(checkImage(releases(RELEASED), again, { now: NOW })), ['3.0.12 was pushed 30 days after its release, and an exact version must never move.']);

    const moved = hub(RELEASED);
    moved.set('3.0.12', moved.get('3.0.13'));
    assert.deepEqual(problems(checkImage(releases(RELEASED), moved, { now: NOW })), ['3.0.12 and 3.0.13 are the same image, and an exact version must never move.']);
});

test('an image that isn\'t a published release\'s is wrong, once it\'s a day old', () => {
    const tags = hub(RELEASED);
    tags.set('3.0.99', { digest: 'sha256:3.0.99', pushed: NOW - 2 * DAY });
    assert.deepEqual(problems(checkImage(releases(RELEASED), tags, { now: NOW })), ['3.0.99 has an image, but isn\'t a published release.']);
    tags.set('3.0.99', { digest: 'sha256:3.0.99', pushed: NOW - DAY / 2 });
    assert.deepEqual(problems(checkImage(releases(RELEASED), tags, { now: NOW })), []);
});

test('a release under a day old may still be on its way, and holds up only its own tags', () => {
    const versions = [...RELEASED, '4.0.0-alpha.5'];
    const new5 = releases(versions, { '4.0.0-alpha.5': 0.5 });
    assert.deepEqual(checkImage(new5, hub(RELEASED), { now: NOW }), { problems: [], waiting: ['4.0.0-alpha.5'] });
    assert.deepEqual(problems(checkImage(new5, hub(RELEASED, { 3: '3.0.13' }), { now: NOW })), ['3 points to 3.0.13, and should point to 3.0.14.']);

    // Not once its image is there, its own release is finishing, or a day has passed.
    assert.deepEqual(problems(checkImage(new5, hub(versions, { alpha: '4.0.0-alpha.4' }), { now: NOW })), ['alpha points to 4.0.0-alpha.4, and should point to 4.0.0-alpha.5.']);
    const all = ['4.0.0-alpha.5 is released, but has no image.', 'alpha points to 4.0.0-alpha.4, and should point to 4.0.0-alpha.5.', 'next points to 4.0.0-alpha.4, and should point to 4.0.0-alpha.5.'];
    const finishing = checkImage(new5, hub(RELEASED), { now: NOW, justReleased: '4.0.0-alpha.5' });
    assert.deepEqual(problems(finishing), all);
    assert.deepEqual(fixes(finishing), ['Re-run its release, or add it to NO_IMAGE in release-tags.mjs.', undefined, undefined]);
    assert.deepEqual(problems(checkImage(releases(versions, { '4.0.0-alpha.5': 1.1 }), hub(RELEASED), { now: NOW })), all);
});

test('core is staged with its own kind\'s tag, and refused when that belongs to a newer version', () => {
    assert.equal(npmTag('4.0.0-alpha.5', RELEASED), 'alpha');
    assert.equal(npmTag('4.0.0-beta.1', RELEASED), 'beta');
    assert.equal(npmTag('4.0.0-rc.1', RELEASED), 'alpha');
    assert.equal(npmTag('4.0.0', RELEASED), 'latest');
    assert.equal(npmTag('3.0.15', RELEASED), 'latest');
    // The dry run, of a version npm already has.
    assert.equal(npmTag('4.0.0-alpha.4', RELEASED), 'alpha');
    assert.throws(() => npmTag('2.2.2', RELEASED), /latest belongs to 3\.0\.14/);
    assert.throws(() => npmTag('4.0.0-alpha.5', [...RELEASED, '4.0.0-beta.1']), /alpha belongs to 4\.0\.0-beta\.1/);
});

test('once core is approved, the commands move the other tags that are now its own, and no others', () => {
    // beta isn't there, and isn't this version's: check names it.
    const today = { latest: '3.0.14', next: '4.0.0-alpha.4' };
    assert.deepEqual(commandsAfter('4.0.0-alpha.5', today, RELEASED), ['npm dist-tag add @dropgate/core@4.0.0-alpha.5 next']);
    // 3.0.15 is on npm, with its tags, before its release is published.
    const early = { latest: '3.0.15', beta: '3.0.15', alpha: '4.0.0-alpha.4', next: '4.0.0-alpha.4' };
    assert.deepEqual(commandsAfter('4.0.0-alpha.5', early, [...RELEASED, '3.0.15']), ['npm dist-tag add @dropgate/core@4.0.0-alpha.5 next']);
    // 4.0.0-alpha.5 is on npm, and its release was withdrawn.
    const withdrawn = { latest: '3.0.14', beta: '3.0.14', alpha: '4.0.0-alpha.5', next: '4.0.0-alpha.5' };
    assert.deepEqual(commandsAfter('3.0.15', withdrawn, [...RELEASED, '4.0.0-alpha.5']), ['npm dist-tag add @dropgate/core@3.0.15 beta']);
    const right = { latest: '3.0.14', beta: '3.0.14', alpha: '4.0.0-alpha.4', next: '4.0.0-alpha.4' };
    assert.deepEqual(commandsAfter('3.0.15', { ...right, v2: '2.2.1' }, RELEASED), ['npm dist-tag add @dropgate/core@3.0.15 beta']);
    assert.deepEqual(commandsAfter('4.0.0', right, RELEASED), [
        'npm dist-tag add @dropgate/core@4.0.0 beta',
        'npm dist-tag add @dropgate/core@4.0.0 alpha',
        'npm dist-tag rm @dropgate/core next',
    ]);
});

test('the check finds each of npm\'s tags that\'s wrong, and a release npm doesn\'t have', () => {
    const right = { latest: '3.0.14', beta: '3.0.14', alpha: '4.0.0-alpha.4', next: '4.0.0-alpha.4' };
    const onNpm = (tags, versions = RELEASED, released = releases(RELEASED)) => checkNpm(released, { versions, tags }, { now: NOW });
    assert.deepEqual(onNpm(right), { problems: [], waiting: [], replaced: [] });
    for (const tag of Object.keys(right)) {
        assert.deepEqual(onNpm({ ...right, [tag]: '3.0.13' }).problems, [
            { problem: `${tag} points to 3.0.13, and should point to ${right[tag]}.`, fix: `npm dist-tag add @dropgate/core@${right[tag]} ${tag}` },
        ]);
        const { [tag]: _, ...without } = right;
        assert.deepEqual(problems(onNpm(without)), [`${tag} points to nothing, and should point to ${right[tag]}.`]);
    }
    assert.deepEqual(onNpm({ ...right, stable: '3.0.14' }).problems, [{ problem: 'stable points to 3.0.14, and should be gone.', fix: 'npm dist-tag rm @dropgate/core stable' }]);
    // Not on npm, and nothing newer is: it should be approved. If something newer is, it never can be.
    const late = releases([...RELEASED, '4.0.0-alpha.5']);
    assert.deepEqual(problems(onNpm(right, RELEASED, late)), ['4.0.0-alpha.5 is released, but isn\'t on npm.']);
    assert.deepEqual(onNpm(right, RELEASED.filter((v) => v !== '3.0.12')), { problems: [], waiting: [], replaced: ['3.0.12'] });
    // Unless it's the one that has to be there.
    const named = checkNpm(releases(RELEASED), { versions: RELEASED.filter((v) => v !== '3.0.12'), tags: right }, { now: NOW, justReleased: '3.0.12' });
    assert.deepEqual(problems(named), ['3.0.12 is released, but isn\'t on npm.']);
    assert.match(fixes(named)[0], /reject it/);
    // Two staged, and neither approved: the older one goes first, whatever GitHub's order.
    const both = onNpm(right, RELEASED, releases(['4.0.0-alpha.6', '4.0.0-alpha.5', ...RELEASED]));
    assert.deepEqual(problems(both), ['4.0.0-alpha.5 is released, but isn\'t on npm.', '4.0.0-alpha.6 is released, but isn\'t on npm.']);
    assert.match(fixes(both)[0], /approve it on npmjs\.com, before any newer one/);
    assert.deepEqual(both.replaced, []);
    // 2.0.0 was released before core went on npm.
    assert.deepEqual(problems(onNpm(right, RELEASED, releases(['2.0.0', ...RELEASED]))), []);

    // A version put on npm by mistake takes no tag, though npm publish gives it latest.
    assert.deepEqual(problems(onNpm({ ...right, latest: '9.0.0' }, [...RELEASED, '9.0.0'])), ['latest points to 9.0.0, and should point to 3.0.14.']);

    // Staged and not approved yet: the tags stay right until it is.
    const staged = releases([...RELEASED, '4.0.0-alpha.5'], { '4.0.0-alpha.5': 0.5 });
    assert.deepEqual(onNpm(right, RELEASED, staged), { problems: [], waiting: ['4.0.0-alpha.5'], replaced: [] });
});

/** Has GitHub, Docker Hub and npm give made-up answers. */
function mockFetch(t, answers) {
    t.mock.method(globalThis, 'fetch', async (url) => {
        const { status = 200, body } = answers(new URL(url));
        return new Response(JSON.stringify(body), { status });
    });
}

/** Runs check() against made-up answers. */
async function runCheck(t, answers, which = ['image', 'npm'], options) {
    const lines = [];
    t.mock.method(console, 'log', (line) => lines.push(line));
    mockFetch(t, answers);
    return { right: await check(which, options), lines };
}

function answers({ hubTags = hub(RELEASED), npmTags = channelTags(RELEASED), npmVersions = RELEASED, drafts = [] } = {}) {
    const github = [
        ...RELEASED.map((v) => ({ tag_name: v, draft: false, published_at: new Date(NOW - 30 * DAY).toISOString() })),
        ...drafts.map((v) => ({ tag_name: v, draft: true, published_at: null })),
        { tag_name: 'nightly', draft: false, published_at: new Date(NOW).toISOString() },
    ];
    const results = [...hubTags].map(([name, { digest, pushed }]) => ({ name, digest, tag_last_pushed: new Date(pushed).toISOString() }));
    return (url) => {
        if (url.host === 'api.github.com') return { body: github };
        if (url.host === 'registry.npmjs.org') return { body: { versions: Object.fromEntries(npmVersions.map((v) => [v, {}])), 'dist-tags': npmTags } };
        // Two pages, so the check has to follow the first to the second.
        if (url.searchParams.get('page') === '2') return { body: { next: null, results: results.slice(5) } };
        return { body: { next: `${url}&page=2`, results: results.slice(0, 5) } };
    };
}

test('the whole check passes when every tag is right, and a draft release counts for nothing', async (t) => {
    const { right, lines } = await runCheck(t, answers({ drafts: ['4.0.0'] }));
    assert.deepEqual(lines, ['willtda/dropgate-server on Docker Hub: every tag is right.', '@dropgate/core on npm: every tag is right.']);
    assert.equal(right, true);
});

test('the whole check fails for one wrong tag on either', async (t) => {
    const docker = await runCheck(t, answers({ hubTags: hub(RELEASED, { 3: '3.0.13' }) }));
    assert.equal(docker.right, false);
    assert.match(docker.lines.join('\n'), /3 points to 3\.0\.13, and should point to 3\.0\.14\./);
    t.mock.restoreAll();
    const npm = await runCheck(t, answers({ npmTags: { ...channelTags(RELEASED), latest: '3.0.13' } }));
    assert.equal(npm.right, false);
});

test('the whole check stops when it can\'t read something, rather than pass', async (t) => {
    const good = answers();
    for (const [host, answer] of [
        ['api.github.com', { status: 403, body: {} }],
        ['api.github.com', { body: [] }],
        ['hub.docker.com', { status: 404, body: {} }],
        ['hub.docker.com', { body: { next: null, results: [{ name: 'latest' }] } }],
        ['registry.npmjs.org', { status: 404, body: {} }],
    ]) {
        await assert.rejects(runCheck(t, (url) => (url.host === host ? answer : good(url))), new RegExp(host === 'api.github.com' ? 'GitHub|github' : host === 'hub.docker.com' ? 'Docker Hub' : 'npm'));
        t.mock.restoreAll();
    }
    await assert.rejects(runCheck(t, good, ['image'], { justReleased: '9.9.9' }), /9\.9\.9 isn't a published release/);
});

test('running an old release again moves no tag back, even when a newer one was withdrawn', async (t) => {
    // 3.0.14 is the newest release, with its tags.
    mockFetch(t, answers());
    assert.deepEqual((await tagsToPublish('3.0.14')).sort(), ['3', '3.0', '3.0.14', 'beta', 'latest']);
    assert.deepEqual(await tagsToPublish('3.0.13'), ['3.0.13']);
    await assert.rejects(tagsToPublish('3.0.15'), /3\.0\.15 isn't a published release/);
    t.mock.restoreAll();
    // 3.0.15 was withdrawn, and its image is still there.
    mockFetch(t, answers({ hubTags: hub([...RELEASED, '3.0.15']) }));
    assert.deepEqual(await tagsToPublish('3.0.14'), ['3.0.14']);
});

test('core is staged by every version on npm, even one whose release was withdrawn', async (t) => {
    // The 4.0.0 alphas are on npm, and neither line's next release is.
    mockFetch(t, answers());
    assert.equal(await npmTagToStage('3.0.15'), 'latest');
    assert.equal(await npmTagToStage('4.0.0-alpha.5'), 'alpha');
    t.mock.restoreAll();
    // 4.0.0-alpha.6 is on npm, and isn't a published release any more.
    mockFetch(t, answers({ npmVersions: [...RELEASED, '4.0.0-alpha.6'] }));
    await assert.rejects(npmTagToStage('4.0.0-alpha.5'), /alpha belongs to 4\.0\.0-alpha\.6/);
    assert.equal(await npmTagToStage('4.0.0-alpha.7'), 'alpha');
    assert.equal(await npmTagToStage('3.0.15'), 'latest');
});
