import { defineWorkflow } from "@paribeshn/agentos-worker";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Load-test workflow: 5 steps shaped like an agent run (work, then an
 * exactly-once effect). The effect writes its idempotency key into
 * processed_keys, so duplicates are impossible to hide: the report checks
 * that every effect step has exactly one ledger row.
 */
export const benchWorkflow = defineWorkflow<{ workMs?: number }, { ok: true }>("bench", async (ctx, input) => {
  const work = input.workMs ?? 50;
  for (let i = 1; i <= 5; i++) {
    if (i % 2 === 1) {
      await ctx.step(`work-${i}`, () => sleep(work), { type: "tool" });
    } else {
      await ctx.once(`effect-${i}`, async (db) => {
        await db.query("SELECT 1");
        return i;
      });
    }
  }
  return { ok: true };
});
