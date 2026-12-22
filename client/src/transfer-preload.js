// The transfer window's bridge, window.engine: what main sends it, and what
// it tells main. The transfer window is hidden, sandboxed, and in a session of
// its own (kit.sessions.isolated('transfer')), so it has neither the kit's
// bridge nor the app window's. Its page runs core and makes every request to
// a server; main answers its channels for that session only.
//
// This runs in a sandboxed preload, where require() can only load "electron"
// and a few others, so the channel names are inlined, and
// test/transfer-preload.test.mjs holds them to src/constants.js.
const { contextBridge, ipcRenderer } = require('electron');

const CH = {
    PORT: 'engine:port',
    UPLOAD: 'engine:upload',
    METADATA: 'engine:metadata',
    DOWNLOAD: 'engine:download',
    PAUSE: 'engine:pause',
    RESUME: 'engine:resume',
    CANCEL: 'engine:cancel',
    CHECK: 'engine:check',
    ACCOUNT: 'engine:account',
    DELETE: 'engine:delete',
    FORGET: 'engine:forget',
    QUIT: 'engine:quit',
    READY: 'engine:ready',
    UPDATE: 'engine:update',
    PAUSE_ENDING: 'engine:pause-ending',
    FINISHED: 'engine:finished',
    ANSWER: 'engine:answer',
    CREDENTIAL: 'engine:credential',
};

/** Listen for work from main; the callback gets its value, never the IPC event. */
const on = (channel, callback) => ipcRenderer.on(channel, (_event, value) => callback(value));

// The file service's port can't cross contextBridge, so it's handed to the
// page as a window message, which the page takes only from its own window.
ipcRenderer.on(CH.PORT, (event) => window.postMessage(CH.PORT, '*', event.ports));

contextBridge.exposeInMainWorld('engine', {
    ready: () => ipcRenderer.invoke(CH.READY),
    update: (id, snapshot) => ipcRenderer.invoke(CH.UPDATE, id, snapshot),
    pauseEnding: (id, deadline) => ipcRenderer.invoke(CH.PAUSE_ENDING, id, deadline),
    finished: (id, result) => ipcRenderer.invoke(CH.FINISHED, id, result),
    answer: (call, value) => ipcRenderer.invoke(CH.ANSWER, call, value),
    credential: (request) => ipcRenderer.invoke(CH.CREDENTIAL, request),
    onUpload: (callback) => on(CH.UPLOAD, callback),
    onMetadata: (callback) => on(CH.METADATA, callback),
    onDownload: (callback) => on(CH.DOWNLOAD, callback),
    onPause: (callback) => on(CH.PAUSE, callback),
    onResume: (callback) => on(CH.RESUME, callback),
    onCancel: (callback) => on(CH.CANCEL, callback),
    onCheck: (callback) => on(CH.CHECK, callback),
    onAccount: (callback) => on(CH.ACCOUNT, callback),
    onDelete: (callback) => on(CH.DELETE, callback),
    onForget: (callback) => on(CH.FORGET, callback),
    onQuit: (callback) => on(CH.QUIT, callback),
});
