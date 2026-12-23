export * as JudeDecisionsPlugin from "./jude-decisions.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import path from "path"
import { Job } from "../job.js"
import { Snapshot } from "../snapshot.js"
import { ToolOutput } from "../tool-output.js"

/**
 * Jude Code's decision points in the agent loop (packages/jude/src/decisions/live.ts has the logic):
 * - each step's model is resolved here, so `model_tier` can run the step on the cheap tier of the same provider
 *   (only when the type passed its gate and the decision model is confident; otherwise the session's model runs);
 * - each step also records `next_tool` and, after a failed tool, `retry_or_replan`; a turn's first step records
 *   `files_to_read`, `files_to_edit` and `tests_to_run` over ranked candidate files;
 * - tool results fill in what the agent chose, and before a long one is first sent to the model `keep_output` may
 *   replace it with a trimmed view that names the file with the full output;
 * - when the agent stops, its attempt is accepted, verified once more (`is_done`) or handed to the next tier
 *   (`escalate`), from the diff, the checks and the steps taken (same gate and confidence rule).
 * `stop_now` sits in the model call tap (../jude/tap.ts), because it answers in place of a model call.
 * `JUDE_DECISIONS=off` keeps every choice with the agent; `JUDE_DECISIONS=record-off` records nothing either.
 */

type Live = typeof import("@opencode/jude/decisions/live")
let live: Promise<Live | undefined> | undefined
const load = () =>
  (live ??=
    typeof Bun === "undefined" || process.env.JUDE_CALL_LOG === "off" || process.env.JUDE_DECISIONS === "record-off"
      ? Promise.resolve(undefined)
      : import("@opencode/jude/decisions/live").catch(() => undefined))

const workdir = (input: unknown, directory: string) =>
  typeof input === "object" && input !== null && "workdir" in input && typeof input.workdir === "string"
    ? path.resolve(directory, input.workdir)
    : directory

const contentText = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((item) => (typeof item === "object" && item && "text" in item ? String(item.text) : "")).join("\n")
      : ""

const exitCode = (output: unknown) =>
  typeof output === "object" && output !== null && "exitCode" in output && typeof output.exitCode === "number"
    ? output.exitCode
    : undefined

const quietly = <T>(run: (jude: Live) => T | Promise<T>) =>
  Effect.promise(() =>
    load()
      .then((jude) => (jude ? run(jude) : undefined))
      .catch(() => undefined),
  )

/** Files a code mode script changed, from the `execute` result. */
const changed = (metadata: unknown) => {
  const files = typeof metadata === "object" && metadata !== null && "files" in metadata ? metadata.files : undefined
  return Array.isArray(files)
    ? files.flatMap((item) => (typeof item?.file === "string" ? [String(item.file)] : []))
    : undefined
}

export const Plugin = define({
  id: "jude.decisions",
  effect: Effect.fn("JudeDecisionsPlugin")(function* (ctx) {
    const directory = ctx.location.directory
    const fs = yield* FSUtil.Service
    const snapshots = yield* Snapshot.Service
    const jobs = yield* Job.Service
    const outputs = path.join((yield* Global.Service).data, ToolOutput.DIRECTORY)
    // The work tree before each session's turn ran its first tool, so its diff leaves out what was there before. The
    // session runner captures the tree around every step, so nothing is captured here.
    const started = new Map<string, Snapshot.ID | undefined>()
    const steps = (sessionID: Session.ID) =>
      ctx.session.context({ sessionID }).pipe(
        Effect.map((messages) => messages.filter((message) => message.type === "assistant")),
        Effect.catchCause(() => Effect.succeed([])),
      )

    const turnFiles = Effect.fnUntraced(function* (sessionID: Session.ID) {
      if (!started.has(sessionID)) return []
      const from = started.get(sessionID)
      const to = (yield* steps(sessionID)).findLast((step) => step.finish || step.error)?.snapshot?.end
      if (!from || !to) return undefined
      return from === to ? [] : yield* snapshots.diff({ from, to, context: 0 })
    })
    const turnDiff = Effect.fnUntraced(function* (sessionID: Session.ID) {
      const files = yield* turnFiles(sessionID)
      return files?.map((file) => `+++ ${file.file}\n${file.patch.replace(/^(Index:|=+$|--- |\+\+\+ ).*\n?/gm, "")}`).join("\n")
    })

    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        const jude = yield* Effect.promise(load)
        if (!jude) return
        yield* quietly(() =>
          jude.onPrompt(event.sessionID, event.prompt.text, directory, () =>
            Effect.runPromise(turnFiles(event.sessionID).pipe(Effect.catchCause(() => Effect.undefined))).then((files) =>
              files?.map(({ file, status }) => ({ file, status })),
            ),
          ),
        )
        started.delete(event.sessionID)
      }),
    )

    yield* ctx.session.hook("experimental.model.resolve", (event) =>
      Effect.gen(function* () {
        if (event.kind !== "primary") return
        const running = yield* jobs.runningBackground
        const cheap = yield* quietly((jude) =>
          jude.onStep({
            session: event.sessionID,
            providerID: String(event.model.providerID),
            modelID: String(event.model.id),
            cwd: directory,
            waiting: running.some(
              (job) => (job.kind === "subagent" ? job.parentSessionID : job.sessionID) === event.sessionID,
            ),
          }),
        )
        if (cheap) event.model = Model.Ref.make({ providerID: event.model.providerID, id: Model.ID.make(cheap) })
      }),
    )

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (!started.has(event.sessionID)) {
          const step = (yield* steps(event.sessionID)).find((step) => step.id === event.messageID)
          started.set(event.sessionID, step?.snapshot?.start)
        }
        yield* quietly((jude) => jude.onToolStart({ session: event.sessionID, id: event.id }))
      }),
    )

    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.gen(function* () {
        const done = event.status === "completed"
        const output = done ? contentText(event.result.content) : String(event.error.message)
        const exit = done ? exitCode(event.result.output) : undefined
        yield* quietly((jude) =>
          jude.onTool({
            session: event.sessionID,
            id: event.id,
            tool: event.tool,
            input: event.input,
            cwd: workdir(event.input, directory),
            status: event.status,
            exitCode: exit,
            output,
            changed: done ? changed(event.result.metadata) : undefined,
            inner: event.codemode,
          }),
        )
        // The model only sees a script's own result, not those of the tools it ran.
        if (event.codemode || !done) return
        const file = path.join(outputs, ToolOutput.fileName())
        const view = yield* quietly((jude) =>
          jude.onResult({ session: event.sessionID, tool: event.tool, input: event.input, exitCode: exit, output, path: file }),
        )
        if (view === undefined) return
        const content = event.result.content
        const rest = Array.isArray(content) ? content.filter((item) => item.type !== "text") : []
        // Without the file the agent could not get the rest back, so a failed write keeps the whole output.
        yield* fs.writeWithDirs(file, output).pipe(
          Effect.andThen(
            Effect.sync(() => {
              event.result = {
                ...event.result,
                content: [{ type: "text", text: view }, ...rest],
                metadata: { ...event.result.metadata, truncated: true, outputPath: file },
              }
            }),
          ),
          Effect.catch((error) => Effect.logWarning("failed to save full tool output", { file, cause: error })),
        )
      }),
    )

    yield* ctx.session.hook("experimental.idle", (event) =>
      Effect.gen(function* () {
        if (event.background.length > 0) return
        const diff = yield* turnDiff(event.sessionID).pipe(Effect.catchCause(() => Effect.undefined))
        const text = yield* quietly((jude) => jude.onIdle({ session: event.sessionID, diff }))
        if (text)
          yield* ctx.session
            .synthetic({ sessionID: event.sessionID, text, metadata: { source: "jude.is_done" } })
            .pipe(Effect.catchCause(() => Effect.void))
      }),
    )
  }),
})
