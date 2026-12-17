import { defineWorkflow } from "@paribeshn/agentos-worker";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Week 1 demo: five steps that each take 2 seconds.
 * kill -9 the worker during step 3, start it again: steps 1-2 replay from
 * Postgres instantly and execution continues at step 3.
 */
export const toyWorkflow = defineWorkflow<{ label?: string }, { results: string[] }>("toy", async (ctx, input) => {
  const results: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const r = await ctx.step(`step-${i}`, async ({ attempt }) => {
      ctx.log.info({ step: i, attempt }, `executing step ${i}`);
      await sleep(2000);
      return `step ${i} done for ${input.label ?? "toy"} at ${new Date().toISOString()}`;
    });
    results.push(r);
  }
  return { results };
});
