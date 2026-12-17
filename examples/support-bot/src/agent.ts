import { builtin, defineAgent } from "@paribeshn/agentos";
import { createTicket, lookupOrder, refundOrder } from "./tools.js";

export const supportBot = defineAgent({
  name: "support-bot",
  // Only workers listening to "support" (this project's worker) run it; the stock
  // AgentOS workers don't have these tools.
  queue: "support",
  model: "claude-sonnet-5-5",
  system:
    "You are a customer support agent for an online shop. Look up the order first. " +
    "Refund damaged or missing items with refund_order; otherwise open a ticket with create_ticket. " +
    "Answer the customer in two or three sentences.",
  tools: [lookupOrder, createTicket, refundOrder, builtin("http_request")],
  approval: { require: ["refund_order"] },
  maxSteps: 10,
});
