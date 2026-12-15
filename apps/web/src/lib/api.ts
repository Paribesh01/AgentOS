"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export const BASE = "/api/agentos";

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
    cache: "no-store",
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(typeof data?.message === "string" ? data.message : JSON.stringify(data?.message ?? res.status));
  return data as T;
}

/** Fetch JSON and expose a reload function. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    if (!path) return;
    try {
      setData(await api<T>(path));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [path]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, loading, reload };
}

/** Subscribe to a Server-Sent Events stream through the proxy. */
export function useEventStream(path: string | null, onEvent: (e: { type: string; [k: string]: unknown }) => void) {
  const cb = useRef(onEvent);
  useEffect(() => {
    cb.current = onEvent;
  });
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!path) return;
    const es = new EventSource(`${BASE}${path}`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (m) => {
      try {
        cb.current(JSON.parse(m.data));
      } catch {
        /* keep-alive or partial frame */
      }
    };
    return () => es.close();
  }, [path]);
  return connected;
}

/** Collapse bursts of events into one call. */
export function useDebounced(fn: () => void, ms = 150) {
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  const f = useRef(fn);
  useEffect(() => {
    f.current = fn;
  });
  return useCallback(() => {
    if (t.current) clearTimeout(t.current);
    t.current = setTimeout(() => f.current(), ms);
  }, [ms]);
}

/** Re-render every `ms` while `active` (for running durations). */
export function useTicker(active: boolean, ms = 1000) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setN((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [active, ms]);
}

export interface RunListItem {
  id: string;
  workflow: string;
  status: string;
  agent_name: string | null;
  agent_version: number | null;
  input: { prompt?: string } & Record<string, unknown>;
  error: { message?: string } | null;
  created_at: string;
  finished_at: string | null;
  cost_usd: string | number;
}

export interface LlmCall {
  id: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  latency_ms: number;
}

export interface Step {
  id: string;
  seq: number;
  name: string;
  type: string;
  status: "running" | "completed" | "failed" | "waiting";
  attempt: number;
  idempotency_key: string;
  input: unknown;
  output: unknown;
  error: { message?: string; [k: string]: unknown } | null;
  started_at: string;
  finished_at: string | null;
  llm_calls: LlmCall[];
}

export interface Approval {
  id: string;
  run_id: string;
  step_seq: number;
  tool_name: string;
  args: unknown;
  edited_args: unknown;
  status: string;
  reason: string | null;
  decided_by: string | null;
  decided_at: string | null;
  expires_at: string | null;
  created_at: string;
  agent_name?: string | null;
  run_input?: { prompt?: string } | null;
}

export interface RunDetail extends RunListItem {
  output: unknown;
  lease_owner: string | null;
  attempt: number;
  updated_at: string;
  agent: { id: string; name: string; version: number; model: string } | null;
  steps: Step[];
  approvals: Approval[];
  totals: { inputTokens: number; outputTokens: number; costUsd: number; llmCalls: number };
}

export interface RunEvent {
  id: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}
