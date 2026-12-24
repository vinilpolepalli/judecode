import { expect } from "bun:test"
import { ai, LanguageModel, LLMEvent } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStep } from "@opencode/core/session/runner/step"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { Permission } from "@opencode/core/permission"
import { ToolOutput } from "@opencode/core/tool-output"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, ToolOutput.node]), [
      Bus.node.replace(Bus.configured({ persist: true })),
    ]),
    TestLLM.testLayer(),
  ),
)

for (const fixture of [
  { finish: "stop", toolChoice: undefined },
  { finish: "content-filter", toolChoice: undefined },
  { finish: "stop", toolChoice: "none" },
] as const) {
  it.effect(`settles ${fixture.finish} with tool choice ${fixture.toolChoice ?? "default"}`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const llm = yield* TestLLM.Test
      const sessionID = Session.ID.create()
      const assistantMessageID = SessionMessage.ID.create()
      const start = Snapshot.ID.make("before")
      const end = Snapshot.ID.make("after")
      const files = [RelativePath.make("changed.ts")]
      let captures = 0
      let executions = 0
      const steps = yield* SessionStep.make.pipe(
        Effect.provide(
          Layer.mock(Snapshot.Service)({
            capture: () => Effect.sync(() => (captures++ === 0 ? start : end)),
            files: (input) => {
              expect(input).toEqual({ from: start, to: end })
              return Effect.succeed(files)
            },
          }),
        ),
      )
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
      yield* db
        .insert(SessionTable)
        .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
        .run()
      const model = SessionRunnerModel.resolved(
        LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 100_000, output: 1_000 },
          cost: [
            {
              input: Money.USDPerMillionTokens.make(1),
              output: Money.USDPerMillionTokens.make(2),
              cache: { read: Money.USDPerMillionTokens.make(0.1), write: Money.USDPerMillionTokens.make(0.5) },
            },
          ],
        },
      )
      yield* llm.push(
        TestLLM.complete(
          {
            reason: { normalized: fixture.finish },
            usage: {
              inputTokens: 15,
              outputTokens: 6,
              nonCachedInputTokens: 10,
              cacheReadInputTokens: 3,
              cacheWriteInputTokens: 2,
              reasoningTokens: 2,
            },
          },
          LLMEvent.toolCall({ id: "call-test", name: "test", input: {} }),
        ),
      )
      const result = yield* steps
        .attempt({
          isLocationClosed: () => false,
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          prepared: {
            retry: () => Effect.void,
            request: ai.request({ model: model.model, prompt: "Run one tool", toolChoice: fixture.toolChoice }),
            options: {},
            executeTool: () =>
              Effect.sync(() => {
                executions++
                return { content: [{ type: "text", text: "Completed tool" }] }
              }),
          },
          retry: (_cause, _error, retry) =>
            Effect.succeed(retry ? { retry: true, attempt: 2, delay: 0 } : { retry: false }),
          recoverContinuation: true,
          recoverOverflow: Effect.succeed(false),
        })
        .pipe(Effect.exit)
      expect(Exit.isSuccess(result)).toBe(fixture.finish === "stop")
      expect(executions).toBe(fixture.toolChoice === "none" ? 0 : 1)
      if (Exit.isSuccess(result))
        expect(result.value).toEqual(
          SessionStep.Outcome.Completed({ needsContinuation: fixture.toolChoice !== "none" }),
        )
      expect(yield* llm.requests()).toHaveLength(1)
      expect(captures).toBe(2)
      const [message] = yield* SessionHistory.withParts(
        db,
        yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
      )
      expect(message?.data).toMatchObject({
        finish: fixture.finish,
        tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
        snapshot: { start, end, files },
        content: [{ type: "tool", state: { status: fixture.toolChoice === "none" ? "error" : "completed" } }],
      })
      expect(message?.data).toHaveProperty("cost", expect.closeTo(0.0000233, 10))
      const events = yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
      const types = events.map((event) => event.type)
      const terminal = fixture.finish === "stop" ? "session.step.ended.1" : "session.step.failed.1"
      expect(types.filter((type) => type === "session.step.streamed.1")).toHaveLength(1)
      expect(types.filter((type) => type === terminal)).toHaveLength(1)
      expect(types.indexOf("session.step.streamed.1")).toBeLessThan(types.indexOf(terminal))
      expect(
        types.indexOf(fixture.toolChoice === "none" ? "session.tool.failed.2" : "session.tool.success.2"),
      ).toBeLessThan(types.indexOf(terminal))
    }),
  )
}

it.effect("records the cost the endpoint reports instead of the catalog price", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [
          {
            input: Money.USDPerMillionTokens.make(1),
            output: Money.USDPerMillionTokens.make(2),
            cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
          },
        ],
      },
    )
    yield* llm.push(
      TestLLM.complete({
        reason: { normalized: "stop" },
        usage: { inputTokens: 10, outputTokens: 4, nonCachedInputTokens: 10, cost: 0 },
      }),
    )
    yield* steps.attempt({
      isLocationClosed: () => false,
      sessionID,
      assistantMessageID,
      agent: Agent.defaultID,
      model,
      prepared: {
        retry: () => Effect.void,
        request: ai.request({ model: model.model, prompt: "Hello" }),
        options: {},
        executeTool: () => Effect.die("no tools"),
      },
      retry: () => Effect.succeed({ retry: false }),
      recoverContinuation: true,
      recoverOverflow: Effect.succeed(false),
    })

    const message = yield* db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, assistantMessageID))
      .get()
    expect(message?.data).toMatchObject({ finish: "stop", cost: 0 })
    expect(yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()).toMatchObject({ cost: 0 })
  }),
)

// Runs one attempt against the given snapshots and events, and returns its fiber with everything it published.
const attemptWith = (how: {
  capture: () => Effect.Effect<Snapshot.ID | undefined>
  response: ReturnType<TestLLM.Responder>
  providerID?: string
  executeTool?: Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: how.capture,
          files: () => Effect.succeed([RelativePath.make("changed.ts")]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "test-model", provider: how.providerID ?? "test", route: OpenAIChat.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    const waiting: SessionEvent.Step.Waiting["data"][] = []
    yield* bus.subscribe(SessionEvent.Step.Waiting).pipe(
      Stream.runForEach((event) => Effect.sync(() => waiting.push(event.data))),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* llm.push(how.response)
    const attempt = yield* steps
      .attempt({
        isLocationClosed: () => false,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "hello" }),
          options: {},
          executeTool: () =>
            (how.executeTool ?? Effect.void).pipe(Effect.as({ content: [{ type: "text" as const, text: "ran" }] })),
        },
        retry: (_cause, _error, retry) =>
          Effect.succeed(retry ? { retry: true, attempt: 1, delay: 0 } : { retry: false }),
        recoverContinuation: false,
        recoverOverflow: Effect.succeed(false),
      })
      .pipe(Effect.forkChild({ startImmediately: true }))
    const message = Effect.gen(function* () {
      const [row] = yield* SessionHistory.withParts(
        db,
        yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
      )
      return row?.data
    })
    const recorded = Effect.map(message, (data) => (data && "snapshot" in data ? data.snapshot : undefined))
    return { attempt, message, recorded, waiting }
  })

it.effect("shows an answer while the snapshot is still being taken, and records the snapshot at the end", () =>
  Effect.gen(function* () {
    const slow = yield* Deferred.make<Snapshot.ID>()
    let captures = 0
    const step = yield* attemptWith({
      capture: () => (captures++ === 0 ? Deferred.await(slow) : Effect.succeed(Snapshot.ID.make("after"))),
      response: TestLLM.text("Hello!", "text-1"),
    })
    yield* TestClock.adjust("2 seconds")
    expect(yield* step.message).toMatchObject({ content: [{ type: "text", text: "Hello!" }] })
    expect(yield* step.recorded).toBeUndefined()

    yield* Deferred.succeed(slow, Snapshot.ID.make("before"))
    expect(yield* Fiber.join(step.attempt)).toEqual(SessionStep.Outcome.Completed({ needsContinuation: false }))
    expect(yield* step.message).toMatchObject({
      finish: "stop",
      snapshot: { start: "before", end: "after", files: ["changed.ts"] },
    })
  }),
)

it.effect("goes on without a snapshot that takes too long, and doesn't record it once a tool may have run", () =>
  Effect.gen(function* () {
    const slow = yield* Deferred.make<Snapshot.ID>()
    const ran = yield* Deferred.make<void>()
    const step = yield* attemptWith({
      capture: () => Deferred.await(slow),
      response: TestLLM.toolCall("call-1", "test", {}),
      executeTool: Deferred.succeed(ran, undefined).pipe(Effect.asVoid),
    })
    yield* TestClock.adjust("9 seconds")
    expect(yield* Deferred.isDone(ran)).toBe(false)
    yield* TestClock.adjust("2 seconds")
    yield* Deferred.await(ran)
    expect(yield* Fiber.join(step.attempt)).toEqual(SessionStep.Outcome.Completed({ needsContinuation: true }))
    yield* Deferred.succeed(slow, Snapshot.ID.make("too-late"))
    expect(yield* step.message).toMatchObject({ finish: "tool-calls", content: [{ state: { status: "completed" } }] })
    expect(yield* step.recorded).toBeUndefined()
  }),
)

it.effect("says what a step is waiting for until it shows something", () =>
  Effect.gen(function* () {
    const answered = yield* Deferred.make<void>()
    const step = yield* attemptWith({
      capture: () => Effect.succeed(undefined),
      response: Stream.fromIterable([LLMEvent.stepStart({ index: 0 }), LLMEvent.reasoningStart({ id: "r" })]).pipe(
        Stream.concat(Stream.fromEffect(Deferred.await(answered)).pipe(Stream.drain)),
        Stream.concat(
          Stream.fromIterable([LLMEvent.reasoningEnd({ id: "r" }), ...TestLLM.text("Hello!", "text-1").slice(1)]),
        ),
      ),
    })
    yield* TestClock.adjust("4 seconds")
    expect(step.waiting).toEqual([])
    yield* TestClock.adjust("2 seconds")
    expect(step.waiting).toMatchObject([{ phase: "thinking", elapsed: 5_000, model: { id: "test-model" } }])
    yield* TestClock.adjust("15 seconds")
    expect(step.waiting.map((item) => item.elapsed)).toEqual([5_000, 20_000])
    yield* Deferred.succeed(answered, undefined)
    yield* Fiber.join(step.attempt)
    yield* TestClock.adjust("1 minute")
    expect(step.waiting).toHaveLength(2)
  }),
)

it.effect("retries an OpenAI stream that stays open and never answers", () =>
  Effect.gen(function* () {
    const step = yield* attemptWith({
      capture: () => Effect.succeed(undefined),
      response: TestLLM.hangAfter(LLMEvent.stepStart({ index: 0 })),
      providerID: "openai",
    })
    yield* TestClock.adjust("14 minutes")
    expect(step.waiting.at(-1)).toMatchObject({ phase: "accepted" })
    yield* TestClock.adjust("2 minutes")
    expect(yield* Fiber.join(step.attempt)).toMatchObject({
      _tag: "Retry",
      error: { message: expect.stringContaining("sent nothing for 15 minutes") },
    })
  }),
)

// Interrupts an attempt running a tool that stops on `cancel` and one that never does, and returns how the step and
// its calls were recorded.
const stopTwoTools = (how: {
  reason: "user" | "shutdown" | undefined
  locationClosed: boolean
  handoffPrepared?: boolean
  // What the cooperative tool does once asked to stop; by default it fails with its partial output.
  stopped?: Effect.Effect<never, Permission.DeclinedError>
}) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(undefined),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    yield* llm.push(
      TestLLM.complete(
        { reason: { normalized: "tool-calls" }, usage: { inputTokens: 1, outputTokens: 1 } },
        LLMEvent.toolCall({ id: "call-cooperative", name: "test", input: {} }),
        LLMEvent.toolCall({ id: "call-stuck", name: "test", input: {} }),
      ),
    )
    const stopped: Effect.Effect<never, Permission.DeclinedError | Tool.Error> =
      how.stopped ?? Effect.fail(new Tool.Error({ message: "partial output", metadata: { interrupted: true } }))
    const listening = yield* Deferred.make<void>()
    const stuck = yield* Deferred.make<void>()
    let interrupted = false
    const attempt = yield* steps
      .attempt({
        isLocationClosed: () => how.locationClosed,
        interruption: () => how.reason,
        handoffPrepared: () => how.handoffPrepared === true,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Run two tools" }),
          options: {},
          executeTool: (input) =>
            input.call.id === "call-cooperative"
              ? // Like the shell tool: stops on `cancel` and fails with what it has.
                Deferred.succeed(listening, undefined).pipe(
                  Effect.andThen(input.cancel ?? Effect.never),
                  Effect.andThen(stopped),
                )
              : Deferred.succeed(stuck, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interrupted = true
                    }),
                  ),
                ),
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
      })
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(listening)
    yield* Deferred.await(stuck)
    yield* Fiber.interrupt(attempt)
    const exit = yield* Fiber.await(attempt)
    const [message] = yield* SessionHistory.withParts(
      db,
      yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
    )
    return { exit, data: message?.data, requests: (yield* llm.requests()).length, interrupted }
  })

for (const locationClosed of [false, true])
  it.live(
    `lets a tool the user stopped fail with its own error and interrupts the others at once${locationClosed ? ", after a Location reload" : ""}`,
    () =>
      Effect.gen(function* () {
        const started = Date.now()
        const { exit, data, requests, interrupted } = yield* stopTwoTools({ reason: "user", locationClosed })
        expect(Exit.hasInterrupts(exit)).toBe(true)
        expect(requests).toBe(1)
        expect(interrupted).toBe(true)
        expect(Date.now() - started).toBeLessThan(2_000)
        expect(data).toMatchObject({
          error: { type: "aborted", message: "Step interrupted" },
          content: [
            {
              type: "tool",
              id: "call-cooperative",
              state: {
                status: "error",
                error: { type: "tool.execution", message: "partial output" },
                metadata: { interrupted: true },
              },
            },
            {
              type: "tool",
              id: "call-stuck",
              state: { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } },
            },
          ],
        })
      }),
  )

// The provider stream has completed when the step is stopped, so the stop arrives while the step waits for its tools.
it.live("classifies what a tool raises while the user's stop settles it: a decline", () =>
  Effect.gen(function* () {
    const { exit, data } = yield* stopTwoTools({
      reason: "user",
      locationClosed: false,
      stopped: Effect.fail(new Permission.DeclinedError()),
    })
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(data).toMatchObject({
      error: { type: "aborted", message: "Step interrupted" },
      content: [
        {
          type: "tool",
          id: "call-cooperative",
          state: { status: "error", error: { type: "aborted", message: "The user declined this tool call" } },
        },
        {
          type: "tool",
          id: "call-stuck",
          state: { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } },
        },
      ],
    })
  }),
)

it.live("classifies what a tool raises while the user's stop settles it: a defect", () =>
  Effect.gen(function* () {
    const { exit } = yield* stopTwoTools({ reason: "user", locationClosed: false, stopped: Effect.die("tool broke") })
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
  }),
)

// Without a handoff nothing will take the calls over, so they settle here however the step was interrupted.
for (const reason of ["shutdown", undefined] as const)
  it.live(
    `settles every call as interrupted on ${reason === "shutdown" ? "a server shutdown" : "an unexplained interrupt"} without a handoff`,
    () =>
      Effect.gen(function* () {
        const { exit, data, requests, interrupted } = yield* stopTwoTools({ reason, locationClosed: false })
        expect(Exit.hasInterrupts(exit)).toBe(true)
        expect(requests).toBe(1)
        expect(interrupted).toBe(true)
        const generic = { status: "error", error: { type: "aborted", message: "Tool execution interrupted" } }
        expect(data).toMatchObject({
          error: { type: "aborted", message: "Step interrupted" },
          content: [
            { type: "tool", id: "call-cooperative", state: generic },
            { type: "tool", id: "call-stuck", state: generic },
          ],
        })
      }),
  )

it.live("leaves an interrupted step as a crash would while the server hands its daemon over", () =>
  Effect.gen(function* () {
    const { exit, data, requests } = yield* stopTwoTools({
      reason: "shutdown",
      locationClosed: false,
      handoffPrepared: true,
    })
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(requests).toBe(1)
    // No step end and no settled call: the next server finds the calls unsettled.
    expect(data).not.toHaveProperty("error")
    expect(data).toMatchObject({
      content: [
        { type: "tool", id: "call-cooperative", state: { status: "running" } },
        { type: "tool", id: "call-stuck", state: { status: "running" } },
      ],
    })
  }),
)
