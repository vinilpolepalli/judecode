import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client/effect"
import type { Job } from "@opencode/schema/job"
import { TokenUsage } from "@opencode/schema/token-usage"
import { Effect } from "effect"
import type { ACPChild } from "./child"
import { ACPClient } from "./client"

/**
 * What runs in the background, for the Rust UI's task panel: commands and scripts the engine moved there, subagents with
 * a view of their own, and the turns that start when one of them is done.
 */

type Json = Record<string, any>
type Running = {
  readonly job: Exclude<Job.Info, { kind: "subagent" }>
  readonly place: { readonly cwd: string; readonly file: string }
  output: string
  cut: boolean
  shown: boolean
}
type Child = {
  readonly id: string
  name?: { readonly agent: string; readonly title: string; readonly model?: string | undefined }
  attempt: number
  running: boolean
  started: number
  calls: number
  tokens: number
  text: string
  /** Updates wait for the ones before them, because a view has to be announced before anything is drawn in it. */
  last: Promise<void>
}

const Kept = 256 * 1024
const ReadEvery = "1 second"
/** The last text of a turn comes over another subscription than the end of the turn. */
const Late = "250 millis"
/** Every command the model runs in the background is started by a script that is over at once. */
const Brief = "2 seconds"

export function make(input: {
  readonly client: OpenCodeClient
  readonly send: (message: Json) => Promise<void>
  readonly draw: (sessionID: string, update: Json) => Promise<unknown>
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
  readonly directory: (sessionID: string) => string
  /** Whether the UI shows this session itself, instead of as a subagent of another. */
  readonly opened: (sessionID: string) => boolean
  /** Whether the UI waits for a prompt of its own in this session. */
  readonly prompting: (sessionID: string) => boolean
  readonly now?: () => number
}) {
  const now = input.now ?? Date.now
  const tasks = new Map<string, Running>()
  const children = new Map<string, Child>()
  const woken = new Map<string, { readonly prompt: string; readonly at: number }>()

  const note = (sessionId: string, update: Json) =>
    input.send({ jsonrpc: "2.0", method: "_x.ai/session/update", params: { sessionId, update } })
  const background = (method: string, sessionId: string, update: Json) =>
    input.send({ jsonrpc: "2.0", method: `_x.ai/${method}`, params: { sessionId, update } })

  const read = Effect.fnUntraced(function* (task: Running) {
    if (task.job.kind !== "shell") return
    const location = { directory: task.place.cwd }
    const id = task.job.shellID as never
    const { size } = (yield* input.client.shell.output({ id, location, limit: 0 })).data
    const cursor = Math.max(0, size - Kept)
    const page = (yield* input.client.shell.output({ id, location, cursor, limit: Kept })).data
    task.cut = cursor > 0
    if (page.output === task.output) return
    task.output = page.output
    yield* Effect.promise(() =>
      input.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: task.job.sessionID,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: `job:${task.job.id}`,
            rawOutput: { type: "Bash", output_for_prompt: page.output, truncated: task.cut },
          },
        },
      }),
    )
  })

  const started = Effect.fnUntraced(function* (job: Running["job"]) {
    const directory = input.directory(job.sessionID)
    const place =
      job.kind === "shell"
        ? yield* input.client.shell.get({ id: job.shellID as never, location: { directory } }).pipe(
            Effect.map((shell) => ({ cwd: shell.data.cwd, file: shell.data.file })),
            Effect.orElseSucceed(() => ({ cwd: directory, file: "" })),
          )
        : { cwd: directory, file: "path" in job ? job.path : "" }
    const task: Running = { job, place, output: "", cut: false, shown: false }
    if (tasks.has(job.id)) return
    tasks.set(job.id, task)
    if (job.kind === "codemode") yield* Effect.sleep(Brief)
    if (tasks.get(job.id) !== task) return
    task.shown = true
    yield* Effect.promise(() =>
      background("task_backgrounded", job.sessionID, {
        sessionUpdate: "task_backgrounded",
        tool_call_id: `job:${job.id}`,
        task_id: job.id,
        command: named(job),
        cwd: place.cwd,
        output_file: place.file,
        ...(job.kind === "shell" && job.title ? { description: job.title } : {}),
      }),
    )
    while (tasks.get(job.id) === task) {
      yield* read(task).pipe(Effect.ignore)
      yield* Effect.sleep(ReadEvery)
    }
  })

  const ended = Effect.fnUntraced(function* (task: Running, job: Running["job"]) {
    yield* read(task).pipe(Effect.ignore)
    const shell =
      job.kind === "shell"
        ? yield* input.client.shell.get({ id: job.shellID as never, location: { directory: task.place.cwd } }).pipe(
            Effect.map((shell) => shell.data),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined
    const stopped = job.status === "cancelled"
    yield* Effect.promise(() =>
      background("task_completed", job.sessionID, {
        sessionUpdate: "task_completed",
        will_wake: true,
        task_snapshot: {
          task_id: job.id,
          command: named(job),
          cwd: task.place.cwd,
          start_time: time(job.time.started),
          end_time: time(job.time.completed ?? now()),
          output: task.output,
          output_file: task.place.file,
          truncated: task.cut,
          exit_code: stopped ? null : (shell?.exit ?? (job.status === "completed" ? 0 : 1)),
          signal: stopped ? "killed" : (shell?.signal ?? null),
          completed: true,
          explicitly_killed: stopped,
          ...(job.kind === "shell" && job.title ? { description: job.title } : {}),
        },
      }),
    )
  })

  const job = (info: Job.Info) => {
    if (info.kind === "subagent") return
    const task = tasks.get(info.id)
    if (info.status === "running") {
      if (!task) void input.run(started(info).pipe(Effect.ignore))
      return
    }
    if (!task) return
    tasks.delete(info.id)
    if (task.shown) void input.run(ended(task, info).pipe(Effect.ignore))
  }

  const begin = async (child: Child, update: ACPChild.Update) => {
    const name = (child.name ??= await input.run(
      Effect.gen(function* () {
        const session = yield* input.client.session.get({ sessionID: yield* ACPClient.decodeSessionID(child.id) })
        return { agent: session.agent ?? "subagent", title: session.title ?? "", model: session.model?.id }
      }).pipe(Effect.orElseSucceed(() => ({ agent: "subagent", title: update.title ?? "", model: undefined }))),
    ))
    Object.assign(child, { running: true, started: now(), calls: 0, text: "", attempt: child.attempt + 1 })
    await note(update.rootSessionId, {
      sessionUpdate: "subagent_spawned",
      subagent_id: child.id,
      attempt_id: String(child.attempt),
      parent_session_id: update.parentSessionId,
      child_session_id: child.id,
      subagent_type: name.agent,
      description: name.title,
      ...(name.model ? { model: name.model } : {}),
    })
  }

  const apply = async (child: Child, update: ACPChild.Update) => {
    if (update.type === "status" && update.status !== "created" && update.status !== "running") {
      if (!child.running) return
      child.running = false
      const status = update.status === "interrupted" ? "cancelled" : update.status
      return note(update.rootSessionId, {
        sessionUpdate: "subagent_finished",
        subagent_id: child.id,
        attempt_id: String(child.attempt),
        child_session_id: child.id,
        status,
        ...(update.error ? { error: update.error.message } : {}),
        tool_calls: child.calls,
        turns: 1,
        duration_ms: now() - child.started,
        tokens_used: child.tokens,
        ...(status === "completed" && child.text ? { output: child.text } : {}),
        will_wake: true,
      })
    }
    if (!child.running) await begin(child, update)
    if (update.type !== "update") return
    const drawn = unnamed(update.update as Json, update.title)
    if (drawn.sessionUpdate === "tool_call") Object.assign(child, { calls: child.calls + 1, text: "" })
    if (drawn.sessionUpdate === "agent_message_chunk") child.text += drawn.content?.text ?? ""
    await input.draw(child.id, drawn)
  }

  return {
    /** What the ACP server reports about a subagent. */
    child: (update: ACPChild.Update) => {
      const child: Child = children.get(update.childSessionId) ?? {
        id: update.childSessionId,
        attempt: 0,
        running: false,
        started: now(),
        calls: 0,
        tokens: 0,
        text: "",
        last: Promise.resolve(),
      }
      children.set(child.id, child)
      child.last = child.last.then(() => apply(child, update)).catch(() => undefined)
      return child.last
    },
    event: (event: OpenCodeEvent) => {
      switch (event.type) {
        case "experimental.job.updated":
          return job(event.data.info)
        case "session.step.ended": {
          const child = children.get(event.data.sessionID)
          if (child) child.tokens = TokenUsage.total(event.data.tokens)
          return
        }
        case "session.execution.started": {
          const { sessionID } = event.data
          if (!input.opened(sessionID) || input.prompting(sessionID) || woken.has(sessionID)) return
          const prompt = `task-completed-${event.id}`
          woken.set(sessionID, { prompt, at: now() })
          const params = { sessionId: sessionID, entries: [], runningPromptId: prompt }
          return void input.send({ jsonrpc: "2.0", method: "_x.ai/queue/changed", params })
        }
        case "session.execution.succeeded":
        case "session.execution.failed":
        case "session.execution.interrupted": {
          const { sessionID } = event.data
          const turn = woken.get(sessionID)
          if (!turn) return
          woken.delete(sessionID)
          const end = {
            sessionUpdate: "turn_completed",
            prompt_id: turn.prompt,
            elapsed_ms: now() - turn.at,
            stop_reason:
              event.type === "session.execution.succeeded"
                ? "end_turn"
                : event.type === "session.execution.failed"
                  ? "error"
                  : "cancelled",
            ...(event.type === "session.execution.failed" ? { agent_result: event.data.error.message } : {}),
          }
          return void input.run(
            Effect.sleep(Late).pipe(
              Effect.andThen(
                Effect.promise(async () => {
                  await note(sessionID, end)
                  await input.send({
                    jsonrpc: "2.0",
                    method: "_x.ai/queue/changed",
                    params: { sessionId: sessionID, entries: [] },
                  })
                }),
              ),
            ),
          )
        }
      }
    },
    /** Announces what still runs for a session that was opened again. */
    resume: (sessionID: string) =>
      input.run(
        Effect.gen(function* () {
          const id = yield* ACPClient.decodeSessionID(sessionID)
          const jobs = yield* input.client.experimental.job.list({ sessionID: id, status: "running" })
          jobs.forEach(job)
        }).pipe(Effect.ignore),
      ),
    /** Stops a turn that no prompt of the UI started. */
    interrupt: (sessionID: string) => {
      if (!woken.has(sessionID)) return false
      void input.run(
        Effect.gen(function* () {
          yield* input.client.session.interrupt({ sessionID: yield* ACPClient.decodeSessionID(sessionID) })
        }).pipe(Effect.ignore),
      )
      return true
    },
    stopTask: Effect.fn("cli.acp.pager.tasks.stop")(function* (id: string) {
      if (!tasks.has(id)) return { result: { taskId: id, outcome: "not_found" } }
      yield* input.client.experimental.job.cancel({ id })
      return { result: { taskId: id, outcome: "killed" } }
    }),
    stopSubagent: Effect.fn("cli.acp.pager.tasks.stopSubagent")(function* (id: string) {
      const running = children.get(id)?.running === true
      if (running) {
        yield* input.client.experimental.job.cancel({ id })
        yield* input.client.session.interrupt({ sessionID: yield* ACPClient.decodeSessionID(id) }).pipe(Effect.ignore)
      }
      const outcome = running ? { kind: "cancelled" } : { kind: "not_found" }
      return { result: { subagentId: id, cancelled: running, outcome } }
    }),
  }
}

function named(job: Running["job"]) {
  if (job.kind === "shell") return job.command
  if (job.kind === "codemode") return "A script the model wrote"
  return job.title ?? `Making ${job.kind === "image" ? "an image" : "a video"}`
}

/** The server puts a subagent's name before the titles of its tool calls; in a view of its own they need none. */
function unnamed(update: Json, name: string | undefined): Json {
  const prefix = `${name}: `
  return name && update.title?.startsWith(prefix) ? { ...update, title: update.title.slice(prefix.length) } : update
}

function time(ms: number) {
  return { secs_since_epoch: Math.floor(ms / 1000), nanos_since_epoch: Math.floor(ms % 1000) * 1_000_000 }
}

export * as PagerTasks from "./pager-tasks"
