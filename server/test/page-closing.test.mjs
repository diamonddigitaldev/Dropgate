// Both pages tell the other device they're closing from two listeners, since
// Firefox may stop one part-way as the tab closes and the second finishes it.
// They look like a mistake, so this fails if either is taken out. What they do
// in a real tab is checked by tests/integration/web-ui/direct-pages.spec.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const LISTENER = /^\s*window\.addEventListener\('pagehide', \(\) => (?:client|coreClient)\.direct\.appClosing\(\)\);\s*$/;

for (const page of ['webui-main.js', 'download-p2p.js']) {
    test(`${page} says it's closing from two pagehide listeners`, () => {
        const lines = readFileSync(new URL(`../public/js/${page}`, import.meta.url), 'utf8').split('\n');
        assert.equal(lines.filter((line) => LISTENER.test(line)).length, 2);
    });
}
