// Usage: pnpm --filter @agentos/worker start:run [workflow] [jsonInput]
import { DEFAULT_PROJECT_ID, createPool } from "@agentos/db";
import { BullDoorbell, Store } from "@agentos/engine";



const [workflow = "toy", rawInput = "{}"] = process.argv.slice(2);
const pool = createPool();
const store = new Store(pool);
await store.ensureProject(DEFAULT_PROJECT_ID);
const run = await store.createRun({ projectId: DEFAULT_PROJECT_ID, workflow, input: JSON.parse(rawInput) });
const bell = new BullDoorbell();
await bell.ring(run.id).catch(() => {});
await bell.close();
console.log(run.id);
await pool.end();
