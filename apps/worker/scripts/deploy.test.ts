import { describe, expect, test } from "bun:test";
import { parseWorkerDomain, wranglerDeployArgs } from "./deploy";

describe("parseWorkerDomain", () => {
  test("unset or blank means workers.dev", () => {
    expect(parseWorkerDomain(undefined)).toBeUndefined();
    expect(parseWorkerDomain("")).toBeUndefined();
    expect(parseWorkerDomain("  ")).toBeUndefined();
  });

  test("accepts a bare hostname", () => {
    expect(parseWorkerDomain(" Sync.Example.com ")).toBe("sync.example.com");
    expect(parseWorkerDomain("a-b.example.co.uk")).toBe("a-b.example.co.uk");
  });

  test("rejects URLs, ports, paths, wildcards and single labels", () => {
    for (const bad of [
      "https://sync.example.com",
      "sync.example.com/",
      "sync.example.com:443",
      "*.example.com",
      "localhost",
      "-a.example.com",
      "a..example.com",
    ]) {
      expect(() => parseWorkerDomain(bad)).toThrow("bare hostname");
    }
  });
});

describe("wranglerDeployArgs", () => {
  test("adds --domain only when a domain is set", () => {
    expect(wranglerDeployArgs("sync.example.com", ["--dry-run"])).toEqual([
      "deploy",
      "--domain",
      "sync.example.com",
      "--dry-run",
    ]);
    expect(wranglerDeployArgs(undefined, [])).toEqual(["deploy"]);
  });
});
