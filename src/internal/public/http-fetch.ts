import { Effect, Option, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { HttpFetch } from "./credentials";

const HTTP_REQUEST_FAILED = "HTTP request failed";
const HTTP_REQUEST_ABORTED = "HTTP request aborted";
const HTTP_REQUEST_TIMED_OUT = "HTTP request timed out";

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === "TimeoutError") {
    return new Error(HTTP_REQUEST_TIMED_OUT);
  }
  return new Error(HTTP_REQUEST_ABORTED);
}

function waitForAbort(signal: AbortSignal): Effect.Effect<never, Error> {
  return Effect.callback<never, Error>((resume) => {
    const onAbort = () => {
      resume(Effect.fail(abortError(signal)));
    };
    if (signal.aborted) {
      onAbort();
      return Effect.void;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function buildFetchRequestInit(init: RequestInit): RequestInit {
  return Option.match(Option.fromUndefinedOr(init.redirect), {
    onNone: (): RequestInit => ({}),
    onSome: (redirect): RequestInit => ({ redirect }),
  });
}

/**
 * Default `HttpFetch` backed by Effect's `HttpClient` (`FetchHttpClient.layer`).
 *
 * Preserves Web Fetch semantics required by credential issuance and Cloudflare D1 requests:
 * - sends request bodies as text (with `Content-Length`, not streams) and restores headers after attaching the body so
 *   `Content-Type` is preserved even on bodyless requests
 * - disables Effect trace header propagation (`b3`, `traceparent`, `tracestate`)
 * - preserves `redirect` (`"error"`) and `signal` (`AbortSignal.timeout(...)` / caller cancellation)
 * - maps every transport/client failure to a fixed error without the original `HttpClientError` or its `cause`, so no
 *   token, header, or JSON request body can leak into logs or error messages
 */
export const effectHttpFetch: HttpFetch = async (input, init) => {
  const maybeSignal = Option.fromNullishOr(init.signal);
  if (Option.isSome(maybeSignal) && maybeSignal.value.aborted) {
    throw abortError(maybeSignal.value);
  }

  const request = new Request(typeof input === "string" ? input : input.toString(), init);
  const bodySource = request.clone();
  const asSent = HttpClientRequest.fromWeb(request);
  const fetchRequestInit = buildFetchRequestInit(init);

  const builtRequest: Effect.Effect<HttpClientRequest.HttpClientRequest, Error> =
    asSent.body._tag === "Empty"
      ? Effect.succeed(HttpClientRequest.setHeaders(asSent, request.headers))
      : pipe(
          Effect.tryPromise({
            try: () => bodySource.text(),
            catch: () => new Error(HTTP_REQUEST_FAILED),
          }),
          Effect.map((text) =>
            Option.match(Option.fromNullOr(request.headers.get("content-type")), {
              onNone: () => HttpClientRequest.bodyText(asSent, text),
              onSome: (contentType) => HttpClientRequest.bodyText(asSent, text, contentType),
            }),
          ),
          Effect.map((withBody) => HttpClientRequest.setHeaders(withBody, request.headers)),
        );

  const sendRequest: Effect.Effect<Response, Error, HttpClient.HttpClient> = pipe(
    builtRequest,
    Effect.flatMap((prepared) =>
      pipe(
        HttpClient.execute(prepared),
        Effect.mapError(() => new Error(HTTP_REQUEST_FAILED)),
        Effect.flatMap((response) =>
          Option.match(HttpClientResponse.toWeb(response), {
            onNone: () => Effect.fail(new Error(HTTP_REQUEST_FAILED)),
            onSome: Effect.succeed,
          }),
        ),
      ),
    ),
  );

  const withSignal = Option.match(maybeSignal, {
    onNone: () => sendRequest,
    onSome: (signal) => Effect.raceFirst(sendRequest, waitForAbort(signal)),
  });

  const program = pipe(
    withSignal,
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, fetchRequestInit),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );

  const outcome = await Effect.runPromise(Effect.result(program));
  if (outcome._tag === "Failure") {
    throw outcome.failure;
  }
  return outcome.success;
};
