// Test-only preload: a chunk's writes to its file fail, a while after they're
// asked for, as on a disk that's slow and then full. Only a write that says
// where in the file it goes is one of a chunk's.
const fs = require('node:fs');

const FAILS_AFTER_MS = 1000;

for (const [name, position] of [['write', 4], ['writev', 2]]) {
    const real = fs[name];
    fs[name] = (...args) => {
        if (typeof args[position] !== 'number') return real.apply(fs, args);
        setTimeout(args.at(-1), FAILS_AFTER_MS, Object.assign(new Error('The disk is full.'), { code: 'ENOSPC' }));
        return undefined;
    };
}
