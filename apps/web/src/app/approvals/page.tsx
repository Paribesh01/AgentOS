"use client";

import Link from "next/link";
import { useState } from "react";
import { Check, Pencil, X } from "lucide-react";
import { JsonBlock } from "@/components/json-block";
import { PageHeader } from "@/components/shell";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, useApi, useDebounced, useEventStream, type Approval } from "@/lib/api";
import { ago } from "@/lib/format";
import { cn } from "@/lib/utils";

export default function ApprovalsPage() {
  const [tab, setTab] = useState<"pending" | "all">("pending");
  const list = useApi<Approval[]>(`/approvals?status=${tab}`);
  const refresh = useDebounced(() => void list.reload(), 200);
  useEventStream("/events", (e) => {
    if (typeof e.type === "string" && (e.type.startsWith("approval") || e.type.startsWith("run_"))) refresh();
  });

  return (
    <div>
      <PageHeader
        title="Approvals"
        description="Sensitive tool calls wait here. The run holds no worker while it waits."
        actions={
          <div className="flex rounded-md border p-0.5 text-xs">
            {(["pending", "all"] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={cn("rounded px-3 py-1", tab === t ? "bg-muted font-medium" : "text-muted-foreground")}
              >
                {t}
              </button>
            ))}
          </div>
        }
      />
      <div className="space-y-4 px-8 py-6">
        {list.error && <p className="text-sm text-red-600">{list.error}</p>}
        {list.data?.length === 0 && <p className="py-10 text-center text-sm text-muted-foreground">Nothing waiting for you.</p>}
        {list.data?.map((a) => <ApprovalCard key={a.id} a={a} onDone={refresh} />)}
      </div>
    </div>
  );
}

function ApprovalCard({ a, onDone }: { a: Approval; onDone: () => void }) {
  const [editing, setEditing] = useState(false);
  const [args, setArgs] = useState(JSON.stringify(a.args, null, 2));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = a.status === "pending";

  async function decide(decision: "approve" | "reject") {
    setBusy(true);
    setError(null);
    try {
      let edited: unknown;
      if (decision === "approve" && editing) edited = JSON.parse(args);
      await api(`/approvals/${a.id}/decide`, {
        method: "POST",
        json: { decision, ...(edited !== undefined ? { args: edited } : {}), ...(reason ? { reason } : {}) },
      });
      onDone();
    } catch (e) {
      setError(e instanceof SyntaxError ? "Arguments are not valid JSON" : (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={cn("rounded-lg border p-5", pending && "border-amber-500/40 bg-amber-500/[0.03]")}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm font-semibold">{a.tool_name}</span>
            <StatusBadge status={a.status} />
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {a.agent_name ?? "workflow"} ·{" "}
            <Link href={`/runs/${a.run_id}`} className="underline underline-offset-2">
              run {a.run_id.slice(0, 8)}
            </Link>{" "}
            · requested {ago(a.created_at)}
            {pending && a.expires_at && <> · expires {new Date(a.expires_at).toLocaleString()}</>}
          </p>
          {a.run_input?.prompt && <p className="mt-2 text-sm text-muted-foreground">“{a.run_input.prompt}”</p>}
        </div>
      </div>

      <div className="mt-4">
        <p className="mb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {editing ? "Edit arguments" : "Arguments"}
        </p>
        {editing ? (
          <Textarea className="min-h-40 font-mono text-xs" value={args} onChange={(e) => setArgs(e.target.value)} />
        ) : (
          <JsonBlock value={a.edited_args ?? a.args} />
        )}
      </div>

      {!pending && (
        <p className="mt-3 text-xs text-muted-foreground">
          {a.status} by {a.decided_by ?? "system"}
          {a.decided_at && <> {ago(a.decided_at)}</>}
          {a.reason && <> — “{a.reason}”</>}
        </p>
      )}

      {pending && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button onClick={() => void decide("approve")} disabled={busy}>
            <Check /> {editing ? "Approve with edits" : "Approve"}
          </Button>
          <Button variant="outline" onClick={() => setEditing((v) => !v)} disabled={busy}>
            <Pencil /> {editing ? "Cancel edit" : "Edit"}
          </Button>
          <Input
            className="h-9 max-w-xs"
            placeholder="Reason (sent to the agent on reject)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Button variant="destructive" onClick={() => void decide("reject")} disabled={busy}>
            <X /> Reject
          </Button>
          {error && <span className="text-sm text-red-600">{error}</span>}
        </div>
      )}
    </div>
  );
}
