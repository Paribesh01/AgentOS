import type { NextRequest } from "next/server";

/**
 * Backend-for-frontend proxy: the browser talks to /api/agentos/*, this route
 * adds the API key server-side and forwards to the AgentOS API. Response
 * bodies are streamed through, so Server-Sent Events work unchanged.
 */
const API_URL = (process.env.AGENTOS_API_URL ?? "http://localhost:4000").replace(/\/$/, "");
const API_KEY = process.env.AGENTOS_API_KEY ?? "";

async function forward(req: NextRequest, ctx: RouteContext<"/api/agentos/[...path]">) {
  const { path } = await ctx.params;
  const url = `${API_URL}/${path.map(encodeURIComponent).join("/")}${req.nextUrl.search}`;
  const headers: Record<string, string> = { authorization: `Bearer ${API_KEY}`, "x-agentos-user": "dashboard" };
  for (const h of ["content-type", "accept", "idempotency-key", "last-event-id"]) {
    const v = req.headers.get(h);
    if (v) headers[h] = v;
  }
  const upstream = await fetch(url, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.text(),
    signal: req.signal,
    cache: "no-store",
  });
  const out = new Headers();
  for (const h of ["content-type", "cache-control"]) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  if (upstream.headers.get("content-type")?.includes("text/event-stream")) out.set("x-accel-buffering", "no");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export { forward as GET, forward as POST };
