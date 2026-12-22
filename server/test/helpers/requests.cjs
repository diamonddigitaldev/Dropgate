// Test-only preload: writes down every request that reaches the server, so a
// test can check what the server was sent, whatever the browser did first.
//
// Each request's method, URL and headers are written the moment it arrives, and
// each piece of its body as the server receives it, before any handler sees
// them. WebSocket upgrades are written the same way. Once the server is done with
// a request, what it answered is written too. Everything goes to requests.jsonl
// in the working directory, one JSON object per line:
//   { n, at, method, url, headers, source }   when request n arrives, with the
//                                     address its connection came from;
//   { n, body }                       for each piece of its body, in base64;
//   { n, at, status, finished }       when its response closes: the status sent
//                                     (null if the server never began answering),
//                                     and whether all of the answer was sent (false
//                                     if the connection closed first). Not for upgrades.
// `at` is the time in ms since 1970, from the real clock even when the test
// clock (clock.cjs) has moved Date.now(), so it lines up with the test's own times.
// With DROPGATE_TEST_REQUEST_BODIES=0 (the harness's { requestBodies: false }),
// no body is written down.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const LOG = path.join(process.cwd(), 'requests.jsonl');
const BODIES = process.env.DROPGATE_TEST_REQUEST_BODIES !== '0';
// Kept open: opening it for every piece held a large upload up for seconds, as Firefox sends its body in small ones.
const log = fs.openSync(LOG, 'w');

const write = (entry) => fs.writeSync(log, `${JSON.stringify(entry)}\n`);
const now = () => Math.round(performance.timeOrigin + performance.now());
let count = 0;

const realEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function emit(event, req, ...rest) {
    if (event === 'request' || event === 'upgrade') {
        const n = ++count;
        write({ n, at: now(), method: req.method, url: req.url, headers: req.headers, source: req.socket?.remoteAddress ?? null });
        // The body arrives after this event, and push() is how it reaches the request stream.
        if (BODIES) {
            const realPush = req.push;
            req.push = function push(chunk, encoding) {
                if (chunk && chunk.length) write({ n, body: Buffer.from(chunk, encoding).toString('base64') });
                return realPush.call(this, chunk, encoding);
            };
        }
        if (event === 'request') {
            const [res] = rest;
            res.once('close', () => write({ n, at: now(), status: res.headersSent ? res.statusCode : null, finished: res.writableFinished }));
        }
    }
    return realEmit.call(this, event, req, ...rest);
};
