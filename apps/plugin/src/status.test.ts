import { describe, expect, test } from "bun:test";
import { describeProblem, statusView, type StatusInput } from "./status.ts";
import { ApiError } from "./sync/api.ts";
import { RollbackError } from "./sync/errors.ts";
import { NetworkError } from "./transport.ts";

const idle: StatusInput = {
  configured: true,
  unlocked: true,
  busy: false,
  pending: 0,
  problem: null,
  conflicts: 0,
};

describe("statusView", () => {
  test("each state", () => {
    expect(statusView({ ...idle, configured: false }).status).toBe("setup");
    expect(statusView({ ...idle, unlocked: false }).status).toBe("locked");
    expect(statusView(idle).status).toBe("synced");
    expect(statusView({ ...idle, busy: true }).status).toBe("syncing");
    expect(statusView({ ...idle, pending: 2 }).tooltip).toBe(
      "2 changes waiting to upload.",
    );
    expect(statusView({ ...idle, conflicts: 1 }).status).toBe("conflict");
    expect(
      statusView({ ...idle, problem: { kind: "offline", message: "x" } })
        .status,
    ).toBe("offline");
    expect(
      statusView({ ...idle, problem: { kind: "error", message: "x" } }).status,
    ).toBe("error");
  });

  test("precedence: setup > locked > problem > syncing > conflict", () => {
    const all: StatusInput = {
      configured: true,
      unlocked: true,
      busy: true,
      pending: 3,
      problem: { kind: "offline", message: "x" },
      conflicts: 2,
    };
    expect(statusView({ ...all, configured: false }).status).toBe("setup");
    expect(statusView({ ...all, unlocked: false }).status).toBe("locked");
    expect(statusView(all).status).toBe("offline");
    expect(statusView({ ...all, problem: null }).status).toBe("syncing");
    expect(
      statusView({ ...all, problem: null, busy: false, pending: 0 }).status,
    ).toBe("conflict");
  });

  test("text", () => {
    expect(statusView(idle).text).toBe("Sync: synced");
  });
});

describe("describeProblem", () => {
  test("network errors and gateway errors are offline", () => {
    expect(describeProblem(new NetworkError(new Error("down"))).kind).toBe(
      "offline",
    );
    expect(describeProblem(new ApiError(503, "x", "")).kind).toBe("offline");
  });

  test("everything else is an error", () => {
    expect(describeProblem(new ApiError(401, "unauthorized", ""))).toEqual({
      kind: "error",
      message: "the server rejected this device's token (revoked?)",
    });
    expect(describeProblem(new RollbackError(3, 5)).message).toContain("3 < 5");
    expect(describeProblem(new Error("boom"))).toEqual({
      kind: "error",
      message: "boom",
    });
    expect(describeProblem("odd")).toEqual({ kind: "error", message: "odd" });
  });
});
