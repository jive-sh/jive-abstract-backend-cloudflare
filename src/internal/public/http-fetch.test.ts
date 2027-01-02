import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS } from "./d1-state";
import { effectHttpFetch } from "./http-fetch";
import { DEFAULT_DEPLOY_RUNTIME } from "./operations";

interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const TRACE_HEADERS = ["b3", "traceparent", "tracestate", "x-b3-traceid", "x-b3-spanid"] as const;

async function captureRejection(promise: Promise<unknown>): Promise<Option.Option<unknown>> {
  return promise.then(
    () => Option.none<unknown>(),
    (error: unknown) => Option.some(error),
  );
}

describe("effectHttpFetch", () => {
  test("is wired as the default fetchFn for deploy runtime and D1 state options", () => {
    expect(DEFAULT_DEPLOY_RUNTIME.fetchFn).toBe(effectHttpFetch);
    expect(DEFAULT_CLOUDFLARE_D1_STATE_OPTIONS.fetchFn).toBe(effectHttpFetch);
  });

  test("preserves JSON body, Content-Length, Authorization, Content-Type on GET/POST, and sends no trace headers", async () => {
    const captured: Array<CapturedRequest> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const headers: Record<string, string> = {};
        for (const [name, value] of request.headers.entries()) {
          headers[name.toLowerCase()] = value;
        }
        const url = new URL(request.url);
        captured.push({
          method: request.method,
          path: `${url.pathname}${url.search}`,
          headers,
          body: await request.text(),
        });
        return Response.json({ ok: true });
      },
    });

    try {
      const origin = server.url.origin;
      const postBody = JSON.stringify({ sql: "SELECT 1" });
      const postResponse = await effectHttpFetch(`${origin}/d1/query`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: "Bearer test-deploy-token",
          "Content-Type": "application/json",
        },
        body: postBody,
      });
      expect(postResponse.status).toBe(200);
      expect(await postResponse.json()).toEqual({ ok: true });

      const getUrl = new URL("/token?audience=jive-organization%3Ajive-sh", origin);
      const getResponse = await effectHttpFetch(getUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: "Bearer oidc-secret",
          "Content-Type": "application/json",
        },
      });
      expect(getResponse.status).toBe(200);
      expect(await getResponse.json()).toEqual({ ok: true });

      expect(captured).toHaveLength(2);
      const postReq = Option.getOrThrow(Option.fromUndefinedOr(captured[0]));
      expect(postReq.method).toBe("POST");
      expect(postReq.path).toBe("/d1/query");
      expect(postReq.body).toBe(postBody);
      expect(Option.fromUndefinedOr(postReq.headers["authorization"])).toEqual(Option.some("Bearer test-deploy-token"));
      expect(Option.fromUndefinedOr(postReq.headers["content-type"])).toEqual(Option.some("application/json"));
      expect(Option.fromUndefinedOr(postReq.headers["content-length"])).toEqual(Option.some(String(Buffer.byteLength(postBody))));
      for (const traceHeader of TRACE_HEADERS) {
        expect(Object.hasOwn(postReq.headers, traceHeader)).toBe(false);
      }

      const getReq = Option.getOrThrow(Option.fromUndefinedOr(captured[1]));
      expect(getReq.method).toBe("GET");
      expect(getReq.path).toBe("/token?audience=jive-organization%3Ajive-sh");
      expect(getReq.body).toBe("");
      expect(Option.fromUndefinedOr(getReq.headers["authorization"])).toEqual(Option.some("Bearer oidc-secret"));
      expect(Option.fromUndefinedOr(getReq.headers["content-type"])).toEqual(Option.some("application/json"));
      for (const traceHeader of TRACE_HEADERS) {
        expect(Object.hasOwn(getReq.headers, traceHeader)).toBe(false);
      }
    } finally {
      await server.stop(true);
    }
  });

  test("refuses HTTP redirects when redirect is set to error", async () => {
    const visited: Array<string> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const url = new URL(request.url);
        visited.push(url.pathname);
        if (url.pathname === "/start") {
          return new Response("", {
            status: 302,
            headers: { location: `${url.origin}/redirected` },
          });
        }
        return Response.json({ reached: true });
      },
    });

    try {
      const maybeError = await captureRejection(
        effectHttpFetch(`${server.url.origin}/start`, {
          method: "GET",
          redirect: "error",
          headers: { Authorization: "Bearer redirect-secret-marker" },
        }),
      );
      const caught = Option.getOrThrow(maybeError);
      expect(caught).toBeInstanceOf(Error);
      if (caught instanceof Error) {
        expect(caught.message).toBe("HTTP request failed");
      }
      expect(visited).toEqual(["/start"]);
    } finally {
      await server.stop(true);
    }
  });

  test("honors AbortSignal timeouts and pre-aborted signals", async () => {
    let hitCount = 0;
    const pending: Array<() => void> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        hitCount += 1;
        return new Promise<Response>((resolve) => {
          const finish = () => {
            resolve(new Response("late", { status: 200 }));
          };
          pending.push(finish);
          request.signal.addEventListener("abort", finish, { once: true });
        });
      },
    });

    try {
      const preAborted = new AbortController();
      preAborted.abort();
      const preAbortedError = Option.getOrThrow(
        await captureRejection(
          effectHttpFetch(`${server.url.origin}/stall`, {
            method: "GET",
            signal: preAborted.signal,
          }),
        ),
      );
      expect(preAbortedError).toBeInstanceOf(Error);
      if (preAbortedError instanceof Error) {
        expect(preAbortedError.message).toBe("HTTP request aborted");
      }
      expect(hitCount).toBe(0);

      const timeoutError = Option.getOrThrow(
        await captureRejection(
          effectHttpFetch(`${server.url.origin}/stall`, {
            method: "GET",
            signal: AbortSignal.timeout(50),
          }),
        ),
      );
      expect(timeoutError).toBeInstanceOf(Error);
      if (timeoutError instanceof Error) {
        expect(timeoutError.message).toBe("HTTP request timed out");
      }
      expect(hitCount).toBe(1);
    } finally {
      for (const finish of pending) {
        finish();
      }
      await server.stop(true);
    }
  });

  test("sanitizes transport errors so tokens, headers, query parameters, and JSON bodies never leak", async () => {
    const tokenMarker = "marker-bearer-token-9f3a";
    const queryMarker = "marker-query-7c1e";
    const bodyMarker = "marker-body-secret-4b8d";

    const closed = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(""),
    });
    const closedOrigin = closed.url.origin;
    await closed.stop(true);

    const caught = Option.getOrThrow(
      await captureRejection(
        effectHttpFetch(`${closedOrigin}/issue?token=${queryMarker}`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
          headers: {
            Authorization: `Bearer ${tokenMarker}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ secret: bodyMarker }),
        }),
      ),
    );

    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toBe("HTTP request failed");
      expect(Option.fromUndefinedOr(caught.cause)).toEqual(Option.none());
    }
    const serialized = [Bun.inspect(caught), String(caught), caught instanceof Error ? Bun.inspect(caught.cause) : ""].join("\n");
    expect({
      token: serialized.includes(tokenMarker),
      query: serialized.includes(queryMarker),
      body: serialized.includes(bodyMarker),
    }).toEqual({
      token: false,
      query: false,
      body: false,
    });
  });
});
