// How ApiChunkSource maps chunks to requests, against a hand-driven API.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  type ChunkBatch,
  MAX_BATCH_BYTES,
  MAX_BATCH_IDS,
} from "@privatesync/protocol";
import { ApiError } from "./api.ts";
import { ApiChunkSource, MAX_BATCHED_CHUNK_BYTES } from "./chunk-source.ts";

const MiB = 1024 * 1024;
const vaultId = "vault_0123456789";

interface Call {
  ids: string[];
  batch: boolean;
  /** Answers with every chunk, except as `result` says. */
  answer(result?: Partial<ChunkBatch>): Promise<void>;
  fail(error: unknown): Promise<void>;
}

let calls: Call[];
let got: string[];
let failed: Record<string, unknown>;

beforeEach(() => {
  calls = [];
  got = [];
  failed = {};
});

const flushed = () => new Promise<void>((r) => setTimeout(r, 0));
const bytesOf = (id: string) => new TextEncoder().encode(id);

function source(limit = 8) {
  const call = <T>(ids: string[], batch: boolean, reply: (r: object) => T) =>
    new Promise<T>((resolve, reject) =>
      calls.push({
        ids,
        batch,
        answer: (r = {}) => (resolve(reply(r)), flushed()),
        fail: (e) => (reject(e), flushed()),
      }),
    );
  const s = new ApiChunkSource(
    {
      getChunk: (_, id) => call([id], false, () => bytesOf(id)),
      getChunks: (_, ids) =>
        call(ids, true, (r: Partial<ChunkBatch>) => {
          const { missing = [], leftOut = [] } = r;
          const rest = ids.filter((i) => ![...missing, ...leftOut].includes(i));
          const chunks = new Map(rest.map((i) => [i, bytesOf(i)]));
          return { chunks, missing, leftOut };
        }),
    },
    vaultId,
    limit,
  );
  const get = (id: string, size = 100, signal?: AbortSignal) =>
    s.get({ id, size }, signal).then(
      (data) => {
        expect(data).toEqual(bytesOf(id));
        got.push(id);
      },
      (e: unknown) => void (failed[id] = e),
    );
  return { s, get };
}

const sent = () => calls.map((c) => c.ids);
const names = (n: number, prefix = "n") =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe("when requests start", () => {
  test("one chunk goes at once, on the single-chunk route, even if more are expected", () => {
    const { s, get } = source();
    s.expect();
    void get("a");
    expect(sent()).toEqual([["a"]]);
    expect(calls[0]!.batch).toBe(false);
  });

  test("without anything expected, nothing waits while a slot is free", () => {
    const { get } = source(2);
    for (const id of ["a", "b", "c", "d"]) void get(id);
    expect(sent()).toEqual([["a"], ["b"]]);
  });

  test("later chunks wait for the expected ones, then share a request", () => {
    const { s, get } = source();
    const done = names(4).map((id) => ({ id, settled: s.expect() }));
    for (const { id, settled } of done) {
      expect(calls.length).toBeLessThanOrEqual(1);
      void get(id);
      settled();
      settled(); // Does nothing.
    }
    expect(sent()).toEqual([["n0"], ["n1", "n2", "n3"]]);
  });

  test("they do not wait past the end of the request in flight", async () => {
    const { s, get } = source();
    s.expect(); // Never settles.
    for (const id of ["a", "b", "c"]) void get(id);
    expect(calls).toHaveLength(1);
    await calls[0]!.answer();
    expect(sent()).toEqual([["a"], ["b", "c"]]);
  });

  test("a full batch does not wait, and has at most MAX_BATCH_IDS", () => {
    const { s, get } = source();
    s.expect();
    for (const id of names(2 * MAX_BATCH_IDS + 2)) void get(id);
    expect(calls.map((c) => c.ids.length)).toEqual([
      1,
      MAX_BATCH_IDS,
      MAX_BATCH_IDS,
    ]);
  });

  test("a batch stays under the byte limit", async () => {
    const { get } = source(1);
    const size = 200 * 1024;
    for (const id of names(40)) void get(id, size);
    while (got.length < 40) await calls.at(-1)!.answer();
    const batches = calls.slice(1).map((c) => c.ids.length);
    expect(Math.max(...batches)).toBe(9);
    expect(9 * size * 1.125).toBeLessThan(MAX_BATCH_BYTES);
    expect(batches).toEqual([9, 9, 9, 9, 3]);
  });

  test("large chunks go alone, and do not wait for small ones", () => {
    const { s, get } = source(4);
    s.expect();
    void get("a");
    void get("b");
    void get("big", 4 * MiB);
    void get("medium", MAX_BATCHED_CHUNK_BYTES);
    void get("c");
    expect(sent()).toEqual([["a"], ["big"], ["medium"]]);
  });

  test("the limit counts batches and single requests together", async () => {
    const { get } = source(2);
    void get("big1", MiB);
    void get("a");
    void get("b");
    void get("big2", MiB);
    void get("c");
    expect(sent()).toEqual([["big1"], ["a"]]);
    await calls[0]!.answer();
    expect(sent().slice(2)).toEqual([["b", "c"]]);
    await calls[1]!.answer();
    expect(sent().slice(3)).toEqual([["big2"]]);
  });

  test("a chunk two files share is requested once", async () => {
    const { get } = source(1);
    for (const id of ["a", "b", "b", "c"]) void get(id);
    await calls[0]!.answer();
    expect(sent()[1]).toEqual(["b", "c"]);
    await calls[1]!.answer();
    expect(got).toEqual(["a", "b", "b", "c"]);
  });
});

describe("aborting", () => {
  test("drops what has not started, and lets the rest finish", async () => {
    const { s, get } = source();
    const stop = new AbortController();
    const settled = s.expect();
    for (const id of ["a", "b", "c"]) void get(id, 100, stop.signal);
    stop.abort(new Error("stopped"));
    settled();
    await calls[0]!.answer();
    expect(sent()).toEqual([["a"]]);
    expect(got).toEqual(["a"]);
    expect(Object.keys(failed)).toEqual(["b", "c"]);
    expect(String(failed.b)).toContain("stopped");
  });
});

describe("what the Worker answers", () => {
  /** A batch of `ids` in flight, as `calls[1]`. */
  async function batched(...ids: string[]) {
    const { get } = source(1);
    for (const id of ["first", ...ids]) void get(id);
    await calls[0]!.answer();
    got = [];
    expect(calls[1]).toMatchObject({ ids, batch: true });
  }

  test("a missing chunk fails alone, with the error of the single route", async () => {
    await batched("a", "b", "c");
    await calls[1]!.answer({ missing: ["b"] });
    expect(got).toEqual(["a", "c"]);
    expect(failed.b).toBeInstanceOf(ApiError);
    expect(failed.b).toMatchObject({ status: 404, code: "not_found" });
    expect(calls).toHaveLength(2);
  });

  test("left-out chunks are asked for again", async () => {
    await batched("a", "b", "c", "d");
    await calls[1]!.answer({ leftOut: ["b", "d"], missing: ["c"] });
    expect(calls[2]).toMatchObject({ ids: ["b", "d"], batch: true });
    await calls[2]!.answer();
    expect(got).toEqual(["a", "b", "d"]);
    expect(Object.keys(failed)).toEqual(["c"]);
  });

  test("if everything is left out, the chunks go one by one", async () => {
    await batched("a", "b");
    await calls[1]!.answer({ leftOut: ["a", "b"] });
    await calls[2]!.answer();
    await calls[3]!.fail(new ApiError(500, "internal", "R2 is down"));
    expect(calls.slice(2).map((c) => [c.ids, c.batch])).toEqual([
      [["a"], false],
      [["b"], false],
    ]);
    expect(got).toEqual(["a"]);
    expect(failed.b).toMatchObject({ status: 500 });
  });

  test("a batch that fails fails its chunks, and the next one is tried", async () => {
    await batched("a", "b");
    await calls[1]!.fail(new Error("offline"));
    expect(Object.keys(failed)).toEqual(["a", "b"]);
    expect(calls).toHaveLength(2);
  });

  test("an old Worker gets single requests from then on", async () => {
    const { get } = source(2);
    for (const id of names(3, "a")) void get(id);
    await calls[0]!.answer();
    // Two batches in flight when it turns out.
    for (const id of names(4, "b")) void get(id);
    await calls[1]!.answer();
    const batches = calls.filter((c) => c.batch);
    expect(batches.length).toBeGreaterThan(0);
    const before = calls.length;
    for (const b of batches) {
      await b.fail(new ApiError(405, "method_not_allowed", ""));
    }
    while (got.length < 7) {
      for (const c of calls) await c.answer();
    }
    void get("c1");
    void get("c2");
    expect(calls.slice(before).every((c) => !c.batch)).toBe(true);
    expect(got.sort()).toEqual([...names(3, "a"), ...names(4, "b")]);
    expect(failed).toEqual({});
  });

  test("an unknown vault is an error, not an old Worker", async () => {
    await batched("a", "b");
    await calls[1]!.fail(new ApiError(404, "vault_not_found", ""));
    expect(failed.a).toMatchObject({ code: "vault_not_found" });
    expect(calls).toHaveLength(2);
  });
});
