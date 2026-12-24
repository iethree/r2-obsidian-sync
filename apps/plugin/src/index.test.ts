import { expect, test } from "bun:test";
import { name } from "./index.ts";

test("exports its package name", () => {
  expect(name).toBe("@privatesync/plugin");
});
