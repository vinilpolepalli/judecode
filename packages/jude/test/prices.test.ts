import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { price, PRICES } from "../src/prices.ts"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jude-prices-"))
const before = process.env.JUDE_CODE_HOME
beforeAll(() => {
  process.env.JUDE_CODE_HOME = home
})
afterAll(() => {
  if (before === undefined) delete process.env.JUDE_CODE_HOME
  else process.env.JUDE_CODE_HOME = before
  fs.rmSync(home, { recursive: true, force: true })
})

test("lists what the bundled model catalog does", async () => {
  const file = path.join(import.meta.dir, "../../core/src/models-dev/snapshot.txt")
  const catalog = (await Bun.file(file).json()) as {
    anthropic: {
      models: Record<
        string,
        {
          name: string
          cost: {
            text: {
              input: { price: number; cache: { read: number; write: { "5m": number } } }
              output: { price: number }
            }
          }
        }
      >
    }
  }
  for (const [id, listed] of Object.entries(PRICES)) {
    const { name, cost } = catalog.anthropic.models[id]!
    const { input, output } = cost.text
    expect({ id, ...listed }).toEqual({
      id,
      name,
      input: input.price,
      output: output.price,
      cacheRead: input.cache.read,
      cacheWrite: input.cache.write["5m"],
    })
  }
})

test("prices cache reads and writes per model", () => {
  expect(price("claude-opus-5-5", 0, 0, 1_000_000)).toBe(0.2)
  expect(price("claude-haiku-5-5", 0, 0, 1_000_000)).toBe(0.01)
  expect(price("claude-sonnet-5-5", 1_000_000, 100_000, 1_000_000, 1_000_000)).toBeCloseTo(5.6)
  expect(price("some-other-model", 1, 1, 1, 1)).toBeUndefined()
})

test("prices a probe the provider reported no cost for", async () => {
  const { recordProbe } = await import("../src/decisions/live.ts")
  const { db } = await import("../src/db.ts")
  const probe = { session: "ses_probe", provider: "anthropic", latencyMs: 1, text: "", toolCalls: [] }
  recordProbe({
    ...probe,
    model: "claude-opus-5-5",
    tokensIn: 1_110_000,
    tokensOut: 0,
    cacheRead: 1_000_000,
    cacheWrite: 100_000,
  })
  const row = db().query("SELECT cost_usd FROM calls WHERE session = 'ses_probe'").get() as { cost_usd: number }
  // 10,000 fresh at $4, a million read at $0.20 and 100,000 written at $5 per million.
  expect(row.cost_usd).toBeCloseTo(0.04 + 0.2 + 0.5)
})
