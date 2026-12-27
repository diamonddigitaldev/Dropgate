// A direct transfer in a process of its own, for tests/killed.test.ts to kill
// part-way: core's build (dist/), on node-datachannel, through the test's
// server, with a 10-second reconnect window. `send` sends 64 MiB of zeros and
// prints its link; `receive <link>` takes them into memory, slowly. Each
// prints how many bytes have moved and its status, a line of JSON at a time,
// and the error if it fails, then ends.
import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { DropgateClient } from '../../dist/index.js';

const [role, server, link] = process.argv.slice(2);
const client = new DropgateClient({ server, RTCPeerConnection, direct: { reconnectWindowMs: 10_000 } });
const say = (what) => process.stdout.write(`${JSON.stringify(what)}\n`);
const SIZE = 64 * 1048576;
/** It never should end before it's killed: what it ended as, then out. */
const ended = (result) => {
  console.error(`The transfer ended ${result.status}: ${result.error?.stack ?? 'no error'}`);
  process.exitCode = 1;
  setImmediate(() => process.exit());
};

if (role === 'send') {
  const send = await client.direct.send({ files: { name: 'killed.bin', size: SIZE, type: '', read: async (start, end) => new Uint8Array(end - start) } });
  say({ link: send.share().link });
  setInterval(() => say({ moved: send.snapshot.processedBytes, status: send.snapshot.status }), 100);
  ended(await send.result);
} else {
  const receive = await client.direct.receive({ link });
  say({ status: receive.snapshot.status });
  await receive.offer();
  const sink = {
    write: () => new Promise((resolve) => { setTimeout(resolve, 20); }),
    close: async () => undefined,
    abort: () => undefined,
  };
  await receive.accept({ sink });
  setInterval(() => say({ moved: receive.snapshot.processedBytes, status: receive.snapshot.status }), 100);
  ended(await receive.result);
}
