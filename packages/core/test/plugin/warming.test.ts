import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import type { SessionContext, SessionIdle } from "@opencode/plugin/effect/session"
import { Document, Info } from "@opencode/schema/config"
import { Event } from "@opencode/schema/event"
import { Money } from "@opencode/schema/money"
import { ONE_OFF } from "@opencode/schema/session-metadata"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { WarmingPlugin } from "@opencode/core/plugin/warming"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { Clock, DateTime, Duration, Effect, Exit, Queue, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { it } from "../lib/effect"
import { host } from "./host"

const sessionID = Session.ID.make("ses_warming_test")
const directory = AbsolutePath.make("/project")
const model = Model.Info.default(Provider.ID.make("test"), Model.ID.make("test-model"))

const sessionTime = { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) }
const session = Session.Info.make({
  id: sessionID,
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: sessionTime,
  location: Location.Ref.make({ directory }),
})

const context: SessionContext = {
  sessionID,
  agent: Agent.ID.make("build"),
  model: { id: model.id, providerID: model.providerID },
  system: [],
  messages: [],
  tools: {},
  options: {},
}

const price = Money.USDPerMillionTokens.make
/** Claude's prices: a write for an hour costs more than one for five minutes. */
const claude: Model.Info["cost"] = [
  {
    input: price(4),
    output: price(20),
    cache: { read: price(0.2), write: price(5), lifetimes: { "5m": price(5), "1h": price(8) } },
  },
]

const hit = { read: 1000, write: 10 }
const miss = { read: 0, write: 1000 }
const unreported = { read: 0, write: 0 }

/**
 * Runs the warming plugin with the given top-level `warming` and a catalog holding the test model's `cache`. Each ping
 * reports the next cache usage in `usage` and takes `ping` to respond. `setup` changes the model's prices, what a ping
 * costs, and the session.
 */
const run = Effect.fnUntraced(function* (
  warming: unknown,
  cache?: Provider.Cache,
  usage: ReadonlyArray<typeof hit> = [],
  ping = Duration.zero,
  setup: {
    cost?: Model.Info["cost"]
    ping?: number
    session?: Partial<Session.Info>
    id?: string
    providerID?: Provider.ID
  } = {},
) {
  const warms: number[] = []
  /** The cache lifetime each request and ping asked for. */
  const lifetimes: (string | undefined)[] = []
  const events = yield* Queue.unbounded<
    | SessionEvent.Execution.Succeeded
    | SessionEvent.Execution.Interrupted
    | SessionEvent.Step.Streamed
    | SessionEvent.Compaction.Failed
    | SessionEvent.Archived
    | SessionEvent.Deleted
  >()
  const hooks = new Map<string, (input: SessionContext | SessionIdle) => Effect.Effect<void>>()
  const id = Model.ID.make(setup.id ?? model.id)
  const providerID = setup.providerID ?? model.providerID
  const message = (text: string) => Message.user(text)
  const hook = (name: string, messages = [message("Fix the bug")]) => {
    const callback = hooks.get(name)
    if (!callback) return Effect.die(`warming plugin did not register a ${name} hook`)
    const event: SessionContext = { ...context, model: { id, providerID }, messages }
    return callback(event).pipe(Effect.andThen(Effect.sync(() => void lifetimes.push(event.cache?.ttl))))
  }
  yield* WarmingPlugin.Plugin.effect(
    host({
      model: {
        list: () =>
          Effect.succeed({
            location: { directory },
            data: [{ ...model, id, providerID, settings: { cache }, cost: setup.cost ?? model.cost }],
          }),
        default: () => Effect.die("unused model.default"),
        transform: () => Effect.die("unused model.transform"),
        reload: () => Effect.die("unused model.reload"),
      },
      event: { subscribe: () => Stream.fromQueue(events) },
      session: {
        get: () => Effect.succeed({ ...session, ...setup.session }),
        generate: ({ prompt }) =>
          hook("generate", [message("Fix the bug"), message(prompt)]).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map((now) => {
              const cache = usage[warms.length] ?? unreported
              warms.push(now / 60_000)
              return {
                text: "OK",
                tokens: { input: 0, output: 1, reasoning: 0, cache },
                cost: Money.USD.make(setup.ping ?? 0),
              }
            }),
            Effect.tap(() => Effect.sleep(ping)),
          ),
        hook: (name, callback) => {
          hooks.set(name, callback as (input: SessionContext | SessionIdle) => Effect.Effect<void>)
          return Effect.succeed({ dispose: Effect.void })
        },
      },
    }),
  ).pipe(
    Effect.provide(
      Config.testLayer([
        new Document({
          type: "document",
          info: Schema.decodeUnknownSync(Info)(warming === undefined ? {} : { warming }),
        }),
      ]),
    ),
  )
  const durable = { aggregateID: sessionID, seq: Event.Seq.make(0), version: Event.Version.make(1) }
  const emit = (event: Effect.Effect<void>) => event.pipe(Effect.andThen(Effect.yieldNow))
  /** A request being sent: the step's context hook. */
  const send = hook("context")
  /** A compaction request being sent. */
  const compact = hook("compaction")
  /** The model's response arriving in full, so that only its tool calls still run. */
  const streamed = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.step.streamed",
      data: { sessionID, assistantMessageID: SessionMessage.ID.create() },
    }),
  )
  /** The turn ending. */
  const end = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.execution.succeeded",
      data: { sessionID },
    }),
  )
  /** The user stopping the turn. */
  const interrupt = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.execution.interrupted",
      data: { sessionID, reason: "user" },
    }),
  )
  const archive = emit(
    Queue.offer(events, { id: Event.ID.create(), created: 0, durable, type: "session.archived", data: { sessionID } }),
  )
  /** The compaction ending without a summary. */
  const compactionFailed = emit(
    Queue.offer(events, {
      id: Event.ID.create(),
      created: 0,
      durable,
      type: "session.compaction.failed",
      data: { sessionID, reason: "auto", error: { type: "compaction.failed", message: "no summary" } },
    }),
  )
  const remove = emit(
    Queue.offer(events, { id: Event.ID.create(), created: 0, durable, type: "session.deleted", data: { sessionID } }),
  )
  /** One whole turn whose response ends right away. */
  const turn = send.pipe(Effect.andThen(end))
  const at = (minutes: number) => TestClock.setTime(minutes * 60_000).pipe(Effect.andThen(Effect.yieldNow))
  /** Moves the clock to a time a minute at a time, so that every ping due on the way is sent. */
  const until = (minutes: number) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Effect.forEach(
          Array.from(
            { length: Math.round((minutes - now / 60_000) * 2) },
            (_, index) => now / 60_000 + (index + 1) / 2,
          ),
          at,
          { discard: true },
        ),
      ),
    )
  return {
    warms,
    lifetimes,
    send,
    streamed,
    end,
    interrupt,
    compact,
    compactionFailed,
    archive,
    remove,
    turn,
    at,
    until,
    /** A one-off `llm()` call: a generate request without the session's history. */
    aside: hook("generate"),
  }
})

describe("WarmingPlugin default", () => {
  it.effect("warms a model that charges for cache writes for half an hour", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [], Duration.zero, { cost: claude })
      yield* warming.turn
      yield* warming.until(60)
      expect(warming.warms).toEqual([4.5, 9, 13.5, 18, 22.5, 27])
    }),
  )

  it.effect("warms a Claude model whose catalog entry lists one write price", () =>
    Effect.gen(function* () {
      const cost = [{ input: price(4), output: price(20), cache: { read: price(0.2), write: price(5) } }]
      const claude = yield* run(undefined, undefined, [], Duration.zero, { cost, id: "claude-opus-5.5" })
      const other = yield* run(undefined, undefined, [], Duration.zero, { cost, id: "gpt-6.2-sol" })
      yield* claude.turn
      yield* other.turn
      yield* claude.until(5)
      expect(claude.warms).toEqual([4.5])
      expect(other.warms).toEqual([])
    }),
  )

  it.effect("leaves models alone that don't charge for cache writes or keep them longer than five minutes", () =>
    Effect.gen(function* () {
      const free = [{ input: price(2), output: price(10), cache: { read: price(0.2), write: price(0) } }]
      const same = { read: price(0.3), write: price(3), lifetimes: { "5m": price(3), "1h": price(6) } }
      const long = { read: price(0.1), write: price(2.5), lifetimes: { "30m": price(2.5), "12h": price(5) } }
      for (const cost of [
        free,
        [{ input: price(3), output: price(15), cache: same }],
        [{ input: price(2), output: price(10), cache: long }],
      ]) {
        const warming = yield* run(undefined, undefined, [], Duration.zero, { cost })
        yield* TestClock.setTime(0)
        yield* warming.turn
        yield* warming.until(60)
        expect(warming.warms).toEqual([])
      }
    }),
  )

  it.effect("leaves Claude Agent's cache to Claude Code", () =>
    Effect.gen(function* () {
      const providerID = Provider.ID.claudeAgent
      const warming = yield* run(undefined, undefined, [], Duration.zero, { cost: claude, providerID })
      yield* warming.turn
      yield* warming.until(40)
      yield* warming.turn
      expect(warming.warms).toEqual([])
      expect(warming.lifetimes).toEqual([undefined, undefined])
    }),
  )

  it.effect("turns everything off with one switch", () =>
    Effect.gen(function* () {
      const warming = yield* run(false, undefined, [], Duration.zero, { cost: claude })
      yield* warming.turn
      yield* warming.until(20)
      yield* warming.turn
      yield* warming.until(100)
      expect(warming.warms).toEqual([])
      expect(warming.lifetimes).toEqual([undefined, undefined])
    }),
  )

  it.effect("never spends more on pings than writing the cache again costs", () =>
    Effect.gen(function* () {
      // Writing 1,000 tokens again costs $0.005, so two pings of $0.002 fit and a third doesn't.
      const cached = { read: 1000, write: 0 }
      const warming = yield* run({ duration: "3 hours" }, undefined, [cached, cached, cached, cached], Duration.zero, {
        cost: claude,
        ping: 0.002,
      })
      yield* warming.turn
      yield* warming.until(60)
      expect(warming.warms).toEqual([4.5, 9])
    }),
  )
})

describe("WarmingPlugin finished sessions", () => {
  const subagent = { cost: claude, session: { parentID: Session.ID.make("ses_parent") } }

  it.effect("warms a subagent while its command runs and stops when it finishes", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [hit, hit, hit], Duration.zero, subagent)
      yield* warming.send
      yield* warming.streamed
      yield* warming.until(10)
      expect(warming.warms).toEqual([4.5, 9])
      yield* warming.end
      yield* warming.until(60)
      expect(warming.warms).toEqual([4.5, 9])
    }),
  )

  it.effect("stops warming a subagent the user interrupts", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [], Duration.zero, subagent)
      yield* warming.send
      yield* warming.streamed
      yield* warming.until(1)
      yield* warming.interrupt
      yield* warming.until(60)
      expect(warming.warms).toEqual([])
    }),
  )

  const oneOff = { cost: claude, session: { metadata: { [ONE_OFF]: true } } }
  for (const [kind, setup] of Object.entries({ "a subagent": subagent, "a one-off run": oneOff }))
    it.effect(`sends nothing while ${kind} only waits for a command, and warms the turn its notice starts`, () =>
      Effect.gen(function* () {
        const warming = yield* run(undefined, undefined, [hit], Duration.zero, setup)
        // The turn ends with the answer while a command it started still runs.
        yield* warming.turn
        yield* warming.until(20)
        expect(warming.warms).toEqual([])
        // The pause outlasted the cache, so the next turn writes it for an hour.
        yield* warming.send
        yield* warming.streamed
        yield* warming.until(80)
        expect(warming.warms).toEqual([74])
        yield* warming.end
        yield* warming.until(140)
        expect(warming.warms).toEqual([74])
      }),
    )

  it.effect("stops when a one-off run ends its turn", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [], Duration.zero, {
        cost: claude,
        session: { metadata: { [ONE_OFF]: true } },
      })
      yield* warming.turn
      yield* warming.until(60)
      expect(warming.warms).toEqual([])
    }),
  )

  it.effect("stops warming an archived session", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [], Duration.zero, { cost: claude })
      yield* warming.turn
      yield* warming.until(5)
      yield* warming.archive
      yield* warming.until(60)
      expect(warming.warms).toEqual([4.5])
    }),
  )
})

describe("WarmingPlugin cache lifetime", () => {
  it.effect("writes for an hour once a pause outlasted the cache, and warms that for three hours", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [], Duration.zero, { cost: claude })
      yield* warming.turn
      yield* warming.until(20)
      yield* warming.turn
      expect(warming.lifetimes.at(-1)).toBeUndefined()
      yield* warming.until(80)
      const pings = warming.warms.length
      yield* warming.turn
      expect(warming.lifetimes.at(-1)).toBe("1h")
      yield* warming.until(360)
      expect(warming.warms.slice(pings)).toEqual([134, 188, 242])
      expect(warming.lifetimes.slice(-3)).toEqual(["1h", "1h", "1h"])
      yield* warming.turn
      expect(warming.lifetimes.at(-1)).toBe("1h")
    }),
  )

  it.effect("stays on five minutes after a pause that an hour and its pings would not have covered", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [], Duration.zero, { cost: claude })
      yield* warming.turn
      yield* warming.until(241)
      yield* warming.turn
      expect(warming.lifetimes.at(-1)).toBeUndefined()
    }),
  )

  it.effect("stays on five minutes after an answer that took longer than the cache lasts", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [], Duration.zero, { cost: claude })
      yield* warming.send
      yield* warming.until(8)
      yield* warming.streamed
      yield* warming.send
      expect(warming.lifetimes.at(-1)).toBeUndefined()
      yield* warming.end
      yield* warming.until(60)
      yield* warming.turn
      expect(warming.lifetimes.at(-1)).toBe("1h")
    }),
  )

  it.effect("goes by the last turn's end for a session from before a restart", () =>
    Effect.gen(function* () {
      const session = { time: { ...sessionTime, idle: DateTime.makeUnsafe(0) } }
      const soon = yield* run(undefined, undefined, [], Duration.zero, { cost: claude, session })
      const later = yield* run(undefined, undefined, [], Duration.zero, { cost: claude, session })
      yield* soon.until(3)
      yield* soon.turn
      yield* later.until(40)
      yield* later.turn
      expect(soon.lifetimes.slice(0, 1)).toEqual([undefined])
      expect(later.lifetimes).toEqual(["1h"])
    }),
  )

  it.effect("keeps a lifetime the user set", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, { ttl: "5m" }, [], Duration.zero, { cost: claude })
      yield* warming.turn
      yield* warming.until(80)
      yield* warming.turn
      expect(warming.lifetimes.at(-1)).toBeUndefined()
    }),
  )

  it.effect("doesn't take a request without the session's history for a use of its cache", () =>
    Effect.gen(function* () {
      const warming = yield* run(undefined, undefined, [], Duration.zero, { cost: claude })
      yield* warming.turn
      yield* warming.until(4)
      yield* warming.aside
      yield* warming.until(5)
      expect(warming.warms).toEqual([4.5])
    }),
  )
})

describe("WarmingPlugin interval", () => {
  it.effect("warms at 90% of the model's cache.ttl by default", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.turn
      for (const minutes of [4, 4.5, 9]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5, 9])
    }),
  )

  it.effect("doesn't warm a cache that outlives the warming window", () =>
    Effect.gen(function* () {
      const warming = yield* run({ duration: "30 minutes" }, { ttl: "1h" })
      yield* warming.turn
      for (const minutes of [4, 27, 54]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([])
    }),
  )

  it.effect("keeps an explicit interval", () =>
    Effect.gen(function* () {
      const warming = yield* run({ interval: "2 minutes" }, { ttl: "5m" })
      yield* warming.turn
      for (const minutes of [2, 4]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([2, 4])
    }),
  )
})

describe("WarmingPlugin cache miss", () => {
  it.effect("keeps warming after a ping hits the cache", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, hit, hit])
      yield* warming.turn
      for (const minutes of [4, 8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 8, 12])
    }),
  )

  it.effect("stops warming after a ping misses the cache", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [hit, miss, hit])
      yield* warming.turn
      for (const minutes of [4, 8, 12, 16]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 8])
    }),
  )

  it.effect("resumes warming on the next real request after a miss", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [miss, hit, hit])
      yield* warming.turn
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      yield* warming.turn
      for (const minutes of [12, 16]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 12, 16])
    }),
  )

  it.effect("doesn't count a ping without cache usage as a miss", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, undefined, [unreported, unreported])
      yield* warming.turn
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4, 8])
    }),
  )

  it.effect("keeps warming when a request is sent while a missed ping responds", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" }, [miss, hit], Duration.seconds(30))
      yield* warming.turn
      yield* warming.at(4.5)
      yield* warming.at(4.75)
      yield* warming.turn
      for (const minutes of [5, 9.25]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5, 9.25])
    }),
  )
})

describe("WarmingPlugin timing", () => {
  it.effect("counts the interval from when the request was sent, not when its response ended", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.send
      yield* warming.at(1)
      yield* warming.end
      for (const minutes of [4.5, 5.5]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5])
    }),
  )

  it.effect("counts the next interval from when a ping was sent", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" }, [], Duration.seconds(30))
      yield* warming.turn
      for (const minutes of [4.5, 9, 9.5]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.5, 9])
    }),
  )

  it.effect("waits for a request running at the due time, then pings while the cache lasts", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.send
      yield* warming.at(4.5)
      expect(warming.warms).toEqual([])
      yield* warming.at(4.75)
      yield* warming.end
      for (const minutes of [9, 9.25]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.75, 9.25])
    }),
  )

  it.effect("stops warming when a request outlasts the cache, until the next request", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.send
      yield* warming.at(6)
      yield* warming.end
      yield* warming.at(15)
      expect(warming.warms).toEqual([])
      yield* warming.turn
      yield* warming.at(19.5)
      expect(warming.warms).toEqual([19.5])
    }),
  )
})

describe("WarmingPlugin lifecycle", () => {
  it.effect("keeps one loop when warming is turned off and on again before the next ping", () =>
    Effect.gen(function* () {
      const cache: { warming: boolean } = { warming: true }
      const warming = yield* run(false, cache, [], Duration.seconds(30))
      yield* warming.turn
      yield* warming.at(1)
      cache.warming = false
      yield* warming.turn
      yield* warming.at(2)
      cache.warming = true
      yield* warming.turn
      for (let minutes = 3; minutes <= 40; minutes++) yield* warming.at(minutes)
      expect(warming.warms).toEqual([6, 10, 14, 18, 22, 26, 30])
    }),
  )

  it.effect("doesn't ping during a running compaction", () =>
    Effect.gen(function* () {
      const warming = yield* run(true, { ttl: "5m" })
      yield* warming.compact
      yield* warming.at(4.5)
      expect(warming.warms).toEqual([])
      yield* warming.at(4.75)
      yield* warming.compactionFailed
      for (const minutes of [9, 9.25]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4.75, 9.25])
    }),
  )

  it.effect("stops warming a deleted session", () =>
    Effect.gen(function* () {
      const warming = yield* run(true)
      yield* warming.turn
      yield* warming.at(4)
      yield* warming.remove
      for (const minutes of [8, 12]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([4])
    }),
  )

  it.effect("stops every loop when the plugin closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const warming = yield* run(true).pipe(Scope.provide(scope))
      yield* warming.turn
      yield* Scope.close(scope, Exit.void)
      for (const minutes of [4, 8]) yield* warming.at(minutes)
      expect(warming.warms).toEqual([])
    }),
  )
})
