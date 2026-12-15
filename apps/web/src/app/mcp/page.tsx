"use client";

import { useState } from "react";
import { Plus, RefreshCw } from "lucide-react";
import { JsonBlock } from "@/components/json-block";
import { PageHeader } from "@/components/shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, useApi } from "@/lib/api";
import { ago } from "@/lib/format";
import { cn } from "@/lib/utils";

interface Server {
  id: string;
  name: string;
  transport: "stdio" | "http";
  url_or_command: string;
  status: string;
  last_health_at: string | null;
  has_auth: boolean;
}

interface Tool {
  tool: string;
  policyName: string;
  description: string;
  inputSchema: unknown;
}

export default function McpPage() {
  const servers = useApi<Server[]>("/mcp-servers");
  return (
    <div>
      <PageHeader title="MCP servers" description="Connect any MCP server over stdio or HTTP. Credentials are encrypted and never sent to the model." />
      <div className="grid gap-6 px-8 py-6 xl:grid-cols-[1fr_24rem]">
        <div className="space-y-4">
          {servers.data?.length === 0 && <p className="text-sm text-muted-foreground">No servers registered yet.</p>}
          {servers.data?.map((s) => <ServerCard key={s.id} s={s} onChange={() => void servers.reload()} />)}
        </div>
        <Register onDone={() => void servers.reload()} />
      </div>
    </div>
  );
}

function ServerCard({ s, onChange }: { s: Server; onChange: () => void }) {
  const [tools, setTools] = useState<Tool[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [testArgs, setTestArgs] = useState("{}");
  const [testResult, setTestResult] = useState<unknown>(null);

  async function load() {
    setBusy(true);
    setError(null);
    try {
      setTools(await api<Tool[]>(`/mcp-servers/${s.id}/tools`));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onChange();
    }
  }

  async function test(tool: string) {
    setTestResult(null);
    try {
      setTestResult(await api(`/mcp-servers/${s.id}/test`, { method: "POST", json: { tool, args: JSON.parse(testArgs) } }));
    } catch (e) {
      setTestResult({ error: (e as Error).message });
    }
  }

  return (
    <div className="rounded-lg border p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span
              className={cn(
                "size-2 rounded-full",
                s.status === "healthy" ? "bg-emerald-500" : s.status === "unhealthy" ? "bg-red-500" : "bg-muted-foreground/40",
              )}
            />
            <h2 className="font-semibold">{s.name}</h2>
            <span className="rounded border px-1.5 text-[11px] text-muted-foreground">{s.transport}</span>
            {s.has_auth && <span className="rounded border px-1.5 text-[11px] text-muted-foreground">credentials set</span>}
          </div>
          <p className="mt-1 truncate font-mono text-xs text-muted-foreground">{s.url_or_command}</p>
          {s.last_health_at && <p className="mt-0.5 text-xs text-muted-foreground">checked {ago(s.last_health_at)}</p>}
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={busy}>
          <RefreshCw className={cn(busy && "animate-spin")} /> List tools
        </Button>
      </div>
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      {tools && (
        <div className="mt-4 divide-y rounded-md border">
          {tools.map((t) => (
            <div key={t.tool} className="px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-mono text-xs font-medium">{t.policyName}</p>
                  <p className="truncate text-xs text-muted-foreground">{t.description}</p>
                </div>
                <Button variant="ghost" size="xs" onClick={() => setTesting(testing === t.tool ? null : t.tool)}>
                  Test
                </Button>
              </div>
              {testing === t.tool && (
                <div className="mt-2 space-y-2">
                  <Textarea className="font-mono text-xs" rows={3} value={testArgs} onChange={(e) => setTestArgs(e.target.value)} />
                  <Button size="xs" onClick={() => void test(t.tool)}>
                    Call {t.tool}
                  </Button>
                  {testResult !== null && <JsonBlock value={testResult} />}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Register({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [target, setTarget] = useState("");
  const [secrets, setSecrets] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setError(null);
    try {
      const pairs = secrets
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]);
      const kv = Object.fromEntries(pairs);
      await api("/mcp-servers", {
        method: "POST",
        json: {
          name,
          transport,
          urlOrCommand: target,
          ...(pairs.length ? { auth: transport === "stdio" ? { env: kv } : { headers: kv } } : {}),
        },
      });
      setName("");
      setTarget("");
      setSecrets("");
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="h-fit rounded-lg border p-5">
      <h2 className="mb-4 font-semibold">Register a server</h2>
      <div className="space-y-3 text-sm">
        <Input placeholder="name, e.g. github" value={name} onChange={(e) => setName(e.target.value)} />
        <div className="flex rounded-md border p-0.5 text-xs">
          {(["stdio", "http"] as const).map((t) => (
            <button key={t} onClick={() => setTransport(t)} className={cn("flex-1 rounded py-1", transport === t ? "bg-muted font-medium" : "text-muted-foreground")}>
              {t}
            </button>
          ))}
        </div>
        <Input
          className="font-mono text-xs"
          placeholder={transport === "stdio" ? "npx -y @modelcontextprotocol/server-github" : "https://example.com/mcp"}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        />
        <Textarea
          className="font-mono text-xs"
          rows={3}
          placeholder={transport === "stdio" ? "GITHUB_PERSONAL_ACCESS_TOKEN=ghp_…" : "Authorization=Bearer …"}
          value={secrets}
          onChange={(e) => setSecrets(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          One {transport === "stdio" ? "env var" : "header"} per line. Stored encrypted (AES-256-GCM).
        </p>
        <Button className="w-full" onClick={() => void submit()} disabled={!name || !target}>
          <Plus /> Register
        </Button>
        {error && <p className="text-sm text-red-600">{error}</p>}
      </div>
    </div>
  );
}
