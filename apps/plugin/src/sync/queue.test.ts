import { beforeEach, expect, test } from "bun:test";
import { ChangeQueue } from "./queue.ts";
import { ManualClock } from "./testing/manual-clock.ts";

let clock: ManualClock;
let due: number;
let queue: ChangeQueue;

beforeEach(() => {
  clock = new ManualClock(0);
  due = 0;
  queue = new ChangeQueue({ quietMs: 2000, maxWaitMs: 30_000 }, clock, () => {
    due++;
  });
});

test("a path is ready after the quiet period", async () => {
  queue.add("a");
  await clock.advance(1999);
  expect(due).toBe(0);
  expect(queue.takeReady().paths).toEqual([]);
  await clock.advance(1);
  expect(due).toBe(1);
  expect(queue.takeReady().paths).toEqual(["a"]);
  expect(queue.size).toBe(0);
  expect(clock.pendingTimers).toBe(0);
});

test("only quiet paths are taken; the rest stay scheduled", async () => {
  queue.add("a");
  await clock.advance(1500);
  queue.add("b");
  await clock.advance(500);
  expect(queue.takeReady().paths).toEqual(["a"]);
  expect(clock.pendingTimers).toBe(1);
  await clock.advance(1500);
  expect(queue.takeReady().paths).toEqual(["b"]);
});

test("the whole queue is due at the max wait", async () => {
  queue.add("busy");
  queue.add("other");
  for (let t = 0; t < 29; t++) {
    await clock.advance(1000);
    queue.add("busy");
  }
  expect(queue.takeReady().paths).toEqual(["other"]);
  queue.add("other");
  await clock.advance(1000);
  expect(queue.takeReady().paths.sort()).toEqual(["busy", "other"]);
});

test("renamed paths are taken together, with their rename", async () => {
  queue.addRename("x", "y");
  await clock.advance(1000);
  queue.add("y");
  await clock.advance(1000);
  // x has been quiet for 2 s but y has not, so neither is taken.
  expect(queue.takeReady().paths).toEqual([]);
  await clock.advance(1000);
  const batch = queue.takeReady();
  expect(batch.paths.sort()).toEqual(["x", "y"]);
  expect(batch.renames).toEqual([{ from: "x", to: "y" }]);
  expect(queue.snapshot()).toEqual({ paths: [], renames: [] });
});

test("restore puts a batch back and holds the timer", async () => {
  queue.add("a");
  await clock.advance(2000);
  const batch = queue.takeReady();
  queue.restore(batch, 10_000);
  await clock.advance(9000);
  expect(queue.takeReady().paths).toEqual([]);
  await clock.advance(1000);
  expect(queue.takeReady().paths).toEqual(["a"]);
});

test("takeAll ignores the debounce", () => {
  queue.add("a");
  queue.addRename("b", "c");
  expect(queue.takeAll()).toEqual({
    paths: ["a", "b", "c"],
    renames: [{ from: "b", to: "c" }],
  });
  expect(clock.pendingTimers).toBe(0);
});

test("load restores a snapshot", async () => {
  queue.load({ paths: ["a", "b"], renames: [{ from: "a", to: "b" }] });
  await clock.advance(2000);
  expect(queue.takeReady().renames).toEqual([{ from: "a", to: "b" }]);
});
