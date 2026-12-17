// Usage: pnpm --filter @agentos/worker start:agent <agent-name> "<prompt>"
import { DEFAULT_PROJECT_ID, createPool } from "@agentos/db";
import { BullDoorbell, Store } from "@agentos/engine";
import { latestAgentByName } from "@agentos/runtime";

const [name = "research-assistant", ...rest] = process.argv.slice(2);
const prompt = rest.join(" ") || "What is durable execution? Give me three sources.";
const pool = createPool();
const store = new Store(pool);
const agent = await latestAgentByName(pool, DEFAULT_PROJECT_ID, name);
if (!agent) {
  console.error(`agent "${name}" not found; start the worker once to sync code-defined agents`);
  process.exit(1);
}
const run = await store.createRun({
  projectId: DEFAULT_PROJECT_ID,
  workflow: "agent",
  agentId: agent.id,
  agentVersion: agent.version,
  queue: agent.queue,
  input: { prompt },
});
const bell = new BullDoorbell();
await bell.ring(run.id, 0, run.queue).catch(() => {});
await bell.close();
console.log(run.id);
await pool.end();
