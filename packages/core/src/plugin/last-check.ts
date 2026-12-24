export * as LastCheckPlugin from "./last-check.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Cause, Effect } from "effect"
import { Slim } from "../slim.js"
import { Variant } from "../variant.js"

/**
 * The variant without thinking first says that a game or a page is finished after a test that put the player where it
 * had to be, which passes when nobody can walk there. Its rules forbid that and it still does it, so when it ends its
 * turn it is sent back once to use what it built from start to end.
 */
export const LAST_CHECK = `Not handed over yet. It has to be used the way the person will use it, from a fresh start to its end, on the version as it is now. If a script has done that and nothing changed since, or there is nothing on a screen to use, do nothing more and answer as you would have.

Otherwise do it now, with one script that drives it with key and pointer events alone, through everything that was asked for. It may read positions and state to find its way. It may never set them or start from a place it put something: such a test passes even when nobody can get there. It also presses and lets go of each control once, and loses once and starts again where that can happen. Run it inside the page with the page's own loop stopped, drawing included, so that a run takes seconds, and draw only for pictures.

It ends with a list of what it could not reach, open, finish or see. Find out for each whether the script steered badly or a person would be stuck too. Fix what a person would be stuck on, run it again until it gets to the end, and look at a picture of the end and of each control. After ten runs stop. Then answer as you would have, with what is left and what you could not check.`

const SOURCE = "last-check"
// A browser in a command or a program, or a page written by a tool.
const BROWSER = /puppeteer|playwright|chromium|google-chrome/i
const PAGE = /\.html?$/i
const PAGE_IN_PROGRAM = /\bwrite\([^)]{0,200}\.html?\b/i

/** Whether this turn built something with a screen in the variant without thinking, and has not been sent back yet. */
export function due(messages: ReadonlyArray<SessionMessage.Info>) {
  const turn = messages.slice(messages.findLastIndex((message) => message.type === "user") + 1)
  if (turn.some((message) => message.type === "synthetic" && message.metadata?.source === SOURCE)) return false
  const replies = turn.filter((message) => message.type === "assistant")
  const last = replies.at(-1)
  if (last?.model.variant !== Variant.DIRECT || last.error) return false
  return replies.some((message) =>
    message.content.some((part) => {
      if (part.type !== "tool" || typeof part.state.input === "string") return false
      const { path, code, command } = part.state.input
      if (part.name === "write" && typeof path === "string" && PAGE.test(path)) return true
      return [code, command].some(
        (text) => typeof text === "string" && (BROWSER.test(text) || PAGE_IN_PROGRAM.test(text)),
      )
    }),
  )
}

export const Plugin = define({
  id: "opencode.last-check",
  effect: Effect.fn("LastCheckPlugin")(function* (ctx) {
    if (!Slim.enabled()) return
    yield* ctx.session.hook("experimental.idle", (event) =>
      Effect.gen(function* () {
        // A subagent or a script of its own wakes the session with its result, and it goes idle again after that.
        if (event.background.some((work) => work.kind !== "shell" && work.sessionID === event.sessionID)) return
        if (!due(yield* ctx.session.context({ sessionID: event.sessionID }))) return
        yield* ctx.session.synthetic({
          sessionID: event.sessionID,
          text: LAST_CHECK,
          description: "Using it from start to end before handing it over",
          metadata: { source: SOURCE },
        })
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("last check failed", { sessionID: event.sessionID, cause }),
        ),
      ),
    )
  }),
})
