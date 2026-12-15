"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useMemo, useState } from "react";
import { ArrowLeft, Ban, RotateCcw } from "lucide-react";
import { JsonBlock } from "@/components/json-block";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { api, useApi, useDebounced, useEventStream, useTicker, type RunDetail, type RunEvent, type Step } from "@/lib/api";
import { duration, tokens, usd } from "@/lib/format";
import { cn } from "@/lib/utils";

const TERMINAL = ["completed", "failed", "cancelled"];

const TYPE_COLORS: Record<string, string> = {
  llm: "bg-indigo-500",
  tool: "bg-teal-500",
  effect: "bg-teal-600",
  approval: "bg-amber-500",
  sleep: "bg-violet-400",
  value: "bg-zinc-400",
  step: "bg-sky-500",
};

export default function RunPage() {
  const { id } = useParams<{ id: string }>();
  const run = useApi<RunDetail>(`/runs/${id}`);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const refresh = useDebounced(() => void run.reload(), 120);
  useEventStream(`/runs/${id}/events`, (e) => {
    const ev = e as unknown as RunEvent;
    setEvents((prev) => (prev.some((p) => p.seq === ev.seq) ? prev : [...prev, ev]));
    refresh();
  });
  const r = run.data;
  const live = Boolean(r && !TERMINAL.includes(r.status));
  useTicker(live, 500);

  if (run.error) return <p className="p-8 text-sm text-red-600">Could not load run: {run.error}</p>;
  if (!r) return <p className="p-8 text-sm text-muted-foreground">Loading…</p>;

  const start = new Date(r.created_at).getTime();
  const end = r.finished_at ? new Date(r.finished_at).getTime() : Date.now();
  const step = r.steps.find((s) => s.seq === selected) ?? null;
  const output = r.output as { text?: string } | string | null;

  return (
    <div className="flex min-h-screen flex-col">
      <div className="border-b px-8 py-5">
        <Link href="/runs" className="mb-3 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-3" /> Runs
        </Link>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-3">
              <h1 className="text-lg font-semibold tracking-tight">
                {r.agent ? `${r.agent.name}` : r.workflow}
                {r.agent && <span className="ml-1.5 text-sm font-normal text-muted-foreground">v{r.agent.version}</span>}
              </h1>
              <StatusBadge status={r.status} />
            </div>
            <p className="mt-1 truncate font-mono text-xs text-muted-foreground">{r.id}</p>
            {r.input?.prompt && <p className="mt-2 max-w-3xl text-sm">{r.input.prompt}</p>}
          </div>
          <div className="flex shrink-0 gap-2">
            {live && (
              <Button variant="outline" size="sm" onClick={() => void api(`/runs/${r.id}/cancel`, { method: "POST" }).then(refresh)}>
                <Ban /> Cancel
              </Button>
            )}
            {r.status === "failed" && (
              <Button size="sm" onClick={() => void api(`/runs/${r.id}/retry`, { method: "POST" }).then(refresh)}>
                <RotateCcw /> Retry from failed step
              </Button>
            )}
          </div>
        </div>
        <dl className="mt-4 grid max-w-3xl grid-cols-2 gap-4 text-sm sm:grid-cols-5">
          <Stat label="Duration" value={duration(end - start)} />
          <Stat label="Steps" value={String(r.steps.length)} />
          <Stat label="LLM calls" value={String(r.totals.llmCalls)} />
          <Stat label="Tokens in / out" value={`${tokens(r.totals.inputTokens)} / ${tokens(r.totals.outputTokens)}`} />
          <Stat label="Cost" value={usd(r.totals.costUsd)} />
        </dl>
      </div>

      {(r.status === "completed" || r.status === "failed") && (
        <div className="border-b px-8 py-4">
          <h2 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {r.status === "failed" ? "Error" : "Output"}
          </h2>
          {r.status === "failed" ? (
            <p className="text-sm text-red-600">{r.error?.message}</p>
          ) : typeof output === "object" && output?.text ? (
            <div className="max-w-3xl text-sm leading-relaxed whitespace-pre-wrap">{output.text}</div>
          ) : (
            <JsonBlock value={r.output} />
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 px-8 py-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Timeline</h2>
            <Legend />
          </div>
          <Waterfall steps={r.steps} start={start} end={end} selected={selected} onSelect={setSelected} />
          <h2 className="mt-8 mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">Event log</h2>
          <EventLog events={events} start={start} />
        </div>
        {step && <StepPanel step={step} onClose={() => setSelected(null)} />}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function Legend() {
  return (
    <div className="flex gap-3 text-xs text-muted-foreground">
      {["llm", "tool", "approval", "sleep", "value"].map((t) => (
        <span key={t} className="flex items-center gap-1.5">
          <span className={cn("size-2 rounded-sm", TYPE_COLORS[t])} />
          {t}
        </span>
      ))}
    </div>
  );
}

function Waterfall({
  steps,
  start,
  end,
  selected,
  onSelect,
}: {
  steps: Step[];
  start: number;
  end: number;
  selected: number | null;
  onSelect: (seq: number) => void;
}) {
  const total = Math.max(end - start, 1);
  if (steps.length === 0) return <p className="text-sm text-muted-foreground">No steps yet.</p>;
  return (
    <div className="rounded-lg border">
      {steps.map((s) => {
        const s0 = new Date(s.started_at).getTime();
        const s1 = s.finished_at ? new Date(s.finished_at).getTime() : end;
        const left = ((s0 - start) / total) * 100;
        const width = Math.max(((s1 - s0) / total) * 100, 0.4);
        const llm = s.llm_calls.at(-1);
        return (
          <button
            key={s.id}
            onClick={() => onSelect(s.seq)}
            className={cn(
              "grid w-full grid-cols-[minmax(0,16rem)_1fr_6rem] items-center gap-3 border-b px-3 py-1.5 text-left text-xs last:border-b-0 hover:bg-muted/50",
              selected === s.seq && "bg-muted",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="w-5 shrink-0 text-right font-mono text-muted-foreground">{s.seq}</span>
              <span className="truncate font-medium">{s.name}</span>
              {s.attempt > 1 && (
                <span className="shrink-0 rounded bg-orange-500/15 px-1 text-[10px] text-orange-600">×{s.attempt}</span>
              )}
              {s.status === "failed" && <span className="shrink-0 text-red-600">failed</span>}
            </span>
            <span className="relative h-4 rounded-sm bg-muted/40">
              <span
                className={cn(
                  "absolute inset-y-0.5 rounded-sm",
                  TYPE_COLORS[s.type] ?? "bg-sky-500",
                  s.status === "failed" && "bg-red-500",
                  (s.status === "running" || s.status === "waiting") && "animate-pulse",
                )}
                style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }}
              />
            </span>
            <span className="text-right tabular-nums text-muted-foreground">
              {duration(s1 - s0)}
              {llm && <span className="block text-[10px]">{tokens(llm.input_tokens + llm.output_tokens)} tok</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function StepPanel({ step, onClose }: { step: Step; onClose: () => void }) {
  const ms = (step.finished_at ? new Date(step.finished_at).getTime() : Date.now()) - new Date(step.started_at).getTime();
  return (
    <aside className="sticky top-0 h-screen w-[28rem] shrink-0 overflow-y-auto border-l bg-background px-5 py-5">
      <div className="mb-4 flex items-start justify-between">
        <div>
          <p className="text-xs text-muted-foreground">
            Step {step.seq} · {step.type}
          </p>
          <h3 className="font-semibold">{step.name}</h3>
        </div>
        <Button variant="ghost" size="xs" onClick={onClose}>
          Close
        </Button>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs">
        <StatusBadge status={step.status} />
        <span className="text-muted-foreground">attempt {step.attempt}</span>
        <span className="text-muted-foreground">· {duration(ms)}</span>
      </div>
      <p className="mb-4 font-mono text-[11px] break-all text-muted-foreground">idempotency key: {step.idempotency_key}</p>
      {step.llm_calls.length > 0 && (
        <Section title="LLM calls">
          <div className="space-y-1.5">
            {step.llm_calls.map((c) => (
              <div key={c.id} className="grid grid-cols-4 gap-2 rounded-md border px-2.5 py-1.5 text-xs tabular-nums">
                <span className="col-span-4 font-medium">{c.model}</span>
                <span>
                  <span className="text-muted-foreground">in </span>
                  {tokens(c.input_tokens)}
                </span>
                <span>
                  <span className="text-muted-foreground">out </span>
                  {tokens(c.output_tokens)}
                </span>
                <span>{usd(c.cost_usd)}</span>
                <span>{duration(c.latency_ms)}</span>
              </div>
            ))}
          </div>
        </Section>
      )}
      {step.error && (
        <Section title="Error">
          <p className="text-xs text-red-600">{step.error.message}</p>
        </Section>
      )}
      <Section title="Input">
        <JsonBlock value={step.input} />
      </Section>
      <Section title="Output">
        <JsonBlock value={step.output} />
      </Section>
    </aside>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-5">
      <h4 className="mb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h4>
      {children}
    </section>
  );
}

function EventLog({ events, start }: { events: RunEvent[]; start: number }) {
  const sorted = useMemo(() => [...events].sort((a, b) => a.seq - b.seq), [events]);
  return (
    <div className="max-h-80 overflow-y-auto rounded-lg border font-mono text-xs">
      {sorted.map((e) => (
        <div key={e.seq} className="grid grid-cols-[3rem_5rem_11rem_1fr] gap-2 border-b px-3 py-1 last:border-b-0">
          <span className="text-muted-foreground">#{e.seq}</span>
          <span className="text-muted-foreground tabular-nums">+{duration(new Date(e.createdAt).getTime() - start)}</span>
          <span
            className={cn(
              e.type.includes("failed") && "text-red-600",
              e.type.includes("approval") && "text-amber-600",
              e.type.includes("completed") && "text-emerald-600",
              e.type.includes("retrying") && "text-orange-600",
            )}
          >
            {e.type}
          </span>
          <span className="truncate text-muted-foreground">{JSON.stringify(e.payload)}</span>
        </div>
      ))}
    </div>
  );
}
