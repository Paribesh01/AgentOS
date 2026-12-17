// Runs the support bot. Start one or several; kill one mid-run and another takes over.
import { startWorker } from "@paribeshn/agentos-worker";
import { supportBot } from "./agent.js";
import { tools } from "./tools.js";

const worker = await startWorker({
  queues: ["support"],
  agents: [supportBot],
  tools,
});
console.log(`worker ${worker.id} listening on ${worker.queues.join(", ")}`);
