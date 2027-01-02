// The client's own bridge, window.electronAPI. The shared one, window.kitAPI
// (the version, the settings, links out, the updater, the theme, a file's
// path), is the kit's, which it registers on the app's session.
//
// The window holds no path but the ones it hands main once (addFiles), and
// where new downloads are saved, to show it (Settings > Transfers); it asks
// no server anything itself: main runs checks and uploads in the
// transfer window, which has a bridge of its own (transfer-preload.js). It
// changes no saved server itself either: main does, as it asks.
//
// This runs in a sandboxed preload, where require() can only load "electron"
// and a few others. Requiring ./constants here would leave the bridge
// undefined, with no error in main, so the channel names are inlined, and
// test/preload.test.mjs holds them to src/constants.js.
const { contextBridge, ipcRenderer } = require('electron');

const CH = {
    WINDOW_READY: 'window:ready',
    FILES_ADD: 'files:add',
    FILE_REVOKE: 'file:revoke',
    SERVER_CHECK: 'server:check',
    SERVER_ADD: 'server:add',
    SERVER_TEST: 'server:test',
    SERVER_REMOVE: 'server:remove',
    SERVER_MOVE: 'server:move',
    SERVER_SET_DEFAULT: 'server:set-default',
    SERVER_SET_OPTIONS: 'server:set-options',
    TRANSFER_ADD_UPLOAD: 'transfer:add-upload',
    TRANSFER_ADD_FILES: 'transfer:add-files',
    TRANSFER_START: 'transfer:start',
    TRANSFER_REMOVE: 'transfer:remove',
    TRANSFER_RETRY: 'transfer:retry',
    TRANSFER_SET_OPTIONS: 'transfer:set-options',
    TRANSFER_DELETE: 'transfer:delete',
    TRANSFER_ADD_DOWNLOAD: 'transfer:add-download',
    TRANSFER_CONNECT_CODE: 'transfer:connect-code',
    TRANSFER_CANCEL_CODE: 'transfer:cancel-code',
    TRANSFER_DECLINE: 'transfer:decline',
    TRANSFER_SAVE_TO: 'transfer:save-to',
    TRANSFER_SHOW: 'transfer:show',
    FOLDER_CHOOSE: 'folder:choose',
    FOLDER_DEFAULT: 'folder:default',
    FOLDER_SET_DEFAULT: 'folder:set-default',
    TRANSFER_PAUSE: 'transfer:pause',
    TRANSFER_RESUME: 'transfer:resume',
    DIRECT_LIMITS: 'direct:limits',
    TRANSFER_CANCEL: 'transfer:cancel',
    TRANSFER_BUSY: 'transfer:busy',
    TRANSFERS_LIST: 'transfers:list',
    UPLOAD_FINISHED: 'upload:finished',
    LINK_COPY: 'link:copy',
    CODE_COPY: 'code:copy',
    NETWORK_WATCH: 'network:watch',
    NETWORK_SET_INTERFACE: 'network:set-interface',
    NETWORK_CHECK_IP: 'network:check-ip',
    ACCOUNT_SIGN_IN: 'account:sign-in',
    ACCOUNT_DECLINE: 'account:decline',
    ACCOUNT_SIGN_OUT: 'account:sign-out',
    ACCOUNT_ROTATE: 'account:rotate',
    ACCOUNT_REDEEM: 'account:redeem',
    ACCOUNT_NUMBER_SHOWN: 'account:number-shown',
    ACCOUNT_COPY_NUMBER: 'account:copy-number',
    ACCOUNTS_LIST: 'accounts:list',
    ACCOUNTS_INVITE: 'accounts:invite',
    ACCOUNTS_WITHDRAW: 'accounts:withdraw',
    ACCOUNTS_CHANGE: 'accounts:change',
    ACCOUNTS_REMOVE: 'accounts:remove',
    VIEW_SHOW: 'view:open',
    FILE_OPENED: 'file:opened',
    FILE_OPEN_ERROR: 'file:open-error',
    TRANSFER_ASK_INSECURE: 'transfer:ask-insecure',
    TRANSFER_ASK_FALLBACK: 'transfer:ask-fallback',
    TRANSFER_CHANGED: 'transfer:changed',
    TRANSFER_REMOVED: 'transfer:removed',
    UPLOAD_STATUS: 'upload:status',
    SERVERS_CHANGED: 'servers:changed',
    ACCOUNT_ASK: 'account:ask',
    ACCOUNT_ASK_OVER: 'account:ask-over',
    NETWORK_CHANGED: 'network:changed',
};

/** Listen for a push from main; the callback gets its value, never the IPC event. */
const on = (channel, callback) => ipcRenderer.on(channel, (_event, value) => callback(value));

contextBridge.exposeInMainWorld('electronAPI', {
    rendererReady: () => ipcRenderer.invoke(CH.WINDOW_READY),
    addFiles: (paths) => ipcRenderer.invoke(CH.FILES_ADD, paths),
    revokeFileAccess: (handle) => ipcRenderer.invoke(CH.FILE_REVOKE, handle),
    checkServer: (url) => ipcRenderer.invoke(CH.SERVER_CHECK, url),
    // The saved servers are main's: each change is asked of it, and answered with the list as it is now, and what each one's last check found.
    // An invite is its secret alone: the address never holds it.
    addServer: (url, plainHttpAccepted = false, invite = null) => ipcRenderer.invoke(CH.SERVER_ADD, { url, ...(plainHttpAccepted ? { plainHttpAccepted: true } : {}), ...(invite ? { invite } : {}) }),
    testServer: (id) => ipcRenderer.invoke(CH.SERVER_TEST, { id }),
    removeServer: (id) => ipcRenderer.invoke(CH.SERVER_REMOVE, { id }),
    moveServer: (id, by) => ipcRenderer.invoke(CH.SERVER_MOVE, { id, by }),
    setDefaultServer: (id) => ipcRenderer.invoke(CH.SERVER_SET_DEFAULT, { id }),
    setServerOptions: (id, options) => ipcRenderer.invoke(CH.SERVER_SET_OPTIONS, { id, options }),
    addUpload: (upload) => ipcRenderer.invoke(CH.TRANSFER_ADD_UPLOAD, upload),
    addToUpload: (id, files) => ipcRenderer.invoke(CH.TRANSFER_ADD_FILES, { id, files }),
    // encrypt is given for the page's own uploads only: a share it was asked about decided its own.
    startTransfers: (ids, encrypt, server) => ipcRenderer.invoke(CH.TRANSFER_START, encrypt === undefined ? { ids } : { ids, encrypt, server }),
    removeTransfers: (ids) => ipcRenderer.invoke(CH.TRANSFER_REMOVE, { ids }),
    retryTransfer: (id) => ipcRenderer.invoke(CH.TRANSFER_RETRY, { id }),
    setTransferOptions: (id, options) => ipcRenderer.invoke(CH.TRANSFER_SET_OPTIONS, { id, options }),
    deleteTransfer: (id) => ipcRenderer.invoke(CH.TRANSFER_DELETE, { id }),
    // A link pasted into Download: main passes it on to be read, and keeps none of it.
    addDownload: (link) => ipcRenderer.invoke(CH.TRANSFER_ADD_DOWNLOAD, { link }),
    // A direct transfer's code goes to main once, to connect with; a link to one is a download's.
    connectByCode: (server, code) => ipcRenderer.invoke(CH.TRANSFER_CONNECT_CODE, { server, code }),
    cancelCode: () => ipcRenderer.invoke(CH.TRANSFER_CANCEL_CODE),
    declineTransfer: (id) => ipcRenderer.invoke(CH.TRANSFER_DECLINE, { id }),
    saveDownloadsTo: (ids, folder) => ipcRenderer.invoke(CH.TRANSFER_SAVE_TO, { ids, folder }),
    showInFolder: (id) => ipcRenderer.invoke(CH.TRANSFER_SHOW, { id }),
    // A folder is an ID main made and its own name, never its path.
    chooseFolder: () => ipcRenderer.invoke(CH.FOLDER_CHOOSE),
    getDownloadFolder: () => ipcRenderer.invoke(CH.FOLDER_DEFAULT),
    setDownloadFolder: (folder) => ipcRenderer.invoke(CH.FOLDER_SET_DEFAULT, { folder }),
    pauseTransfer: (id) => ipcRenderer.invoke(CH.TRANSFER_PAUSE, { id }),
    resumeTransfer: (id) => ipcRenderer.invoke(CH.TRANSFER_RESUME, { id }),
    // What direct transfers' pause limit and reconnect time may be: core's ranges, which the page can't read itself.
    getDirectLimits: () => ipcRenderer.invoke(CH.DIRECT_LIMITS),
    cancelTransfer: (id) => ipcRenderer.invoke(CH.TRANSFER_CANCEL, { id }),
    uploadFinished: (result) => ipcRenderer.invoke(CH.UPLOAD_FINISHED, result),
    isBusy: () => ipcRenderer.invoke(CH.TRANSFER_BUSY),
    listTransfers: () => ipcRenderer.invoke(CH.TRANSFERS_LIST),
    copyLink: (link) => ipcRenderer.invoke(CH.LINK_COPY, link),
    copyCode: (code) => ipcRenderer.invoke(CH.CODE_COPY, code),
    onShowView: (callback) => on(CH.VIEW_SHOW, callback),
    onFileOpened: (callback) => on(CH.FILE_OPENED, callback),
    onFileOpenError: (callback) => on(CH.FILE_OPEN_ERROR, callback),
    onAskInsecure: (callback) => on(CH.TRANSFER_ASK_INSECURE, callback),
    onAskFallback: (callback) => on(CH.TRANSFER_ASK_FALLBACK, callback),
    onTransferChanged: (callback) => on(CH.TRANSFER_CHANGED, callback),
    onTransfersRemoved: (callback) => on(CH.TRANSFER_REMOVED, callback),
    onUploadStatus: (callback) => on(CH.UPLOAD_STATUS, callback),
    // A saved server checked by main itself (a fallback trying it): the list, and what each one's last check found.
    onServersChanged: (callback) => on(CH.SERVERS_CHANGED, callback),
    // Accounts: an account number or an invite goes to main once, to sign in, and the page never sees a token.
    signIn: (id, number, plainHttpAccepted = false) => ipcRenderer.invoke(CH.ACCOUNT_SIGN_IN, plainHttpAccepted ? { id, number, plainHttpAccepted: true } : { id, number }),
    declineSignIn: (id) => ipcRenderer.invoke(CH.ACCOUNT_DECLINE, { id }),
    signOut: (id) => ipcRenderer.invoke(CH.ACCOUNT_SIGN_OUT, { id }),
    rotateNumber: (id) => ipcRenderer.invoke(CH.ACCOUNT_ROTATE, { id }),
    redeemInvite: (id, invite, plainHttpAccepted = false) => ipcRenderer.invoke(CH.ACCOUNT_REDEEM, plainHttpAccepted ? { id, invite, plainHttpAccepted: true } : { id, invite }),
    numberShown: () => ipcRenderer.invoke(CH.ACCOUNT_NUMBER_SHOWN),
    copyNumber: (number) => ipcRenderer.invoke(CH.ACCOUNT_COPY_NUMBER, number),
    // Manage Accounts, for an admin.
    listAccounts: (id) => ipcRenderer.invoke(CH.ACCOUNTS_LIST, { id }),
    makeInvite: (id, role, name) => ipcRenderer.invoke(CH.ACCOUNTS_INVITE, { id, role, name }),
    withdrawInvite: (id, invite) => ipcRenderer.invoke(CH.ACCOUNTS_WITHDRAW, { id, invite }),
    changeAccount: (id, account, changes) => ipcRenderer.invoke(CH.ACCOUNTS_CHANGE, { id, account, changes }),
    removeAccount: (id, account, you) => ipcRenderer.invoke(CH.ACCOUNTS_REMOVE, { id, account, you }),
    onAskSignIn: (callback) => on(CH.ACCOUNT_ASK, callback),
    onAskSignInOver: (callback) => on(CH.ACCOUNT_ASK_OVER, callback),
    // Settings > Network and the bottom bar: main holds the adapter, and asks the network service which there are. The page holds neither.
    watchNetwork: (on) => ipcRenderer.invoke(CH.NETWORK_WATCH, { on }),
    setNetworkInterface: (name) => ipcRenderer.invoke(CH.NETWORK_SET_INTERFACE, { name }),
    checkExternalIp: () => ipcRenderer.invoke(CH.NETWORK_CHECK_IP),
    onNetworkChanged: (callback) => on(CH.NETWORK_CHANGED, callback),
});
