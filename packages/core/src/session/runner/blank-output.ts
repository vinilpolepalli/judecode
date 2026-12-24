export * as BlankOutput from "./blank-output.js"

import { AIError, InvalidProviderOutputError, type LLMEvent } from "@opencode/ai/effect"
import { Effect, Stream } from "effect"

// A model can fill an answer with blank space until its output limit. It happens when the model forgets to escape a
// quote in a tool call's JSON: the quote ends the string, and from there JSON allows almost nothing but blank space.
// One such answer held 295,274 blank characters after 8,484 of code. In 33,474 other pieces of text and tool input
// (21.7 million characters, December 2026) no run of blank space reached 80. The limit leaves room for a blank screen
// of 120 columns and 80 lines, and costs about 1,000 tokens to reach.
export const LIMIT = 10_000

/** How many answers may be thrown away for one model step before the step fails. */
export const TRIES = 2

/** Fails the stream once one part of the answer has run on in blank space for `limit` characters. */
export const guard =
  (limit = LIMIT) =>
  <E, R>(stream: Stream.Stream<LLMEvent, E, R>): Stream.Stream<LLMEvent, E | AIError, R> =>
    Stream.suspend(() => {
      const runs = new Map<string, ReturnType<typeof counter>>()
      return stream.pipe(
        Stream.mapEffect((event): Effect.Effect<LLMEvent, AIError> => {
          if (event.type !== "text-delta" && event.type !== "reasoning-delta" && event.type !== "tool-input-delta")
            return Effect.succeed(event)
          const key = `${event.type}:${event.id}`
          const longest = runs.get(key) ?? counter()
          runs.set(key, longest)
          return longest(event.text) < limit ? Effect.succeed(event) : Effect.fail(error())
        }),
      )
    })

/**
 * Follows a text that arrives in pieces, and returns the longest run of blank characters each piece added to. Tool input
 * is JSON, so its `\n`, `\r` and `\t` count too; `\\n` is a backslash and a letter in the program, and does not.
 */
const counter = () => {
  let run = 0
  let escaped = false
  return (text: string) => {
    let longest = 0
    for (const char of text) {
      if (escaped) {
        escaped = false
        run = "nrt".includes(char) ? run + 2 : 0
      } else if (char === "\\") {
        escaped = true
        continue
      } else run = char.trim() === "" ? run + 1 : 0
      if (run > longest) longest = run
    }
    return longest
  }
}

const error = () =>
  new AIError({
    reason: new InvalidProviderOutputError({
      message: "The model's answer had turned into blank space, so it was stopped and thrown away.",
      classification: "blank-output",
    }),
  })

export const is = (error: AIError) =>
  error.reason._tag === "InvalidProviderOutput" && error.reason.classification === "blank-output"
