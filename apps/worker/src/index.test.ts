// Runs the Worker entry point and the real AccountDO class, with
// `cloudflare:workers` replaced by a minimal base class and DO storage by
// `bun:sqlite`. Covers the wiring the other tests fake.

import { expect, mock, test } from "bun:test";
import { EnrollResponse, GetKeyringResponse, routes } from "@r2os/protocol";
import type { Env } from "./env.ts";
import { fakeDurableObjectStorage } from "./sqlite.test-helpers.ts";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}));

const { default: worker, AccountDO } = await import("./index.ts");

function makeEnv(adminSecret: string): Env {
  const ctx = { storage: fakeDurableObjectStorage() };
  let account: InstanceType<typeof AccountDO> | undefined;
  const env = { ADMIN_SECRET: adminSecret } as Env;
  env.ACCOUNT = {
    getByName(name: string) {
      expect(name).toBe("account");
      account ??= new AccountDO(ctx as unknown as DurableObjectState, env);
      return account;
    },
  } as unknown as Env["ACCOUNT"];
  return env;
}

test("enrols and authenticates through AccountDO", async () => {
  const env = makeEnv("s3cret");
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
  });

  const denied = await worker.fetch(
    new Request(base + routes.keyring(), {
      headers: { Authorization: "Bearer nope" },
    }),
    env,
  );
  expect(denied.status).toBe(401);
});
