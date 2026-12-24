// Test-only preload: lets a test ask which files the server has open right now,
// over IPC, by their paths. Only those opened with fs.open(), as a file being
// sent is.
const fs = require('node:fs');

const realOpen = fs.open;
const realClose = fs.close;
const open = new Map();

fs.open = function (file, ...args) {
    const callback = args.pop();
    return realOpen.call(this, file, ...args, (err, fd) => {
        if (!err) open.set(fd, String(file));
        callback(err, fd);
    });
};
fs.close = function (fd, callback) {
    open.delete(fd);
    return realClose.call(this, fd, callback);
};

process.on('message', (msg) => {
    if (msg?.type === 'open-files') process.send({ type: 'open-files', files: [...open.values()] });
});
// The channel mustn't keep the server running by itself.
process.channel?.unref();
