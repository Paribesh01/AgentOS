import { cn } from "@/lib/utils";

const STYLES: Record<string, string> = {
  queued: "bg-muted text-muted-foreground",
  running: "bg-blue-500/15 text-blue-600 dark:text-blue-400",
  waiting_approval: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  waiting: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  sleeping: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  completed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  approved: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  failed: "bg-red-500/15 text-red-600 dark:text-red-400",
  rejected: "bg-red-500/15 text-red-600 dark:text-red-400",
  cancelled: "bg-muted text-muted-foreground line-through",
  expired: "bg-muted text-muted-foreground",
  pending: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
};

const LABELS: Record<string, string> = { waiting_approval: "needs approval" };

export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const live = status === "running";
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap",
        STYLES[status] ?? "bg-muted text-muted-foreground",
        className,
      )}
    >
      {live && <span className="size-1.5 animate-pulse rounded-full bg-current" />}
      {LABELS[status] ?? status}
    </span>
  );
}
