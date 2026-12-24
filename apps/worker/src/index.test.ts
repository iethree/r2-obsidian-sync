import { expect, test } from "bun:test";
import worker from "./index.ts";

test("responds 404 until the API exists", async () => {
  const response = await worker.fetch(new Request("https://example.test/"));
  expect(response.status).toBe(404);
});
