export * as JudePlugin from "./jude.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import path from "path"
import { Slim } from "../slim.js"

/**
 * Jude Code's outcome signals. Every tool run is logged next to the model call that asked for it, with what later
 * tells us whether that call was any good: the exit code of a test run, the file hash before and after an edit (so a
 * revert is visible), the commit a `git commit` made (so an amend is visible). See packages/jude/src/record.ts.
 */

type Recorder = typeof import("@opencode/jude/record")
type Commit = typeof import("@opencode/jude/commit")
let recorder: Promise<Recorder | undefined> | undefined
const load = () =>
  (recorder ??=
    typeof Bun === "undefined" || process.env.JUDE_CALL_LOG === "off"
      ? Promise.resolve(undefined)
      : import("@opencode/jude/record").catch(() => undefined))

const workdir = (input: unknown, directory: string) => {
  if (typeof input !== "object" || input === null || !("workdir" in input) || typeof input.workdir !== "string")
    return directory
  return path.resolve(directory, input.workdir)
}

const contentText = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((item) => (typeof item === "object" && item && "text" in item ? String(item.text) : "")).join("\n")
      : ""

const exitCode = (output: unknown) =>
  typeof output === "object" && output !== null && "exitCode" in output && typeof output.exitCode === "number"
    ? output.exitCode
    : output !== undefined && typeof output === "object" && output !== null && "exitCode" in output
      ? null
      : undefined

export const Plugin = define({
  id: "jude.outcomes",
  effect: Effect.fn("JudePlugin")(function* (ctx) {
    const directory = ctx.location.directory
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.promise(() =>
        load()
          .then((jude) =>
            jude?.toolBefore({
              id: event.id,
              session: event.sessionID,
              tool: event.tool,
              input: event.input,
              cwd: workdir(event.input, directory),
            }),
          )
          .catch(() => undefined),
      ),
    )
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.promise(() =>
        load()
          .then((jude) =>
            jude?.toolAfter({
              id: event.id,
              session: event.sessionID,
              tool: event.tool,
              input: event.input,
              cwd: workdir(event.input, directory),
              status: event.status,
              exitCode: event.status === "completed" ? exitCode(event.result.output) : undefined,
              output: event.status === "completed" ? contentText(event.result.content) : String(event.error.message),
            }),
          )
          .catch(() => undefined),
      ),
    )

    // The commit-message ask, routed: a promoted local Jude model answers when it is confident, else the session's
    // provider does. The agent sees one tool either way; the call log tags which one answered.
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "jude_commit_message",
        description: Slim.pick(
          "Draft the message for the staged changes: use it before every `git commit`.",
          "Draft the git commit message for the currently staged changes (git add first). Use this before every git commit, then commit with the returned message (git commit -F or -m). Returns the message only.",
        ),
        input: Schema.Struct({
          workdir: Schema.optionalKey(Schema.String).annotate({ description: "Repository directory; defaults to the working directory" }),
        }),
        execute: (input, context) =>
          Effect.promise(async () => {
            const commit: Commit | undefined =
              typeof Bun === "undefined" ? undefined : await import("@opencode/jude/commit").catch(() => undefined)
            if (!commit) return { content: "Jude Code's commit router is not available in this runtime." }
            const cwd = workdir(input, directory)
            const result = await commit.suggest(
              cwd,
              async (system, user) => {
                const started = Date.now()
                // Answer with the session's own model; without one, generate.text picks a catalog default.
                const own = (await load())?.sessionModel(context.sessionID)
                const model = own ? ({ providerID: own.provider, id: own.model } as Parameters<typeof ctx.experimental.generate.text>[0]["model"]) : undefined
                const reply = await Effect.runPromise(
                  ctx.experimental.generate.text({ prompt: `${system ?? ""}\n\n${user}`, model }).pipe(Effect.orDie),
                )
                return { text: reply.text.trim(), model: own ? `${own.provider}/${own.model}` : "session-default", latencyMs: Date.now() - started, tokensIn: 0, tokensOut: 0, costUsd: 0 }
              },
              { session: context.sessionID },
            )
            if (!result) return { content: "Nothing is staged. Stage the changes with git add, then call this again." }
            return { content: result.text }
          }),
      })
    })
  }),
})
