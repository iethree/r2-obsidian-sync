// The real Worker, in process: the entry point's `fetch` with the real
// AccountDO and VaultDO classes. `cloudflare:workers` is replaced by a
// minimal base class, Durable Object storage by `bun:sqlite` and R2 by the
// Worker tests' in-memory bucket (plan §5.2), the same way
// apps/worker/src/index.test.ts runs them.

import { mock } from "bun:test";
import {
  fetchTransport,
  type HttpTransport,
} from "../../../apps/plugin/src/sync/http-api.ts";
import type { Env } from "../../../apps/worker/src/env.ts";
import { MemoryBucket } from "../../../apps/worker/src/memory-bucket.test-helpers.ts";
import { fakeDurableObjectStorage } from "../../../apps/worker/src/sqlite.test-helpers.ts";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}));

// VaultDO registers a keep-alive auto-response in its constructor.
Object.assign(globalThis, {
  WebSocketRequestResponsePair: class {
    constructor(
      readonly request: string,
      readonly response: string,
    ) {}
  },
});

const {
  default: worker,
  AccountDO,
  VaultDO,
} = await import("../../../apps/worker/src/index.ts");

type AccountObject = InstanceType<typeof AccountDO>;
type VaultObject = InstanceType<typeof VaultDO>;

/** The parts of `DurableObjectState` the classes use, minus WebSockets. */
function fakeState() {
  return {
    storage: fakeDurableObjectStorage(),
    acceptWebSocket() {
      throw new Error("the e2e tests do not open WebSockets");
    },
    getWebSockets: () => [],
    setWebSocketAutoResponse() {},
  } as unknown as DurableObjectState;
}

export const ADMIN_SECRET = "e2e admin secret";
export const BASE_URL = "https://sync.e2e.test";

/** One request the Worker served. */
export interface LoggedRequest {
  method: string;
  /** Path and query, for example `/v1/vaults/v/commits?after=0`. */
  path: string;
  /** The bearer token, if any. */
  token: string | null;
  status: number;
}

/** A fresh deployment: one account, an empty bucket, no vaults. */
export class InProcessWorker {
  readonly bucket = new MemoryBucket(1000, () => new Date());
  readonly env: Env;
  readonly requests: LoggedRequest[] = [];
  /**
   * Runs before each request reaches the Worker, so a test can slip other
   * requests in at an exact point. Requests it makes go through it too.
   */
  beforeFetch: ((request: Request) => Promise<void>) | undefined;
  private account: AccountObject | undefined;
  private readonly vaults = new Map<string, VaultObject>();

  constructor() {
    const env = { ADMIN_SECRET } as Env;
    env.ACCOUNT = {
      getByName: (name: string) => {
        if (name !== "account") throw new Error(`unexpected account ${name}`);
        this.account ??= new AccountDO(fakeState(), env);
        return this.account;
      },
    } as unknown as Env["ACCOUNT"];
    env.VAULT = {
      getByName: (name: string) => {
        let vault = this.vaults.get(name);
        if (!vault) {
          vault = new VaultDO(fakeState(), env);
          this.vaults.set(name, vault);
        }
        return vault;
      },
    } as unknown as Env["VAULT"];
    env.BUCKET = this.bucket as unknown as R2Bucket;
    this.env = env;
  }

  /** Runs `request` through the Worker's fetch handler. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const auth = request.headers.get("Authorization");
    await this.beforeFetch?.(request);
    const response = await worker.fetch(request, this.env);
    this.requests.push({
      method: request.method,
      path: url.pathname + url.search,
      token: auth?.replace(/^Bearer /, "") ?? null,
      status: response.status,
    });
    return response;
  }

  /** An `HttpApiClient` transport that calls {@link fetch}: no network. */
  transport(): HttpTransport {
    return fetchTransport((url, init) => this.fetch(new Request(url, init)));
  }

  /** The vault's head, read from its VaultDO. */
  async head(vaultId: string): Promise<number> {
    const vault = this.vaults.get(vaultId);
    return vault ? (await vault.state()).head : 0;
  }
}
