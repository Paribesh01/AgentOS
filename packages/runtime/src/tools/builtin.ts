import { defineTool, z, type ToolDefinition } from "@paribeshn/agentos";
import { createPool, type Pool } from "@agentos/db/pool";
import type { Store } from "@agentos/engine";

const MAX_BODY = 20_000;
const truncate = (s: string, n = MAX_BODY) => (s.length > n ? `${s.slice(0, n)}\n…[truncated ${s.length - n} chars]` : s);

function httpError(status: number, body: string): Error {
  return Object.assign(new Error(`HTTP ${status}: ${body.slice(0, 300)}`), { status });
}

/** http_request: any HTTP call. Non-GET requests carry the step's Idempotency-Key header. */
export const httpRequestTool = defineTool({
  name: "http_request",
  description: "Make an HTTP request and return the status and response body (truncated to 20k chars).",
  input: z.object({
    url: z.string().url(),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional().describe("Raw request body, e.g. a JSON string"),
  }),
  retry: { maxAttempts: 3, timeoutMs: 30_000 },
  run: async ({ url, method, headers, body }, { signal, idempotencyKey }) => {
    const res = await fetch(url, {
      method,
      signal,
      headers: { ...(method !== "GET" ? { "Idempotency-Key": idempotencyKey } : {}), ...headers },
      body: method === "GET" ? undefined : body,
    });
    const text = await res.text();
    // 5xx/429 are retried by the engine; other statuses go back to the LLM as data.
    if (res.status >= 500 || res.status === 429) throw httpError(res.status, text);
    return { status: res.status, contentType: res.headers.get("content-type"), body: truncate(text) };
  },
});

export interface BuiltinDeps {
  store: Store;
  /** Database the postgres_query tool reads from. Default QUERY_DATABASE_URL or DATABASE_URL. */
  queryPool?: Pool;
  env?: NodeJS.ProcessEnv;
}

/** send_email via Resend with the step's idempotency key; dry-run mode records to processed_keys. */
export function sendEmailTool(deps: BuiltinDeps): ToolDefinition {
  const env = deps.env ?? process.env;
  return defineTool({
    name: "send_email",
    description: "Send an email. This is a real side effect: it is sent exactly once per tool call.",
    input: z.object({
      to: z.string().email(),
      subject: z.string().min(1),
      body: z.string().min(1).describe("Plain-text body"),
    }),
    sensitive: true,
    retry: { maxAttempts: 4, timeoutMs: 20_000 },
    run: async ({ to, subject, body }, { signal, idempotencyKey }) => {
      if (!env.RESEND_API_KEY) {
        // No provider configured: our own tool, so the key goes into processed_keys
        // in the same transaction as the "send" (an outbox row).
        const { result, duplicate } = await deps.store.exactlyOnce(idempotencyKey, "send_email", async () => ({
          id: `dryrun_${idempotencyKey}`,
          to,
          subject,
          sentAt: new Date().toISOString(),
          dryRun: true,
        }));
        return { ...result, duplicate };
      }
      // Resend deduplicates on Idempotency-Key, so a retried step never sends twice.
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        signal,
        headers: {
          authorization: `Bearer ${env.RESEND_API_KEY}`,
          "content-type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ from: env.EMAIL_FROM ?? "agentos@example.com", to, subject, text: body }),
      });
      const text = await res.text();
      if (!res.ok) throw httpError(res.status, text);
      return { id: (JSON.parse(text) as { id: string }).id, to, subject };
    },
  });
}

/** postgres_query: read-only SQL in a READ ONLY transaction with a statement timeout. */
export function postgresQueryTool(deps: BuiltinDeps): ToolDefinition {
  let pool = deps.queryPool;
  return defineTool({
    name: "postgres_query",
    description:
      "Run a read-only SQL query against the configured Postgres database. Returns at most 100 rows. Writes are rejected.",
    input: z.object({ sql: z.string().min(1), params: z.array(z.unknown()).optional() }),
    retry: { maxAttempts: 2, timeoutMs: 15_000 },
    run: async ({ sql, params }) => {
      pool ??= createPool(process.env.QUERY_DATABASE_URL ?? process.env.DATABASE_URL, 3);
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await client.query("SET LOCAL statement_timeout = 10000");
        const res = await client.query(sql, params ?? []);
        return { rowCount: res.rowCount, rows: res.rows.slice(0, 100), truncated: res.rows.length > 100 };
      } catch (err) {
        const e = err as { code?: string; message: string };
        // SQL errors (syntax, permission, read-only violation) are the model's to fix, not ours to retry.
        if (e.code && /^(42|25|22)/.test(e.code)) throw Object.assign(new Error(e.message), { retryable: false });
        throw err;
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  });
}

/** web_search: Tavily when TAVILY_API_KEY is set, otherwise Wikipedia search (no key needed). */
export function webSearchTool(env: NodeJS.ProcessEnv = process.env): ToolDefinition {
  return defineTool({
    name: "web_search",
    description: "Search the web. Returns a list of results with title, url and a content snippet.",
    input: z.object({ query: z.string().min(1), maxResults: z.number().int().min(1).max(10).default(5) }),
    retry: { maxAttempts: 3, timeoutMs: 20_000 },
    run: async ({ query, maxResults }, { signal }) => {
      if (env.TAVILY_API_KEY) {
        const res = await fetch("https://api.tavily.com/search", {
          method: "POST",
          signal,
          headers: { "content-type": "application/json", authorization: `Bearer ${env.TAVILY_API_KEY}` },
          body: JSON.stringify({ query, max_results: maxResults }),
        });
        const text = await res.text();
        if (!res.ok) throw httpError(res.status, text);
        const data = JSON.parse(text) as { results: { title: string; url: string; content: string }[] };
        return { source: "tavily", results: data.results.map((r) => ({ title: r.title, url: r.url, snippet: truncate(r.content, 1000) })) };
      }
      const url = new URL("https://en.wikipedia.org/w/api.php");
      url.search = new URLSearchParams({
        action: "query",
        list: "search",
        srsearch: query,
        srlimit: String(maxResults),
        format: "json",
        origin: "*",
      }).toString();
      const res = await fetch(url, { signal, headers: { "user-agent": "AgentOS/0.1 (durable agent runtime)" } });
      const text = await res.text();
      if (!res.ok) throw httpError(res.status, text);
      const data = JSON.parse(text) as { query: { search: { title: string; snippet: string }[] } };
      return {
        source: "wikipedia",
        results: data.query.search.map((r) => ({
          title: r.title,
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, "_"))}`,
          snippet: r.snippet.replace(/<[^>]+>/g, ""),
        })),
      };
    },
  });
}

export function builtinTools(deps: BuiltinDeps): ToolDefinition[] {
  return [httpRequestTool, sendEmailTool(deps), postgresQueryTool(deps), webSearchTool(deps.env)];
}
