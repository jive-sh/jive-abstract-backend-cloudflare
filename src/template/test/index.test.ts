import { describe, expect, test } from "bun:test";
import worker, { handleRequest } from "../src/index";

describe("example-cloudflare-worker", () => {
  const env = { SERVICE_NAME: "example-cloudflare-worker" };

  test("GET /health returns JSON status", async () => {
    const response = handleRequest(new Request("https://example.invalid/health"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", service: "example-cloudflare-worker" });
  });

  test("default fetch handler responds to root path", async () => {
    const response = worker.fetch(new Request("https://example.invalid/"), env);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Hello from example-cloudflare-worker\n");
  });
});
