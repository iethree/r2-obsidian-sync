import { describe, expect, test } from "bun:test";
import { ProgressNotices } from "./progress-notice.ts";
import type { ProgressSnapshot } from "./sync/progress.ts";

const zero: ProgressSnapshot = {
  filesRead: 0,
  bytesRead: 0,
  filesWritten: 0,
  bytesWritten: 0,
  chunksToUpload: 0,
  chunksUploaded: 0,
  bytesUploaded: 0,
  chunksDownloaded: 0,
  bytesDownloaded: 0,
};
const long = { ...zero, filesWritten: 50, bytesWritten: 1024 };
const short = { ...zero, filesWritten: 1, bytesWritten: 10 };

function harness(live: boolean) {
  let now = 0;
  const log: string[] = [];
  const notices = new ProgressNotices({
    live,
    clock: { now: () => now },
    show: (message, ms) => {
      const id = log.length;
      log.push(`show ${ms}: ${message}`);
      return {
        setMessage: (m) => log.push(`set ${id}: ${m}`),
        hide: () => log.push(`hide ${id}`),
      };
    },
  });
  return { notices, log, advance: (ms: number) => (now += ms) };
}

describe("ProgressNotices", () => {
  test("on a phone: a live notice that updates, then a summary", () => {
    const h = harness(true);
    h.notices.update(short, null);
    expect(h.log).toEqual([]);
    h.notices.update(long, null);
    h.notices.update({ ...long, filesWritten: 60 }, null);
    h.notices.update(null, { ...long, filesWritten: 70 });
    expect(h.log).toEqual([
      "show 0: Syncing…\nDownloaded 50 files (1 KiB)",
      "set 0: Syncing…\nDownloaded 60 files (1 KiB)",
      "hide 0",
      "show 8000: Sync finished.\nDownloaded 70 files (1 KiB)",
    ]);
  });

  test("on desktop: a summary only for a long run that took a while", () => {
    const h = harness(false);
    h.notices.update(long, null);
    h.advance(3000);
    h.notices.update(null, long);
    expect(h.log).toEqual([]);
    h.notices.update(long, null);
    h.advance(10_000);
    h.notices.update(null, long);
    expect(h.log).toEqual([
      "show 8000: Sync finished.\nDownloaded 50 files (1 KiB)",
    ]);
    // A short run never gets one.
    h.notices.update(short, null);
    h.advance(60_000);
    h.notices.update(null, short);
    expect(h.log).toHaveLength(1);
  });

  test("dispose hides the live notice", () => {
    const h = harness(true);
    h.notices.update(long, null);
    h.notices.dispose();
    expect(h.log.at(-1)).toBe("hide 0");
  });
});
