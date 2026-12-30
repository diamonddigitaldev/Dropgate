// A release that was withdrawn, made again, or whose tag moved, during its build gets no
// files (check-release.sh, attach-release-files.sh). gh is a stand-in here.
//
//   node --test ".github/scripts/*.test.mjs"
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));

// Answers as gh does with --jq, and notes each upload.
const GH = `#!/usr/bin/env bash
case "$*" in
    'api repos/o/r/releases/tags/4.0.0 --jq .id')
        echo asked >> "$ASKED"
        if [ "$(wc -l < "$ASKED")" -gt "$FAILURES" ]; then echo "$ID"; else echo '{"message":"Not Found"}'; exit 1; fi ;;
    'api repos/o/r/commits/tags/4.0.0 --jq .sha') echo "$COMMIT" ;;
    'api repos/o/r/releases/tags/4.0.0 --jq .assets'*) echo "$ASSETS" ;;
    'release upload 4.0.0 '*) echo "$*" >> "$UPLOADS" ;;
    *) echo "Unexpected: gh $*" >&2; exit 9 ;;
esac
`;

function run(t, script, { failures = 0, id = 7, commit = 'aaa' } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-release-'));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    fs.writeFileSync(path.join(dir, 'gh'), GH, { mode: 0o755 });
    const file = path.join(dir, 'app.exe');
    fs.writeFileSync(file, 'an app');
    const uploads = path.join(dir, 'uploads');
    const event = path.join(dir, 'event.json');
    fs.writeFileSync(event, JSON.stringify({ release: { id: 7 } }));
    // The waits between tries are skipped.
    fs.writeFileSync(path.join(dir, 'sleep'), '#!/bin/sh\n', { mode: 0o755 });
    const { status, stdout } = spawnSync('bash', [path.join(HERE, script), '4.0.0', ...(script.startsWith('attach') ? [file] : [])], {
        encoding: 'utf8',
        env: {
            ...process.env, FORCE_COLOR: '1', PATH: `${dir}${path.delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'aaa',
            GITHUB_EVENT_PATH: event, ASKED: path.join(dir, 'asked'), FAILURES: failures, ID: id, COMMIT: commit, UPLOADS: uploads,
            ASSETS: `app.exe 6 sha256:${createHash('sha256').update('an app').digest('hex')} uploaded`,
        },
    });
    return { status, stdout, uploaded: fs.existsSync(uploads) };
}

// On Windows, bash may be WSL's, which can't see the stand-in.
const skip = process.platform === 'win32';

test('a release that\'s still published from this commit goes on, and gets its files', { skip }, (t) => {
    const checked = run(t, 'check-release.sh');
    assert.equal(checked.status, 0, checked.stdout);
    // GitHub fails twice, then answers.
    assert.equal(run(t, 'check-release.sh', { failures: 2 }).status, 0);
    const attached = run(t, 'attach-release-files.sh');
    assert.equal(attached.status, 0, attached.stdout);
    assert.equal(attached.uploaded, true);
});

test('one that was withdrawn, or made again, or whose tag has moved, stops before anything is attached', { skip }, (t) => {
    for (const [change, says] of [[{ failures: 9 }, /isn't a published release now/], [{ id: 8 }, /is another release now/], [{ commit: 'bbb' }, /names bbb now/]]) {
        for (const script of ['check-release.sh', 'attach-release-files.sh']) {
            const { status, stdout, uploaded } = run(t, script, change);
            assert.equal(status, 1);
            assert.match(stdout, says);
            assert.equal(uploaded, false);
        }
    }
});
