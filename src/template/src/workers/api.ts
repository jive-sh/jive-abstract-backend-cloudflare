import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export const SERVICE_NAME = "example-cloudflare-worker";

/** Pure HTTP request handler for the `api` Worker, usable in both Alchemy runtime and unit tests. */
export function handleApiRequest(request: HttpServerRequest): HttpServerResponse.HttpServerResponse {
  const url = new URL(request.url, "https://example.invalid");
  if (url.pathname === "/health") {
    return HttpServerResponse.jsonUnsafe({
      status: "ok",
      service: SERVICE_NAME,
      worker: "api",
    });
  }
  return HttpServerResponse.text(`Hello from ${SERVICE_NAME}\n`);
}

export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  { main: import.meta.url },
  Effect.succeed({
    fetch: Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      return handleApiRequest(request);
    }),
  }),
) {}
