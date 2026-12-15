/** USD per 1M tokens (Anthropic first-party rates). Unknown models cost 0 and are flagged in the UI. */
const PRICES: Record<string, { input: number; output: number }> = {
  "claude-fable-5-2": { input: 8, output: 40 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};

export function priceFor(model: string): { input: number; output: number } | null {
  return PRICES[model] ?? null;
}

export interface UsageBreakdown {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
}

export function costUsd(model: string, u: UsageBreakdown, override?: { input: number; output: number }): number {
  const p = override ?? priceFor(model);
  if (!p) return 0;
  const cost =
    (u.inputTokens * p.input +
      (u.cacheCreationTokens ?? 0) * p.input * 1.25 +
      (u.cacheReadTokens ?? 0) * p.input * 0.1 +
      u.outputTokens * p.output) /
    1_000_000;
  return Math.round(cost * 1e6) / 1e6;
}
