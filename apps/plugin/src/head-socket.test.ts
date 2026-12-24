import { beforeEach, expect, test } from "bun:test";
import { WS_PING, WS_PONG, WS_PROTOCOL } from "@privatesync/protocol";
import { HeadSocket, type SocketLike } from "./head-socket.ts";
import { ManualClock } from "./sync/testing/manual-clock.ts";

class FakeSocket implements SocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  // Test helpers: what the server or network does.
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  message(data: unknown) {
    this.onmessage?.({ data });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
}

let clock: ManualClock;
let sockets: FakeSocket[];
let heads: number[];
let hs: HeadSocket;

beforeEach(() => {
  clock = new ManualClock();
  sockets = [];
  heads = [];
  hs = new HeadSocket({
    url: "wss://s.test/v1/vaults/v/ws",
    deviceToken: "tok",
    onHead: (h) => heads.push(h),
    clock,
    connect: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s;
    },
  });
});

const last = () => sockets.at(-1)!;

test("connects with the token as a subprotocol and reports heads", () => {
  hs.start();
  expect(sockets).toHaveLength(1);
  expect(last().url).toBe("wss://s.test/v1/vaults/v/ws");
  expect(last().protocols).toEqual([WS_PROTOCOL, "r2os.token.tok"]);
  last().open();
  expect(hs.connected).toBe(true);
  last().message('{"head":4}');
  last().message(WS_PONG);
  last().message("not json");
  last().message('{"head":-1}');
  last().message(new Uint8Array([1]));
  expect(heads).toEqual([4]);
});

test("reconnects with exponential backoff, reset by a successful open", async () => {
  hs.start();
  last().drop();
  await clock.advance(999);
  expect(sockets).toHaveLength(1);
  await clock.advance(1);
  expect(sockets).toHaveLength(2);
  last().drop();
  await clock.advance(1999);
  expect(sockets).toHaveLength(2);
  await clock.advance(1);
  expect(sockets).toHaveLength(3);
  last().open();
  last().drop();
  await clock.advance(1000);
  expect(sockets).toHaveLength(4);
});

test("backoff is capped", async () => {
  hs.start();
  for (let i = 0; i < 10; i++) {
    last().drop();
    await clock.advance(60_000);
  }
  const n = sockets.length;
  last().drop();
  await clock.advance(60_000);
  expect(sockets.length).toBe(n + 1);
});

test("pings while open", async () => {
  hs.start();
  last().open();
  await clock.advance(30_000);
  await clock.advance(30_000);
  expect(last().sent).toEqual([WS_PING, WS_PING]);
});

test("stop closes and does not reconnect", async () => {
  hs.start();
  last().open();
  hs.stop();
  expect(last().closed).toBe(true);
  await clock.advance(120_000);
  expect(sockets).toHaveLength(1);
  expect(clock.pendingTimers).toBe(0);
});

test("wake reconnects at once if the socket is down, and not if it is up", async () => {
  hs.start();
  last().drop();
  hs.wake();
  expect(sockets).toHaveLength(2);
  last().open();
  hs.wake();
  expect(sockets).toHaveLength(2);
});

test("wake replaces an open socket that has gone quiet, as after a long suspend", async () => {
  hs.start();
  last().open();
  // Pongs keep it fresh.
  await clock.advance(30_000);
  last().message(WS_PONG);
  await clock.advance(30_000);
  hs.wake();
  expect(sockets).toHaveLength(1);
  // Suspended: still "open", but nothing comes back for two ping intervals.
  await clock.advance(60_000);
  expect(last().readyState).toBe(1);
  hs.wake();
  expect(sockets).toHaveLength(2);
  expect(sockets[0]!.closed).toBe(true);
});
