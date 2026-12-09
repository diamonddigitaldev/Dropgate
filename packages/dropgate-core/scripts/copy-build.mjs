// Writes this package's ESM build into the web UI and the desktop app, which load
// it as their own dropgate-core.js, and the crypto worker's script beside the web
// UI's copy (the desktop app has WebCrypto, so never uses it). `npm run build`
// runs this after tsup.
import { readFileSync, writeFileSync } from 'node:fs';
import { ROOT, copyContents, inRepository } from './copy-contents.mjs';

const copies = [
  { build: 'index.js', path: 'server/public/js/dropgate-core.js' },
  { build: 'index.js', path: 'client/src/dropgate-core.js' },
  { build: 'dropgate-core-worker.js', path: 'server/public/js/dropgate-core-worker.js' },
];

if (!inRepository()) {
  console.log('Not in the Dropgate repository, so there are no copies of the build to write.');
} else {
  for (const { build, path: copy } of copies) {
    const contents = copyContents(readFileSync(new URL(`../dist/${build}`, import.meta.url), 'utf8'));
    const file = new URL(copy, ROOT);
    let current;
    try {
      // Git may check a copy out with CRLF line endings, which is still the same file.
      current = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (current === contents) {
      console.log(`${copy}: unchanged`);
      continue;
    }
    writeFileSync(file, contents);
    console.log(`${copy}: updated`);
  }
}
