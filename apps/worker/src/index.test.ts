// Runs the Worker entry point and the real AccountDO and VaultDO classes,
// with `cloudflare:workers` replaced by a minimal base class, DO storage by
// `bun:sqlite`, R2 by an in-memory bucket and the WebSocket globals by fakes.
// Covers the wiring the other tests fake.

import { expect, mock, test } from "bun:test";
import {
  EnrollResponse,
  GetKeyringResponse,
  HeadMessage,
  PushCommitResponse,
  WS_PING,
  WS_PONG,
  WS_PROTOCOL,
  routes,
  wsProtocols,
} from "@privatesync/protocol";
import type { Env } from "./env.ts";
import { vaultRecord } from "./fixtures.test-helpers.ts";
import { MemoryBucket } from "./memory-bucket.test-helpers.ts";
import { fakeDurableObjectStorage } from "./sqlite.test-helpers.ts";

/** One end of a fake `WebSocketPair`; records what is sent on it. */
class FakeSocket {
  readonly sent: string[] = [];
  send(message: string) {
    this.sent.push(message);
  }
}

Object.assign(globalThis, {
  WebSocketPair: class {
    0 = new FakeSocket();
    1 = new FakeSocket();
  },
  WebSocketRequestResponsePair: class {
    constructor(
      readonly request: string,
      readonly response: string,
    ) {}
  },
});

/** The parts of `DurableObjectState` the classes use. */
function fakeState() {
  const sockets: FakeSocket[] = [];
  return {
    storage: fakeDurableObjectStorage(),
    sockets,
    autoResponse: undefined as unknown,
    acceptWebSocket(ws: FakeSocket) {
      sockets.push(ws);
    },
    getWebSockets: () => sockets,
    setWebSocketAutoResponse(pair: unknown) {
      this.autoResponse = pair;
    },
  };
}

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}));

const { default: worker, AccountDO, VaultDO } = await import("./index.ts");

function makeEnv(adminSecret: string) {
  const ctx = fakeState();
  let account: InstanceType<typeof AccountDO> | undefined;
  const vaults = new Map<
    string,
    { ctx: ReturnType<typeof fakeState>; vault: InstanceType<typeof VaultDO> }
  >();
  const env = { ADMIN_SECRET: adminSecret } as Env;
  env.ACCOUNT = {
    getByName(name: string) {
      expect(name).toBe("account");
      account ??= new AccountDO(ctx as unknown as DurableObjectState, env);
      return account;
    },
  } as unknown as Env["ACCOUNT"];
  env.VAULT = {
    getByName(name: string) {
      let entry = vaults.get(name);
      if (!entry) {
        const vaultCtx = fakeState();
        const vault = new VaultDO(
          vaultCtx as unknown as DurableObjectState,
          env,
        );
        entry = { ctx: vaultCtx, vault };
        vaults.set(name, entry);
      }
      return entry.vault;
    },
  } as unknown as Env["VAULT"];
  env.BUCKET = new MemoryBucket() as unknown as R2Bucket;
  return { env, vaults };
}

test("enrols and authenticates through AccountDO", async () => {
  const { env } = makeEnv("s3cret");
  const base = "https://sync.example.test";

  const enroll = await worker.fetch(
    new Request(base + routes.enroll(), {
      method: "POST",
      body: JSON.stringify({ kind: "admin", adminSecret: "s3cret" }),
    }),
    env,
  );
  expect(enroll.status).toBe(201);
  const { deviceToken } = EnrollResponse.parse(await enroll.json());

  const keyring = await worker.fetch(
    new Request(base + routes.keyring(), {
      headers: { Authorization: `Bearer ${deviceToken}` },
    }),
    env,
  );
  expect(keyring.status).toBe(200);
  expect(GetKeyringResponse.parse(await keyring.json())).toEqual({
    version: 0,
    keyring: null,
    managementKeySet: false,
  });

  const denied = await worker.fetch(
    new Request(base + routes.keyring(), {
      headers: { Authorization: "Bearer nope" },
    }),
    env,
  );
  expect(denied.status).toBe(401);
});

test("VaultDO sends {head} on connect and after each commit", async () => {
  const { env, vaults } = makeEnv("s3cret");
  const base = "https://sync.example.test";
  const vaultId = "vault_0123456789";

  const enroll = await worker.fetch(
    new Request(base + routes.enroll(), {
      method: "POST",
      body: JSON.stringify({ kind: "admin", adminSecret: "s3cret" }),
    }),
    env,
  );
  const { deviceToken } = EnrollResponse.parse(await enroll.json());
  const auth = { Authorization: `Bearer ${deviceToken}` };
  const created = await worker.fetch(
    new Request(base + routes.vaults(), {
      method: "POST",
      headers: auth,
      body: JSON.stringify(vaultRecord(vaultId)),
    }),
    env,
  );
  expect(created.status).toBe(201);

  async function connect() {
    const response = await worker.fetch(
      new Request(base + routes.ws(vaultId), {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": wsProtocols(deviceToken).join(", "),
        },
      }),
      env,
    );
    expect(response.status).toBe(101);
    expect(response.headers.get("Sec-WebSocket-Protocol")).toBe(WS_PROTOCOL);
  }
  await connect();
  await connect();

  const { ctx } = vaults.get(vaultId)!;
  expect(ctx.autoResponse).toEqual({ request: WS_PING, response: WS_PONG });
  const heads = () =>
    ctx.sockets.map((ws) =>
      ws.sent.map((m) => HeadMessage.parse(JSON.parse(m))),
    );
  expect(heads()).toEqual([[{ head: 0 }], [{ head: 0 }]]);

  async function push(baseSeq: number) {
    return worker.fetch(
      new Request(base + routes.commits(vaultId), {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ baseSeq, payload: "AAAA" }),
      }),
      env,
    );
  }
  const pushed = await push(0);
  expect(pushed.status).toBe(201);
  expect(PushCommitResponse.parse(await pushed.json())).toEqual({ seq: 1 });
  expect((await push(0)).status).toBe(409);
  expect(heads()).toEqual([
    [{ head: 0 }, { head: 1 }],
    [{ head: 0 }, { head: 1 }],
  ]);

  const chunk = "a".repeat(52);
  const put = await worker.fetch(
    new Request(base + routes.chunk(vaultId, chunk), {
      method: "PUT",
      headers: auth,
      body: "ciphertext",
    }),
    env,
  );
  expect(put.status).toBe(201);
});
