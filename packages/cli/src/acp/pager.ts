import type { AnyMessage, Stream, ToolCallContent } from "@agentclientprotocol/sdk"
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client/effect"
import { parsePatch } from "diff"
import type { FormField } from "@opencode/client"
import type { Form } from "@opencode/schema/form"
import type { Model } from "@opencode/schema/model"
import { AbsolutePath } from "@opencode/schema/schema"
import { Effect, Stream as Events } from "effect"
import { basename, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { ACPCapabilities } from "./capabilities"
import { ACPChild } from "./child"
import { ACPClient } from "./client"
import { ACPPermission } from "./permission"
import { PagerCard, type Card } from "./pager-card"
import { PagerForm } from "./pager-form"
import { PagerInfo } from "./pager-info"
import { PagerLists } from "./pager-lists"
import { PagerLogin } from "./pager-login"
import type { PagerModels } from "./pager-models"
import { PagerNotice } from "./pager-notice"
import { PagerRewind } from "./pager-rewind"
import { PagerSession } from "./pager-session"
import { PagerStatus } from "./pager-status"
import { PagerTasks } from "./pager-tasks"
import { patchHunks } from "./tool"
import { errorMessage } from "../util/error"
import { CACHE_REWRITE, effortRewritesCache } from "@opencode/tui/util/fast"

/**
 * Lets the Rust terminal UI (packages/pager) sit on this ACP server.
 *
 * That UI speaks ACP plus its own `_x.ai/*` methods and an older model API. This wraps the message stream: it answers
 * the private methods from the engine's API and rewrites updates into the shapes the UI draws. The ACP server behind it
 * and the engine do not know about it, so nothing here can change what a model is sent.
 */

type Json = Record<string, any>
type Reply = { readonly result: unknown } | { readonly error: { code: number; message: string; data?: unknown } }

const NotFound = -32601
const Failed = -32000
/** The UI shows this kind of error word for word. */
const Said = -32602
const SignedOut = "You are not signed in to a model provider yet. Type /login to sign in or add an API key."
const Private = "_x.ai/"
const PictureNumber = "xai.dev/imageDisplayNumber"

export function wrap(input: {
  readonly stream: Stream
  readonly client: OpenCodeClient
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
  readonly models: PagerModels.Interface
  readonly openUrl: (url: string) => void
  /** The engine as seen from another folder, for what belongs to a folder instead of a session. */
  readonly clientIn: (directory: string) => Effect.Effect<OpenCodeClient>
  /** Everything the engine reports, for the status line and the model's questions. */
  readonly events?: Events.Stream<OpenCodeEvent, unknown>
}): Stream {
  const asked = new Map<string | number, { method: string; params: Json }>()
  const rows = makeRows()
  const cwds = new Map<string, string>()
  const modes = new Map<string, string>()
  /** Sessions the UI made. */
  const made = new Set<string>()
  const compactions = new Map<string, { id: string | number; sessionID: string; error?: Json }>()
  /** Requests of this layer's own to the ACP server, and who waits for each answer. */
  const own = new Map<string, (reply: Json) => void>()
  let toServer: (message: Json) => void
  const ask = (method: string, params: Json) =>
    new Promise<Json>((resolve) => {
      const id = `pager-own-${crypto.randomUUID()}`
      own.set(id, resolve)
      toServer({ jsonrpc: "2.0", id, method, params })
    })
  const outgoing = input.stream.writable.getWriter()
  // One queue for both directions' writes keeps the order in which they were decided.
  let last: Promise<void> = Promise.resolve()
  const send = (message: Json) => {
    if (message.method === "_x.ai/queue/changed") rows.turn(message.params.sessionId)
    return (last = last.then(() => outgoing.write(message as AnyMessage)))
  }
  const status = PagerStatus.make(send, { names: input.models.names })
  const cards = PagerCard.make(send)
  const signedOut = new Set<string>()
  const directory = (sessionID: string) => cwds.get(sessionID) ?? process.cwd()
  /** Sessions whose history the server is sending. */
  const loading = new Set<string>()
  const draw = (sessionId: string, update: Json) =>
    Promise.all(rows.update({ sessionId, update }, directory(sessionId), !loading.has(sessionId)).map(send))
  const update = (sessionId: string, value: Json) =>
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } })
  const named = (sessionId: string, title: string) =>
    send({
      jsonrpc: "2.0",
      method: "_x.ai/session/update",
      params: { sessionId, update: { sessionUpdate: "session_summary_generated", session_summary: title } },
    })
  const info = PagerInfo.make({ client: input.client, models: input.models })
  const lists = PagerLists.make(input.client)
  const introduce = (sessionID: string) =>
    info.opened(sessionID).pipe(
      Effect.map(({ title, bar }) => {
        if (title) void named(sessionID, title)
        if (bar) void update(sessionID, bar)
      }),
      Effect.ignore,
    )
  const counted = (sessionID: string, tokens: Parameters<typeof info.step>[1]) =>
    info.step(sessionID, tokens).pipe(
      Effect.map((bar) => void (bar && update(sessionID, bar))),
      Effect.ignore,
    )
  const prompting = (sessionID: string) =>
    asked.values().some((request) => request.method === "session/prompt" && request.params.sessionId === sessionID) ||
    compactions.values().some((compaction) => compaction.sessionID === sessionID)
  const tasks = PagerTasks.make({
    client: input.client,
    send,
    draw,
    run: input.run,
    directory,
    opened: (sessionID) => cwds.has(sessionID),
    prompting,
  })

  const questions = new Map<string, Card>()
  const showForm = (form: Form.Info, location: string | undefined) =>
    Effect.gen(function* () {
      const sessionID = yield* shownIn(input.client, form.sessionID, [...cwds.keys()])
      if (!sessionID) return
      const answer = yield* Effect.promise(() =>
        PagerForm.ask({
          cards,
          sessionID,
          fields: form.fields as unknown as FormField[],
          asks: form.metadata?.kind === "question",
          open: input.openUrl,
          opened: (card) => questions.set(form.id, card),
        }),
      )
      if (!questions.delete(form.id)) return
      const target = { sessionID: form.sessionID, formID: form.id }
      const client = form.sessionID === "global" && location ? yield* input.clientIn(location) : input.client
      yield* answer ? client.session.form.reply({ ...target, answer }) : client.session.form.cancel(target)
    }).pipe(Effect.ignore)
  const settled = (id: string) => {
    const card = questions.get(id)
    questions.delete(id)
    card?.close()
  }
  const watch = (event: OpenCodeEvent) => {
    status.event(event)
    tasks.event(event)
    if (event.type === "mcp.status.changed")
      void send({ jsonrpc: "2.0", method: "_x.ai/mcp/servers_updated", params: {} })
    if (event.type === "session.renamed" && cwds.has(event.data.sessionID))
      void named(event.data.sessionID, event.data.title)
    if (event.type === "session.step.ended" && cwds.has(event.data.sessionID))
      void input.run(counted(event.data.sessionID, event.data.tokens))
    if (event.type === "form.created") void input.run(showForm(event.data.form, event.location?.directory))
    if (event.type === "form.replied" || event.type === "form.cancelled") settled(event.data.id)
  }

  const offerModels = Effect.fnUntraced(function* (sessionID: string) {
    const session = yield* input.client.session.get({ sessionID: yield* ACPClient.decodeSessionID(sessionID) })
    const params = yield* input.models.state(directory(sessionID), session.model)
    if (params.availableModels.length > 0) signedOut.delete(sessionID)
    yield* Effect.promise(() => send({ jsonrpc: "2.0", method: "_x.ai/models/update", params }))
  })

  const signIn = Effect.fnUntraced(
    function* (sessionID: string, provider: string) {
      const outcome = yield* PagerLogin.run({
        client: input.client,
        cards,
        sessionID,
        directory: directory(sessionID),
        provider,
        openUrl: input.openUrl,
        copy: (text) => void send({ jsonrpc: "2.0", method: "_x.ai/judecode/copy", params: { text } }),
      })
      if (outcome.message) yield* offerModels(sessionID).pipe(Effect.ignore)
      return outcome
    },
    Effect.mapError((error) => ({ code: Failed, message: errorMessage(error) })),
  )

  const fast = Effect.fnUntraced(function* (id: string) {
    const session = yield* input.client.session.get({ sessionID: yield* ACPClient.decodeSessionID(id) })
    const model = session.model
    const level = model && input.models.fast(model)
    if (!model || !level) {
      const name = model && (input.models.names(model).model ?? model.id)
      return {
        message: `Fast mode is Claude Sonnet 5.5 at medium effort. ${name ? `${name} has none` : "This session has no model yet"}; /model switches to Sonnet 5.5.`,
      }
    }
    const on = model.variant !== level
    const params = { sessionId: id, configId: "effort", value: on ? level : "default" }
    const reply = yield* Effect.promise(() => ask("session/set_config_option", params))
    if (reply.error) return yield* Effect.fail(new Error(reply.error.message))
    yield* Effect.promise(() => input.models.keep(`${model.providerID}/${model.id}`, on ? level : undefined)).pipe(
      Effect.ignore,
    )
    yield* offerModels(id)
    return {
      effort: on ? level : "default",
      message: [
        on
          ? "Fast mode on. Medium effort: faster and cheaper, and it solves somewhat fewer tasks. New sessions start this way too."
          : "Fast mode off. The model's own effort, here and in new sessions.",
        ...(effortRewritesCache(model, session) ? [CACHE_REWRITE] : []),
      ].join(" "),
    }
  })

  const notices = () => {
    if (cwds.size === 0) return
    for (const message of PagerNotice.take())
      void send({ jsonrpc: "2.0", method: "_x.ai/judecode/notice", params: { message } })
  }

  /** Prompts that came while the session's last one was still ending. The server takes one at a time. */
  const held = new Map<string, Json[]>()
  /** Sessions whose turn is being stopped and whose last message the UI has put back in its input box. */
  const unsent = new Set<string>()
  const ending = new Set<string>()
  const prompt = (request: Json) => {
    const { sessionId, _meta } = request.params
    if (prompting(sessionId) || ending.has(sessionId))
      return void held.set(sessionId, [...(held.get(sessionId) ?? []), request])
    status.prompt(sessionId, _meta?.promptId)
    asked.set(request.id, { method: request.method, params: request.params })
    toServer(toAgent(request))
  }
  const next = (sessionID: string) => {
    const [request, ...rest] = held.get(sessionID) ?? []
    held.set(sessionID, rest)
    if (request) prompt(request)
  }
  const over = (sessionID: string) => {
    if (!unsent.delete(sessionID)) return next(sessionID)
    ending.add(sessionID)
    void input
      .run(
        ACPClient.decodeSessionID(sessionID).pipe(
          Effect.flatMap((id) => PagerRewind.takeBack(input.client, id)),
          Effect.ignoreCause,
        ),
      )
      .then(() => {
        ending.delete(sessionID)
        next(sessionID)
      })
  }

  /** Puts a message into the turn that is running. */
  const interject = Effect.fnUntraced(function* (params: Json) {
    const content: Json[] = params.content ?? [{ type: "text", text: params.text }]
    const reply = yield* Effect.promise(() =>
      ask("_session/steering", { sessionId: params.sessionId, prompt: pictures(content) }),
    )
    if (reply.error) return yield* Effect.fail({ code: Said, message: reply.error.message, data: reply.error.message })
    return {}
  })

  const signInToServer = Effect.fnUntraced(function* (sessionID: string, name: string) {
    const provider = yield* lists.signIn(directory(sessionID), name).pipe(Effect.mapError(failed))
    if (!provider) return yield* Effect.fail({ code: Failed, message: `${name} has no sign-in` })
    const outcome = yield* signIn(sessionID, provider)
    return { result: { status: outcome.message ? "authenticated" : "cancelled" } }
  })

  if (input.events)
    void input.run(
      Effect.all(
        [
          input.events.pipe(
            Events.runForEach((event) => Effect.sync(() => watch(event))),
            Effect.ignore,
            Effect.andThen(Effect.sleep("1 second")),
            Effect.forever,
          ),
          Effect.sleep("1 second").pipe(Effect.andThen(Effect.sync(status.repeat)), Effect.forever),
          Effect.sleep("3 seconds").pipe(
            Effect.andThen(Effect.sync(notices)),
            Effect.ignoreCause,
            Effect.andThen(Effect.sleep("57 seconds")),
            Effect.forever,
          ),
        ],
        { concurrency: "unbounded", discard: true },
      ),
    )

  const incoming = input.stream.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      start(controller) {
        toServer = (message) => controller.enqueue(message as AnyMessage)
      },
      transform(message, controller) {
        const request = message as Json
        const method: string | undefined = request.method
        const params: Json = request.params ?? {}
        if (method === undefined) return cards.settle(request) ? undefined : controller.enqueue(message)
        const reply = (answer: Effect.Effect<unknown, { code: number; message: string; data?: unknown }>) =>
          void answer
            .pipe(
              Effect.map((result): Reply => ({ result })),
              Effect.catch((error) => Effect.succeed<Reply>({ error })),
              Effect.catchDefect((defect) =>
                Effect.succeed<Reply>({ error: { code: Failed, message: String(defect) } }),
              ),
              input.run,
            )
            .then((result) => send({ jsonrpc: "2.0", id: request.id, ...result }))
        if (method === Private + "compact_conversation") {
          const id = `pager-compact-${request.id}`
          compactions.set(id, { id: request.id, sessionID: params.sessionId })
          const prompt = [{ type: "text", text: "/compact" }]
          const inner: Json = {
            jsonrpc: "2.0",
            id,
            method: "session/prompt",
            params: { sessionId: params.sessionId, prompt },
          }
          return controller.enqueue(inner as AnyMessage)
        }
        if (method === Private + "judecode/sign_in") return reply(signIn(params.sessionId, params.provider))
        if (method === Private + "task/kill") return reply(tasks.stopTask(params.taskId).pipe(Effect.mapError(failed)))
        if (method === Private + "subagent/cancel")
          return reply(tasks.stopSubagent(params.subagentId).pipe(Effect.mapError(failed)))
        if (method === Private + "session/info")
          return reply(info.session(params.sessionId).pipe(Effect.mapError(failed)))
        if (method === Private + "session/usage")
          return reply(info.usage(params.sessionId).pipe(Effect.mapError(failed)))
        if (method === Private + "mcp/list")
          return reply(lists.servers(directory(params.sessionId)).pipe(Effect.mapError(failed)))
        if (method === Private + "mcp/toggle")
          return reply(
            lists
              .toggle(directory(params.session_id), params.server_name, params.enabled)
              .pipe(Effect.mapError(failed)),
          )
        if (method === Private + "mcp/auth_trigger") return reply(signInToServer(params.session_id, params.server_name))
        if (method === Private + "skills/list")
          return reply(lists.skills(directory(params.sessionId)).pipe(Effect.mapError(failed)))
        if (method === Private + "interject") return reply(interject(params))
        if (method === Private + "judecode/fast") return reply(fast(params.sessionId).pipe(Effect.mapError(failed)))
        if (method === "session/cancel" && tasks.interrupt(params.sessionId)) return
        if (method === "session/cancel" && params._meta?.rewindIfNoOutput && prompting(params.sessionId))
          unsent.add(params.sessionId)
        if (method.startsWith(Private)) {
          if (request.id !== undefined) reply(answer(input.client, method.slice(Private.length), params))
          return
        }
        const command = method === "session/prompt" ? params.prompt?.[0]?._meta?.bash_command : undefined
        if (typeof command === "string") {
          status.prompt(params.sessionId, params._meta?.promptId)
          status.accept(params.sessionId)
          return reply(shell(input.client, send, params.sessionId, command))
        }
        if (method === "session/prompt" && signedOut.has(params.sessionId))
          return reply(Effect.fail({ code: Said, message: SignedOut, data: SignedOut }))
        // With the first message there is a conversation to show it in, unless a model was picked before.
        const replaced =
          method === "session/prompt" || method === "session/set_model" ? input.models.replaced() : undefined
        if (replaced && method === "session/prompt")
          void send({ jsonrpc: "2.0", method: "_x.ai/judecode/notice", params: { message: replaced } })
        if (method === "session/prompt") return prompt(request)
        if (method === "session/set_mode" && params.modeId === "default") {
          asked.set(request.id, { method, params })
          const modeId = modes.get(params.sessionId) ?? params.modeId
          return controller.enqueue({ ...request, params: { ...params, modeId } } as Json as AnyMessage)
        }
        if (request.id !== undefined) asked.set(request.id, { method, params })
        if (method === "session/load") loading.add(params.sessionId)
        // A model picked without an effort runs at the one last used with it.
        if (method === "session/set_model" && !params._meta?.reasoningEffort)
          return input.models.effort(params.modelId).then((reasoningEffort) => {
            const known = reasoningEffort ? { _meta: { ...params._meta, reasoningEffort } } : {}
            controller.enqueue(toAgent({ ...request, params: { ...params, ...known } }) as AnyMessage)
          })
        controller.enqueue(toAgent(request) as AnyMessage)
      },
      // The UI is closed. The engine ends when this is done.
      flush: () =>
        input.run(
          PagerSession.tidy(
            input.client,
            made.values().filter((id) => !prompting(id)),
          ).pipe(Effect.timeoutOption("3 seconds"), Effect.asVoid),
        ),
    }),
  )

  return {
    readable: incoming,
    writable: new WritableStream<AnyMessage>({
      write(message) {
        const reply = message as Json
        if (reply.method === "session/update") {
          const update: Json = reply.params.update
          if (update.sessionUpdate === "config_option_update")
            return void input.run(offerModels(reply.params.sessionId).pipe(Effect.ignore))
          if (
            update.sessionUpdate === "compaction_update" &&
            (update.status === "failed" || update.status === "cancelled")
          )
            for (const compaction of compactions.values())
              if (compaction.sessionID === reply.params.sessionId)
                compaction.error = { kind: update.status, message: update.error ?? "Compaction failed" }
          return draw(reply.params.sessionId, update).then(() => undefined)
        }
        if (reply.method === ACPChild.UpdateMethod) return void tasks.child(reply.params as ACPChild.Update)
        if (reply.method === "session/request_permission") return send(permission(reply))
        const waiting = reply.method === undefined ? own.get(reply.id) : undefined
        if (waiting) {
          own.delete(reply.id)
          return waiting(worded(reply))
        }
        const compaction = reply.method === undefined ? compactions.get(reply.id) : undefined
        if (compaction) {
          compactions.delete(reply.id)
          queueMicrotask(() => over(compaction.sessionID))
          if (!compaction.error) return send(worded({ ...reply, id: compaction.id }, true))
          const error = { code: Failed, message: compaction.error.message, data: compaction.error }
          return send({ jsonrpc: "2.0", id: compaction.id, error })
        }
        const question = reply.method === undefined ? asked.get(reply.id) : undefined
        if (!question) return send(reply)
        asked.delete(reply.id)
        if (question.method === "session/load") loading.delete(question.params.sessionId)
        if (question.method === "session/prompt") queueMicrotask(() => over(question.params.sessionId))
        if (!reply.result)
          return send(question.method === "session/prompt" ? worded(refused(reply), true) : worded(reply))
        const sessionID = reply.result.sessionId ?? question.params.sessionId
        if (question.params.cwd && sessionID) cwds.set(sessionID, question.params.cwd)
        if (question.method === "session/new") made.add(sessionID)
        if (question.method === "session/load") void tasks.resume(sessionID)
        const mode = reply.result.configOptions?.find((option: Json) => option.id === "mode")?.options[0]?.value
        if (mode && sessionID) modes.set(sessionID, mode)
        if (question.method === "session/set_model") {
          const { modelId, _meta } = question.params
          // The list names the effort last used with each model, so it changes with every pick.
          void input.models
            .chosen(modelId, _meta?.reasoningEffort)
            .then(() => input.run(offerModels(sessionID)))
            .catch(() => undefined)
        }
        if (!reply.result.configOptions) return send(reply)
        const current = selected(reply.result.configOptions)
        if (current) signedOut.delete(sessionID)
        else signedOut.add(sessionID)
        return input
          .run(input.models.state(directory(sessionID), current).pipe(Effect.orElseSucceed(() => undefined)))
          .then((models) => send({ ...reply, result: { ...reply.result, ...(models ? { models } : {}) } }))
          .then(() => (question.method === "session/load" ? input.run(introduce(sessionID)) : undefined))
      },
      close: () => last.then(() => outgoing.close()),
      abort: (reason) => outgoing.abort(reason),
    }),
  }
}

function toAgent(request: Json): Json {
  switch (request.method) {
    case "initialize": {
      const capabilities = request.params.clientCapabilities ?? {}
      return {
        ...request,
        params: {
          ...request.params,
          clientCapabilities: {
            ...capabilities,
            session: { ...capabilities.session, compaction: {} },
            _meta: {
              ...capabilities._meta,
              [ACPCapabilities.ToolProgress]: true,
              [ACPCapabilities.OwnForms]: true,
              [ACPCapabilities.ChildSessionUpdates]: true,
              [ACPCapabilities.Follow]: true,
            },
          },
        },
      }
    }
    // The UI changes model and effort in one request; here the effort is the last part of the model's value.
    case "session/set_model": {
      const effort = request.params._meta?.reasoningEffort
      return {
        ...request,
        method: "session/set_config_option",
        params: {
          sessionId: request.params.sessionId,
          configId: "model",
          value: effort ? `${request.params.modelId}/${effort}` : request.params.modelId,
        },
      }
    }
    case "session/prompt":
      return { ...request, params: { ...request.params, prompt: pictures(request.params.prompt) } }
    default:
      return request
  }
}

/** Labels pictures, and names the file one was pasted from, the way the other UI does, so the model reads the same prompt. */
export function pictures(prompt: Json[]): Json[] {
  const numbers = new Set(prompt.flatMap((block) => block._meta?.[PictureNumber] ?? []).map(String))
  return prompt.map((block) => {
    if (block.type === "text" && numbers.size > 0)
      return {
        ...block,
        text: block.text.replace(/\[Image #(\d+)\]/g, (label: string, number: string) =>
          numbers.has(number) ? `[Image ${number}]` : label,
        ),
      }
    if (block.type !== "image" || !block.uri?.startsWith("file://")) return block
    const path = block.uri.slice("file://".length)
    return { type: "resource_link", uri: pathToFileURL(path).href, name: basename(path), mimeType: block.mimeType }
  })
}

/** The model a session's options name, with its effort. */
function selected(options: Json[]): Model.Ref | undefined {
  const value = (id: string) => options.find((option) => option.id === id)?.currentValue
  const model: string | undefined = value("model")
  if (!model) return undefined
  const end = model.indexOf("/")
  const effort: string | undefined = value("effort")
  return {
    providerID: model.slice(0, end),
    id: model.slice(end + 1),
    ...(effort && effort !== "default" ? { variant: effort } : {}),
  } as Model.Ref
}

/** Says what the provider said about a refused sign-in, and what to do about it. */
export function refused(reply: Json): Json {
  if (reply.error?.message?.startsWith("provider authentication required") !== true) return reply
  const details: string = reply.error.data?.details ?? "The model provider did not accept your sign-in"
  const text = `${details.trim().replace(/[.\s]+$/, "")}. Type /login to sign in again or add an API key, or /model to use another model.`
  return { ...reply, error: { code: Said, message: text, data: text } }
}

/**
 * Leaves an error its own words only. The UI would show the kind of error before them and the technical data behind them.
 * `said` marks the ones it shows without a sentence of its own.
 */
export function worded(reply: Json, said = false): Json {
  const words = /^(?:Internal error|Invalid params): ([^]+)$/.exec(reply.error?.message ?? "")?.[1]
  if (!words) return reply
  return {
    ...reply,
    error: said ? { code: Said, message: words, data: words } : { code: reply.error.code, message: words },
  }
}

/** The session on screen that a form belongs to: its own, the one that started its subagent, or else the last opened. */
const shownIn = Effect.fnUntraced(function* (client: OpenCodeClient, owner: string, open: ReadonlyArray<string>) {
  let id: string | undefined = owner
  while (id !== undefined && id !== "global") {
    if (open.includes(id)) return id
    const session: { parentID?: string } = yield* client.session.get({
      sessionID: yield* ACPClient.decodeSessionID(id),
    })
    id = session.parentID
  }
  return id === "global" ? open.at(-1) : undefined
})

const answer = Effect.fnUntraced(function* (client: OpenCodeClient, method: string, params: Json) {
  switch (method) {
    case "session/list": {
      const listed = yield* client.session
        .list({ limit: params.limit ?? 100, ...(params.cwd ? { directory: params.cwd } : {}) })
        .pipe(Effect.mapError(failed))
      return {
        sessions: listed.data
          .filter((session) => !session.parentID)
          .map((session) => ({
            sessionId: session.id,
            summary: session.title,
            cwd: session.location.directory,
            createdAt: iso(session.time.created),
            updatedAt: iso(session.time.updated),
            modelId: session.model?.id,
            source: "local",
          })),
      }
    }
    case "judecode/first_session":
      return yield* PagerSession.first(client, { cwd: params.cwd, sessionId: params.sessionId }).pipe(
        Effect.mapError(failed),
      )
    case "session/rename": {
      const sessionID = yield* ACPClient.decodeSessionID(params.sessionId).pipe(Effect.mapError(failed))
      yield* client.session.update({ sessionID, title: params.title }).pipe(Effect.mapError(failed))
      return {}
    }
    case "session/delete": {
      const sessionID = yield* ACPClient.decodeSessionID(params.sessionId).pipe(Effect.mapError(failed))
      yield* client.session.remove({ sessionID }).pipe(Effect.mapError(failed))
      return {}
    }
    case "git/worktree/create_from_worktree_sync": {
      const { root, directory, note } = yield* worktree(client, params.sourceWorktreePath, params).pipe(
        Effect.mapError(failed),
      )
      return { worktreePath: directory, sourceGitRoot: root, note }
    }
    case "git/worktree/resume_session": {
      const sessionID = yield* ACPClient.decodeSessionID(params.sessionId).pipe(Effect.mapError(failed))
      const { directory, note } = yield* worktree(client, params.sourceCwd, params).pipe(Effect.mapError(failed))
      const forked = yield* client.session.fork({ sessionID }).pipe(Effect.mapError(failed))
      yield* client.session.move({ sessionID: forked.id, directory }).pipe(Effect.mapError(failed))
      return { sessionId: forked.id, worktreePath: directory, effectiveCwd: directory, note }
    }
    case "session/fork": {
      const sessionID = yield* ACPClient.decodeSessionID(params.sourceSessionId).pipe(Effect.mapError(failed))
      const forked = yield* client.session.fork({ sessionID }).pipe(Effect.mapError(failed))
      return { newSessionId: forked.id }
    }
    case "rewind/points": {
      const sessionID = yield* ACPClient.decodeSessionID(params.sessionId).pipe(Effect.mapError(failed))
      const points = yield* PagerRewind.list(client, sessionID).pipe(Effect.mapError(failed))
      return {
        rewind_points: points.map(({ prompt, files }, index) => ({
          prompt_index: index,
          created_at: iso(prompt.time.created),
          num_file_snapshots: files,
          has_file_changes: files > 0,
          prompt_preview: prompt.text.slice(0, 200),
        })),
      }
    }
    case "rewind/execute": {
      const sessionID = yield* ACPClient.decodeSessionID(params.sessionId).pipe(Effect.mapError(failed))
      const points = yield* PagerRewind.list(client, sessionID).pipe(Effect.mapError(failed))
      const prompt = points[params.targetPromptIndex]?.prompt
      if (!prompt) return yield* Effect.fail({ code: Failed, message: "That turn is no longer in the session" })
      const files = yield* PagerRewind.back(client, sessionID, prompt, params.mode === "all").pipe(
        Effect.mapError(failed),
      )
      return {
        success: true,
        target_prompt_index: params.targetPromptIndex,
        mode: params.mode,
        reverted_files: files,
        clean_files: [],
        conflicts: [],
        prompt_text: prompt.text,
        error: null,
      }
    }
    default:
      return yield* Effect.fail({ code: NotFound, message: "Not available in Jude Code yet" })
  }
})

/** A new checkout of the last commit of the project a folder is in. */
const worktree = Effect.fnUntraced(function* (client: OpenCodeClient, source: string, params: Json) {
  const { project } = yield* client.location.get({ location: { directory: AbsolutePath.make(source) } })
  const name: string | undefined = params.label?.trim()
  const created = yield* client.worktree.create({
    projectID: project.id,
    from: project.directory,
    ...(params.gitRef ? { branch: params.gitRef } : {}),
    ...(name ? { name } : {}),
  })
  const changed = yield* client.vcs.status({ location: { directory: project.directory } }).pipe(
    Effect.map((status) => status.data.length),
    Effect.orElseSucceed(() => 0),
  )
  return {
    root: project.directory,
    directory: created.directory,
    note: changed
      ? `It starts at the last commit. ${changed === 1 ? "One uncommitted change stays" : `${changed} uncommitted changes stay`} in ${project.directory}.`
      : undefined,
  }
})

/** Runs a `!` command in the session's shell. Its output reaches the model with the next prompt, as in the other UI. */
const shell = Effect.fnUntraced(function* (
  client: OpenCodeClient,
  send: (message: Json) => Promise<void>,
  sessionId: string,
  command: string,
) {
  const sessionID = yield* ACPClient.decodeSessionID(sessionId).pipe(Effect.mapError(failed))
  const row = {
    toolCallId: `shell-${crypto.randomUUID()}`,
    title: command,
    kind: "execute",
    rawInput: { command },
    _meta: { bash_mode: true },
  }
  const note = (update: Json) =>
    Effect.promise(() =>
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { ...row, ...update } } }),
    )
  yield* note({ sessionUpdate: "tool_call", status: "in_progress" })
  yield* client.event.subscribe().pipe(
    Events.tap((event) =>
      event.type === "server.connected" ? Effect.forkDetach(client.session.shell({ sessionID, command })) : Effect.void,
    ),
    Events.filter(
      (event) =>
        event.type === "session.shell.ended" &&
        event.data.sessionID === sessionID &&
        event.data.shell.command === command,
    ),
    Events.take(1),
    Events.runForEach((event) =>
      event.type === "session.shell.ended"
        ? note({
            sessionUpdate: "tool_call_update",
            status: event.data.shell.exit ? "failed" : "completed",
            rawOutput: shellOutput(command, event.data.output.output, event.data.shell.exit ?? 0),
          })
        : Effect.void,
    ),
    Effect.mapError(failed),
  )
  return { stopReason: "end_turn" }
})

function failed(error: unknown) {
  return { code: Failed, message: error instanceof Error ? error.message : String(error) }
}

function iso(time: any) {
  return new Date(
    typeof time === "number" || typeof time === "string" ? time : (time.epochMilliseconds ?? Number(time)),
  ).toISOString()
}

type Call = { readonly tool: string; readonly status: string; readonly input: Json }

/**
 * Splits one script the model ran into the calls it made, so the UI draws a row for each command and each changed file.
 * A script's row is held back until its first call is known; one that makes no calls gets a single row.
 */
export function makeRows() {
  const scripts = new Map<string, { shown: number; input: Json; calls: Call[] }>()
  /** Calls that started a subagent. While they are live the UI draws the subagent itself instead. */
  const subagents = new Set<string>()
  /** The message a session's last line of text is from, within a turn. */
  const texts = new Map<string, string>()

  const update = (params: Json, cwd: string, live = true): Json[] => {
    const note = (value: Json) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: params.sessionId, update: value },
    })
    const value: Json = params.update
    const compacted = compaction(params.sessionId, value)
    if (compacted) return compacted
    if (value.sessionUpdate === "agent_message_chunk") {
      const before = texts.get(params.sessionId)
      if (value.messageId) texts.set(params.sessionId, value.messageId)
      // The UI puts texts that follow each other into one, and two messages would run into each other.
      if (before === undefined || before === value.messageId || value.content?.type !== "text") return [note(value)]
      return [note({ ...value, content: { ...value.content, text: `\n\n${value.content.text}` } })]
    }
    if (value.sessionUpdate !== "usage_update") texts.delete(params.sessionId)
    if (value.sessionUpdate !== "tool_call" && value.sessionUpdate !== "tool_call_update") return [note(value)]
    const id: string = value.toolCallId
    if (value.sessionUpdate === "tool_call" && value.name === "execute" && value.status === "pending") {
      scripts.set(id, { shown: 0, input: {}, calls: [] })
      return []
    }
    if (live && value.sessionUpdate === "tool_call" && value.name === "subagent") {
      subagents.add(id)
      return []
    }
    if (subagents.has(id)) {
      if (value.status === "completed" || value.status === "failed") subagents.delete(id)
      return value.status === "failed" ? [note({ ...shape(value, cwd), sessionUpdate: "tool_call" })] : []
    }
    const script = scripts.get(id)
    if (!script) return [note(shape(value, cwd))]
    if (value.rawInput) script.input = value.rawInput
    const metadata: Json = value.rawOutput?.metadata ?? {}
    // The result of a script that went on in the background no longer names its calls.
    const calls: Call[] = (script.calls = metadata.toolCalls ?? script.calls)
    const done = value.status === "completed" || value.status === "failed"
    const out: Json[] = []
    const drawable = calls.flatMap((call, index) =>
      perFile(call).map((part, n) => ({ call: part, row: n === 0 ? `${id}:${index}` : `${id}:${index}.${n}` })),
    )
    const diffs = done ? files(metadata, drawable, cwd) : []
    drawable.forEach(({ call, row }, index) => {
      const status =
        call.status === "error" ? "failed" : call.status === "completed" || done ? "completed" : "in_progress"
      const drawn = draw(call, cwd)
      if (index >= script.shown) {
        script.shown = index + 1
        out.push(note({ sessionUpdate: "tool_call", toolCallId: row, status: "in_progress", ...drawn }))
      }
      if (!done) return
      const final = drawable.length - 1 === index
      const text =
        final || (call.tool === "shell" && !drawable.slice(index + 1).some((next) => next.call.tool === "shell"))
          ? textOf(value)
          : ""
      out.push(
        note({
          sessionUpdate: "tool_call_update",
          toolCallId: row,
          status,
          ...drawn,
          ...finished(call, text, diffs[index] ?? []),
        }),
      )
    })
    if (!done) return out
    scripts.delete(id)
    if (calls.length > 0) return out
    const code: string = script.input.code ?? ""
    return [
      note({
        sessionUpdate: "tool_call",
        toolCallId: id,
        title: "script",
        kind: "execute",
        status: value.status,
        rawInput: { command: code },
        rawOutput: shellOutput(code, textOf(value), value.status === "failed" ? 1 : 0),
      }),
    ]
  }
  /** A turn starts or ends, and its text stands on its own. */
  const turn = (sessionID: string) => void texts.delete(sessionID)
  return { update, turn }
}

function draw(call: Call, cwd: string): Json {
  const path = typeof call.input.path === "string" ? resolve(cwd, call.input.path) : undefined
  switch (call.tool) {
    case "shell":
      return {
        title: call.input.command,
        kind: "execute",
        rawInput: { command: call.input.command, description: call.input.description },
      }
    case "edit":
    case "write":
    case "patch":
      return {
        title: path ?? (call.tool === "patch" ? "files" : call.tool),
        kind: "edit",
        rawInput: { file_path: path, description: PagerStatus.doing(call.tool, path) },
        ...(path ? { locations: [{ path }] } : {}),
      }
    case "read":
      return {
        title: path ?? "read",
        kind: "read",
        rawInput: {
          file_path: path,
          offset: call.input.offset,
          limit: call.input.limit,
          description: PagerStatus.doing(call.tool, path),
        },
      }
    case "grep":
    case "glob":
      return {
        title: call.input.pattern ?? call.tool,
        kind: "search",
        rawInput: { pattern: call.input.pattern, path, description: PagerStatus.doing(call.tool, path) },
      }
    case "webfetch":
      return { title: `Fetch: ${call.input.url}`, kind: "fetch", rawInput: { url: call.input.url } }
    default:
      return { title: call.tool, kind: "other", rawInput: call.input }
  }
}

function finished(call: Call, text: string, content: ToolCallContent[]): Json {
  if (call.tool === "shell")
    return { rawOutput: shellOutput(call.input.command, text, call.status === "error" ? 1 : 0) }
  if (content.length > 0) return { content }
  return text ? { content: [{ type: "content", content: { type: "text", text } }] } : {}
}

/** A patch can change several files, and each gets a row of its own. */
function perFile(call: Call): Call[] {
  if (call.tool !== "patch") return [call]
  const paths = new Set(patchHunks(call.input).map((hunk) => (hunk.type === "update" && hunk.movePath) || hunk.path))
  return paths.size === 0 ? [call] : Array.from(paths, (path) => ({ ...call, input: { path } }))
}

/**
 * What each row changed, from the changes the engine lists with a script's result in the order they were made. When
 * several rows are about one file, each takes one change and the last takes what is left.
 */
function files(metadata: Json, rows: readonly { readonly call: Call }[], cwd: string): ToolCallContent[][] {
  const changes = new Map<string, Json[]>()
  for (const change of (metadata.files ?? []) as Json[]) {
    const path = resolve(cwd, change.file)
    changes.set(path, [...(changes.get(path) ?? []), change])
  }
  const targets = rows.map(({ call }) =>
    ["edit", "write", "patch"].includes(call.tool) && call.status !== "error" && typeof call.input.path === "string"
      ? resolve(cwd, call.input.path)
      : undefined,
  )
  return targets.map((path, index) => {
    if (path === undefined) return []
    const left = changes.get(path) ?? []
    return left.splice(0, targets.includes(path, index + 1) ? 1 : left.length).flatMap((change) => hunks(path, change))
  })
}

function hunks(path: string, change: Json): ToolCallContent[] {
  const side = (lines: string[], mark: string) =>
    lines
      .filter((line) => line[0] === " " || line[0] === mark)
      .map((line) => line.slice(1))
      .join("\n")
  try {
    return parsePatch(change.patch ?? "").flatMap((patch) =>
      patch.hunks.map(
        (hunk): ToolCallContent => ({
          type: "diff",
          path,
          oldText: side(hunk.lines, "-"),
          newText: side(hunk.lines, "+"),
          _meta: { new_line: hunk.newStart },
        }),
      ),
    )
  } catch {
    // A file name with a line break makes a patch that cannot be read back.
    return []
  }
}

function shape(value: Json, _cwd: string): Json {
  const asked: Json[] | undefined = value.rawInput?.questions
  if (Array.isArray(asked) && typeof asked[0]?.question === "string")
    return { ...value, title: `Ask: ${asked[0].question}${asked.length > 1 ? ` (+${asked.length - 1})` : ""}` }
  const task: Json | undefined = value.rawInput?.agent && value.rawInput.prompt ? value.rawInput : undefined
  if (task) return { ...value, title: `Subagent: ${task.description ?? task.agent}` }
  if (value.kind !== "execute" || value.status === "pending" || value.status === "in_progress") return value
  return {
    ...value,
    rawOutput: shellOutput(value.rawInput?.command ?? "", textOf(value), value.status === "failed" ? 1 : 0),
  }
}

function shellOutput(command: string, text: string, exit: number): Json {
  const bytes = Array.from(new TextEncoder().encode(text))
  return {
    type: "Bash",
    output: bytes,
    output_for_prompt: "",
    exit_code: exit,
    command,
    truncated: false,
    signal: null,
    timed_out: false,
    description: null,
    current_dir: "",
    output_file: "",
    total_bytes: bytes.length,
  }
}

function textOf(value: Json): string {
  return ((value.content ?? []) as Json[])
    .flatMap((part) => (part.type === "content" && part.content.type === "text" ? [part.content.text] : []))
    .join("\n")
}

function compaction(sessionID: string, value: Json): Json[] | undefined {
  if (value.sessionUpdate === "compaction_summary_chunk") return []
  if (value.sessionUpdate !== "compaction_update") return undefined
  const update =
    value.status === "in_progress"
      ? { sessionUpdate: "auto_compact_started", tokens_used: 0, context_window: 0, percentage: 0, reason: "" }
      : value.status === "completed"
        ? { sessionUpdate: "auto_compact_completed", tokens_after: 0 }
        : value.status === "cancelled"
          ? { sessionUpdate: "auto_compact_cancelled" }
          : { sessionUpdate: "auto_compact_failed", error: value.error ?? "Compaction failed" }
  return [{ jsonrpc: "2.0", method: "_x.ai/session/update", params: { sessionId: sessionID, update } }]
}

/** Names the command or file a question is about; the tool call it comes with is the whole script. */
function permission(request: Json): Json {
  const call: Json = request.params.toolCall
  const asked: Json = request.params._meta?.[ACPPermission.AskedMeta] ?? {}
  const what = ((asked.resources ?? []) as string[]).join(", ")
  const drawn =
    asked.action === "shell"
      ? { title: `Execute \`${what}\``, kind: "execute", rawInput: { command: what, description: "Run this command?" } }
      : asked.action === "edit"
        ? { title: `Edit ${what}`, kind: "edit", rawInput: { file_path: what } }
        : { title: [asked.action, what].filter(Boolean).join(" "), kind: "other", rawInput: undefined }
  return { ...request, params: { ...request.params, toolCall: { ...call, ...drawn } } }
}

export * as ACPPager from "./pager"
