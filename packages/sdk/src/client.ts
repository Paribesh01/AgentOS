import type { AgentDefinition } from "./agent.js";
import { toAgentSpec } from "./agent.js";

export interface RunEvent {
  id: string;
  runId: string;
  seq: number;
  type: string;
  payload: unknown;
  createdAt: string;
}

export interface Run {
  id: string;
  status: string;
  output: unknown;
  error: unknown;
  [k: string]: unknown;
}

export interface ClientOptions {
  baseUrl?: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

/** HTTP client for the AgentOS API. */
export class AgentOS {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly f: typeof fetch;

  constructor(opts: ClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.AGENTOS_URL ?? "http://localhost:4000").replace(/\/$/, "");
    this.apiKey = opts.apiKey ?? process.env.AGENTOS_API_KEY ?? "";
    this.f = opts.fetch ?? fetch;
  }

  private async req<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await this.f(`${this.baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw Object.assign(new Error(`AgentOS ${method} ${path}: ${res.status} ${await res.text()}`), { status: res.status });
    return (await res.json()) as T;
  }

  readonly agents = {
    /** Create or update an agent. Each call with a changed definition creates a new version. */
    upsert: (def: AgentDefinition) => this.req<{ id: string; version: number }>("POST", "/agents", toAgentSpec(def)),
    get: (id: string) => this.req<unknown>("GET", `/agents/${id}`),
  };

  readonly runs = {
    start: (agentId: string, input: { prompt: string; [k: string]: unknown }, opts: { idempotencyKey?: string } = {}) =>
      this.req<Run>("POST", `/agents/${agentId}/runs`, input, opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
    /**
     * Start a run of a code workflow (defineWorkflow) registered on a worker. `queue` must be one
     * that worker listens to (default "default").
     */
    startWorkflow: (workflow: string, input: unknown = {}, opts: { queue?: string; idempotencyKey?: string } = {}) =>
      this.req<Run>(
        "POST",
        "/runs",
        { workflow, input, ...(opts.queue ? { queue: opts.queue } : {}) },
        opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {},
      ),
    get: (id: string) => this.req<Run>("GET", `/runs/${id}`),
    list: (q: { status?: string; agent?: string; cursor?: string } = {}) =>
      this.req<{ items: Run[]; nextCursor: string | null }>("GET", `/runs?${new URLSearchParams(q as Record<string, string>)}`),
    cancel: (id: string) => this.req<{ status: string }>("POST", `/runs/${id}/cancel`),
    retry: (id: string) => this.req<{ status: string }>("POST", `/runs/${id}/retry`),
    /** Stream the run's events (Server-Sent Events) until the run finishes. */
    stream: (id: string) => this.streamEvents(id),
  };

  readonly approvals = {
    list: (status = "pending") => this.req<unknown[]>("GET", `/approvals?status=${status}`),
    decide: (id: string, d: { decision: "approve" | "reject"; args?: unknown; reason?: string }) =>
      this.req<unknown>("POST", `/approvals/${id}/decide`, d),
  };

  private async *streamEvents(id: string): AsyncGenerator<RunEvent> {
    const res = await this.f(`${this.baseUrl}/runs/${id}/events`, {
      headers: { accept: "text/event-stream", authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok || !res.body) throw new Error(`stream failed: ${res.status}`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = chunk
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n");
        if (!data) continue;
        const ev = JSON.parse(data) as RunEvent;
        yield ev;
        if (["run_completed", "run_failed", "run_cancelled"].includes(ev.type)) return;
      }
    }
  }
}
