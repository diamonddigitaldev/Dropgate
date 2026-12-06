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
