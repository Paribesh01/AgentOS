import { defineWorkflow } from "@paribeshn/agentos-worker";

/**
 * Week 4 demo without an LLM: prepare an email, wait for a human (no worker is
 * held while waiting), then send it exactly once through the processed_keys ledger.
 *
 *   POST /runs {"workflow":"approval-demo","input":{"to":"you@example.com"}}
 */
export const approvalDemoWorkflow = defineWorkflow<{ to?: string; subject?: string }, unknown>(
  "approval-demo",
  async (ctx, input) => {
    const draft = await ctx.step(
      "draft-email",
      () => ({
        to: input.to ?? "team@example.com",
        subject: input.subject ?? "Weekly report",
        body: "Hi team, the weekly report is ready.",
      }),
      { type: "value" },
    );

    const decision = await ctx.waitForApproval("approve:send_email", { toolName: "send_email", args: draft });
    if (decision.status !== "approved") return { sent: false, decision };

    const email = { ...draft, ...(decision.args as object | undefined) };
    const receipt = await ctx.once(
      "send_email",
      async (db, { idempotencyKey }) => {
        // Stand-in for a provider call: the key and the "send" commit together.
        const { rows } = await db.query<{ now: Date }>(`SELECT now()`);
        return { id: `msg_${idempotencyKey}`, to: email.to, sentAt: rows[0]!.now };
      },
      { input: email },
    );
    return { sent: true, receipt };
  },
);
