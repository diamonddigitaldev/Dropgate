import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { ROOT, copyContents, inRepository } from '../scripts/copy-contents.mjs';
import { REAL_SERVER_TESTS } from '../scripts/real-server-tests.mjs';

// The web UI and the desktop app load this package's ESM build as their own
// dropgate-core.js, and the web UI the crypto worker's build beside it, which
// `npm run build` writes. CI builds before it tests, so
// these fail if a copy was edited by hand, or not built again after a change to
// core. The copies are listed here as well as in scripts/copy-build.mjs, so a
// copy the script stops writing is still checked. Unpacked on its own, from a
// release's source archive, the package has no copies, so these are skipped.

const COPIES = [
  { name: "the web UI's copy", path: 'server/public/js/dropgate-core.js', build: 'index.js' },
  { name: "the desktop app's copy", path: 'client/src/dropgate-core.js', build: 'index.js' },
  { name: "the web UI's crypto worker", path: 'server/public/js/dropgate-core-worker.js', build: 'dropgate-core-worker.js' },
];

// Skipping them must never hide a copy in the repository, so this always runs.
it('counts as in the repository exactly when the web UI and the desktop app are there', () => {
  const copiesThere = COPIES.every(({ path }) => existsSync(new URL(path, ROOT)));
  expect(inRepository()).toBe(copiesThere);
});

// Unpacked on its own, the package has no server either, so the tests against the real one are
// left out (vitest.config.ts). Every test file that brings in the server's harness must be listed,
// or the source archive's own tests fail; this always runs too.
it('lists every test file that runs against the real server, as a run outside the repository leaves them out', () => {
  const TESTS = new URL('./', import.meta.url);
  const importing = readdirSync(TESTS).filter((name) => /\.test\.ts$/.test(name))
    .filter((name) => /\bfrom\s+['"][^'"]*\/server\/test\/helpers\//.test(readFileSync(new URL(name, TESTS), 'utf8')))
    .map((name) => `tests/${name}`);
  expect(importing.length, 'the real-server tests found').toBeGreaterThan(0);
  expect([...REAL_SERVER_TESTS].sort()).toEqual(importing.sort());
});

describe.skipIf(!inRepository())('Copies of the build (in the repository only)', () => {
  for (const { name, path, build } of COPIES) {
    it(`${name} is this build`, () => {
      const BUILD = new URL(`../dist/${build}`, import.meta.url);
      expect(existsSync(BUILD), `dist/${build} is missing: run npm run build first`).toBe(true);
      const expected = copyContents(readFileSync(BUILD, 'utf8'));
      // Git may check a copy out with CRLF line endings, which is still the same file.
      const actual = readFileSync(new URL(path, ROOT), 'utf8').replace(/\r\n/g, '\n');
      // Compared as a boolean, so a failure names the file instead of printing both.
      expect(
        actual === expected,
        `${path} isn't the build in dist/: run npm run build in packages/dropgate-core, and commit the copy if it changes`,
      ).toBe(true);
    });
  }
});
