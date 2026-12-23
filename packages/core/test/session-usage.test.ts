import { expect, test } from "bun:test"
import { Usage } from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import { SessionUsage } from "@opencode/core/session/usage"

// $1 per million fresh input tokens, so a million of them price at $1 from the catalog.
const costs = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
  },
]

test("prices the tokens from the catalog when the endpoint reports no cost", () => {
  expect(SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000 }), costs).cost).toBe(Money.USD.make(1))
})

test("keeps a reported zero cost, as for a request a subscription covered", () => {
  expect(SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000, cost: 0 }), costs)).toEqual({
    tokens: { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: Money.USD.zero,
  })
})

test("prices cache writes at the listed price of the lifetime they were written for", () => {
  const price = Money.USDPerMillionTokens.make
  const cache = { read: price(0.2), write: price(5), lifetimes: { "5m": price(5), "1h": price(8) } }
  const cost = (usage: ConstructorParameters<typeof Usage>[0], listed = cache) =>
    SessionUsage.record(new Usage(usage), [{ input: price(4), output: price(20), cache: listed }]).cost

  expect(cost({ cacheWriteInputTokens: 1_000_000 })).toBe(Money.USD.make(5))
  expect(cost({ cacheWriteInputTokens: 1_000_000, cacheWriteLifetimes: { "1h": 1_000_000 } })).toBe(Money.USD.make(8))
  expect(cost({ cacheWriteInputTokens: 3_000_000, cacheWriteLifetimes: { "5m": 1_000_000, "1h": 2_000_000 } })).toBe(
    Money.USD.make(21),
  )
  // A lifetime the catalog doesn't list costs what an ordinary write does.
  expect(cost({ cacheWriteInputTokens: 1_000_000, cacheWriteLifetimes: { "24h": 1_000_000 } })).toBe(Money.USD.make(5))
})
