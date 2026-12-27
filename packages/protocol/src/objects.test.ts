import { describe, expect, test } from "bun:test";
import { CHUNK_SIZE } from "./constants.ts";
import {
  accepts,
  bytes,
  chunkA,
  chunkB,
  deviceId,
  rejects,
  sha,
  vaultId,
} from "./fixtures.test-helpers.ts";
import {
  Change,
  Checkpoint,
  Commit,
  commitChunks,
  DeviceWrap,
  FileVersion,
  DeviceRegistry,
  Keyring,
  VaultRecord,
} from "./objects.ts";
import { ChunkId, Id, VaultPath } from "./primitives.ts";

const keyring = {
  v: 1,
  kdf: { alg: "argon2id", m: 65536, t: 3, p: 1, salt: bytes },
  wrappedMK: bytes,
};

describe("primitives", () => {
  test("Id", () => {
    accepts(Id, "abcdEFGH");
    accepts(Id, "a".repeat(64));
    for (const bad of [
      "short",
      "a".repeat(65),
      "has space1",
      "slash/abc",
      "",
    ]) {
      rejects(Id, bad);
    }
  });

  test("ChunkId is 52 lower-case base32 characters", () => {
    accepts(ChunkId, chunkA);
    accepts(ChunkId, chunkB);
    rejects(ChunkId, "A".repeat(52));
    rejects(ChunkId, "a".repeat(51));
    rejects(ChunkId, "1".repeat(52));
  });

  test("VaultPath accepts vault-relative paths", () => {
    for (const ok of [
      "note.md",
      "folder/sub/Note 1.md",
      ".obsidian/app.json",
    ]) {
      accepts(VaultPath, ok);
    }
  });

  test("VaultPath rejects paths that could escape the vault", () => {
    for (const bad of [
      "",
      "/abs.md",
      "trailing/",
      "a//b.md",
      "../up.md",
      "a/../b.md",
      "./a.md",
      "a\\b.md",
      "nul\u0000.md",
      "x".repeat(1025),
    ]) {
      rejects(VaultPath, bad);
    }
  });
});

describe("Keyring", () => {
  test("accepts a keyring, with or without a recovery wrap and a registry", () => {
    accepts(Keyring, keyring);
    accepts(Keyring, { ...keyring, recoveryWrappedMK: bytes });
    accepts(Keyring, { ...keyring, deviceRegistry: bytes });
    rejects(Keyring, { ...keyring, deviceRegistry: "" });
  });

  test("rejects other versions, KDFs and bad parameters", () => {
    rejects(Keyring, { ...keyring, v: 2 });
    rejects(Keyring, { ...keyring, kdf: { ...keyring.kdf, alg: "scrypt" } });
    rejects(Keyring, { ...keyring, kdf: { ...keyring.kdf, t: 0 } });
    rejects(Keyring, { ...keyring, kdf: { ...keyring.kdf, m: 1.5 } });
    rejects(Keyring, { ...keyring, kdf: { ...keyring.kdf, m: 2 ** 23 } });
    rejects(Keyring, { ...keyring, kdf: { ...keyring.kdf, salt: "" } });
    rejects(Keyring, { ...keyring, wrappedMK: "not base64!" });
    rejects(Keyring, { v: 1, kdf: keyring.kdf });
  });
});

describe("DeviceWrap", () => {
  const wrap = {
    v: 1,
    deviceId,
    xwingPublicKey: bytes,
    kemCiphertext: bytes,
    wrappedMK: bytes,
  };

  test("accepts a wrap", () => {
    accepts(DeviceWrap, wrap);
    accepts(DeviceWrap, { ...wrap, pairingProof: bytes });
  });

  test("rejects missing or malformed fields", () => {
    rejects(DeviceWrap, { ...wrap, kemCiphertext: undefined });
    rejects(DeviceWrap, { ...wrap, deviceId: "x" });
    rejects(DeviceWrap, { ...wrap, xwingPublicKey: 42 });
  });
});

describe("DeviceRegistry", () => {
  const entry = { deviceId, xwingPublicKey: bytes, addedAt: 1 };

  test("accepts a registry", () => {
    accepts(DeviceRegistry, { v: 1, version: 1, devices: [] });
    accepts(DeviceRegistry, { v: 1, version: 7, devices: [entry] });
  });

  test("rejects bad versions, entries and duplicate devices", () => {
    rejects(DeviceRegistry, { v: 1, version: 0, devices: [] });
    rejects(DeviceRegistry, { v: 2, version: 1, devices: [] });
    rejects(DeviceRegistry, {
      v: 1,
      version: 1,
      devices: [{ ...entry, xwingPublicKey: "" }],
    });
    rejects(DeviceRegistry, { v: 1, version: 1, devices: [entry, entry] });
  });
});

describe("VaultRecord", () => {
  const record = { v: 1, vaultId, encName: bytes, wrappedVK: bytes };

  test("accepts a record", () => {
    accepts(VaultRecord, record);
  });

  test("rejects bad fields", () => {
    rejects(VaultRecord, { ...record, vaultId: "../../etc" });
    rejects(VaultRecord, { ...record, encName: "" });
    rejects(VaultRecord, { ...record, v: "1" });
  });
});

describe("FileVersion", () => {
  test("accepts empty, one-chunk and multi-chunk files", () => {
    accepts(FileVersion, { chunks: [], size: 0, sha256: sha("0") });
    accepts(FileVersion, { chunks: [chunkA], size: 1, sha256: sha("1") });
    accepts(FileVersion, {
      chunks: [chunkA],
      size: CHUNK_SIZE,
      sha256: sha("2"),
    });
    accepts(FileVersion, {
      chunks: [chunkA, chunkA],
      size: CHUNK_SIZE + 1,
      sha256: sha("3"),
    });
  });

  test("rejects a chunk count that does not match the size", () => {
    rejects(FileVersion, { chunks: [], size: 1, sha256: sha("0") });
    rejects(FileVersion, { chunks: [chunkA], size: 0, sha256: sha("0") });
    rejects(FileVersion, {
      chunks: [chunkA],
      size: CHUNK_SIZE + 1,
      sha256: sha("0"),
    });
  });

  test("rejects bad hashes, sizes and chunk IDs", () => {
    rejects(FileVersion, { chunks: [], size: 0, sha256: sha("A") });
    rejects(FileVersion, { chunks: [], size: 0, sha256: "ab" });
    rejects(FileVersion, { chunks: [chunkA], size: -1, sha256: sha("0") });
    rejects(FileVersion, { chunks: ["nope"], size: 1, sha256: sha("0") });
  });
});

describe("Commit", () => {
  const put = {
    op: "put",
    path: "notes/a.md",
    chunks: [chunkA],
    size: 12,
    sha256: sha("a"),
    mtime: 1_700_000_000_000,
    prevSha256: null,
  };
  const del = { op: "delete", path: "old.md", prevSha256: sha("b") };
  const rename = {
    op: "rename",
    from: "x.md",
    to: "y.md",
    prevSha256: sha("c"),
  };
  const commit = {
    v: 1,
    id: "commit-00000001",
    deviceId,
    baseSeq: 0,
    ts: 1_700_000_000_000,
    changes: [put, del, rename],
  };

  test("accepts put, delete and rename changes", () => {
    const parsed = accepts(Commit, commit);
    expect(parsed.changes.map((c) => c.op)).toEqual([
      "put",
      "delete",
      "rename",
    ]);
    accepts(Change, { ...put, prevSha256: sha("d") });
  });

  test("rejects an empty or unknown change list", () => {
    rejects(Commit, { ...commit, changes: [] });
    rejects(Commit, { ...commit, changes: [{ op: "chmod", path: "a.md" }] });
  });

  test("rejects malformed changes", () => {
    rejects(Change, { ...put, path: "../escape.md" });
    rejects(Change, { ...put, chunks: [] });
    rejects(Change, { ...put, mtime: undefined });
    rejects(Change, { ...put, prevSha256: undefined });
    rejects(Change, { ...del, prevSha256: null });
    rejects(Change, { ...rename, to: rename.from });
    rejects(Change, { ...rename, from: undefined });
  });

  test("rejects bad envelope fields", () => {
    rejects(Commit, { ...commit, v: 2 });
    rejects(Commit, { ...commit, baseSeq: -1 });
    rejects(Commit, { ...commit, baseSeq: 1.5 });
    rejects(Commit, { ...commit, ts: "yesterday" });
    rejects(Commit, { ...commit, id: undefined });
  });

  test("commitChunks lists the puts' chunks once each, in order", () => {
    const parsed = accepts(Commit, {
      ...commit,
      changes: [
        { ...put, chunks: [chunkB], size: 1 },
        del,
        {
          ...put,
          path: "b.md",
          chunks: [chunkA, chunkB],
          size: CHUNK_SIZE + 1,
        },
        rename,
      ],
    });
    expect(commitChunks(parsed)).toEqual([chunkB, chunkA]);
    expect(
      commitChunks({ changes: [del, rename] as Commit["changes"] }),
    ).toEqual([]);
  });
});

describe("Checkpoint", () => {
  const file = { chunks: [chunkB], size: 5, sha256: sha("e"), mtime: 1 };

  test("accepts a snapshot, including an empty one", () => {
    accepts(Checkpoint, { v: 1, seq: 500, files: { "a.md": file } });
    accepts(Checkpoint, { v: 1, seq: 0, files: {} });
  });

  test("rejects bad paths and file versions", () => {
    rejects(Checkpoint, { v: 1, seq: 1, files: { "/abs.md": file } });
    rejects(Checkpoint, {
      v: 1,
      seq: 1,
      files: { "a.md": { ...file, size: 0 } },
    });
    rejects(Checkpoint, {
      v: 1,
      seq: 1,
      files: { "a.md": { ...file, mtime: undefined } },
    });
    rejects(Checkpoint, { v: 1, seq: -1, files: {} });
    rejects(Checkpoint, { v: 1, seq: 1 });
  });
});
