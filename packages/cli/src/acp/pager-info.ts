import type { OpenCodeClient } from "@opencode/client/effect"
import { TokenUsage } from "@opencode/schema/token-usage"
import { Effect } from "effect"
import { ACPClient } from "./client"
import type { PagerModels } from "./pager-models"
import { PagerRewind } from "./pager-rewind"
import { ACPTurn } from "./turn"

/** The numbers behind `/context`, `/usage` and `/session-info` in the Rust UI, and the running total in its top bar. */

type Json = Record<string, any>
type Message = PagerRewind.Listed
type Answer = Extract<Message, { type: "assistant" }>
type Names = PagerModels.Interface["names"]

/** The UI counts money in these. */
const TicksPerDollar = 1e10
const CharactersPerToken = 4

/** The size of the conversation as the model last saw it, and what it was before the first message. */
export function context(messages: ReadonlyArray<Message>) {
  const answers = messages.filter((message): message is Answer => message.type === "assistant")
  const counted = answers.filter((answer) => answer.tokens && TokenUsage.total(answer.tokens) > 0)
  const compacted = messages.findLastIndex((message) => message.type === "compaction" && message.status === "completed")
  const used = counted.at(-1)?.tokens
  const first = counted[0]?.tokens
  const prompt = messages.find((message) => message.type === "user")?.text.length ?? 0
  const before = first ? first.input + first.cache.read + first.cache.write - Math.ceil(prompt / CharactersPerToken) : 0
  return {
    used: used ? TokenUsage.total(used) : 0,
    base: Math.max(0, before),
    turns: messages.filter((message) => message.type === "user").length,
    calls: answers.flatMap((answer) => answer.content.filter((part) => part.type === "tool")).length,
    compactions: messages.filter((message) => message.type === "compaction" && message.status === "completed").length,
    messages: messages.length,
    stale: compacted > messages.lastIndexOf(counted.at(-1)!),
  }
}

/** What each model was used for, by its name. */
export function models(messages: ReadonlyArray<Message>, names: Names): Map<string, Json> {
  const used = new Map<string, Json>()
  for (const answer of messages) {
    if (answer.type !== "assistant" || !answer.tokens) continue
    const name = names({ providerID: answer.model.providerID, id: answer.model.id }).model ?? answer.model.id
    const total = used.get(name) ?? counts(undefined)
    add(total, answer)
    used.set(name, total)
  }
  return used
}

function counts(cost: number | undefined): Json {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    modelCalls: 0,
    apiDurationMs: 0,
    ...(cost ? { costUsdTicks: Math.round(cost * TicksPerDollar) } : {}),
  }
}

function add(total: Json, answer: Answer) {
  const { input, output, reasoning, cache } = answer.tokens!
  total.inputTokens += input + cache.read + cache.write
  total.outputTokens += output + reasoning
  total.totalTokens += TokenUsage.total(answer.tokens!)
  total.cachedReadTokens += cache.read
  total.cacheCreationTokens += cache.write
  total.reasoningTokens += reasoning
  total.modelCalls += 1
  const end = answer.time.streamed ?? answer.time.completed
  if (end) total.apiDurationMs += Math.max(0, millis(end) - millis(answer.time.created))
  if (answer.cost) total.costUsdTicks = (total.costUsdTicks ?? 0) + Math.round(answer.cost * TicksPerDollar)
}

function millis(time: any): number {
  return typeof time === "number" ? time : (time.epochMilliseconds ?? new Date(time).getTime())
}

export const make = (input: { readonly client: OpenCodeClient; readonly models: PagerModels.Interface }) => {
  const { client } = input
  const load = Effect.fnUntraced(function* (id: string) {
    const sessionID = yield* ACPClient.decodeSessionID(id)
    return yield* Effect.all(
      {
        session: client.session.get({ sessionID }),
        messages: PagerRewind.messages(client, sessionID),
        below: ACPTurn.subagentCost(client, sessionID),
      },
      { concurrency: "unbounded" },
    )
  })
  const about = (messages: ReadonlyArray<Message>, model: { providerID: string; id: string } | undefined) => {
    const last = messages.findLast((message): message is Answer => message.type === "assistant")?.model
    const shown = model ?? last
    return { id: shown?.id, ...(shown ? input.models.names(shown) : {}) }
  }

  return {
    /** An opened session's name, and its line in the UI's top bar. */
    opened: Effect.fn("cli.acp.pager.info.opened")(function* (id: string) {
      const { session, messages, below } = yield* load(id)
      const { used, stale } = context(messages)
      return {
        title: session.title,
        bar: stale ? undefined : bar(used, about(messages, session.model).context, session.cost + below),
      }
    }),
    /** The line in the top bar after one more step. */
    step: Effect.fn("cli.acp.pager.info.step")(function* (id: string, tokens: TokenUsage.Info) {
      const sessionID = yield* ACPClient.decodeSessionID(id)
      const [session, below] = yield* Effect.all(
        [client.session.get({ sessionID }), ACPTurn.subagentCost(client, sessionID)],
        { concurrency: "unbounded" },
      )
      const size = session.model && input.models.names(session.model).context
      return bar(TokenUsage.total(tokens), size, session.cost + below)
    }),
    session: Effect.fn("cli.acp.pager.info.session")(function* (id: string) {
      const { session, messages } = yield* load(id)
      const model = about(messages, session.model)
      const now = context(messages)
      const total = model.context ?? 0
      return {
        result: {
          sessionId: session.id,
          cwd: session.location.directory,
          title: session.title ?? null,
          model: model.id ?? null,
          modelDisplayName: model.model ?? null,
          resolvedModelId: null,
          modelFingerprint: null,
          ...(model.provider ? { apiBackend: model.provider } : {}),
          turns: now.turns,
          turnIndex: now.turns,
          context: {
            used: now.used,
            total,
            systemPromptTokens: Math.min(now.base, now.used),
            messageTokens: Math.max(0, now.used - now.base),
            compactionCount: now.compactions,
            turnCount: now.turns,
            toolCallCount: now.calls,
            messageCount: now.messages,
            freeTokens: Math.max(0, total - now.used),
            usagePct: total ? Math.min(100, Math.round((now.used / total) * 100)) : 0,
            autoCompactThresholdPercent: 0,
          },
        },
      }
    }),
    usage: Effect.fn("cli.acp.pager.info.usage")(function* (id: string) {
      const { session, messages, below } = yield* load(id)
      const sessions = yield* descendants(client, session.id)
      const all = [
        ...messages,
        ...(yield* Effect.forEach(sessions, (sessionID) => PagerRewind.messages(client, sessionID), {
          concurrency: 4,
        })).flat(),
      ]
      const total = counts(session.cost + below)
      const cost = total.costUsdTicks
      for (const message of all) if (message.type === "assistant" && message.tokens) add(total, message)
      return {
        usage: {
          ...total,
          costUsdTicks: cost,
          modelUsage: Object.fromEntries(models(all, input.models.names)),
          numTurns: messages.filter((message) => message.type === "user").length,
        },
      }
    }),
  }
}

/** The size of the conversation, and what the session has cost with its subagents. */
function bar(used: number, size: number | undefined, amount: number) {
  if (!used || !size) return undefined
  return { sessionUpdate: "usage_update", used, size, cost: { amount, currency: "USD" } }
}

type SessionID = Parameters<OpenCodeClient["session"]["get"]>[0]["sessionID"]

const descendants = (client: OpenCodeClient, parentID: SessionID): Effect.Effect<SessionID[], unknown> =>
  client.session.list({ parentID, limit: 100 }).pipe(
    Effect.flatMap((page) =>
      Effect.forEach(page.data, (child) =>
        descendants(client, child.id).pipe(Effect.map((below) => [child.id, ...below])),
      ),
    ),
    Effect.map((ids) => ids.flat()),
  )

export * as PagerInfo from "./pager-info"
