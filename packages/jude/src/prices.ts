/**
 * USD per million tokens, Anthropic first-party list prices. test/prices.test.ts checks them against the bundled model
 * catalog, which is too large to load in Claude Code's hooks. A cache write here is one that lasts five minutes.
 */
export const PRICES: Record<
  string,
  { input: number; output: number; cacheRead: number; cacheWrite: number; name: string }
> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, name: "Claude Haiku 5.5" },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, name: "Claude Sonnet 5.5" },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, name: "Claude Opus 5.5" },
}

/** Price a call, or undefined for a model without a known price (never guessed). `input` leaves out cached tokens. */
export function price(model: string | undefined, input: number, output: number, cacheRead = 0, cacheWrite = 0) {
  const p = model ? PRICES[model] : undefined
  return p
    ? (input * p.input + output * p.output + cacheRead * p.cacheRead + cacheWrite * p.cacheWrite) / 1_000_000
    : undefined
}
