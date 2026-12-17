// Ask the bot something, the way a chat widget or a Slack handler would.
//   npm run ask -- "Order A-1002 arrived damaged, can I get my money back?"
import { AgentOS } from "@paribeshn/agentos";
import { supportBot } from "./agent.js";

const prompt = process.argv.slice(2).join(" ") || "Order A-1002 arrived damaged. Can I get a refund?";
const client = new AgentOS(); // AGENTOS_URL and AGENTOS_API_KEY from .env

const agent = await client.agents.upsert(supportBot);
const run = await client.runs.start(agent.id, { prompt });
console.log(`run ${run.id} started (dashboard: http://localhost:3100/runs/${run.id})`);

for await (const ev of client.runs.stream(run.id)) {
  if (ev.type === "approval_requested") console.log("⏸  waiting for approval: open the dashboard's Approvals tab");
  else console.log(`· ${ev.type}`);
}
const done = await client.runs.get(run.id);
console.log(`\n${done.status}:`, (done.output as { text?: string } | null)?.text ?? done.error);
