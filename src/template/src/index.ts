export interface WorkerEnv {
  readonly SERVICE_NAME: string;
}

export function handleRequest(request: Request, env: WorkerEnv): Response {
  const url = new URL(request.url);
  if (url.pathname === "/health") {
    return Response.json({ status: "ok", service: env.SERVICE_NAME });
  }
  return new Response(`Hello from ${env.SERVICE_NAME}\n`, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

export default {
  fetch(request: Request, env: WorkerEnv): Response {
    return handleRequest(request, env);
  },
};
