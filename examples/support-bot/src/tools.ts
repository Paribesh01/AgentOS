import { defineTool, z } from "@paribeshn/agentos";
import { load, save } from "./store.js";

export const lookupOrder = defineTool({
  name: "lookup_order",
  description: "Look up an order by id (e.g. A-1001).",
  input: z.object({ orderId: z.string() }),
  run: async ({ orderId }) => load().orders[orderId] ?? { error: `no order ${orderId}` },
});

// Side effects use ctx.idempotencyKey (stable across retries and crash recovery), so a step that
// runs twice still creates one ticket. Real APIs: send it as their Idempotency-Key header.
export const createTicket = defineTool({
  name: "create_ticket",
  description: "Open a ticket for the support team.",
  input: z.object({ title: z.string(), body: z.string() }),
  run: async ({ title, body }, ctx) => {
    const db = load();
    const existing = db.tickets.find((t) => t.key === ctx.idempotencyKey);
    if (existing) return existing;
    const ticket = { id: `T-${db.tickets.length + 1}`, title, body, key: ctx.idempotencyKey };
    db.tickets.push(ticket);
    save(db);
    return ticket;
  },
});

export const refundOrder = defineTool({
  name: "refund_order",
  description: "Refund an order. Needs a human approval first.",
  input: z.object({ orderId: z.string(), amount: z.number().positive(), reason: z.string() }),
  run: async ({ orderId, amount }, ctx) => {
    const db = load();
    const done = db.refunds.find((r) => r.key === ctx.idempotencyKey);
    if (done) return { ...done, note: "already refunded (same key), not refunded again" };
    const refund = { orderId, amount, key: ctx.idempotencyKey, at: new Date().toISOString() };
    db.refunds.push(refund);
    save(db);
    return refund;
  },
});

export const tools = [lookupOrder, createTicket, refundOrder];
