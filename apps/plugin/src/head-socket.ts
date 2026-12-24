// The WebSocket that tells the plugin when a vault's head moves (plan §5.1,
// §6.3). It reconnects with backoff, and pings so idle proxies and phones keep
// it open. The device token travels as a subprotocol (`wsProtocols`), since a
// browser WebSocket cannot set `Authorization`.

import {
  HeadMessage,
  WS_PING,
  WS_PONG,
  wsProtocols,
} from "@privatesync/protocol";
import { type Clock, systemClock } from "./sync/types.ts";

/** The part of the WebSocket API this module uses. */
export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  readonly readyState: number;
  send(data: string): void;
  close(): void;
}

export type SocketFactory = (url: string, protocols: string[]) => SocketLike;

const OPEN = 1;

export interface HeadSocketOptions {
  url: string;
  deviceToken: string;
  onHead: (head: number) => void;
  /** Default: `new WebSocket(url, protocols)`. */
  connect?: SocketFactory;
  clock?: Clock;
  /** First reconnect delay; doubles up to `maxDelayMs`. Default 1 s. */
  minDelayMs?: number;
  /** Default 60 s. */
  maxDelayMs?: number;
  /** How often to ping while open. Default 30 s. */
  pingMs?: number;
}

export class HeadSocket {
  private socket: SocketLike | null = null;
  private stopped = true;
  private delay: number;
  private reconnectTimer: unknown = null;
  private pingTimer: unknown = null;
  /** When the socket last opened or got a message. */
  private lastHeard = 0;
  private readonly clock: Clock;
  private readonly connectFn: SocketFactory;

  constructor(private readonly o: HeadSocketOptions) {
    this.clock = o.clock ?? systemClock;
    this.connectFn =
      o.connect ??
      ((url, protocols) => new WebSocket(url, protocols) as SocketLike);
    this.delay = o.minDelayMs ?? 1000;
  }

  get connected(): boolean {
    return this.socket?.readyState === OPEN;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onclose = s.onmessage = s.onerror = s.onopen = null;
      s.close();
    }
  }

  /**
   * Reconnects now unless the socket is open and alive, for example when the
   * app returns to the foreground after the OS dropped the connection. A
   * phone that suspends the app can leave a socket that still reads as open
   * but is dead, so an open socket that has not heard from the server (a
   * message or a pong) for two ping intervals is replaced too.
   */
  wake(): void {
    if (this.stopped) return;
    const fresh =
      this.clock.now() - this.lastHeard < 2 * (this.o.pingMs ?? 30_000);
    if (this.connected && fresh) return;
    this.stop();
    this.delay = this.o.minDelayMs ?? 1000;
    this.start();
  }

  private open(): void {
    let s: SocketLike;
    try {
      s = this.connectFn(this.o.url, wsProtocols(this.o.deviceToken));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = s;
    s.onopen = () => {
      this.lastHeard = this.clock.now();
      this.delay = this.o.minDelayMs ?? 1000;
      this.schedulePing();
    };
    s.onmessage = (ev) => {
      this.lastHeard = this.clock.now();
      if (typeof ev.data !== "string" || ev.data === WS_PONG) return;
      let head: number;
      try {
        head = HeadMessage.parse(JSON.parse(ev.data)).head;
      } catch {
        return; // Not a head message; ignore it.
      }
      this.o.onHead(head);
    };
    s.onerror = () => {
      // `onclose` follows and reconnects.
    };
    s.onclose = () => {
      if (this.socket !== s) return;
      this.socket = null;
      this.clearTimers();
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = this.delay;
    this.delay = Math.min(delay * 2, this.o.maxDelayMs ?? 60_000);
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.open();
    }, delay);
  }

  private schedulePing(): void {
    this.pingTimer = this.clock.setTimeout(() => {
      this.pingTimer = null;
      if (this.connected) {
        this.socket!.send(WS_PING);
        this.schedulePing();
      }
    }, this.o.pingMs ?? 30_000);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null)
      this.clock.clearTimeout(this.reconnectTimer);
    if (this.pingTimer !== null) this.clock.clearTimeout(this.pingTimer);
    this.reconnectTimer = this.pingTimer = null;
  }
}
