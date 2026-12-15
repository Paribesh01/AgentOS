"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Activity, Bot, Inbox, Plug } from "lucide-react";
import { useApi, useDebounced, useEventStream, type Approval } from "@/lib/api";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/runs", label: "Runs", icon: Activity },
  { href: "/approvals", label: "Approvals", icon: Inbox },
  { href: "/agents", label: "Agents", icon: Bot },
  { href: "/mcp", label: "MCP servers", icon: Plug },
];

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const pending = useApi<Approval[]>("/approvals?status=pending");
  const refresh = useDebounced(() => void pending.reload(), 300);
  const connected = useEventStream("/events", (e) => {
    if (typeof e.type === "string" && e.type.startsWith("approval")) refresh();
  });
  const count = pending.data?.length ?? 0;

  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 flex h-screen w-56 shrink-0 flex-col border-r bg-muted/20 px-3 py-4">
        <Link href="/runs" className="mb-6 flex items-center gap-2 px-2">
          <span className="grid size-7 place-items-center rounded-md bg-foreground font-mono text-xs font-bold text-background">
            OS
          </span>
          <span className="font-semibold tracking-tight">AgentOS</span>
        </Link>
        <nav className="flex flex-col gap-0.5">
          {NAV.map(({ href, label, icon: Icon }) => {
            const active = pathname === href || pathname.startsWith(`${href}/`);
            return (
              <Link
                key={href}
                href={href}
                className={cn(
                  "flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                  active && "bg-muted font-medium text-foreground",
                )}
              >
                <Icon className="size-4" />
                <span className="flex-1">{label}</span>
                {href === "/approvals" && count > 0 && (
                  <span className="rounded-full bg-amber-500 px-1.5 text-[11px] font-semibold text-white tabular-nums">
                    {count}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>
        <div className="mt-auto flex items-center gap-2 px-2 text-xs text-muted-foreground">
          <span className={cn("size-2 rounded-full", connected ? "bg-emerald-500" : "bg-muted-foreground/40")} />
          {connected ? "Live" : "Connecting…"}
        </div>
      </aside>
      <main className="min-w-0 flex-1">{children}</main>
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b px-8 py-5">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}
