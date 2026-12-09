// The crypto worker's script: dist/dropgate-core-worker.js, a classic worker
// (tsup.config.ts), so `new Worker(url)` starts it in every engine. It holds
// @noble's AES-256-GCM and SHA-256 and this loop, nothing else of core. A
// client given `cryptoWorker` sends it every hosted object chunk to seal or
// open, and every upload chunk to hash, while it uses @noble
// (src/crypto/chunk-cipher.ts).
import { answerChunk, type ChunkRequest } from './crypto/chunk-worker.js';

interface WorkerScope {
  onmessage: ((event: { data: ChunkRequest }) => void) | null;
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (event) => {
  const { reply, transfer } = answerChunk(event.data);
  scope.postMessage(reply, transfer);
};
