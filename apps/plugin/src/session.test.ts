import { beforeEach, describe, expect, test } from "bun:test";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import {
  type HeadNotifier,
  SyncSession,
  type SyncSessionOptions,
} from "./session.ts";
import type { ApiClient } from "./sync/api.ts";
import { SyncEngine, type SyncEvent } from "./sync/engine.ts";
import { MemoryIndexStore } from "./sync/index-store.ts";
import { TestDevice } from "./sync/testing/device.ts";
import { FakeServer } from "./sync/testing/fake-server.ts";
import { ManualClock } from "./sync/testing/manual-clock.ts";
import { MemoryVault } from "./sync/testing/memory-vault.ts";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { HttpApiClient } from "./sync/http-api.ts";
import {
  type AbandonableTransport,
  NetworkError,
  requestUrlTransport,
  toArrayBuffer,
} from "./transport.ts";

const vaultId = "vault_0123456789";
let keys: VaultSubkeys;
let clock: ManualClock;
let server: FakeServer;

beforeEach(() => {
  keys = deriveVaultSubkeys(generateVaultKey());
  clock = new ManualClock();
  server = new FakeServer(clock);
});

class FakeNotifier implements HeadNotifier {
  log: string[] = [];
  start() {
    this.log.push("start");
  }
  stop() {
    this.log.push("stop");
  }
  wake() {
    this.log.push("wake");
  }
}

interface Harness {
  vault: MemoryVault;
  session: SyncSession;
  socket: FakeNotifier;
  events: SyncEvent[];
  changes: () => number;
  /** Waits for forwarded vault events and engine work. */
  settle: () => Promise<void>;
  /** Writes a file without the session hearing about it. */
  writeSilently: (path: string, text: string) => Promise<void>;
}

async function harness(
  options: {
    vault?: MemoryVault;
    api?: ApiClient;
    deviceId?: string;
    session?: Partial<SyncSessionOptions>;
  } = {},
): Promise<Harness> {
  const vault = options.vault ?? new MemoryVault(clock);
  const deviceId = options.deviceId ?? "device-A0000";
  const engine = await SyncEngine.open({
    vaultId,
    deviceId,
    keys,
    vault,
    api: options.api ?? server.client(deviceId),
    index: new MemoryIndexStore(),
    clock,
    isExcluded: (p) => p.startsWith(".obsidian/plugins/privatesync/"),
  });
  const socket = new FakeNotifier();
  const events: SyncEvent[] = [];
  let changes = 0;
  const session = new SyncSession({
    engine,
    socket,
    onEvent: (e) => events.push(e),
    onChange: () => changes++,
    ...options.session,
  });
  const inflight = new Set<Promise<void>>();
  // Forward vault events the way main.ts forwards Obsidian's.
  let muted = false;
  vault.on((e) => {
    if (muted) return;
    const p =
      e.type === "change"
        ? session.fileChanged(e.path)
        : session.fileRenamed(e.from, e.to);
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  });
  const settle = async () => {
    while (inflight.size > 0) await Promise.all(inflight);
    await engine.idle().catch(() => {});
  };
  const writeSilently = async (path: string, text: string) => {
    muted = true;
    try {
      await vault.writeText(path, text);
    } finally {
      muted = false;
    }
  };
  return {
    vault,
    session,
    socket,
    events,
    changes: () => changes,
    settle,
    writeSilently,
  };
}

async function otherDevice(): Promise<TestDevice> {
  return TestDevice.create({
    server,
    vaultId,
    deviceId: "device-B0000",
    keys,
    clock,
  });
}

test("pokes cleanup after a sync that worked, in the foreground only", async () => {
  const log: string[] = [];
  const cleanup = {
    poke: () => void log.push("poke"),
    stop: () => void log.push("stop"),
  };
  const api = server.client("device-A0000");
  let offline = false;
  const h = await harness({
    api: {
      ...api,
      listCommits: async (...args) => {
        if (offline) throw new Error("offline");
        return api.listCommits(...args);
      },
    },
    session: { cleanup },
  });
  await h.session.start();
  await h.settle();
  expect(log.length).toBeGreaterThan(0);
  expect(new Set(log)).toEqual(new Set(["poke"]));

  log.length = 0;
  offline = true;
  await h.session.tick();
  expect(log).toEqual([]);

  offline = false;
  await h.session.hidden();
  await h.settle();
  expect(log).toEqual([]);

  await h.session.visible();
  await h.settle();
  expect(log).toContain("poke");

  log.length = 0;
  h.session.stop();
  await h.settle();
  expect(log).toEqual(["stop"]);
});

describe("start", () => {
  test("starts the socket and pushes files made while not watching", async () => {
    const vault = new MemoryVault(clock);
    await vault.writeText("old.md", "made offline");
    await vault.writeText(".obsidian/plugins/privatesync/data.json", "token");
    const h = await harness({ vault });
    await h.session.start();
    expect(h.socket.log).toEqual(["start"]);
    expect(server.head(vaultId)).toBe(1);
    const b = await otherDevice();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "old.md": "made offline" });
    expect(h.session.problem).toBeNull();
    expect(h.session.busy).toBe(false);
  });
});

describe("watcher", () => {
  test("a change is pushed after the debounce, and status updates", async () => {
    const h = await harness();
    await h.session.start();
    const before = h.changes();
    await h.vault.writeText("a.md", "hello");
    await h.settle();
    expect(h.session.pending).toBe(1);
    expect(h.changes()).toBeGreaterThan(before);
    await clock.advance(1999);
    await h.settle();
    expect(server.head(vaultId)).toBe(0);
    await clock.advance(1);
    await h.settle();
    expect(server.head(vaultId)).toBe(1);
    expect(h.session.pending).toBe(0);
    expect(h.events.some((e) => e.type === "pushed")).toBe(true);
  });

  test("renames are forwarded", async () => {
    const h = await harness();
    await h.vault.writeText("a.md", "x");
    await h.settle();
    await h.session.flush();
    await h.vault.rename("a.md", "b.md");
    await h.settle();
    await h.session.flush();
    const b = await otherDevice();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "b.md": "x" });
  });

  test("hidden flushes at once, without waiting for the debounce", async () => {
    const h = await harness();
    await h.vault.writeText("a.md", "x");
    await h.settle();
    await h.session.hidden();
    expect(server.head(vaultId)).toBe(1);
  });

  test("a folder change scans for anything missed", async () => {
    const h = await harness();
    await h.session.start();
    await h.writeSilently("folder/quiet.md", "q");
    await h.session.folderChanged();
    expect(h.session.pending).toBe(1);
  });
});

describe("pull triggers", () => {
  test("a head notification pulls the other device's commit", async () => {
    const h = await harness();
    await h.session.start();
    const b = await otherDevice();
    await b.write("from-b.md", "hi");
    await b.settle();
    await b.engine.flush();
    h.session.onHead(server.head(vaultId));
    await h.settle();
    await h.session.pull();
    expect(h.vault.text("from-b.md")).toBe("hi");
  });

  test("a head equal to lastSeq does not pull", async () => {
    const h = await harness();
    await h.session.start();
    const n = server.stats.listCommits;
    h.session.onHead(0);
    await h.settle();
    expect(server.stats.listCommits).toBe(n);
  });

  test("concurrent pulls are joined", async () => {
    const h = await harness();
    const n = server.stats.listCommits;
    await Promise.all([h.session.pull(), h.session.pull(), h.session.pull()]);
    expect(server.stats.listCommits).toBe(n + 1);
  });

  test("visible wakes the socket and pulls", async () => {
    const h = await harness();
    const b = await otherDevice();
    await b.write("x.md", "x");
    await b.settle();
    await b.engine.flush();
    await h.session.visible();
    expect(h.socket.log).toContain("wake");
    expect(h.vault.text("x.md")).toBe("x");
  });

  test("visible pushes what a background flush could not, without waiting for the retry", async () => {
    // The OS cuts the network as the app goes to the background.
    let down = false;
    const base = server.client("device-A0000");
    const api: ApiClient = {
      ...base,
      missingChunks: async (...args) => {
        if (down) throw new NetworkError(new Error("suspended"));
        return base.missingChunks(...args);
      },
    };
    const h = await harness({ api });
    await h.session.start();
    await h.vault.writeText("a.md", "typed before leaving");
    await h.settle();
    down = true;
    await h.session.hidden();
    expect(h.session.problem?.kind).toBe("offline");
    expect(h.session.pending).toBe(1);
    // Back in the foreground, well before the engine's 30 s retry.
    down = false;
    await clock.advance(1000);
    await h.session.visible();
    expect(server.head(vaultId)).toBe(1);
    expect(h.session.pending).toBe(0);
    expect(h.session.problem).toBeNull();
  });

  test("visible with nothing pending only pulls", async () => {
    const h = await harness();
    await h.session.start();
    const n = server.stats.missingChunks;
    await h.session.visible();
    expect(server.stats.missingChunks).toBe(n);
    expect(server.head(vaultId)).toBe(0);
  });

  test("tick pulls, and scans too when asked (config sync)", async () => {
    let scan = false;
    const h = await harness({ session: { scanOnTick: () => scan } });
    await h.session.start();
    // Vault events do not cover the config folder.
    await h.writeSilently(".obsidian/app.json", "{}");
    const n = server.stats.listCommits;
    await h.session.tick();
    expect(server.stats.listCommits).toBe(n + 1);
    expect(h.session.pending).toBe(0);
    scan = true;
    await h.session.tick();
    expect(h.session.pending).toBe(1);
  });
});

describe("failures", () => {
  test("a network failure reads as offline, and clears on success", async () => {
    let down = true;
    const base = server.client("device-A0000");
    const api: ApiClient = {
      ...base,
      listCommits: async (...args) => {
        if (down) throw new NetworkError(new Error("offline"));
        return base.listCommits(...args);
      },
    };
    const errors: unknown[] = [];
    const h = await harness({
      api,
      session: { onError: (e) => errors.push(e) },
    });
    await h.session.start();
    expect(h.session.problem?.kind).toBe("offline");
    expect(errors).toHaveLength(1);
    down = false;
    await h.session.pull();
    expect(h.session.problem).toBeNull();
  });

  test("a failed automatic push is reported through the engine's error event", async () => {
    let down = false;
    const base = server.client("device-A0000");
    const api: ApiClient = {
      ...base,
      missingChunks: async (...args) => {
        if (down) throw new NetworkError(new Error("offline"));
        return base.missingChunks(...args);
      },
    };
    const h = await harness({ api });
    await h.session.start();
    down = true;
    await h.vault.writeText("a.md", "x");
    await h.settle();
    await clock.advance(2000);
    await h.settle();
    expect(h.session.problem?.kind).toBe("offline");
    expect(h.session.pending).toBe(1);
  });

  test("a rollback stops syncing with an error", async () => {
    const h = await harness();
    await h.vault.writeText("a.md", "x");
    await h.settle();
    await h.session.flush();
    server.rollback(vaultId, 0);
    await h.session.pull();
    expect(h.session.problem?.kind).toBe("error");
    expect(h.events.some((e) => e.type === "rollback")).toBe(true);
  });
});

/**
 * The plugin's real transport over the fake server, except that while `hang`
 * is set, requests never get an answer (like one a phone suspended).
 */
function hangingApi(deviceId = "device-A0000") {
  const serve = server.transport();
  const state = { hang: false, hung: 0 };
  const requestUrl = async (
    req: RequestUrlParam,
  ): Promise<RequestUrlResponse> => {
    if (state.hang) {
      state.hung++;
      return new Promise(() => {});
    }
    const headers = { ...req.headers };
    if (req.contentType) headers["Content-Type"] = req.contentType;
    const body =
      req.body instanceof ArrayBuffer ? new Uint8Array(req.body) : req.body;
    const res = await serve({
      method: req.method as "GET",
      url: req.url,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    return {
      status: res.status,
      headers: {},
      arrayBuffer: toArrayBuffer(res.body),
      json: null,
      text: "",
    };
  };
  const transport: AbandonableTransport = requestUrlTransport(requestUrl, {
    clock,
  });
  const api = new HttpApiClient({
    baseUrl: "https://s.test",
    deviceToken: deviceId,
    transport,
  });
  return { state, transport, api };
}

/** Lets the engine run until `done` holds. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) {
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
  }
  expect(done()).toBe(true);
}

describe("hung requests", () => {
  test("a hung pull times out as offline, and the next sync succeeds", async () => {
    const { state, transport, api } = hangingApi();
    const h = await harness({
      api,
      session: { abandonRequests: () => transport.abandonPending() },
    });
    state.hang = true;
    let started = false;
    const start = h.session.start().then(() => (started = true));
    await until(() => state.hung > 0);
    expect(h.session.busy).toBe(true);
    await clock.advance(31_000);
    await start;
    expect(started).toBe(true);
    expect(h.session.problem?.kind).toBe("offline");
    expect(h.session.problem?.message).toContain("timed out");
    expect(h.session.busy).toBe(false);

    state.hang = false;
    const b = await otherDevice();
    await b.write("x.md", "x");
    await b.settle();
    await b.engine.flush();
    await h.session.syncNow();
    expect(h.session.problem).toBeNull();
    expect(h.vault.text("x.md")).toBe("x");
  });

  test("a hung upload times out, and the engine's retry pushes it", async () => {
    const { state, api } = hangingApi();
    const h = await harness({ api });
    await h.session.start();
    await h.vault.writeText("a.md", "typed");
    await h.settle();
    state.hang = true;
    await clock.advance(2000); // The debounce: the push starts and hangs.
    await until(() => state.hung > 0);
    // 30 s, plus a little for the request body.
    await clock.advance(31_000);
    await until(() => h.session.problem !== null);
    expect(h.session.problem?.kind).toBe("offline");
    expect(h.session.pending).toBe(1);

    state.hang = false;
    await clock.advance(30_000); // The engine's retry delay.
    await h.settle();
    expect(server.head(vaultId)).toBe(1);
    expect(h.session.pending).toBe(0);
    expect(h.session.problem).toBeNull();
  });

  test("visible after hidden abandons a background push that hung, and pushes at once", async () => {
    const { state, transport, api } = hangingApi();
    const h = await harness({
      api,
      session: { abandonRequests: () => transport.abandonPending() },
    });
    await h.session.start();
    await h.vault.writeText("a.md", "typed before leaving");
    await h.settle();
    state.hang = true;
    const hidden = h.session.hidden();
    await until(() => state.hung > 0);
    // Back in the foreground, long before any timeout.
    state.hang = false;
    await h.session.visible();
    await hidden;
    expect(server.head(vaultId)).toBe(1);
    expect(h.session.pending).toBe(0);
    expect(h.session.problem).toBeNull();
  });

  test("visible after hidden pulls again instead of joining a hung pull", async () => {
    const { state, transport, api } = hangingApi();
    const h = await harness({
      api,
      session: { abandonRequests: () => transport.abandonPending() },
    });
    await h.session.start();
    const b = await otherDevice();
    await b.write("x.md", "x");
    await b.settle();
    await b.engine.flush();
    state.hang = true;
    const tick = h.session.tick();
    await until(() => state.hung > 0);
    void h.session.hidden();
    state.hang = false;
    await h.session.visible();
    await tick;
    expect(h.vault.text("x.md")).toBe("x");
    expect(h.session.problem).toBeNull();
  });

  test("visible without hidden (back online) leaves pending requests alone", async () => {
    let abandoned = 0;
    const h = await harness({
      session: { abandonRequests: () => abandoned++ },
    });
    await h.session.start();
    await h.session.visible();
    expect(abandoned).toBe(0);
    await h.session.hidden();
    await h.session.visible();
    await h.session.visible();
    expect(abandoned).toBe(1);
  });
});

test("stop stops the socket and ignores later events", async () => {
  const h = await harness();
  await h.session.start();
  h.session.stop();
  expect(h.socket.log).toEqual(["start", "stop"]);
  await h.vault.writeText("a.md", "x");
  await h.settle();
  expect(h.session.pending).toBe(0);
  await h.session.pull();
  await h.session.syncNow();
  expect(server.head(vaultId)).toBe(0);
});
