export * as StepWaiting from "./step-waiting.js"

import { AIError, type LLMEvent, TransportError } from "@opencode/ai/effect"
import type { StreamOptions } from "@opencode/ai/route"
import type { Model } from "@opencode/schema/model"
import { Clock, Duration, Effect, Exit, Scope, Stream } from "effect"
import type { Bus } from "../../bus.js"
import { SessionEvent } from "../event.js"
import type { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"

/** Clients hear about a wait once it has lasted this long, and again this often while it goes on. */
const SHOW_AFTER = Duration.toMillis("5 seconds")
const SHOW_EVERY = Duration.toMillis("15 seconds")
// Thinking for half a minute is normal; an unanswered request is not.
const LOG_AFTER = { sent: 10_000, accepted: 30_000, thinking: 30_000 } as const
const LOG_EVERY = Duration.toMillis("1 minute")

type Phase = SessionEvent.Step.Waiting["data"]["phase"]

/** OpenAI keeps a stream open with keep-alives, so one that never goes on looks alive to the transport's own limits. */
const SILENCE = Duration.minutes(15)

/** Ends a stream from OpenAI that stays open without a single event of an answer. */
export const endSilence =
  (model: Model.Ref) =>
  <E, R>(stream: Stream.Stream<LLMEvent, E, R>): Stream.Stream<LLMEvent, E | AIError, R> =>
    model.providerID !== "openai"
      ? stream
      : stream.pipe(
          Stream.timeoutOrElse({
            duration: SILENCE,
            orElse: () =>
              Stream.fail(
                new AIError({
                  reason: new TransportError({
                    message: `${model.id} sent nothing for ${Duration.toMinutes(SILENCE)} minutes`,
                    transport: "http",
                    operation: "read",
                    code: "Timeout",
                  }),
                }),
              ),
          }),
        )

/** Output a person can see. A reasoning block can start and stay empty for as long as the model thinks. */
const visible = (event: LLMEvent) =>
  ((event.type === "text-delta" || event.type === "reasoning-delta") && event.text.trim().length > 0) ||
  event.type === "tool-input-start" ||
  event.type === "tool-input-error" ||
  event.type === "tool-call" ||
  event.type === "finish"

/**
 * Tells clients and the log what a step is waiting for until its first visible output, so a request that is never
 * answered and a model that thinks without streaming don't both look like the same idle spinner.
 */
export const make = Effect.fnUntraced(function* (input: {
  readonly bus: Pick<Bus.Interface, "publish">
  readonly sessionID: SessionSchema.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly model: Model.Ref
  readonly started: number
  /** Milliseconds after which the request fails when nothing has answered it. */
  readonly answerTimeout?: number
}) {
  let phase: Phase = "sent"
  let done = false
  let published: { readonly phase: Phase; readonly at: number } | undefined
  let logged: number | undefined

  const tick = Effect.gen(function* () {
    const elapsed = (yield* Clock.currentTimeMillis) - input.started
    const current = phase
    if (elapsed >= SHOW_AFTER && (published?.phase !== current || elapsed - published.at >= SHOW_EVERY)) {
      published = { phase: current, at: elapsed }
      yield* input.bus.publish(SessionEvent.Step.Waiting, {
        sessionID: input.sessionID,
        assistantMessageID: input.assistantMessageID,
        model: input.model,
        phase: current,
        elapsed,
        ...(current === "sent" && input.answerTimeout !== undefined ? { timeout: input.answerTimeout } : {}),
      })
    }
    if (elapsed < LOG_AFTER[current] || (logged !== undefined && elapsed - logged < LOG_EVERY)) return
    logged = elapsed
    yield* (current === "sent" ? Effect.logWarning : Effect.logInfo)("still waiting for the model step", {
      ...fields(),
      waitingFor: current,
      seconds: Math.round(elapsed / 1000),
    })
  })
  const fields = () => ({
    sessionID: input.sessionID,
    providerID: input.model.providerID,
    modelID: input.model.id,
  })

  yield* Effect.sleep("1 second").pipe(
    Effect.andThen(Effect.suspend(() => (done ? Effect.interrupt : tick))),
    Effect.forever,
    Effect.forkScoped,
  )
  yield* Scope.addFinalizerExit(yield* Effect.scope, (exit) =>
    Effect.gen(function* () {
      const elapsed = (yield* Clock.currentTimeMillis) - input.started
      if (done || elapsed < SHOW_AFTER) return
      yield* Effect.logWarning("the model step ended before it showed anything", {
        ...fields(),
        waitingFor: phase,
        seconds: Math.round(elapsed / 1000),
        stopped: Exit.hasInterrupts(exit),
      })
    }),
  )

  const accepted = Effect.sync(() => {
    if (phase === "sent") phase = "accepted"
  })
  return {
    /** The same options, noticing the first sign of an answer. What is sent does not change. */
    watch: (options: StreamOptions): StreamOptions => {
      const { http, webSocket } = options
      return {
        http: (request, handler) => (http ? http(request, handler) : handler(request)).pipe(Effect.tap(() => accepted)),
        ...(webSocket
          ? {
              webSocket: {
                execute: (exchange) =>
                  webSocket.execute(exchange).pipe(
                    Effect.map((execution) => ({
                      get http() {
                        return execution.http
                      },
                      complete: execution.complete,
                      frames: execution.frames.pipe(Stream.tap(() => accepted)),
                    })),
                  ),
              },
            }
          : {}),
      }
    },
    event: (event: LLMEvent) => {
      if (phase === "sent") phase = "accepted"
      if (event.type === "reasoning-start") phase = "thinking"
      if (visible(event)) done = true
    },
  }
})
