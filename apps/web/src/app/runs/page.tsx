"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Play } from "lucide-react";
import { PageHeader } from "@/components/shell";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, useApi, useDebounced, useEventStream, useTicker, type RunListItem } from "@/lib/api";
import { ago, duration, usd } from "@/lib/format";
import { cn } from "@/lib/utils";

const FILTERS = ["all", "running", "waiting_approval", "sleeping", "queued", "completed", "failed", "cancelled"];

interface AgentRow {
  id: string;
  name: string;
  version: number;
  model: string;
}

export default function RunsPage() {
  const [status, setStatus] = useState("all");
  const [cursor, setCursor] = useState<string | null>(null);
  const qs = new URLSearchParams({ limit: "50", ...(status !== "all" ? { status } : {}), ...(cursor ? { cursor } : {}) });
  const runs = useApi<{ items: RunListItem[]; nextCursor: string | null }>(`/runs?${qs}`);
  const refresh = useDebounced(() => void runs.reload(), 250);
  useEventStream("/events", refresh);
  useTicker(Boolean(runs.data?.items.some((r) => !r.finished_at)));

  return (
    <div>
      <PageHeader title="Runs" description="Every agent and workflow execution, updated live." />
      <StartRun onStarted={refresh} />
      <div className="flex flex-wrap gap-1 px-8 pt-4">
        {FILTERS.map((f) => (
          <button
            key={f}
            onClick={() => {
              setStatus(f);
              setCursor(null);
            }}
            className={cn(
              "rounded-full border px-3 py-1 text-xs transition-colors",
              status === f ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:bg-muted",
            )}
          >
            {f === "waiting_approval" ? "needs approval" : f}
          </button>
        ))}
      </div>
      <div className="px-8 py-4">
        {runs.error && <p className="mb-3 text-sm text-red-600">Could not load runs: {runs.error}</p>}
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Status</TableHead>
                <TableHead>Agent / workflow</TableHead>
                <TableHead className="w-[40%]">Input</TableHead>
                <TableHead className="text-right">Duration</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead className="text-right">Started</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.data?.items.map((r) => {
                const end = r.finished_at ? new Date(r.finished_at).getTime() : Date.now();
                return (
                  <TableRow key={r.id} className="cursor-pointer">
                    <TableCell>
                      <Link href={`/runs/${r.id}`} className="block">
                        <StatusBadge status={r.status} />
                      </Link>
                    </TableCell>
                    <TableCell>
                      <Link href={`/runs/${r.id}`} className="block font-medium">
                        {r.agent_name ?? r.workflow}
                        {r.agent_version && <span className="ml-1 text-xs text-muted-foreground">v{r.agent_version}</span>}
                      </Link>
                    </TableCell>
                    <TableCell className="max-w-0">
                      <Link href={`/runs/${r.id}`} className="block truncate text-muted-foreground">
                        {r.input?.prompt ?? JSON.stringify(r.input)}
                      </Link>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{duration(end - new Date(r.created_at).getTime())}</TableCell>
                    <TableCell className="text-right tabular-nums">{usd(r.cost_usd)}</TableCell>
                    <TableCell className="text-right text-muted-foreground">{ago(r.created_at)}</TableCell>
                  </TableRow>
                );
              })}
              {runs.data && runs.data.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-10 text-center text-muted-foreground">
                    No runs yet. Start one above, or with <code className="font-mono">POST /agents/:id/runs</code>.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div className="mt-3 flex justify-end gap-2">
          {cursor && (
            <Button variant="outline" size="sm" onClick={() => setCursor(null)}>
              Newest
            </Button>
          )}
          {runs.data?.nextCursor && (
            <Button variant="outline" size="sm" onClick={() => setCursor(runs.data!.nextCursor)}>
              Older
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function StartRun({ onStarted }: { onStarted: () => void }) {
  const router = useRouter();
  const agents = useApi<AgentRow[]>("/agents");
  const [agentId, setAgentId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = agentId || agents.data?.[0]?.id || "";

  async function start() {
    if (!selected || !prompt.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const run = await api<{ id: string }>(`/agents/${selected}/runs`, {
        method: "POST",
        json: { prompt },
        headers: { "idempotency-key": crypto.randomUUID() },
      });
      onStarted();
      router.push(`/runs/${run.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-end gap-3 border-b bg-muted/10 px-8 py-4">
      <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
        Agent
        <select
          className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
          value={selected}
          onChange={(e) => setAgentId(e.target.value)}
        >
          {agents.data?.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} (v{a.version})
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
        Prompt
        <Textarea
          rows={1}
          className="min-h-9 resize-y text-sm text-foreground"
          placeholder="Research durable execution and summarize it with three sources"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void start();
          }}
        />
      </label>
      <Button onClick={() => void start()} disabled={busy || !selected || !prompt.trim()}>
        <Play /> Start run
      </Button>
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
