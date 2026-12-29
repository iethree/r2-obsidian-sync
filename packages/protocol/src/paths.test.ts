import { describe, expect, test } from "bun:test";
import { API_PREFIX } from "./constants.ts";
import { chunkA, deviceId, vaultId } from "./fixtures.test-helpers.ts";
import {
  checkpointKey,
  checkpointsPrefix,
  chunkKey,
  chunksPrefix,
  routes,
  vaultPrefix,
} from "./paths.ts";

describe("routes", () => {
  test("build v1 paths", () => {
    expect(API_PREFIX).toBe("/v1");
    expect(routes.enroll()).toBe("/v1/enroll");
    expect(routes.pairingCodes()).toBe("/v1/pairing-codes");
    expect(routes.keyring()).toBe("/v1/keyring");
    expect(routes.rotateKeyring()).toBe("/v1/keyring/rotate");
    expect(routes.devices()).toBe("/v1/devices");
    expect(routes.device(deviceId)).toBe(`/v1/devices/${deviceId}`);
    expect(routes.vaults()).toBe("/v1/vaults");
    const v = `/v1/vaults/${vaultId}`;
    expect(routes.chunks(vaultId)).toBe(`${v}/chunks`);
    expect(routes.missingChunks(vaultId)).toBe(`${v}/chunks/missing`);
    expect(routes.chunkBatch(vaultId)).toBe(`${v}/chunks/batch`);
    expect(routes.chunk(vaultId, chunkA)).toBe(`${v}/chunks/${chunkA}`);
    expect(routes.commits(vaultId)).toBe(`${v}/commits`);
    expect(routes.checkpoints(vaultId)).toBe(`${v}/checkpoints`);
    expect(routes.latestCheckpoint(vaultId)).toBe(`${v}/checkpoints/latest`);
    expect(routes.checkpoint(vaultId, 500)).toBe(`${v}/checkpoints/500`);
    expect(routes.ws(vaultId)).toBe(`${v}/ws`);
    expect(routes.cleanup(vaultId)).toBe(`${v}/cleanup`);
    expect(routes.gc(vaultId)).toBe(`${v}/gc`);
  });

  test("reject bad IDs", () => {
    expect(() => routes.device("../keyring")).toThrow();
    expect(() => routes.commits("a/b")).toThrow();
    expect(() => routes.chunk(vaultId, "missing")).toThrow();
    expect(() => routes.checkpoint(vaultId, -1)).toThrow();
  });
});

describe("R2 keys", () => {
  test("chunks live under a two-character fan-out directory", () => {
    expect(vaultPrefix(vaultId)).toBe(`vaults/${vaultId}/`);
    expect(chunksPrefix(vaultId)).toBe(`vaults/${vaultId}/chunks/`);
    expect(chunkKey(vaultId, chunkA)).toBe(
      `vaults/${vaultId}/chunks/aa/${chunkA}`,
    );
  });

  test("checkpoint keys are zero-padded so they sort by seq", () => {
    expect(checkpointsPrefix(vaultId)).toBe(`vaults/${vaultId}/checkpoints/`);
    expect(checkpointKey(vaultId, 500)).toBe(
      `vaults/${vaultId}/checkpoints/0000000000000500`,
    );
    const keys = [1000, 9, 500].map((s) => checkpointKey(vaultId, s));
    expect(keys.toSorted()).toEqual(
      [9, 500, 1000].map((s) => checkpointKey(vaultId, s)),
    );
  });

  test("reject IDs that would leave the vault's prefix", () => {
    expect(() => chunkKey("../other", chunkA)).toThrow();
    expect(() => chunkKey(vaultId, "../../x")).toThrow();
    expect(() => checkpointKey(vaultId, 1.5)).toThrow();
  });
});
