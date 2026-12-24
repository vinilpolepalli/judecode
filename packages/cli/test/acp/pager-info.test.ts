import { describe, expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { PagerInfo } from "../../src/acp/pager-info"
import type { PagerModels } from "../../src/acp/pager-models"

type Message = Parameters<typeof PagerInfo.context>[0][number]

const tokens = (input: number, output: number, read = 0, write = 0) => ({
  input,
  output,
  reasoning: 0,
  cache: { read, write },
})
const user = (text: string) => ({ type: "user", text }) as unknown as Message
const answer = (id: string, cost: number, used: object, tools = 0) =>
  ({
    type: "assistant",
    model: { providerID: "amazon-bedrock", id },
    time: { created: 1_000, completed: 3_500 },
    content: Array.from({ length: tools }, () => ({ type: "tool" })),
    tokens: used,
    cost,
  }) as unknown as Message
const compacted = { type: "compaction", status: "completed" } as unknown as Message

const names: PagerModels.Interface["names"] = (model) =>
  model.id === "sonnet" ? { model: "Claude Sonnet 5.5", provider: "Amazon Bedrock", context: 200_000 } : {}

describe("acp pager context", () => {
  test("is as large as the last answer says, and starts at what came before the first message", () => {
    const now = PagerInfo.context([
      user("x".repeat(400)),
      answer("sonnet", 0.01, tokens(100, 50, 0, 9_000), 2),
      user("again"),
      answer("sonnet", 0.01, tokens(200, 80, 9_000, 300), 1),
    ])
    expect(now).toMatchObject({ used: 9_580, base: 9_000, turns: 2, calls: 3, compactions: 0, stale: false })
  })

  test("does not know the size right after a compaction", () => {
    expect(PagerInfo.context([user("hi"), answer("sonnet", 0, tokens(100, 50)), compacted])).toMatchObject({
      compactions: 1,
      stale: true,
    })
  })

  test("is empty before the first answer", () => {
    expect(PagerInfo.context([])).toMatchObject({ used: 0, base: 0, turns: 0, stale: false })
  })
})

describe("acp pager usage", () => {
  const parent = Session.ID.create()
  const child = Session.ID.create()
  const messages: Record<string, Message[]> = {
    [parent]: [user("hi"), answer("sonnet", 0.02, tokens(100, 50, 1_000))],
    [child]: [user("look"), answer("other", 0.005, tokens(10, 5))],
  }
  const session = (id: Session.ID, cost: number) => ({
    id,
    cost,
    title: "Greeting",
    model: { providerID: "amazon-bedrock", id: "sonnet" },
    location: { directory: "/work" },
  })
  const client = {
    session: {
      get: () => Effect.succeed(session(parent, 0.02)),
      list: (input: { parentID?: string }) =>
        Effect.succeed({ data: input.parentID === parent ? [session(child, 0.005)] : [], cursor: {} }),
    },
    message: {
      list: (input: { sessionID: string }) => Effect.succeed({ data: messages[input.sessionID], cursor: {} }),
    },
  } as unknown as OpenCodeClient
  const info = PagerInfo.make({ client, models: { names } as PagerModels.Interface })

  test("counts what subagents cost and used", async () => {
    const { usage } = await Effect.runPromise(info.usage(parent))
    expect(usage).toMatchObject({ costUsdTicks: 0.025 * 1e10, totalTokens: 1_165, modelCalls: 2, numTurns: 1 })
    expect(usage.modelUsage).toMatchObject({
      "Claude Sonnet 5.5": { inputTokens: 1_100, cachedReadTokens: 1_000, outputTokens: 50, apiDurationMs: 2_500 },
      other: { inputTokens: 10, outputTokens: 5 },
    })
  })

  test("gives an opened session its name and running total", async () => {
    expect(await Effect.runPromise(info.opened(parent))).toEqual({
      title: "Greeting",
      bar: { sessionUpdate: "usage_update", used: 1_150, size: 200_000, cost: { amount: 0.025, currency: "USD" } },
    })
  })
})
