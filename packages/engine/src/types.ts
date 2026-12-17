import type { StepContext } from "./context.js";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export type WorkflowFn<I = any, O = any> = (ctx: StepContext, input: I) => Promise<O>;

export interface Workflow<I = any, O = any> {
  name: string;
  run: WorkflowFn<I, O>;
}

export function defineWorkflow<I = any, O = any>(name: string, run: WorkflowFn<I, O>): Workflow<I, O> {
  return { name, run };
}

/** Queue used when none is given. The stock AgentOS workers listen only to it. */
export const DEFAULT_QUEUE = "default";

/** Queue names are short identifiers (they also name a Redis doorbell queue). */
export function assertQueueName(queue: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(queue)) throw new Error(`queue name "${queue}" must match ^[a-zA-Z0-9_-]{1,64}$`);
  return queue;
}

export interface RunRow {
  id: string;
  project_id: string;
  agent_id: string | null;
  agent_version: number | null;
  workflow: string;
  queue: string;
  status: string;
  input: any;
  output: any;
  error: any;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  next_wake_at: Date | null;
  cancel_requested: boolean;
  attempt: number;
  created_at: Date;
}

export interface StepRow {
  id: string;
  run_id: string;
  seq: number;
  name: string;
  type: string;
  status: "running" | "completed" | "failed" | "waiting";
  attempt: number;
  idempotency_key: string;
  input: any;
  output: any;
  error: any;
}

export interface Logger {
  debug(obj: object | string, msg?: string): void;
  info(obj: object | string, msg?: string): void;
  warn(obj: object | string, msg?: string): void;
  error(obj: object | string, msg?: string): void;
  child?(bindings: object): Logger;
}

export const consoleLogger: Logger = {
  debug: () => {},
  info: (o, m) => console.log(m ?? "", typeof o === "string" ? o : JSON.stringify(o)),
  warn: (o, m) => console.warn(m ?? "", typeof o === "string" ? o : JSON.stringify(o)),
  error: (o, m) => console.error(m ?? "", typeof o === "string" ? o : JSON.stringify(o)),
};

export interface ApprovalRow {
  id: string;
  run_id: string;
  step_id: string | null;
  step_seq: number;
  tool_name: string;
  args: any;
  edited_args: any;
  status: "pending" | "approved" | "rejected" | "expired";
  reason: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
}

export interface ApprovalDecision {
  status: "approved" | "rejected" | "expired";
  /** Edited arguments, if the reviewer changed them. */
  args?: unknown;
  reason?: string | null;
  decidedBy?: string | null;
}
