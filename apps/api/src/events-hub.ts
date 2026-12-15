import { pg, databaseUrl } from "@agentos/db";

type Listener = (e: { runId: string; seq: number; type: string }) => void;

/**
 * One LISTEN connection per API process, fanned out to SSE subscribers.
 * NOTIFY carries only ids; subscribers read the event rows from Postgres,
 * so a missed notification is recovered on the next one (reads use seq > last).
 */
export class EventsHub {
  private client: InstanceType<typeof pg.Client> | null = null;
  private readonly byRun = new Map<string, Set<Listener>>();
  private readonly all = new Set<Listener>();
  private stopped = false;

  constructor(private readonly url = databaseUrl()) {}

  async start(): Promise<void> {
    this.stopped = false;
    const client = new pg.Client({ connectionString: this.url });
    client.on("notification", (msg) => {
      if (msg.channel !== "run_events" || !msg.payload) return;
      const e = JSON.parse(msg.payload) as { runId: string; seq: number; type: string };
      for (const l of this.byRun.get(e.runId) ?? []) l(e);
      for (const l of this.all) l(e);
    });
    client.on("error", () => this.reconnect());
    client.on("end", () => this.reconnect());
    await client.connect();
    await client.query("LISTEN run_events");
    this.client = client;
  }

  private reconnecting = false;
  private reconnect(): void {
    if (this.stopped || this.reconnecting) return;
    this.reconnecting = true;
    this.client = null;
    setTimeout(async () => {
      this.reconnecting = false;
      try {
        await this.start();
      } catch {
        this.reconnect();
      }
    }, 1000);
  }

  subscribe(runId: string | null, l: Listener): () => void {
    if (runId === null) {
      this.all.add(l);
      return () => this.all.delete(l);
    }
    let set = this.byRun.get(runId);
    if (!set) this.byRun.set(runId, (set = new Set()));
    set.add(l);
    return () => {
      set!.delete(l);
      if (set!.size === 0) this.byRun.delete(runId);
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.client?.end().catch(() => {});
  }
}
