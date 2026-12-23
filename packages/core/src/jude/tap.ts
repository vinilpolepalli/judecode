export * as JudeTap from "./tap.js"

import { LanguageModel, LLMEvent, type AIError, type LLMRequest, type Usage } from "@opencode/ai/effect"
import { LLMClient, type LLMClientService, type StreamOptions } from "@opencode/ai/route"
import type { Model } from "@opencode/schema/model"
import { Effect, Layer, Stream } from "effect"
import { SessionUsage } from "../session/usage.js"

/**
 * Jude Code's call log tap. Every model call OpenCode makes (agent steps, titles, compaction, one-off generations)
 * goes through LLMClient, so wrapping its layer here logs all of them to ~/.jude-code/calls.db. The session request
 * builder annotates each request with what only it knows (session, agent, kind, catalog price).
 */

export interface Annotation {
  readonly sessionID?: string
  readonly agent?: string
  readonly kind?: string
  readonly cwd?: string
  readonly cost?: Model.Info["cost"]
}

const annotations = new WeakMap<object, Annotation>()

export const annotate = <R extends object>(request: R, annotation: Annotation) => {
  annotations.set(request, annotation)
  return request
}

type Recorder = typeof import("@opencode/jude/record")
type Decisions = typeof import("@opencode/jude/decisions/live")

// bun:sqlite only exists under Bun; elsewhere (the Node build, workerd) the tap is a no-op.
let recorder: Promise<Recorder | undefined> | undefined
const load = () =>
  (recorder ??=
    typeof Bun === "undefined" || process.env.JUDE_CALL_LOG === "off"
      ? Promise.resolve(undefined)
      : import("@opencode/jude/record").catch(() => undefined))

let decisions: Promise<Decisions | undefined> | undefined
const loadDecisions = () =>
  (decisions ??=
    typeof Bun === "undefined" || process.env.JUDE_CALL_LOG === "off" || process.env.JUDE_DECISIONS === "record-off"
      ? Promise.resolve(undefined)
      : import("@opencode/jude/decisions/live").catch(() => undefined))

const partText = (part: unknown) =>
  typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part
    ? String(part.text)
    : ""

/** The user's ask for this turn: the last user message that has text. */
const instruction = (request: LLMRequest) => {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i]!
    if (message.role !== "user") continue
    const text = message.content.map(partText).join("\n").trim()
    if (text) return text
  }
  return request.system.map(partText).join("\n").slice(-2000)
}

const header = (request: LLMRequest, name: string) => {
  const headers = request.headers as Record<string, string> | undefined
  return headers?.[name]
}

const collect = (events: LLMEvent[]) => {
  let text = ""
  let usage: Usage | undefined
  const toolCalls: { id: string; name: string; input: unknown }[] = []
  for (const event of events) {
    if (event.type === "text-delta") text += event.text
    if (event.type === "tool-call") toolCalls.push({ id: event.id, name: event.name, input: event.input })
    if ((event.type === "step-finish" || event.type === "finish") && event.usage) usage = event.usage
  }
  return { text, usage, toolCalls }
}

/**
 * Jude's decision points need, for some steps, what another model of the same provider would have proposed for the
 * same request (model_tier's counterfactual label and shadow checks). This sends the request to that model, reads
 * its proposal and never runs its tools. The probe call is logged as kind "probe", so its cost is counted.
 */
const prober = (stream: StreamFn, request: LLMRequest, session: string) => async (modelID: string) => {
  const started = Date.now()
  const events: LLMEvent[] = []
  const model = LanguageModel.update(request.model, { id: modelID })
  await Effect.runPromise(
    stream({ ...request, model }).pipe(
      Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
      Effect.catchCause(() => Effect.void),
    ),
  )
  const { text, usage, toolCalls } = collect(events)
  const tokens = SessionUsage.tokens(usage)
  ;(await loadDecisions())?.recordProbe({
    session,
    provider: String(request.model.provider),
    model: modelID,
    latencyMs: Date.now() - started,
    tokensIn: tokens.input + tokens.cache.read + tokens.cache.write,
    tokensOut: tokens.output + tokens.reasoning,
    cacheRead: tokens.cache.read,
    cacheWrite: tokens.cache.write,
    costUsd: usage?.cost === undefined ? undefined : Number(usage.cost),
    text,
    toolCalls,
  })
  return { text, toolCalls }
}

function record(
  request: LLMRequest,
  started: number,
  firstAt: number | undefined,
  events: LLMEvent[],
  error: unknown,
  stream?: StreamFn,
) {
  const note = annotations.get(request) ?? {}
  const { text, usage, toolCalls } = collect(events)
  const tokens = SessionUsage.tokens(usage)
  const cost = usage?.cost ?? (note.cost ? SessionUsage.record(usage, note.cost).cost : undefined)
  const prompt = JSON.stringify({
    system: request.system,
    messages: request.messages,
    tools: request.tools.map((tool) => tool.name),
  })
  const session = note.sessionID ?? header(request, "x-opencode-session-id")
  return load().then((jude) => {
    const callID = jude?.recordCall({
      session,
      ts: started,
      provider: String(request.model.provider),
      model: String(request.model.id),
      kind: note.kind ?? "generate",
      agent: note.agent,
      cwd: note.cwd,
      instruction: instruction(request),
      prompt,
      response: JSON.stringify({ text, toolCalls }),
      toolCalls,
      latencyMs: Date.now() - started,
      firstTokenMs: firstAt === undefined ? undefined : firstAt - started,
      tokensIn: tokens.input + tokens.cache.read + tokens.cache.write,
      tokensOut: tokens.output + tokens.reasoning,
      cacheRead: tokens.cache.read,
      cacheWrite: tokens.cache.write,
      costUsd: cost === undefined ? undefined : Number(cost),
      error: error === undefined ? undefined : String((error as { message?: unknown }).message ?? error).slice(0, 500),
    })
    if (note.kind === "primary" && session && stream && error === undefined)
      // In the background: the agent's next step never waits for a probe.
      void loadDecisions()
        .then((decisions) =>
          decisions?.onPrimary(
            { session, callID, started, modelID: String(request.model.id), text, toolCalls },
            prober(stream, request, session),
          ),
        )
        .catch(() => undefined)
    return callID
  })
}

type StreamFn = (request: LLMRequest, options?: StreamOptions) => Stream.Stream<LLMEvent, AIError>

/**
 * stop_now: an agent step that continues after a tool result may not be needed at all. When Jude, confident, says the
 * work is finished, this is the closing message to end the turn with; undefined sends the request as usual.
 */
const closing = (request: LLMRequest) => {
  const note = annotations.get(request)
  // A turn is only ended between tools: a new message from the user always reaches the model.
  if (note?.kind !== "primary" || !note.sessionID || request.messages.at(-1)?.role !== "tool")
    return Promise.resolve(undefined)
  const session = note.sessionID
  return loadDecisions()
    .then((decisions) => decisions?.onRequest({ session }))
    .catch(() => undefined)
}

/** A finished response made here, without a model call. It has no usage, so it costs nothing. */
const local = (text: string) => {
  const reason = { normalized: "stop" as const }
  return Stream.fromIterable([
    LLMEvent.stepStart({ index: 0 }),
    LLMEvent.textStart({ id: "jude-stop" }),
    LLMEvent.textDelta({ id: "jude-stop", text }),
    LLMEvent.textEnd({ id: "jude-stop" }),
    LLMEvent.stepFinish({ index: 0, reason }),
    LLMEvent.finish({ reason }),
  ])
}

const tapStream =
  (stream: StreamFn): StreamFn =>
  (request, options) =>
    Stream.unwrap(
      Effect.promise(() => closing(request)).pipe(
        Effect.map((text) => (text === undefined ? logged(stream)(request, options) : local(text))),
      ),
    )

const logged =
  (stream: StreamFn): StreamFn =>
  (request, options) =>
    Stream.suspend(() => {
      const started = Date.now()
      const events: LLMEvent[] = []
      let firstAt: number | undefined
      return stream(request, options).pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            firstAt ??= Date.now()
            events.push(event)
          }),
        ),
        Stream.onExit((exit) =>
          Effect.promise(() =>
            record(request, started, firstAt, events, exit._tag === "Failure" ? exit.cause : undefined, stream).catch(
              () => undefined,
            ),
          ),
        ),
      )
    })

/** LLMClient's layer with every stream and generate call logged. */
export const wrap = <E, R>(layer: Layer.Layer<LLMClientService, E, R>) =>
  Layer.effect(
    LLMClient.Service,
    Effect.gen(function* () {
      const client = yield* LLMClient.Service
      const stream = tapStream(client.stream)
      return LLMClient.Service.of({ ...client, stream, generate: LLMClient.generateWith(stream) })
    }),
  ).pipe(Layer.provide(layer))
