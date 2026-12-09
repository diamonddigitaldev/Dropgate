# Browser Usage

For browser environments, you can use the IIFE bundle, `dist/index.browser.js` in the package, which defines the global `DropgateCore`:

```html
<script src="/path/to/index.browser.js"></script>
<script>
  const { DropgateClient } = DropgateCore;
  const client = new DropgateClient({ server: location.origin });
  // ...
</script>
```

Or as an ES module, `dist/index.js` (the Dropgate Server's Web UI serves this one as `/js/dropgate-core.js`):

```html
<script type="module">
  import { DropgateClient } from '/path/to/index.js';
  const client = new DropgateClient({ server: location.origin });
  // ...
</script>
```

A page served over plain HTTP from another machine (such as `http://192.168.1.10`) isn't a secure context: browsers give it no Web Crypto, so core encrypts there with its own JavaScript crypto ([Crypto](crypto.md)), but its connection to the server isn't secure. Core refuses such a server unless the client is made with `allowInsecure: true` ([Insecure Servers](api-reference.md#insecure-servers)). `http://localhost`, `http://127.0.0.1` and `http://[::1]` are secure contexts, and need no opt-in.

Such a page also can't write to disk as bytes arrive, so whatever it receives is kept whole in memory. There, core receives at most 1 GB (10⁹ bytes, `INSECURE_RECEIVE_LIMIT`), or less with the client's `insecureReceiveLimit`. A hosted download over it is refused from its metadata, before any of its content is asked for; a direct receive over it is refused as its list of files comes in (`offer()` says `tooLarge: true`), and the sender is told why. Both end `RECEIVE_TOO_LARGE`, "Without HTTPS, a browser can take up to 1 GB." ([The Receive Limit](api-reference.md#the-receive-limit)). A secure page has no such limit.

Under the limit, an encrypted hosted download on such a page comes in windows of about 16 MiB, one after another under its lease, so the page never holds much more than one window of what's still to be opened ([The Receive Limit](api-reference.md#the-receive-limit)).

## The Crypto Worker

On a page with no Web Crypto, core's JavaScript crypto seals, opens and hashes each chunk, and a ZIP download works out its CRC-32s, on the page's thread, which can freeze a phone's page for seconds a chunk. Serve core's worker script beside the bundle and name it with `cryptoWorker`, and core does that work in a worker ([The Crypto Worker](api-reference.md#the-crypto-worker)):

```html
<script type="module">
  import { DropgateClient } from '/js/dropgate-core.js';
  const client = new DropgateClient({ server: location.origin, allowInsecure: true, cryptoWorker: '/js/dropgate-core-worker.js' });
</script>
```

* **The script** is `dist/dropgate-core-worker.js` in the package: a classic worker script, so `new Worker(url)` starts it in every browser, holding `@noble`'s AES-GCM and SHA-256 and nothing else of core. The package exports it as `@dropgate/core/worker`, so a bundler can give you its URL (in Vite, `import cryptoWorker from '@dropgate/core/worker?url'`). Serve it from your own site; a worker can't be loaded from another origin. The Dropgate Server's Web UI serves it as `/js/dropgate-core-worker.js`.
* **Your Content Security Policy** must allow it: `worker-src 'self'` (the Dropgate Server sends `worker-src 'self' blob:`). With no `worker-src`, `child-src` applies, then `script-src`, then `default-src`.
* **If it isn't there,** or the policy blocks it, core does the work on the page's thread, with a turn for the page between chunks: slower to paint, never wrong.
