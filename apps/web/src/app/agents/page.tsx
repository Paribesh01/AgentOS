"use client";

import { PageHeader } from "@/components/shell";
import { useApi } from "@/lib/api";
import { ago } from "@/lib/format";

interface AgentRow {
  id: string;
  name: string;
  version: number;
  model: string;
  system_prompt: string;
  tools: Array<{ kind: string; name?: string; server?: string; tools?: string[] }>;
  approval_policy: { require?: string[]; timeoutMs?: number; provider?: string; effort?: string };
  max_steps: number;
  queue?: string;
  created_at: string;
}

export default function AgentsPage() {
  const agents = useApi<AgentRow[]>("/agents");
  return (
    <div>
      <PageHeader
        title="Agents"
        description="Each change to a definition is a new version. Runs replay against the version they started with."
      />
      <div className="grid gap-4 px-8 py-6 lg:grid-cols-2">
        {agents.error && <p className="text-sm text-red-600">{agents.error}</p>}
        {agents.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No agents yet. Define one with <code className="font-mono">defineAgent()</code> or <code className="font-mono">POST /agents</code>.
          </p>
        )}
        {agents.data?.map((a) => (
          <div key={a.id} className="rounded-lg border p-5">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="font-semibold">
                {a.name} <span className="text-sm font-normal text-muted-foreground">v{a.version}</span>
              </h2>
              <span className="text-xs text-muted-foreground">updated {ago(a.created_at)}</span>
            </div>
            <p className="mt-1 font-mono text-xs text-muted-foreground">
              {a.model}
              {a.approval_policy.provider && ` · ${a.approval_policy.provider}`}
              {a.approval_policy.effort && ` · effort ${a.approval_policy.effort}`} · max {a.max_steps} steps
              {a.queue && a.queue !== "default" && ` · queue ${a.queue}`}
            </p>
            <p className="mt-3 line-clamp-3 text-sm text-muted-foreground">{a.system_prompt}</p>
            <div className="mt-4">
              <p className="mb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">Tools</p>
              <div className="flex flex-wrap gap-1.5">
                {a.tools.map((t, i) => (
                  <span key={i} className="rounded-md border px-2 py-0.5 font-mono text-xs">
                    {t.kind === "mcp" ? `mcp:${t.server}${t.tools ? `(${t.tools.join(",")})` : ""}` : t.name}
                  </span>
                ))}
                {a.tools.length === 0 && <span className="text-xs text-muted-foreground">none</span>}
              </div>
            </div>
            <div className="mt-3">
              <p className="mb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">Requires approval</p>
              <div className="flex flex-wrap gap-1.5">
                {(a.approval_policy.require ?? []).map((t) => (
                  <span key={t} className="rounded-md bg-amber-500/15 px-2 py-0.5 font-mono text-xs text-amber-700 dark:text-amber-400">
                    {t}
                  </span>
                ))}
                {(a.approval_policy.require ?? []).length === 0 && (
                  <span className="text-xs text-muted-foreground">only tools marked sensitive</span>
                )}
              </div>
            </div>
            <p className="mt-4 font-mono text-[11px] text-muted-foreground">{a.id}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
