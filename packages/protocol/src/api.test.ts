import { describe, expect, test } from "bun:test";
import {
  CommitConflictResponse,
  CommitMissingChunksResponse,
  CreatePairingCodeResponse,
  CreateVaultRequest,
  DeviceInfo,
  EnrollRequest,
  EnrollResponse,
  ErrorResponse,
  CleanupStatusResponse,
  GcRequest,
  GcResponse,
  GetDeviceResponse,
  GetKeyringResponse,
  HeadMessage,
  KeyringConflictResponse,
  ListDevicesResponse,
  RotateKeyringRequest,
  RotateKeyringResponse,
  LatestCheckpointResponse,
  ListCheckpointsResponse,
  ListChunksResponse,
  ListCommitsQuery,
  ListCommitsResponse,
  ListVaultsResponse,
  MissingChunksRequest,
  MissingChunksResponse,
  PushCommitRequest,
  PushCommitResponse,
  PutCheckpointResponse,
  PutChunkResponse,
  PutDeviceRequest,
  formatManagementProof,
  managementProofMessage,
  parseManagementProof,
  PutKeyringRequest,
  PutKeyringResponse,
  wsProtocols,
} from "./api.ts";
import {
  MAX_COMMITS_PER_PAGE,
  MAX_GC_CHUNKS,
  MAX_IDS_PER_REQUEST,
  WS_PROTOCOL,
  WS_TOKEN_PROTOCOL_PREFIX,
} from "./constants.ts";
import {
  accepts,
  bytes,
  chunkA,
  chunkB,
  deviceId,
  rejects,
  vaultId,
} from "./fixtures.test-helpers.ts";

const keyring = {
  v: 1,
  kdf: { alg: "argon2id", m: 65536, t: 3, p: 1, salt: bytes },
  wrappedMK: bytes,
};
const wrap = {
  v: 1,
  deviceId,
  xwingPublicKey: bytes,
  kemCiphertext: bytes,
  wrappedMK: bytes,
};
const record = { v: 1, vaultId, encName: bytes, wrappedVK: bytes };

test("ErrorResponse", () => {
  accepts(ErrorResponse, { error: { code: "unauthorized", message: "no" } });
  rejects(ErrorResponse, { error: "unauthorized" });
  rejects(ErrorResponse, { error: { code: "", message: "" } });
});

describe("enroll", () => {
  test("request is an admin secret or a pairing code", () => {
    accepts(EnrollRequest, { kind: "admin", adminSecret: "s3cret" });
    const pairing = {
      kind: "pairing",
      pairingCode: "123-456",
      xwingPublicKey: bytes,
      keyProof: bytes,
    };
    accepts(EnrollRequest, pairing);
    rejects(EnrollRequest, { ...pairing, xwingPublicKey: undefined });
    rejects(EnrollRequest, { ...pairing, keyProof: "" });
    rejects(EnrollRequest, { kind: "admin", pairingCode: "123-456" });
    rejects(EnrollRequest, { kind: "admin", adminSecret: "" });
    rejects(EnrollRequest, { kind: "magic" });
    rejects(EnrollRequest, { adminSecret: "s3cret" });
  });

  test("response", () => {
    accepts(EnrollResponse, { deviceId, deviceToken: "tok" });
    rejects(EnrollResponse, { deviceId, deviceToken: "" });
    rejects(EnrollResponse, { deviceToken: "tok" });
  });
});

test("CreatePairingCodeResponse", () => {
  accepts(CreatePairingCodeResponse, {
    pairingCode: "ABCDE-FGHJK",
    expiresAt: 1,
  });
  rejects(CreatePairingCodeResponse, { pairingCode: "", expiresAt: 1 });
  rejects(CreatePairingCodeResponse, { pairingCode: "ABCDE-FGHJK" });
});

describe("keyring", () => {
  test("GET", () => {
    accepts(GetKeyringResponse, { version: 0, keyring: null });
    accepts(GetKeyringResponse, { version: 3, keyring });
    rejects(GetKeyringResponse, { version: 3 });
    rejects(GetKeyringResponse, { version: -1, keyring: null });
    rejects(GetKeyringResponse, { version: 1, keyring: { v: 1 } });
    accepts(GetKeyringResponse, {
      version: 0,
      keyring: null,
      managementKeySet: false,
    });
    rejects(GetKeyringResponse, {
      version: 0,
      keyring: null,
      managementKeySet: 1,
    });
  });

  test("PUT and its 409", () => {
    accepts(PutKeyringRequest, { expectedVersion: 0, keyring });
    accepts(PutKeyringRequest, {
      expectedVersion: 0,
      keyring,
      managementKey: bytes,
    });
    rejects(PutKeyringRequest, {
      expectedVersion: 0,
      keyring,
      managementKey: "",
    });
    rejects(PutKeyringRequest, { expectedVersion: 0, keyring: null });
    rejects(PutKeyringRequest, { keyring });
    accepts(PutKeyringResponse, { version: 1 });
    accepts(KeyringConflictResponse, { version: 2 });
    rejects(KeyringConflictResponse, { head: 2 });
  });
});

test("devices", () => {
  accepts(GetDeviceResponse, wrap);
  accepts(PutDeviceRequest, wrap);
  accepts(PutDeviceRequest, { ...wrap, pairingProof: bytes });
  rejects(PutDeviceRequest, { ...wrap, wrappedMK: "" });
  rejects(PutDeviceRequest, { ...wrap, pairingProof: "" });

  const info = {
    deviceId,
    enrolledVia: "pairing",
    createdAt: 1,
    pairedBy: "device-PAIRER01",
    xwingPublicKey: bytes,
    keyProof: bytes,
    hasWrap: false,
  };
  accepts(ListDevicesResponse, { devices: [] });
  accepts(ListDevicesResponse, { devices: [info] });
  accepts(DeviceInfo, {
    ...info,
    enrolledVia: "admin",
    pairedBy: null,
    xwingPublicKey: null,
    keyProof: null,
    hasWrap: false,
  });
  rejects(DeviceInfo, { ...info, enrolledVia: "magic" });
  rejects(DeviceInfo, { ...info, hasWrap: undefined });
  rejects(DeviceInfo, { ...info, pairedBy: "x" });
});

test("keyring rotation", () => {
  const request = {
    expectedVersion: 3,
    keyring,
    managementKey: bytes,
    devices: [wrap],
    vaults: [{ vaultId: record.vaultId, wrappedVK: bytes }],
  };
  accepts(RotateKeyringRequest, request);
  accepts(RotateKeyringRequest, { ...request, devices: [], vaults: [] });
  rejects(RotateKeyringRequest, { ...request, keyring: null });
  rejects(RotateKeyringRequest, { ...request, vaults: [{ vaultId: "../x" }] });
  rejects(RotateKeyringRequest, { ...request, devices: [{ deviceId }] });
  rejects(RotateKeyringRequest, { ...request, expectedVersion: -1 });
  rejects(RotateKeyringRequest, { ...request, managementKey: undefined });
  accepts(RotateKeyringResponse, { version: 4 });
});

describe("management proofs", () => {
  const nonce = "A".repeat(22);
  const mac = "b".repeat(43);

  test("the message has one field per line, the method in upper case", () => {
    expect(
      managementProofMessage({
        method: "put",
        path: "/v1/keyring",
        bodySha256: "ab",
        timestamp: 5,
        nonce,
      }),
    ).toBe(`r2os/v1/management-request\nPUT\n/v1/keyring\nab\n5\n${nonce}`);
  });

  test("the header round-trips", () => {
    const proof = { timestamp: 1_700_000_000_000, nonce, mac };
    expect(parseManagementProof(formatManagementProof(proof))).toEqual(proof);
  });

  test("malformed headers parse to null", () => {
    for (const bad of [
      null,
      undefined,
      "",
      `1.${nonce}`,
      `x.${nonce}.${mac}`,
      `01.${nonce}.${mac}`,
      `1.${nonce}x.${mac}`,
      `1.${nonce}.${mac}=`,
      `1.${nonce}.${mac}.extra`,
    ]) {
      expect(parseManagementProof(bad)).toBeNull();
    }
  });
});

test("vaults", () => {
  accepts(ListVaultsResponse, { vaults: [] });
  accepts(ListVaultsResponse, { vaults: [record, record] });
  rejects(ListVaultsResponse, { vaults: [{ vaultId }] });
  accepts(CreateVaultRequest, record);
  rejects(CreateVaultRequest, { ...record, wrappedVK: undefined });
});

describe("chunks", () => {
  test("missing", () => {
    accepts(MissingChunksRequest, { ids: [chunkA, chunkB] });
    accepts(MissingChunksRequest, { ids: [] });
    rejects(MissingChunksRequest, { ids: ["bad"] });
    rejects(MissingChunksRequest, {
      ids: Array(MAX_IDS_PER_REQUEST + 1).fill(chunkA),
    });
    accepts(MissingChunksResponse, { missing: [chunkB] });
    rejects(MissingChunksResponse, { missing: "all" });
  });

  test("PUT", () => {
    accepts(PutChunkResponse, { created: true });
    accepts(PutChunkResponse, { created: false });
    rejects(PutChunkResponse, { created: "yes" });
  });
});

describe("commits", () => {
  test("push, and the 409 {head}", () => {
    accepts(PushCommitRequest, { baseSeq: 0, payload: bytes });
    rejects(PushCommitRequest, { baseSeq: 0, payload: "" });
    rejects(PushCommitRequest, { baseSeq: -1, payload: bytes });
    rejects(PushCommitRequest, { payload: bytes });
    accepts(PushCommitResponse, { seq: 1 });
    rejects(PushCommitResponse, { seq: 0 });
    accepts(CommitConflictResponse, { head: 7 });
    accepts(CommitConflictResponse, { head: 0 });
    rejects(CommitConflictResponse, { head: "7" });
    rejects(CommitConflictResponse, {});
  });

  test("push with its chunk list, and the 409 missing_chunks", () => {
    accepts(PushCommitRequest, { baseSeq: 0, payload: bytes, chunks: [] });
    accepts(PushCommitRequest, {
      baseSeq: 0,
      payload: bytes,
      chunks: [chunkA, chunkB],
    });
    rejects(PushCommitRequest, { baseSeq: 0, payload: bytes, chunks: ["x"] });
    rejects(PushCommitRequest, { baseSeq: 0, payload: bytes, chunks: chunkA });
    const missing = {
      error: { code: "missing_chunks", message: "upload them" },
      ids: [chunkA],
    };
    accepts(CommitMissingChunksResponse, missing);
    accepts(ErrorResponse, missing);
    rejects(CommitMissingChunksResponse, { ...missing, ids: [] });
    rejects(CommitMissingChunksResponse, {
      ...missing,
      error: { code: "other", message: "" },
    });
    rejects(CommitMissingChunksResponse, { head: 3 });
  });

  test("list query parses strings and applies defaults", () => {
    expect(accepts(ListCommitsQuery, {})).toEqual({
      after: 0,
      limit: MAX_COMMITS_PER_PAGE,
    });
    expect(accepts(ListCommitsQuery, { after: "42", limit: "10" })).toEqual({
      after: 42,
      limit: 10,
    });
    for (const after of ["-1", "1.5", "abc", "", "01", "99999999999999999"]) {
      rejects(ListCommitsQuery, { after });
    }
    rejects(ListCommitsQuery, { limit: "0" });
    rejects(ListCommitsQuery, { limit: String(MAX_COMMITS_PER_PAGE + 1) });
  });

  test("list response", () => {
    const stored = { seq: 1, deviceId, createdAt: 1, payload: bytes };
    accepts(ListCommitsResponse, { commits: [], head: 0 });
    accepts(ListCommitsResponse, { commits: [stored], head: 5 });
    accepts(ListCommitsResponse, {
      commits: [{ ...stored, chunks: [chunkA] }],
      head: 5,
    });
    rejects(ListCommitsResponse, {
      commits: [{ ...stored, chunks: ["nope"] }],
      head: 5,
    });
    rejects(ListCommitsResponse, { commits: [{ ...stored, seq: 0 }], head: 5 });
    rejects(ListCommitsResponse, {
      commits: [{ ...stored, deviceId: undefined }],
      head: 5,
    });
    rejects(ListCommitsResponse, { commits: [] });
  });
});

test("checkpoints", () => {
  const info = { seq: 500, size: 1234, createdAt: 1 };
  accepts(PutCheckpointResponse, { seq: 500 });
  accepts(ListCheckpointsResponse, { checkpoints: [info] });
  accepts(LatestCheckpointResponse, { checkpoint: info });
  accepts(LatestCheckpointResponse, { checkpoint: null });
  rejects(LatestCheckpointResponse, {});
  rejects(LatestCheckpointResponse, { checkpoint: { ...info, size: -1 } });
});

test("WebSocket {head} message", () => {
  expect(accepts(HeadMessage, JSON.parse('{"head": 12}'))).toEqual({
    head: 12,
  });
  rejects(HeadMessage, { head: -1 });
  rejects(HeadMessage, { head: 1.5 });
  rejects(HeadMessage, { seq: 1 });
});

test("gc", () => {
  accepts(GcRequest, { step: "prune", seq: 500 });
  accepts(GcRequest, { step: "delete", seq: 7, chunks: [chunkA] });
  accepts(GcRequest, { step: "finish", seq: 7, left: false });
  rejects(GcRequest, { step: "prune", seq: 0 });
  rejects(GcRequest, { step: "prune" });
  rejects(GcRequest, { step: "delete", seq: 7 });
  rejects(GcRequest, { step: "delete", seq: 7, chunks: [] });
  rejects(GcRequest, { step: "delete", chunks: [chunkA] });
  rejects(GcRequest, {
    step: "delete",
    seq: 7,
    chunks: [chunkA.toUpperCase()],
  });
  rejects(GcRequest, {
    step: "delete",
    seq: 7,
    chunks: Array.from({ length: MAX_GC_CHUNKS + 1 }, () => chunkA),
  });
  rejects(GcRequest, { step: "finish", seq: 7 });
  // What plugins sent before cleanup had steps.
  rejects(GcRequest, { chunks: [chunkA], pruneBefore: 500, head: 700 });

  const response = {
    deleted: 0,
    kept: 0,
    prunedCommits: 0,
    prunedCheckpoints: 0,
    more: false,
  };
  accepts(GcResponse, response);
  rejects(GcResponse, { ...response, kept: -1 });
  rejects(GcResponse, { ...response, more: undefined });
});

test("cleanup status", () => {
  const status = {
    head: 9,
    prunedBefore: 5,
    cleanedSeq: 5,
    unfinished: false,
    ageMs: 1000,
  };
  accepts(CleanupStatusResponse, status);
  rejects(CleanupStatusResponse, { ...status, ageMs: -1 });
  rejects(CleanupStatusResponse, { ...status, unfinished: undefined });
});

test("chunk listing", () => {
  const chunk = { id: chunkA, ageMs: 5, refSeq: 0, deleting: false };
  accepts(ListChunksResponse, { chunks: [chunk], cursor: null });
  accepts(ListChunksResponse, { chunks: [], cursor: "next" });
  rejects(ListChunksResponse, { chunks: [] });
  rejects(ListChunksResponse, { chunks: [], cursor: "" });
  rejects(ListChunksResponse, {
    chunks: [{ ...chunk, refSeq: undefined }],
    cursor: null,
  });
});

test("wsProtocols", () => {
  expect(wsProtocols("tok_en-123")).toEqual([
    WS_PROTOCOL,
    `${WS_TOKEN_PROTOCOL_PREFIX}tok_en-123`,
  ]);
});
