import type { WebSocketClass, WebSocketLike } from '../../src/dgdtp/rendezvous.js';

// Rendezvous sockets a test controls, for core's suites over the real server:
// each client's sockets by label, any of them dropped (closed for real) or
// made stale (this side hears it close while the server still holds it), and
// labels whose new sockets can't reach the server for now.

/**
 * A rendezvous socket a test can drop (closed for real: the server hears it)
 * or make stale (this side hears it close, and sends and hears nothing more,
 * while the server still holds it, as after a network change it hasn't
 * noticed). What it sent is kept.
 */
export class TestSocket implements WebSocketLike {
  readonly label: string;
  readonly ws: WebSocket;
  readonly sent: Uint8Array[] = [];
  /** The real socket has closed: by either side, or by the server. */
  closed = false;
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
  #stale = false;

  constructor(label: string, url: string) {
    this.label = label;
    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';
    for (const type of ['open', 'message', 'close', 'error']) {
      this.ws.addEventListener(type, (event) => {
        if (type === 'close') this.closed = true;
        if (!this.#stale) this.#emit(type, event);
      });
    }
  }

  get binaryType(): string { return this.ws.binaryType; }
  set binaryType(value: string) { this.ws.binaryType = value as BinaryType; }
  get readyState(): number { return this.ws.readyState; }

  send(data: Uint8Array): void {
    if (this.#stale) return;
    this.sent.push(new Uint8Array(data));
    this.ws.send(data);
  }

  close(code?: number): void {
    if (!this.#stale) this.ws.close(code);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.#listeners.get(type);
    if (!set) this.#listeners.set(type, (set = new Set()));
    set.add(listener);
  }

  /** Closed for real, from this side: the server hears it. */
  drop(): void {
    this.ws.close();
  }

  /** This side hears it close; the server still holds it, and its pings are still answered. */
  goStale(): void {
    this.#stale = true;
    this.#emit('close', { code: 1006 });
  }

  #emit(type: string, event: unknown): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(event);
  }
}

/** Every socket a test's clients opened, by label, and labels whose new sockets can't reach the server for now. */
export class Sockets {
  readonly all: TestSocket[] = [];
  readonly blocked = new Set<string>();

  of(label: string): TestSocket[] {
    return this.all.filter((s) => s.label === label);
  }

  /** The WebSocket class for `label`'s client. */
  cls(label: string): WebSocketClass {
    const sockets = this;
    return class {
      constructor(url: string) {
        if (sockets.blocked.has(label)) throw new Error('The network is down.');
        const socket = new TestSocket(label, url);
        sockets.all.push(socket);
        return socket;
      }
    } as unknown as WebSocketClass;
  }
}

