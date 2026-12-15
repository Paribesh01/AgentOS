import { z } from "zod";

export type JsonSchema = Record<string, unknown>;

export interface ToolContext {
  runId: string;
  /** run_id:seq. Stable across retries and replays. Pass it to APIs that accept idempotency keys. */
  idempotencyKey: string;
  attempt: number;
  signal: AbortSignal;
}

export interface ToolRetry {
  maxAttempts?: number;
  baseMs?: number;
  maxMs?: number;
  timeoutMs?: number;
}

export interface ToolDefinition<I = any, O = any> {
  kind: "tool";
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Validates and parses model-supplied input. Throws on invalid input (a fatal error). */
  parse(input: unknown): I;
  run(input: I, ctx: ToolContext): Promise<O>;
  /** Always require human approval before running this tool. */
  sensitive?: boolean;
  retry?: ToolRetry;
}

export interface DefineToolOptions<S extends z.ZodType, O> {
  name: string;
  description: string;
  input: S;
  run(input: z.infer<S>, ctx: ToolContext): Promise<O>;
  sensitive?: boolean;
  retry?: ToolRetry;
}

/** Define a tool with a Zod input schema. The schema is sent to the LLM as JSON Schema. */
export function defineTool<S extends z.ZodType, O>(opts: DefineToolOptions<S, O>): ToolDefinition<z.infer<S>, O> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(opts.name)) {
    throw new Error(`tool name "${opts.name}" must match ^[a-zA-Z0-9_-]{1,64}$`);
  }
  const schema = z.toJSONSchema(opts.input, { target: "draft-7" }) as JsonSchema;
  delete schema.$schema;
  return {
    kind: "tool",
    name: opts.name,
    description: opts.description,
    inputSchema: schema,
    parse: (input) => {
      const r = opts.input.safeParse(input);
      if (!r.success) {
        throw Object.assign(new Error(`invalid input for ${opts.name}: ${r.error.message}`), { retryable: false });
      }
      return r.data;
    },
    run: opts.run,
    sensitive: opts.sensitive,
    retry: opts.retry,
  };
}

/** Reference to the tools of a registered MCP server. */
export interface McpToolsRef {
  kind: "mcp";
  server: string;
  /** Only expose these tools (default: all tools the server lists). */
  tools?: string[];
}

export function mcp(server: string, opts: { tools?: string[] } = {}): McpToolsRef {
  return { kind: "mcp", server, tools: opts.tools };
}

/** Reference a built-in tool by name: http_request, send_email, postgres_query, web_search. */
export interface BuiltinToolRef {
  kind: "builtin";
  name: string;
}

export function builtin(name: string): BuiltinToolRef {
  return { kind: "builtin", name };
}

export type AgentTool = ToolDefinition | McpToolsRef | BuiltinToolRef;
