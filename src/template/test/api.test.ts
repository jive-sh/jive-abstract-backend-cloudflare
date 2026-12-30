import { describe, expect, test } from "bun:test";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { SERVICE_NAME, handleApiRequest } from "../src/workers/api";

describe("example-cloudflare-worker api worker", () => {
  test("GET /health returns JSON status", async () => {
    const request = HttpServerRequest.fromWeb(new Request("https://example.invalid/health"));
    const response = HttpServerResponse.toWeb(handleApiRequest(request));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      service: SERVICE_NAME,
      worker: "api",
    });
  });

  test("GET / responds with greeting text", async () => {
    const request = HttpServerRequest.fromWeb(new Request("https://example.invalid/"));
    const response = HttpServerResponse.toWeb(handleApiRequest(request));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`Hello from ${SERVICE_NAME}\n`);
  });
});
